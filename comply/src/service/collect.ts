import { INTERNAL_KEY_ID, newId } from "@afs/shared";
import { CATALOG_VERSION, controlById } from "../catalog";
import type { Bindings } from "../env";
import { forgetInstallationToken, type GhAnswer, gh, type GitHubApp, githubApp, installationToken } from "../github/api";
import {
  type BranchRule,
  type Classic,
  type Judgment,
  judge2fa,
  judgeBranchProtection,
  judgeVulnScanning,
  type RepoBranch,
  type RepoScanning,
  type Tri,
} from "../github/evaluate";
import { actorOf, type Ctx, record } from "./context";
import { readScope } from "./scope";
import { COLLECT_EVERY_MS, type SourceRow, sourceView } from "./sources";
import { loadWorkspace } from "./workspace";

/**
 * The hosted GitHub collector. It reads the organization and the in-scope repositories with a
 * one-hour installation token (read-only calls only) and writes one receipt per control into the
 * ledger, signed as the collector. A receipt keeps each answer trimmed to the fields it was judged
 * on ("kept" says which; member lists are reduced to a count): the full answer is one `rerun`
 * command away, and nothing personal is stored for good.
 */

export const COLLECTOR = "comply/github";
export const COLLECTOR_VERSION = "0.1.0";
const ACTOR = `${COLLECTOR}@${COLLECTOR_VERSION}`;
/** Controls this collector writes receipts for. */
export const GITHUB_COLLECTED = ["access.github_2fa_required", "change.branch_protection", "ops.vuln_scanning"] as const;

interface Call {
  method: "GET";
  path: string;
  status: number;
  answer: unknown;
  /** What of the answer is kept. */
  kept: string;
}

/** Run tasks with at most `n` at a time (a Worker has 6 connections open at once). */
async function pool<T>(tasks: (() => Promise<T>)[], n = 6): Promise<T[]> {
  const out: T[] = new Array(tasks.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, tasks.length) }, async () => {
      while (next < tasks.length) {
        const i = next++;
        out[i] = await tasks[i]!();
      }
    }),
  );
  return out;
}

const pick = (o: unknown, keys: string[]) =>
  o && typeof o === "object" ? Object.fromEntries(keys.map((k) => [k, (o as Record<string, unknown>)[k] ?? null])) : null;

function trimRules(a: GhAnswer): BranchRule[] | null {
  if (a.status !== 200 || !Array.isArray(a.json)) return null;
  return a.json.map((r: { type?: string; parameters?: Record<string, unknown> }) => {
    const p = r.parameters ?? {};
    return {
      type: String(r.type ?? ""),
      ...(typeof p.required_approving_review_count === "number"
        ? { required_approving_review_count: p.required_approving_review_count }
        : {}),
      ...(Array.isArray(p.required_status_checks) ? { required_status_checks: p.required_status_checks.length } : {}),
    };
  });
}

function trimClassic(a: GhAnswer): Classic {
  if (a.status === 404) return "none";
  if (a.status !== 200 || !a.json || typeof a.json !== "object") return null;
  const p = a.json as {
    required_pull_request_reviews?: { required_approving_review_count?: number };
    required_status_checks?: { contexts?: unknown[]; checks?: unknown[] };
    allow_force_pushes?: { enabled?: boolean };
    allow_deletions?: { enabled?: boolean };
  };
  const checks = p.required_status_checks
    ? Math.max(p.required_status_checks.contexts?.length ?? 0, p.required_status_checks.checks?.length ?? 0)
    : null;
  return {
    required_approving_review_count: p.required_pull_request_reviews?.required_approving_review_count ?? null,
    required_status_checks: checks,
    allow_force_pushes: p.allow_force_pushes?.enabled === true,
    allow_deletions: p.allow_deletions?.enabled === true,
  };
}

const flag = (a: GhAnswer, on: number, off: number): Tri => (a.status === on ? true : a.status === off ? false : null);

interface Collected {
  check: string;
  judgment: Judgment;
  calls: Call[];
  rerun: string[];
  covers: { org: string; repos?: string[] };
}

/** GitHub refused the installation token (401): it was revoked, or the app was uninstalled. */
class TokenRejected extends Error {}

async function observe(token: string, org: string, repos: string[]): Promise<Collected[]> {
  const enc = encodeURIComponent;
  const repoPath = (r: string) => r.split("/").map(enc).join("/");
  const get = (path: string) => gh(path, token);

  // The organization: two-factor requirement, and how many members are without it.
  const [orgA, membersA] = await Promise.all([get(`/orgs/${enc(org)}`), get(`/orgs/${enc(org)}/members?filter=2fa_disabled&per_page=100`)]);
  if (orgA.status === 401) throw new TokenRejected("GitHub refused the installation token.");
  const tfa =
    orgA.status === 200
      ? ((orgA.json as { two_factor_requirement_enabled?: boolean | null }).two_factor_requirement_enabled ?? null)
      : null;
  const without = membersA.status === 200 && Array.isArray(membersA.json) ? membersA.json.length : null;
  const twoFactor: Collected = {
    check: "access.github_2fa_required",
    judgment: judge2fa({ org, twoFactorRequired: typeof tfa === "boolean" ? tfa : null, membersWithout2fa: without }),
    calls: [
      {
        method: "GET",
        path: `/orgs/${org}`,
        status: orgA.status,
        answer: pick(orgA.json, ["login", "id", "two_factor_requirement_enabled"]),
        kept: "login, id, two_factor_requirement_enabled",
      },
      {
        method: "GET",
        path: `/orgs/${org}/members?filter=2fa_disabled&per_page=100`,
        status: membersA.status,
        answer: without === null ? null : { count: without, capped: without === 100 },
        kept: "the number of members listed (their logins are left out)",
      },
    ],
    rerun: [`gh api orgs/${org} --jq .two_factor_requirement_enabled`, `gh api 'orgs/${org}/members?filter=2fa_disabled' --jq length`],
    covers: { org },
  };

  // Each repository: its default branch, the rules on it, classic protection when the rules don't
  // cover everything, and the Dependabot settings.
  const perRepo = await pool(
    repos.map((repo) => async () => {
      const calls: { branch: Call[]; scan: Call[] } = { branch: [], scan: [] };
      const info = await get(`/repos/${repoPath(repo)}`);
      const meta = info.status === 200 ? (info.json as { default_branch?: string; archived?: boolean }) : null;
      calls.branch.push({
        method: "GET",
        path: `/repos/${repo}`,
        status: info.status,
        answer: pick(info.json, ["full_name", "default_branch", "archived", "visibility"]),
        kept: "full_name, default_branch, archived, visibility",
      });
      if (!meta?.default_branch) {
        return {
          branch: { repo, default_branch: null, rules: null, classic: null } satisfies RepoBranch,
          scan: { repo, visible: false, alerts: null, securityUpdates: null } satisfies RepoScanning,
          calls,
        };
      }
      const b = meta.default_branch;
      const [rulesA, alertsA, fixesA] = await Promise.all([
        get(`/repos/${repoPath(repo)}/rules/branches/${enc(b)}`),
        get(`/repos/${repoPath(repo)}/vulnerability-alerts`),
        get(`/repos/${repoPath(repo)}/automated-security-fixes`),
      ]);
      const rules = trimRules(rulesA);
      calls.branch.push({
        method: "GET",
        path: `/repos/${repo}/rules/branches/${b}`,
        status: rulesA.status,
        answer: rules,
        kept: "each rule's type, review count and number of required checks",
      });
      const ruleTypes = new Set((rules ?? []).map((r) => r.type));
      let classic: Classic = null;
      // Rulesets alone cover everything: classic protection doesn't matter.
      const coveredByRules =
        (rules ?? []).some((r) => r.type === "pull_request" && (r.required_approving_review_count ?? 0) >= 1) &&
        (rules ?? []).some((r) => r.type === "required_status_checks" && (r.required_status_checks ?? 0) >= 1) &&
        ruleTypes.has("non_fast_forward") &&
        ruleTypes.has("deletion");
      if (!coveredByRules) {
        const classicA = await get(`/repos/${repoPath(repo)}/branches/${enc(b)}/protection`);
        classic = trimClassic(classicA);
        calls.branch.push({
          method: "GET",
          path: `/repos/${repo}/branches/${b}/protection`,
          status: classicA.status,
          answer: classic === "none" ? null : classic,
          kept: "review count, number of required checks, force pushes and deletion allowed",
        });
      }
      const fixes = fixesA.status === 200 ? (fixesA.json as { enabled?: boolean; paused?: boolean }) : null;
      calls.scan.push(
        {
          method: "GET",
          path: `/repos/${repo}/vulnerability-alerts`,
          status: alertsA.status,
          answer: null,
          kept: "the status (204 on, 404 off)",
        },
        {
          method: "GET",
          path: `/repos/${repo}/automated-security-fixes`,
          status: fixesA.status,
          answer: pick(fixes, ["enabled", "paused"]),
          kept: "enabled, paused",
        },
      );
      return {
        branch: { repo, default_branch: b, archived: meta.archived === true, rules, classic } satisfies RepoBranch,
        scan: {
          repo,
          visible: true,
          archived: meta.archived === true,
          alerts: flag(alertsA, 204, 404),
          securityUpdates: fixes ? fixes.enabled === true && fixes.paused !== true : flag(fixesA, 200, 404),
        } satisfies RepoScanning,
        calls,
      };
    }),
  );

  const branches: Collected = {
    check: "change.branch_protection",
    judgment: judgeBranchProtection(
      org,
      perRepo.map((r) => r.branch),
    ),
    calls: perRepo.flatMap((r) => r.calls.branch),
    rerun: perRepo.flatMap((r) =>
      r.branch.default_branch
        ? [
            `gh api repos/${r.branch.repo}/rules/branches/${r.branch.default_branch}`,
            `gh api repos/${r.branch.repo}/branches/${r.branch.default_branch}/protection`,
          ]
        : [`gh api repos/${r.branch.repo} --jq .default_branch`],
    ),
    covers: { org, repos },
  };
  const scanning: Collected = {
    check: "ops.vuln_scanning",
    judgment: judgeVulnScanning(
      org,
      perRepo.map((r) => r.scan),
    ),
    calls: perRepo.flatMap((r) => r.calls.scan),
    rerun: perRepo.flatMap((r) => [
      `gh api repos/${r.scan.repo}/vulnerability-alerts -i`,
      `gh api repos/${r.scan.repo}/automated-security-fixes`,
    ]),
    covers: { org, repos },
  };
  return [twoFactor, branches, scanning];
}

export interface CollectResult {
  source_id: string;
  collected: boolean;
  collected_at: number;
  /** Why nothing was collected (not connected, no scope, uninstalled, GitHub down). */
  reason?: string;
  receipts: { check: string; id: string; pass: Tri; finding: string; seq: number }[];
}

async function markBroken(ctx: Ctx, s: SourceRow, why: string, now: number) {
  await ctx.env.DB.prepare("UPDATE sources SET status = 'broken', last_error = ?, updated_at = ? WHERE id = ?").bind(why, now, s.id).run();
  await record(ctx, { kind: "source.broken", ref: s.id, body: { source: s.id, org: s.external_account, reason: why } }, ACTOR);
}

/** Collect a connected GitHub source now. Never throws for GitHub's or the scope's state: `reason` says why nothing was collected. */
export async function collectGitHub(ctx: Ctx, s: SourceRow, requestedBy: string, now = Date.now()): Promise<CollectResult> {
  const base: CollectResult = { source_id: s.id, collected: false, collected_at: now, receipts: [] };
  const app = githubApp(ctx.env);
  if (!app) return { ...base, reason: "This deployment has no GitHub App." };
  if (s.status !== "connected" || !s.external_id || !s.external_account) return { ...base, reason: "The source isn't connected." };
  const w = await loadWorkspace(ctx);
  const scope = readScope(w?.scope);
  const org = s.external_account;
  if (!w || !scope.github) return { ...base, reason: "The scope names no GitHub organization." };
  if (scope.github.org.toLowerCase() !== org.toLowerCase())
    return {
      ...base,
      reason: `The source is connected to ${org}, but the scope names ${scope.github.org}: connect it again (POST /v1/sources).`,
    };

  const fail = async (why: string) => {
    await ctx.env.DB.prepare("UPDATE sources SET last_error = ?, updated_at = ? WHERE id = ?").bind(why, now, s.id).run();
    return { ...base, reason: why };
  };
  let observed: Collected[] | null = null;
  // A cached token GitHub refuses (401) is dropped and a new one asked for, once: that is how an
  // uninstalled app shows (the new token is refused as gone).
  for (let attempt = 0; attempt < 2 && !observed; attempt++) {
    const token = await installationToken(app as GitHubApp, s.external_id, now);
    if ("gone" in token) {
      const why = `The GitHub App was uninstalled from ${org}, or lost access to it.`;
      await markBroken(ctx, s, why, now);
      return { ...base, reason: why };
    }
    if ("error" in token) return fail(token.error);
    try {
      observed = await observe(token.token, org, scope.github.repos);
    } catch (e) {
      forgetInstallationToken(s.external_id);
      if (!(e instanceof TokenRejected) || attempt === 1) return fail(`Collection failed: ${(e as Error).message}`);
    }
  }
  if (!observed) return fail("Collection failed.");

  const receipts: CollectResult["receipts"] = [];
  for (const o of observed) {
    const control = controlById(o.check)!;
    const id = newId("rcpt");
    const entry = await record(
      ctx,
      {
        kind: "receipt",
        ref: o.check,
        body: {
          id,
          check: o.check,
          catalog_version: CATALOG_VERSION,
          criteria: control.criteria,
          observed_at: now,
          source: { kind: "github", id: s.id, org, installation_id: Number(s.external_id) },
          scope_version: w.scope_version,
          covers: o.covers,
          calls: o.calls,
          rerun: o.rerun,
          result: o.judgment,
          collected_by: { collector: COLLECTOR, version: COLLECTOR_VERSION },
          credential: `github_app:${app.appId}/installation:${s.external_id}`,
          requested_by: requestedBy,
        },
      },
      ACTOR,
    );
    receipts.push({ check: o.check, id, pass: o.judgment.pass, finding: o.judgment.finding, seq: entry.seq });
  }
  await ctx.env.DB.prepare("UPDATE sources SET last_collected_at = ?, next_collect_at = ?, last_error = NULL, updated_at = ? WHERE id = ?")
    .bind(now, now + COLLECT_EVERY_MS, now, s.id)
    .run();
  return { ...base, collected: true, receipts };
}

/** A service context for a project, for work no request started (the cron, the connect callback). */
export const systemCtx = (env: Bindings, accountId: string, baseUrl = env.PUBLIC_BASE_URL ?? ""): Ctx => ({
  env,
  accountId,
  auth: { accountId, keyId: INTERNAL_KEY_ID, scopes: ["*"] },
  baseUrl: baseUrl.replace(/\/+$/, ""),
});

/**
 * The cron: collect the connected sources that are due, oldest first, a few per run. A source is
 * claimed (its next time moved on) before it is collected, so overlapping runs don't both take it.
 */
export async function collectDue(env: Bindings, now = Date.now(), limit = 8) {
  if (!githubApp(env)) return { collected: 0, failed: 0 };
  const due = await env.DB.prepare(
    "SELECT * FROM sources WHERE status = 'connected' AND kind = 'github' AND (next_collect_at IS NULL OR next_collect_at <= ?) ORDER BY next_collect_at LIMIT ?",
  )
    .bind(now, limit)
    .all<SourceRow>();
  let collected = 0;
  let failed = 0;
  for (const s of due.results) {
    const claim = await env.DB.prepare(
      "UPDATE sources SET next_collect_at = ? WHERE id = ? AND (next_collect_at IS NULL OR next_collect_at <= ?)",
    )
      .bind(now + COLLECT_EVERY_MS, s.id, now)
      .run();
    if (!claim.meta.changes) continue;
    try {
      const r = await collectGitHub(systemCtx(env, s.account_id), s, "schedule", now);
      if (r.collected) collected++;
      else failed++;
    } catch (e) {
      failed++;
      console.error(JSON.stringify({ event: "comply.collect_failed", source: s.id, error: String(e) }));
    }
  }
  return { collected, failed };
}

/** POST /v1/sources/:id/verify, after assertCollectable: collect now and say what was found. */
export async function verifyNow(ctx: Ctx, s: SourceRow) {
  const r = await collectGitHub(ctx, s, actorOf(ctx.auth));
  const fresh = (await ctx.env.DB.prepare("SELECT * FROM sources WHERE id = ?").bind(s.id).first<SourceRow>()) ?? s;
  return {
    source: await sourceView(ctx, fresh),
    ...r,
    next_steps: r.collected
      ? [`GET ${ctx.baseUrl}/v1/readiness: each control's status, who acts next and the fix. GET /v1/evidence/<id> shows a receipt.`]
      : [r.reason ?? "Nothing was collected."],
  };
}
