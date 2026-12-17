import { parse } from "@afs/shared";
import { z } from "zod";
import {
  CATALOG_COMPLETE,
  CATALOG_VERSION,
  type Control,
  controlsFor,
  NOT_CHECKED_YET,
  type Owner,
  REPORTS,
  type Report,
  STALE_AFTER_DAYS,
} from "../catalog";
import { githubApp } from "../github/api";
import { type Ctx, ledgerFailure, ledgerStub } from "./context";
import { githubSource } from "./sources";
import { readScope, type Scope } from "./scope";
import { loadWorkspace, workspaceView } from "./workspace";

/**
 * The readiness check: every control the report needs, whether it passes, who acts next and the
 * exact fix. Like the platform's setup check (site/src/setup-check.ts) it reads only what Comply
 * already has (the scope and the receipts in the ledger) and fetches nothing new.
 */

/** The setup check's statuses, plus waiting_on_person and not_applicable. */
export const STATUSES = [
  "ok",
  "missing",
  "failing",
  "warning",
  "waiting_on_owner",
  "waiting_on_person",
  "not_applicable",
  "unavailable",
] as const;
export type Status = (typeof STATUSES)[number];

export interface ReadinessCheck {
  id: string;
  area: string;
  criteria: string[];
  /** What is checked, as a statement that's true when it passes. */
  title: string;
  status: Status;
  /** Who acts next: the agent, or a person in a role. Not always the control's owner (the agent fills in the scope). */
  owner: Owner;
  /** What was found. */
  detail: string;
  /** The exact fix (only when it doesn't pass). */
  fix?: string;
  /** The receipts the status rests on. */
  receipts?: string[];
  /** When the evidence was observed (unix ms). */
  observed_at?: number;
  blocks: Report[];
}

/** A receipt as the readiness check reads it from the ledger (kind "receipt", ref = the control id). */
const receiptBody = z.object({
  id: z.string(),
  observed_at: z.number(),
  /** The organization and repositories the evidence covers. */
  covers: z.object({ org: z.string(), repos: z.array(z.string()).optional() }).optional(),
  /** pass null: the evidence can't tell (the collector couldn't see something); fix: what was found to be needed. */
  result: z.object({ pass: z.boolean().nullable(), finding: z.string().optional(), fix: z.string().optional() }),
});
export type Receipt = z.infer<typeof receiptBody>;

export const asReceipt = (body: unknown): Receipt | null => {
  const r = receiptBody.safeParse(body);
  return r.success ? r.data : null;
};

/** What the readiness check knows about the project's GitHub source. */
export interface GitHubState {
  /** The deployment has a GitHub App. */
  configured: boolean;
  source: { id: string; status: "pending" | "connected" | "broken"; org: string | null; last_error: string | null } | null;
}

const DAY = 86_400_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The fix with what's known filled in: {org}, and the source in /v1/sources/:id. Per-repository placeholders stay. */
function fill(fix: string, scope: Scope, sourceId: string | null) {
  let out = scope.github?.org ? fix.replaceAll("{org}", scope.github.org) : fix;
  if (sourceId) out = out.replaceAll("/v1/sources/:id/", `/v1/sources/${sourceId}/`);
  return out;
}

interface CheckInput {
  scope: Scope;
  receipt: Receipt | null;
  github: GitHubState;
  now: number;
  base: string;
}

/** Why a GitHub control has no usable receipt, and what to do about it. */
function noEvidence(c: Control, x: CheckInput, org: string): Omit<ReadinessCheck, "id" | "area" | "criteria" | "title" | "blocks"> {
  const src = x.github.source;
  const newLink = `POST ${x.base}/v1/sources {"kind":"github"} (MCP comply_connect_source) returns a connect link: give it to an owner of the ${org} GitHub organization.`;
  if (c.collector === null)
    return {
      status: "unavailable",
      owner: c.owner,
      detail: "Comply doesn't collect this yet: it's a population over the observation window, which comes with Type II monitoring.",
    };
  if (!x.github.configured)
    return {
      status: "unavailable",
      owner: c.owner,
      detail: "This deployment has no GitHub App, so GitHub evidence can't be collected here.",
    };
  if (!src) return { status: "missing", owner: "agent", detail: "GitHub isn't connected.", fix: newLink };
  if (src.status === "pending")
    return {
      status: "waiting_on_owner",
      owner: "person:github_owner",
      detail: `GitHub isn't connected yet: waiting for an owner of ${org} to open the connect link.`,
      fix: `Give the connect link (connect_url in GET ${x.base}/v1/sources/${src.id}) to an owner of the ${org} GitHub organization. A link that expired: ${newLink}`,
    };
  if (src.status === "broken")
    return {
      status: "waiting_on_owner",
      owner: "person:github_owner",
      detail: `GitHub is disconnected: ${src.last_error ?? "the app lost access"}.`,
      fix: newLink,
    };
  if (!same(src.org, org))
    return { status: "missing", owner: "agent", detail: `GitHub is connected to ${src.org}, but the scope names ${org}.`, fix: newLink };
  return {
    status: "missing",
    owner: "agent",
    detail: "GitHub is connected, but nothing was collected yet.",
    fix: `POST ${x.base}/v1/sources/${src.id}/verify (MCP comply_verify_source) collects now.`,
  };
}

function checkOne(c: Control, x: CheckInput): ReadinessCheck {
  const head = { id: c.id, area: c.area, criteria: c.criteria, title: c.title, blocks: c.blocks };
  const { scope, now, base } = x;
  if (c.source === "github" && !scope.github)
    return {
      ...head,
      status: "missing",
      owner: "agent",
      detail: "The scope names no GitHub organization, so there's nothing to check yet.",
      fix: `PUT ${base}/v1/scope {"github":{"org":"<org>","repos":["<org>/<repo>"]}} (MCP comply_set_scope): the organization and repositories with production code, from git remote -v.`,
    };
  const org = scope.github?.org ?? "";
  const src = x.github.source;
  // Evidence about another organization (the scope changed since) doesn't count.
  const receipt = x.receipt && (!x.receipt.covers || same(x.receipt.covers.org, org)) ? x.receipt : null;
  if (!receipt) return { ...head, ...noEvidence(c, x, org) };

  const ev = { receipts: [receipt.id], observed_at: receipt.observed_at };
  const sourceId = src?.id ?? null;
  const fix = receipt.result.fix ? fill(receipt.result.fix, scope, sourceId) : fill(c.fix, scope, sourceId);
  if (receipt.result.pass === false)
    return {
      ...head,
      status: "failing",
      owner: c.owner,
      detail: receipt.result.finding ?? `The check on ${date(receipt.observed_at)} failed.`,
      fix,
      ...ev,
    };
  if (receipt.result.pass === null)
    return {
      ...head,
      status: "unavailable",
      owner: c.source === "github" ? "person:github_owner" : c.owner,
      detail: receipt.result.finding ?? "The evidence can't tell.",
      fix,
      ...ev,
    };
  const collectAgain = sourceId
    ? `POST ${base}/v1/sources/${sourceId}/verify (MCP comply_verify_source) collects again.`
    : "Collect this control's evidence again.";
  const notCovered = receipt.covers?.repos
    ? (scope.github?.repos ?? []).filter((r) => !receipt.covers!.repos!.some((c2) => same(c2, r)))
    : [];
  if (notCovered.length)
    return {
      ...head,
      status: "warning",
      owner: "agent",
      detail: `Passed on ${date(receipt.observed_at)}, before ${notCovered.join(", ")} ${notCovered.length === 1 ? "was" : "were"} in scope.`,
      fix: collectAgain,
      ...ev,
    };
  const staleDays = STALE_AFTER_DAYS[c.frequency];
  const age = Math.floor((now - receipt.observed_at) / DAY);
  if (staleDays !== null && age > staleDays)
    return {
      ...head,
      status: "warning",
      owner: "agent",
      detail: `Passed on ${date(receipt.observed_at)}, ${age} days ago; evidence older than ${staleDays} days doesn't count for a ${c.frequency} control.`,
      fix: collectAgain,
      ...ev,
    };
  if (src && src.status === "broken")
    return {
      ...head,
      status: "warning",
      owner: "person:github_owner",
      detail: `Passed on ${date(receipt.observed_at)}, but GitHub is disconnected (${src.last_error ?? "the app lost access"}), so this evidence will age out.`,
      fix: `POST ${base}/v1/sources {"kind":"github"} returns a new connect link for an owner of ${org}.`,
      ...ev,
    };
  return { ...head, status: "ok", owner: c.owner, detail: receipt.result.finding ?? `Passed on ${date(receipt.observed_at)}.`, ...ev };
}

const STATUS_MARK: Record<Status, string> = {
  ok: "✅",
  missing: "❌",
  failing: "❌",
  warning: "⚠️",
  waiting_on_owner: "⏳",
  waiting_on_person: "⏳",
  not_applicable: "—",
  unavailable: "❔",
};
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
const who = (o: Owner) => (o === "agent" ? "Agent" : `Person (${o.slice("person:".length).replaceAll("_", " ")})`);

/** Needs the agent to act now. */
const agentNow = (c: ReadinessCheck) => c.owner === "agent" && (c.status === "missing" || c.status === "failing" || c.status === "warning");
/** Needs a person to act. */
const personNow = (c: ReadinessCheck) =>
  c.owner !== "agent" &&
  (c.status === "failing" ||
    c.status === "warning" ||
    c.status === "waiting_on_person" ||
    c.status === "waiting_on_owner" ||
    (c.status === "unavailable" && !!c.fix));
const passes = (c: ReadinessCheck) => c.status === "ok" || c.status === "not_applicable";

export const AGENTS_MD_BLOCK = (base: string) => `<!-- agentfirststack-comply:start -->
## Compliance (SOC 2, via AgentFirstStack Comply)

This repo is in SOC 2 scope. The key is AGENTFIRSTSTACK_API_KEY in .env.

- Don't turn off branch protection, required reviews, Dependabot, encryption, logging or backups, even "for now".
- Changed infrastructure, CI, repositories or access? Run the readiness check, \`GET ${base}/v1/readiness\`
  (MCP \`comply_get_readiness\`), and fix what you broke before you finish.
- Never do a person's step for them (approving or accepting a policy, training, an access review).
<!-- agentfirststack-comply:end -->`;

export interface ReadinessInput {
  report: Report;
  scope: Scope;
  receipts: Record<string, Receipt | null>;
  github: GitHubState;
  now: number;
  base: string;
}

/** The pure part: controls + scope + receipts -> the answer. */
export function evaluate(input: ReadinessInput) {
  const checks = controlsFor(input.report).map((c) =>
    checkOne(c, { scope: input.scope, receipt: input.receipts[c.id] ?? null, github: input.github, now: input.now, base: input.base }),
  );
  const counts = Object.fromEntries(STATUSES.map((s) => [s, checks.filter((c) => c.status === s).length])) as Record<Status, number>;
  const pass = checks.filter(passes).length;
  const agent = checks.filter(agentNow);
  const people = checks.filter(personNow);
  // Unavailable with a fix is a person's step (counted with people); without one, nobody can act yet.
  const unavailable = checks.filter((c) => c.status === "unavailable" && !c.fix).length;
  const ready = CATALOG_COMPLETE && pass === checks.length;

  const parts = [`${pass} of ${checks.length} checks pass.`];
  const todo = [agent.length ? `the agent can fix ${agent.length} now` : "", people.length ? `${people.length} wait on people` : ""].filter(
    Boolean,
  );
  if (todo.length) parts.push(`${todo.join("; ").replace(/^./, (x) => x.toUpperCase())}.`);
  if (unavailable) parts.push(`${unavailable} can't be checked yet.`);
  if (!CATALOG_COMPLETE)
    parts.push(
      `Catalog ${CATALOG_VERSION} covers GitHub only, so this can't say the project is ready for a ${input.report === "type1" ? "Type I" : "Type II"} report yet.`,
    );

  const nextSteps: string[] = [];
  const seen = new Set<string>();
  for (const c of agent) {
    if (!c.fix || seen.has(c.fix)) continue;
    seen.add(c.fix);
    nextSteps.push(c.fix);
  }
  for (const c of people) {
    if (!c.fix) continue;
    nextSteps.push(`${who(c.owner)}, for ${c.id} (only they can): ${c.fix}`);
  }
  if (nextSteps.length) nextSteps.push(`GET ${input.base}/v1/readiness again after each fix, until every check passes.`);

  const lines = [
    `**SOC 2 ${input.report === "type1" ? "Type I" : "Type II"} readiness: ${pass} of ${checks.length} checks pass**`,
    "",
    "| | Control | Who acts | What we found |",
    "|---|---|---|---|",
    ...checks.map((c) => `| ${STATUS_MARK[c.status]} | ${cell(c.title)} | ${passes(c) ? "" : who(c.owner)} | ${cell(c.detail)} |`),
    "",
    "✅ passes · ❌ missing or failing · ⚠️ worth a look · ⏳ waiting on someone · ❔ can't check yet · — not applicable",
  ];
  if (!CATALOG_COMPLETE)
    lines.push("", `Not checked yet (catalog ${CATALOG_VERSION}): ${NOT_CHECKED_YET.map((x) => x.split(":")[0]).join("; ")}.`);

  return {
    ready,
    summary: parts.join(" "),
    counts,
    checks,
    next_steps: nextSteps,
    not_checked: CATALOG_COMPLETE ? [] : NOT_CHECKED_YET,
    report_markdown: lines.join("\n"),
  };
}

export const readinessQuery = { report: z.enum(REPORTS).optional().describe("type1 or type2 (default: the workspace's report type).") };

/** GET /v1/readiness */
export async function getReadiness(ctx: Ctx, raw: unknown) {
  const q = parse(z.object(readinessQuery).strict(), raw ?? {});
  const w = await loadWorkspace(ctx);
  const catalog = { version: CATALOG_VERSION, complete: CATALOG_COMPLETE };
  if (!w)
    return {
      framework: "soc2",
      report: q.report ?? "type1",
      workspace: null,
      ready: false,
      summary: "No compliance workspace yet.",
      catalog,
      counts: Object.fromEntries(STATUSES.map((s) => [s, 0])),
      checks: [],
      next_steps: [
        `POST ${ctx.baseUrl}/v1/workspace {"framework":"soc2","report":"type1"} (MCP comply_create_workspace), then answer its scoping questions.`,
      ],
      checked_at: Date.now(),
    };
  const report = q.report ?? w.report;
  const scope = readScope(w.scope);
  const ids = controlsFor(report).map((c) => c.id);
  const latest = await ledgerStub(ctx).latest(ctx.accountId, "receipt", ids);
  if ("error" in latest) ledgerFailure(latest);
  const receipts = Object.fromEntries(ids.map((id) => [id, latest.entries[id] ? asReceipt(JSON.parse(latest.entries[id].body)) : null]));
  const now = Date.now();
  const src = await githubSource(ctx.env, ctx.accountId);
  const github: GitHubState = {
    configured: !!githubApp(ctx.env),
    source: src ? { id: src.id, status: src.status, org: src.external_account, last_error: src.last_error } : null,
  };
  const r = evaluate({ report, scope, receipts, github, now, base: ctx.baseUrl });
  return {
    framework: w.framework,
    report,
    workspace: workspaceView(w),
    catalog,
    ...r,
    checked_at: now,
    agents_md: AGENTS_MD_BLOCK(ctx.baseUrl),
  };
}
