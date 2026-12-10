import type { Bindings } from "../env";
import { appJwt } from "./jwt";

/**
 * GitHub over its REST API, as the deployment's GitHub App. Read-only everywhere: the app asks
 * only for read permissions, and nothing here writes to GitHub.
 */

export const GITHUB_API = "https://api.github.com";
export const GITHUB_WEB = "https://github.com";
const UA = "AgentFirstStack-Comply";

export interface GitHubApp {
  appId: string;
  slug: string;
  clientId: string;
  clientSecret: string;
  privateKey: string;
}

/** The deployment's GitHub App, or null when it has none (GitHub evidence is then unavailable). */
export function githubApp(env: Bindings): GitHubApp | null {
  const appId = env.GITHUB_APP_ID?.trim();
  const slug = env.GITHUB_APP_SLUG?.trim();
  const clientId = env.GITHUB_APP_CLIENT_ID?.trim();
  const clientSecret = env.GITHUB_APP_CLIENT_SECRET?.trim();
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.trim();
  if (!appId || !slug || !clientId || !clientSecret || !privateKey) return null;
  return { appId, slug, clientId, clientSecret, privateKey };
}

export const installUrl = (app: GitHubApp) => `${GITHUB_WEB}/apps/${encodeURIComponent(app.slug)}/installations/new`;

export interface GhAnswer {
  status: number;
  json: unknown;
}

/** One GitHub API call. Network failures come back as status 0. */
export async function gh(path: string, token: string, init: { method?: string; body?: unknown } = {}): Promise<GhAnswer> {
  try {
    const res = await fetch(`${GITHUB_API}${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": UA,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, json };
  } catch (e) {
    console.warn(JSON.stringify({ event: "github.fetch_failed", path, error: String(e) }));
    return { status: 0, json: null };
  }
}

const tokens = new Map<string, { token: string; until: number }>();

export type InstallationToken = { token: string } | { gone: true } | { error: string };

/**
 * A one-hour installation token (kept per isolate until 5 minutes before it expires). `gone`: the
 * app was uninstalled, or the installation doesn't exist.
 */
export async function installationToken(app: GitHubApp, installationId: string, now = Date.now()): Promise<InstallationToken> {
  const hit = tokens.get(installationId);
  if (hit && hit.until > now) return { token: hit.token };
  const jwt = await appJwt(app.privateKey, app.clientId, now);
  const r = await gh(`/app/installations/${encodeURIComponent(installationId)}/access_tokens`, jwt, { method: "POST" });
  if (r.status === 404) return { gone: true };
  const body = r.json as { token?: string; expires_at?: string } | null;
  if (r.status !== 201 || !body?.token)
    return { error: r.status === 0 ? "GitHub didn't answer." : `GitHub refused an installation token (HTTP ${r.status}).` };
  const expires = body.expires_at ? Date.parse(body.expires_at) : now + 3_600_000;
  tokens.set(installationId, { token: body.token, until: expires - 300_000 });
  return { token: body.token };
}

export const forgetInstallationToken = (installationId: string) => tokens.delete(installationId);

export interface Installation {
  id: number;
  account: { login: string; id: number; type?: string };
  repository_selection?: string;
  permissions?: Record<string, string>;
}

/** GET /app/installations/:id, as the app. */
export async function getInstallation(app: GitHubApp, installationId: number): Promise<Installation | null> {
  const r = await gh(`/app/installations/${installationId}`, await appJwt(app.privateKey, app.clientId));
  return r.status === 200 ? (r.json as Installation) : null;
}

/** The OAuth web flow's code -> a user access token (8 hours), or null. */
export async function exchangeCode(app: GitHubApp, code: string, redirectUri: string): Promise<string | null> {
  const q = new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, code, redirect_uri: redirectUri });
  try {
    const res = await fetch(`${GITHUB_WEB}/login/oauth/access_token?${q}`, {
      method: "POST",
      headers: { accept: "application/json", "user-agent": UA },
    });
    const body = (await res.json().catch(() => null)) as { access_token?: string } | null;
    return res.ok && body?.access_token ? body.access_token : null;
  } catch {
    return null;
  }
}

/** Who the user access token belongs to. */
export async function getUser(userToken: string): Promise<{ login: string; id: number } | null> {
  const r = await gh("/user", userToken);
  const u = r.json as { login?: string; id?: number } | null;
  return r.status === 200 && u?.login && typeof u.id === "number" ? { login: u.login, id: u.id } : null;
}

/** This app's installations the user can access (GitHub decides, from the user's own token). */
export async function userInstallations(userToken: string): Promise<Installation[]> {
  const out: Installation[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await gh(`/user/installations?per_page=100&page=${page}`, userToken);
    const list = (r.json as { installations?: Installation[] } | null)?.installations ?? [];
    if (r.status !== 200) break;
    out.push(...list);
    if (list.length < 100) break;
  }
  return out;
}

/** The user's role in the organization ("admin" = an owner), read with the installation token. */
export async function orgRole(token: string, org: string, login: string): Promise<string | null> {
  const r = await gh(`/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(login)}`, token);
  const m = r.json as { state?: string; role?: string } | null;
  return r.status === 200 && m?.state === "active" && typeof m.role === "string" ? m.role : null;
}
