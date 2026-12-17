import { ApiError, canWrite, conflict, hmacSha256Hex, newId, notFound, parse, randomString, timingSafeEqual } from "@afs/shared";
import { z } from "zod";
import type { Bindings } from "../env";
import { type GitHubApp, githubApp } from "../github/api";
import { type Ctx, record } from "./context";
import { readScope } from "./scope";
import { requireWorkspace } from "./workspace";

export const SOURCE_KINDS = ["github"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export interface SourceRow {
  id: string;
  account_id: string;
  kind: SourceKind;
  status: "pending" | "connected" | "broken";
  external_id: string | null;
  external_account: string | null;
  config: string;
  connect_nonce: string | null;
  connect_expires_at: number | null;
  connected_at: number | null;
  connected_by: string | null;
  last_collected_at: number | null;
  next_collect_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

/** How long a connect link works. */
export const CONNECT_DAYS = 14;
const DAY = 86_400_000;
/** Collect again this long after the last collection. */
export const COLLECT_EVERY_MS = DAY;
/** At most one collection a minute per source, on request. */
export const VERIFY_MIN_INTERVAL_MS = 60_000;

/**
 * The connect link's token: `<source id>.<mac>`, an HMAC of the source and its current nonce with
 * the app's client secret. Recomputable, so asking again returns the same link; a new nonce (after
 * it is used or expires) makes a new one.
 */
async function connectMac(app: GitHubApp, sourceId: string, nonce: string): Promise<string> {
  return (await hmacSha256Hex(app.clientSecret, `comply-connect:v1:${sourceId}:${nonce}`)).slice(0, 40);
}

export async function connectUrl(base: string, app: GitHubApp, s: Pick<SourceRow, "id" | "connect_nonce">): Promise<string | null> {
  if (!s.connect_nonce) return null;
  return `${base}/github/connect/${s.id}.${await connectMac(app, s.id, s.connect_nonce)}`;
}

/** The source a connect token names, when the token is current. */
export async function sourceForToken(env: Bindings, token: string, now = Date.now()): Promise<SourceRow | null> {
  const app = githubApp(env);
  const m = token.match(/^(src_[0-9a-z]{16})\.([0-9a-f]{40})$/);
  if (!app || !m) return null;
  const s = await env.DB.prepare("SELECT * FROM sources WHERE id = ?").bind(m[1]).first<SourceRow>();
  if (!s?.connect_nonce || !s.connect_expires_at || s.connect_expires_at < now) return null;
  return timingSafeEqual(await connectMac(app, s.id, s.connect_nonce), m[2]!) ? s : null;
}

export function readConfig(s: Pick<SourceRow, "config">): Record<string, unknown> {
  try {
    const v = JSON.parse(s.config);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

export async function sourceView(ctx: Ctx, s: SourceRow) {
  const app = githubApp(ctx.env);
  const linkLive = s.status !== "connected" && !!s.connect_nonce && (s.connect_expires_at ?? 0) > Date.now();
  // The link lets a person connect GitHub to this project: a change, so not for read keys.
  const link = linkLive && app && canWrite(ctx.auth) ? await connectUrl(ctx.baseUrl, app, s) : null;
  const config = readConfig(s);
  return {
    id: s.id,
    kind: s.kind,
    status: s.status,
    org: s.external_account,
    installation_id: s.external_id ? Number(s.external_id) : null,
    repository_selection: (config.repository_selection as string | undefined) ?? null,
    connected_at: s.connected_at,
    last_collected_at: s.last_collected_at,
    next_collect_at: s.status === "connected" ? s.next_collect_at : null,
    last_error: s.last_error,
    ...(linkLive ? { connect_url: link, connect_expires_at: s.connect_expires_at } : {}),
    created_at: s.created_at,
  };
}

export const githubSource = (env: Bindings, accountId: string) =>
  env.DB.prepare("SELECT * FROM sources WHERE account_id = ? AND kind = 'github'").bind(accountId).first<SourceRow>();

export async function loadSource(ctx: Ctx, id: string): Promise<SourceRow> {
  const s = /^src_[0-9a-z]{16}$/.test(id)
    ? await ctx.env.DB.prepare("SELECT * FROM sources WHERE id = ? AND account_id = ?").bind(id, ctx.accountId).first<SourceRow>()
    : null;
  if (!s) throw notFound("Source", `GET ${ctx.baseUrl}/v1/sources lists this project's sources.`);
  return s;
}

function notConfigured(): never {
  throw new ApiError(
    503,
    "not_configured",
    "This deployment has no GitHub App, so it can't collect GitHub evidence.",
    "The deployment's operator registers one with `pnpm afs github-app <profile>` (docs/self-hosting.md, section GitHub evidence for comply) and deploys comply again.",
  );
}

function connectSteps(ctx: Ctx, s: SourceRow, org: string, url: string | null): string[] {
  return [
    `Give this link to an owner of the ${org} GitHub organization${url ? `: ${url}` : ""}. They sign in with GitHub, install the app on ${org} (read-only: settings, branch protection, Dependabot) and are sent back. It works for ${CONNECT_DAYS} days.`,
    `Then GET ${ctx.baseUrl}/v1/sources/${s.id} until status is connected (or GET /v1/readiness): the first collection runs right after.`,
  ];
}

export const connectSourceInput = {
  kind: z.enum(SOURCE_KINDS).describe("Where the evidence comes from: github (an organization and its in-scope repositories)."),
};

/**
 * POST /v1/sources: connect a source. One per kind per project: asking again returns it
 * (existing: true) with the same connect link while it works, or a new one once it was used or
 * expired. GitHub needs the scope to name the organization first.
 */
export async function connectSource(ctx: Ctx, raw: unknown) {
  parse(z.object(connectSourceInput).strict(), raw ?? {});
  const app = githubApp(ctx.env) ?? notConfigured();
  const w = await requireWorkspace(ctx);
  const org = readScope(w.scope).github?.org;
  if (!org)
    throw conflict(
      "The scope names no GitHub organization yet.",
      `PUT ${ctx.baseUrl}/v1/scope {"github":{"org":"<org>","repos":["<org>/<repo>"]}} first (from git remote -v), then connect it.`,
    );
  const now = Date.now();
  let s = await githubSource(ctx.env, ctx.accountId);
  const matches = (x: SourceRow) => x.status === "connected" && x.external_account?.toLowerCase() === org.toLowerCase();
  if (s && matches(s))
    return {
      source: await sourceView(ctx, s),
      existing: true,
      next_steps: [`Collect now: POST ${ctx.baseUrl}/v1/sources/${s.id}/verify, then GET /v1/readiness. Collection also runs once a day.`],
    };
  const existing = !!s;
  if (!s) {
    const id = newId("src");
    await ctx.env.DB.prepare(
      "INSERT OR IGNORE INTO sources (id, account_id, kind, status, config, created_at, updated_at) VALUES (?, ?, 'github', 'pending', '{}', ?, ?)",
    )
      .bind(id, ctx.accountId, now, now)
      .run();
    s = (await githubSource(ctx.env, ctx.accountId))!;
    if (s.id === id) await record(ctx, { kind: "source.created", ref: s.id, body: { source: s.id, kind: "github", org } });
  }
  // A link that still works is returned as is; otherwise a new one.
  if (!s.connect_nonce || (s.connect_expires_at ?? 0) <= now) {
    const nonce = randomString(24);
    const expires = now + CONNECT_DAYS * DAY;
    await ctx.env.DB.prepare("UPDATE sources SET connect_nonce = ?, connect_expires_at = ?, updated_at = ? WHERE id = ?")
      .bind(nonce, expires, now, s.id)
      .run();
    await record(ctx, { kind: "source.link_issued", ref: s.id, body: { source: s.id, org, expires_at: expires } });
    s = { ...s, connect_nonce: nonce, connect_expires_at: expires };
  }
  const url = await connectUrl(ctx.baseUrl, app, s);
  return {
    source: await sourceView(ctx, s),
    existing,
    connect_url: url,
    connect_expires_at: s.connect_expires_at,
    ...(s.status === "connected"
      ? { note: `It's connected to ${s.external_account}, but the scope names ${org}: the link connects ${org} instead.` }
      : {}),
    next_steps: connectSteps(ctx, s, org, url),
  };
}

/** GET /v1/sources */
export async function listSources(ctx: Ctx) {
  const rows = await ctx.env.DB.prepare("SELECT * FROM sources WHERE account_id = ? ORDER BY created_at")
    .bind(ctx.accountId)
    .all<SourceRow>();
  return {
    sources: await Promise.all(rows.results.map((s) => sourceView(ctx, s))),
    github_app: githubApp(ctx.env) ? "configured" : "not_configured",
  };
}

/** GET /v1/sources/:id */
export async function getSource(ctx: Ctx, id: string) {
  return { source: await sourceView(ctx, await loadSource(ctx, id)) };
}

export const verifySourceInput = { source_id: z.string().describe("The source id (src_...), from connect_source or list_sources.") };

/** The checks a source can't be verified in, as errors that say what to do. */
export function assertCollectable(ctx: Ctx, s: SourceRow, now = Date.now()) {
  if (s.status === "pending")
    throw conflict(
      "This source isn't connected yet.",
      `POST ${ctx.baseUrl}/v1/sources {"kind":"${s.kind}"} returns the connect link; an owner of the organization opens it.`,
    );
  if (s.status === "broken")
    throw conflict(
      `GitHub is disconnected: ${s.last_error ?? "the app lost access"}`,
      `POST ${ctx.baseUrl}/v1/sources {"kind":"${s.kind}"} returns a new connect link for an owner of the organization.`,
    );
  // A failed attempt counts too, so retries don't hammer GitHub.
  const last = Math.max(s.last_collected_at ?? 0, s.last_error ? s.updated_at : 0);
  if (last && now - last < VERIFY_MIN_INTERVAL_MS)
    throw new ApiError(
      429,
      "too_soon",
      "This source was collected less than a minute ago.",
      `Wait a minute, or read what it found: GET ${ctx.baseUrl}/v1/readiness.`,
    );
}
