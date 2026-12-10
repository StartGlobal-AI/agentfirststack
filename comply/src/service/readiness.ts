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
import { type Ctx, ledgerFailure, ledgerStub } from "./context";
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
  result: z.object({ pass: z.boolean(), finding: z.string().optional() }),
});
export type Receipt = z.infer<typeof receiptBody>;

export const asReceipt = (body: unknown): Receipt | null => {
  const r = receiptBody.safeParse(body);
  return r.success ? r.data : null;
};

const DAY = 86_400_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The fix with the scope's values filled in ({org}); per-repository placeholders stay. */
const fill = (fix: string, scope: Scope) => (scope.github?.org ? fix.replaceAll("{org}", scope.github.org) : fix);

function checkOne(c: Control, scope: Scope, receipt: Receipt | null, now: number, base: string): ReadinessCheck {
  const head = { id: c.id, area: c.area, criteria: c.criteria, title: c.title, blocks: c.blocks };
  if (c.source === "github" && !scope.github)
    return {
      ...head,
      status: "missing",
      owner: "agent",
      detail: "The scope names no GitHub organization, so there's nothing to check yet.",
      fix: `PUT ${base}/v1/scope {"github":{"org":"<org>","repos":["<org>/<repo>"]}} (MCP comply_set_scope): the organization and repositories with production code, from git remote -v.`,
    };
  if (!receipt)
    return {
      ...head,
      status: "unavailable",
      owner: c.owner,
      detail: "No evidence yet: this deployment has no GitHub connector to collect it, so this control can't be checked.",
    };
  const ev = { receipts: [receipt.id], observed_at: receipt.observed_at };
  if (!receipt.result.pass)
    return {
      ...head,
      status: "failing",
      owner: c.owner,
      detail: receipt.result.finding ?? `The check on ${date(receipt.observed_at)} failed.`,
      fix: fill(c.fix, scope),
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
      fix: "Collect this control's evidence again.",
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
const personNow = (c: ReadinessCheck) => c.owner !== "agent" && (c.status === "failing" || c.status === "waiting_on_person");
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
  now: number;
  base: string;
}

/** The pure part: controls + scope + receipts -> the answer. */
export function evaluate(input: ReadinessInput) {
  const checks = controlsFor(input.report).map((c) => checkOne(c, input.scope, input.receipts[c.id] ?? null, input.now, input.base));
  const counts = Object.fromEntries(STATUSES.map((s) => [s, checks.filter((c) => c.status === s).length])) as Record<Status, number>;
  const pass = checks.filter(passes).length;
  const agent = checks.filter(agentNow);
  const people = checks.filter(personNow);
  const unavailable = counts.unavailable;
  const ready = CATALOG_COMPLETE && pass === checks.length;

  const parts = [`${pass} of ${checks.length} checks pass.`];
  const todo = [agent.length ? `the agent can fix ${agent.length} now` : "", people.length ? `${people.length} wait on people` : ""].filter(
    Boolean,
  );
  if (todo.length) parts.push(`${todo.join("; ").replace(/^./, (x) => x.toUpperCase())}.`);
  if (unavailable) parts.push(`${unavailable} can't be checked yet.`);
  if (!CATALOG_COMPLETE)
    parts.push(`Catalog ${CATALOG_VERSION} covers GitHub only, so this can't say the project is ready for a ${input.report === "type1" ? "Type I" : "Type II"} report yet.`);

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
  const r = evaluate({ report, scope, receipts, now, base: ctx.baseUrl });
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
