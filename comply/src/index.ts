import { accountRoutes, onError, onNotFound, protectedResourceRoutes, publicBaseUrl, requireAuth } from "@afs/shared";
import { handleMcp } from "@afs/shared/mcp";
import { Hono } from "hono";
import { type AppEnv, type Bindings, VERSION } from "./env";
import { llmsTxt } from "./llms";
import { MCP_INSTRUCTIONS, registerTools } from "./mcp";
import { account } from "./routes/account";
import { api } from "./routes/api";
import { githubPages } from "./routes/github";
import { collectDue } from "./service/collect";

export { LedgerDO } from "./do/ledger-do";

const app = new Hono<AppEnv>();
app.onError(onError);
app.notFound(onNotFound);
// RFC 9728 metadata naming the platform's OAuth server (AUTH_ISSUER), for MCP connectors.
app.route("/", protectedResourceRoutes({ name: "AgentFirstStack Comply" }));

app.get("/", (c) => {
  const base = publicBaseUrl(c);
  return c.json({
    app: "comply",
    version: VERSION,
    docs: `${base}/llms.txt`,
    signup: `POST ${base}/v1/signup`,
    mcp: `${base}/mcp`,
    next_steps: [`POST ${base}/v1/signup returns an API key, then POST ${base}/v1/workspace {"framework":"soc2","report":"type1"}.`],
  });
});
// Connecting GitHub happens in a person's browser, without a key.
app.route("/", githubPages);
app.get("/llms.txt", (c) => c.body(llmsTxt(publicBaseUrl(c)), 200, { "content-type": "text/markdown; charset=utf-8" }));

app.all("/mcp", (c) =>
  handleMcp(c.req.raw, c.env, {
    name: "comply",
    version: VERSION,
    instructions: MCP_INSTRUCTIONS,
    register: (t, auth) => registerTools(t, { env: c.env, accountId: auth.accountId, auth, baseUrl: publicBaseUrl(c) }),
  }),
);

// Accounts first, so /v1/signup stays public; everything after this needs a key.
app.route(
  "/",
  accountRoutes<Bindings>({
    keyPrefix: "cmp",
    appName: "comply",
    mcpName: "comply",
    reportSignupsTo: (env) => env.SITE_WORKER,
    nextSteps: (base) => [
      `Start SOC 2: curl -X POST ${base}/v1/workspace -H "Authorization: Bearer $KEY" -d '{"framework":"soc2","report":"type1"}'`,
      "Answer its scoping questions with PUT /v1/scope, then GET /v1/readiness for what passes, what's missing and who fixes it.",
      `Full manual: ${base}/llms.txt`,
    ],
  }),
);
app.use("/v1/*", requireAuth<AppEnv>());
app.route("/v1", api);
app.route("/v1", account);

export default {
  fetch: app.fetch,
  // Hourly: collect the sources that are due (each about once a day).
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(collectDue(env).then((r) => console.log(JSON.stringify({ event: "cron.collect", ...r }))));
  },
} satisfies ExportedHandler<Bindings>;

export { app };
