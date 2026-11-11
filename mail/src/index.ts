import { ApiError, accountRoutes, onError, onNotFound, protectedResourceRoutes, publicBaseUrl, requireAuth } from "@afs/shared";
import { handleMcp } from "@afs/shared/mcp";
import { Hono } from "hono";
import type { AppEnv, AppHono, WebhookJob } from "./env";
import { handleDeliveryEvent, isEmailSendingEvent } from "./service/delivery";
import { purgeEvents } from "./service/feed";
import { llmsTxt } from "./llms";
import { MCP_INSTRUCTIONS, registerTools } from "./mcp";
import { api } from "./routes/api";
import {
  createDefaultInbox,
  pruneCounters,
  purgeExpiredInboxes,
  purgeOldSharedMessages,
  sharedDomain,
  sharedDomains,
} from "./service/inboxes";
import { forwardEach, runForwards } from "./service/forward";
import { purgeSendKeys } from "./service/idempotency";
import { checkReservedNames } from "./service/reserved";
import { runScheduled } from "./service/send";
import { handleEmail } from "./service/ingest";
import { sweepOrphanBlobs } from "./service/sweep";
import { deliverBatch, purgeWebhookDeliveries } from "./service/webhooks";
import { uiHtml } from "./ui";

export { InboxDO } from "./inbox-do";

/**
 * One consumer for every queue this Worker reads: webhook jobs (ours), and Cloudflare Email
 * Sending events when an event subscription publishes to a queue we consume (DELIVERY_EVENTS_QUEUE,
 * which may also be the webhooks queue). Dispatched per message by its shape.
 */
export async function handleQueue(batch: MessageBatch<unknown>, env: AppEnv) {
  const jobs: Message<WebhookJob>[] = [];
  for (const m of batch.messages) {
    if (!isEmailSendingEvent(m.body)) {
      jobs.push(m as Message<WebhookJob>);
      continue;
    }
    try {
      await handleDeliveryEvent(env, m.body);
      m.ack();
    } catch (e) {
      console.error("delivery event failed (retried)", e);
      m.retry({ delaySeconds: 30 });
    }
  }
  if (jobs.length) await deliverBatch({ messages: jobs }, env);
}

const VERSION = "0.1.0";

/** Seconds a client should wait before retrying, from error.details.retry_after_s (mail's own 429s and 409 in-progress). */
export function retryAfterOf(err: unknown): number | null {
  if (!(err instanceof ApiError)) return null;
  const s = (err.details as { retry_after_s?: unknown } | undefined)?.retry_after_s;
  return typeof s === "number" && Number.isFinite(s) && s > 0 ? Math.ceil(s) : null;
}

const app = new Hono<AppHono>();
// The shared JSON error shape, plus Retry-After (RFC 9110) on every error that says when to retry.
app.onError(async (err, c) => {
  const res = await onError(err, c);
  const s = retryAfterOf(err);
  if (s) res.headers.set("retry-after", String(s));
  return res;
});
app.notFound(onNotFound);
// RFC 9728 metadata naming the platform's OAuth server (AUTH_ISSUER), for MCP connectors.
app.route("/", protectedResourceRoutes({ name: "AgentFirstStack Mail" }));

app.get("/", (c) => {
  const base = publicBaseUrl(c);
  return c.json({
    app: "mail",
    version: VERSION,
    shared_domain: sharedDomain(c.env),
    shared_domains: sharedDomains(c.env),
    docs: `${base}/llms.txt`,
    mcp: `${base}/mcp`,
    ui: `${base}/ui`,
    next_steps: [`POST ${base}/v1/signup returns an API key and a ready inbox.`],
  });
});

app.get("/llms.txt", (c) =>
  c.text(llmsTxt(publicBaseUrl(c), sharedDomain(c.env), c.env), 200, { "content-type": "text/markdown; charset=utf-8" }),
);

app.get("/ui", (c) =>
  c.html(uiHtml(), 200, {
    // The page itself: only its own inline script/style, API calls to this origin. Mail HTML is
    // rendered in a sandboxed srcdoc iframe that inherits this policy (no remote images/scripts).
    "content-security-policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  }),
);

// Signup (public) must be mounted before the /v1/* auth guard: Hono runs handlers in order.
app.route(
  "/",
  accountRoutes<AppEnv>({
    keyPrefix: "mail",
    appName: "mail",
    mcpName: "mail",
    onSignup: async (env, accountId) => ({ inbox: await createDefaultInbox(env, accountId) }),
    reportSignupsTo: (env) => env.SITE,
    nextSteps: (base) => [
      "Your default inbox is in `inbox`. Use inbox.address in a signup form, then:",
      `curl -H "Authorization: Bearer $KEY" "${base}/v1/inboxes/<inbox.id>/latest-code?from=<the site's domain, e.g. github.com>&timeout=60"  # blocks until that site's code arrives; always pass from: anyone can email the inbox`,
      `POST ${base}/v1/inboxes {"username":"acme-signups"} creates more addresses.`,
      `Manual: ${base}/llms.txt`,
    ],
  }),
);

app.all("/mcp", (c) =>
  handleMcp(c.req.raw, c.env, {
    name: "mail",
    version: VERSION,
    instructions: MCP_INSTRUCTIONS,
    register: (t) => registerTools(t, c.env, { adminToken: c.req.header("x-admin-token") ?? null }),
  }),
);

app.use("/v1/*", requireAuth<AppHono>());
app.route("/v1", api);

export default {
  fetch: app.fetch,
  async email(message, env, ctx) {
    const res = await handleEmail(message, env);
    // Forward to the project's members (mode each) after the message is stored and accepted: it
    // never slows down or fails SMTP. What does not go out stays queued for the hourly cron.
    if (res?.status === "stored" && res.forward) {
      const job = forwardEach(env, res.message_id).catch((e: unknown) => console.error("forward failed (the cron retries)", e));
      if (ctx?.waitUntil) ctx.waitUntil(job);
      else await job;
    }
  },
  async queue(batch, env) {
    await handleQueue(batch, env);
  },
  async scheduled(_controller, env, ctx) {
    // Each purge loops in batches under a wall-time budget (PURGE_BUDGET_MS) and reports `more`
    // when the next hourly run has to continue. The blob sweep resumes from its saved cursor.
    // One failing job does not stop the others.
    const run = <T extends object>(name: string, p: Promise<T>) =>
      p.catch((e: unknown) => {
        console.error(`cron ${name} failed`, e);
        return { [`${name}_error`]: String(e) };
      });
    ctx.waitUntil(
      Promise.all([
        run(
          "expiry",
          purgeExpiredInboxes(env).then((a) => ({ purged_inboxes: a.purged, inboxes_more: a.more })),
        ),
        run("retention", purgeOldSharedMessages(env)),
        run("prune", pruneCounters(env)),
        run("deliveries", purgeWebhookDeliveries(env)),
        run("send_keys", purgeSendKeys(env)),
        run("events", purgeEvents(env)),
        // Fallback for scheduled sends whose inbox alarm did not fire.
        run("scheduled", runScheduled(env, null)),
        // Digests to the project's members (digest hour, catch-up after a claim, what mode each left).
        run("forward", runForwards(env, _controller.scheduledTime || Date.now())),
        run("sweep", sweepOrphanBlobs(env)),
        // Inboxes whose username became reserved (only when the reserved list changed; log only).
        run("reserved", checkReservedNames(env)),
      ]).then((parts) => console.log(JSON.stringify(Object.assign({ event: "cron.purge" }, ...parts)))),
    );
  },
} satisfies ExportedHandler<AppEnv, unknown>;

export { app };
