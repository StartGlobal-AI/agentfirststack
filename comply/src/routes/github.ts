import { identityDb, publicBaseUrl, randomString, timingSafeEqual } from "@afs/shared";
import { type Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "../env";
import {
  exchangeCode,
  GITHUB_WEB,
  getInstallation,
  getUser,
  githubApp,
  installationToken,
  installUrl,
  orgRole,
  userInstallations,
} from "../github/api";
import { collectGitHub, systemCtx } from "../service/collect";
import { record } from "../service/context";
import { readScope } from "../service/scope";
import { type SourceRow, sourceForToken } from "../service/sources";
import { loadWorkspace } from "../service/workspace";

/**
 * Connecting GitHub, in a person's browser (public, no API key):
 *
 *   GET /github/connect/<token>  the link from POST /v1/sources: says which project it connects the
 *                                org to and what the app reads, with a Continue button (?go=1), which
 *                                sets a short cookie and sends the person to GitHub's OAuth sign-in.
 *   GET /github/callback         GitHub's answer. The person must be an owner (admin) of the org the
 *                                scope names, and GitHub must list the app's installation on that org
 *                                among the installations their own token can see. Then the source is
 *                                connected and the first collection runs.
 *   GET /github/setup            where GitHub sends people after installing the app: back to their link.
 *
 * Nothing GitHub appends to a redirect is trusted on its own (an installation id can be forged); the
 * installation comes from the person's own token, and their role from the org's membership API.
 */
export const githubPages = new Hono<AppEnv>();

const COOKIE = "__Host-comply_gh";

const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

function page(c: Context<AppEnv>, status: number, title: string, text: string, action?: { href: string; label: string }) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · AgentFirstStack Comply</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#040A2B;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0}
main{max-width:34rem;padding:2rem}h1{font-size:1.4rem;color:#9CC2FF}a.button{display:inline-block;margin-top:1rem;padding:.6rem 1rem;background:#2F6BFF;color:#fff;border-radius:.4rem;text-decoration:none}</style></head>
<body><main><h1>${esc(title)}</h1><p>${esc(text)}</p>${action ? `<a class="button" href="${esc(action.href)}">${esc(action.label)}</a>` : ""}</main></body></html>`;
  return c.html(html, status as 200, {
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
  });
}

const notSetUp = (c: Context<AppEnv>) =>
  page(
    c,
    503,
    "GitHub isn't set up here",
    "This deployment has no GitHub App yet, so GitHub can't be connected. Its operator has to register one first.",
  );
const badLink = (c: Context<AppEnv>) =>
  page(c, 404, "This link doesn't work", "It expired, was already used, or was copied incompletely. Ask your agent for a new one.");

githubPages.get("/github/connect/:token", async (c) => {
  const app = githubApp(c.env);
  if (!app) return notSetUp(c);
  const token = c.req.param("token");
  const s = await sourceForToken(c.env, token);
  if (!s) return badLink(c);
  if (c.req.query("go") !== "1") {
    // First say what this does, so an owner can't be talked into connecting their org to someone else's project.
    const org = readScope((await loadWorkspace(systemCtx(c.env, s.account_id)))?.scope).github?.org ?? "your organization";
    const project = await identityDb(c.env)
      .prepare("SELECT name FROM accounts WHERE id = ?")
      .bind(s.account_id)
      .first<{ name: string | null }>();
    return page(
      c,
      200,
      `Connect ${org} to AgentFirstStack Comply`,
      `This connects the ${org} GitHub organization to the project ${project?.name ? `"${project.name}" ` : ""}(${s.account_id}) for SOC 2 evidence. Its app reads ${org}'s settings, read-only: whether two-factor authentication is required, branch protection and Dependabot. It never reads code and never changes anything. You need to be an owner of ${org}. Only continue if your own team's agent asked you to.`,
      { href: `/github/connect/${token}?go=1`, label: "Continue with GitHub" },
    );
  }
  const state = randomString(32);
  setCookie(c, COOKIE, `${token}~${state}`, { path: "/", secure: true, httpOnly: true, sameSite: "Lax", maxAge: 1800 });
  const q = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: `${publicBaseUrl(c)}/github/callback`,
    state,
    allow_signup: "false",
  });
  c.header("referrer-policy", "no-referrer");
  return c.redirect(`${GITHUB_WEB}/login/oauth/authorize?${q}`, 302);
});

githubPages.get("/github/setup", (c) => {
  const token = getCookie(c, COOKIE)?.split("~")[0];
  if (token && /^src_[0-9a-z]{16}\.[0-9a-f]{40}$/.test(token)) return c.redirect(`/github/connect/${token}?go=1`, 302);
  return page(c, 200, "The app is installed", "Open the link your agent gave you once more to finish connecting GitHub.");
});

githubPages.get("/github/callback", async (c) => {
  const app = githubApp(c.env);
  if (!app) return notSetUp(c);
  const [token = "", state = ""] = (getCookie(c, COOKIE) ?? "").split("~");
  const q = c.req.query();
  if (!token || !state || !q.state || !timingSafeEqual(state, q.state))
    return page(
      c,
      400,
      "Start again from your link",
      "This page only works when opened from the connect link, in the same browser, within 30 minutes.",
    );
  const s = await sourceForToken(c.env, token);
  if (!s) return badLink(c);
  if (q.error) return page(c, 400, "GitHub sign-in was cancelled", "Nothing was connected. Open the link again to try once more.");
  if (!q.code) return page(c, 400, "Start again from your link", "GitHub didn't send a sign-in code back.");

  const base = publicBaseUrl(c);
  const userToken = await exchangeCode(app, q.code, `${base}/github/callback`);
  const user = userToken ? await getUser(userToken) : null;
  if (!userToken || !user) return page(c, 502, "GitHub didn't confirm the sign-in", "Open the link again in a moment.");

  const ctx = systemCtx(c.env, s.account_id, base);
  const org = readScope((await loadWorkspace(ctx))?.scope).github?.org;
  if (!org)
    return page(
      c,
      409,
      "Nothing to connect yet",
      "The project doesn't name a GitHub organization yet. Ask your agent to set it, then to send a new link.",
    );

  // The installation the person's own token can see, on the org the scope names.
  const inst = (await userInstallations(userToken)).find((i) => i.account?.login?.toLowerCase() === org.toLowerCase());
  if (!inst)
    return page(
      c,
      200,
      `Install the app on ${org}`,
      `You're signed in to GitHub as ${user.login}. Next, install the app on the ${org} organization: choose ${org} when GitHub asks where. It only reads settings. GitHub brings you back here after.`,
      { href: installUrl(app), label: `Install on ${org}` },
    );
  const instToken = await installationToken(app, String(inst.id));
  if (!("token" in instToken)) return page(c, 502, "GitHub didn't let the app in", "Open the link again in a moment.");
  if ((await orgRole(instToken.token, org, user.login)) !== "admin")
    return page(
      c,
      403,
      `Only an owner of ${org} can connect it`,
      `You're signed in to GitHub as ${user.login}, who isn't an owner of ${org}. Ask an owner of ${org} to open the link.`,
    );

  const detail = await getInstallation(app, inst.id);
  const config = {
    org_id: inst.account.id,
    repository_selection: detail?.repository_selection ?? null,
    permissions: detail?.permissions ?? null,
  };
  await record(
    ctx,
    {
      kind: "source.connected",
      ref: s.id,
      body: { source: s.id, kind: "github", org: inst.account.login, installation_id: inst.id, ...config },
    },
    "person:github_owner",
  );
  const now = Date.now();
  await c.env.DB.prepare(
    `UPDATE sources SET status = 'connected', external_id = ?, external_account = ?, config = ?, connected_at = ?, connected_by = ?,
       connect_nonce = NULL, connect_expires_at = NULL, last_error = NULL, next_collect_at = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(String(inst.id), inst.account.login, JSON.stringify(config), now, user.login, now, now, s.id)
    .run();
  deleteCookie(c, COOKIE, { path: "/", secure: true });

  const connected: SourceRow = {
    ...s,
    status: "connected",
    external_id: String(inst.id),
    external_account: inst.account.login,
    config: JSON.stringify(config),
    connected_at: now,
  };
  const first = collectGitHub(ctx, connected, "connect").catch((e) =>
    console.error(JSON.stringify({ event: "comply.first_collect_failed", source: s.id, error: String(e) })),
  );
  try {
    c.executionCtx.waitUntil(first);
  } catch {
    await first; // no execution context (tests calling app.request)
  }
  return page(
    c,
    200,
    "GitHub is connected",
    `AgentFirstStack Comply can now read ${inst.account.login}'s settings, read-only: it never changes anything on GitHub. You can close this page; your agent sees the result in the readiness check.`,
  );
});
