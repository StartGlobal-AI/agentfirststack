import { conflict, ensureLocalAccount, newId, notFound, parse } from "@afs/shared";
import { z } from "zod";
import { FRAMEWORKS, REPORTS, type Report } from "../catalog";
import { type Ctx, record } from "./context";
import { mergeScope, openQuestions, type Question, readScope, type Scope, scopeInputSchema } from "./scope";

export interface WorkspaceRow {
  account_id: string;
  id: string;
  framework: string;
  report: Report;
  scope: string;
  scope_version: number;
  window_start: number | null;
  window_end: number | null;
  created_at: number;
  updated_at: number;
}

export const createWorkspaceInput = {
  framework: z.enum(FRAMEWORKS).default("soc2").describe("The framework. soc2 (SOC 2 Security, CC1-CC9) for now."),
  report: z
    .enum(REPORTS)
    .default("type1")
    .describe("type1 (controls as designed, at a date) first; type2 (over an observation window) later."),
};
const createWorkspaceSchema = z.object(createWorkspaceInput).strict();

export const workspaceView = (w: WorkspaceRow) => ({
  id: w.id,
  framework: w.framework,
  report: w.report,
  scope_version: w.scope_version,
  window: w.window_start ? { start: w.window_start, end: w.window_end } : null,
  created_at: w.created_at,
  updated_at: w.updated_at,
});

export const loadWorkspace = (ctx: Ctx) =>
  ctx.env.DB.prepare("SELECT * FROM workspaces WHERE account_id = ?").bind(ctx.accountId).first<WorkspaceRow>();

export async function requireWorkspace(ctx: Ctx): Promise<WorkspaceRow> {
  const w = await loadWorkspace(ctx);
  if (!w)
    throw notFound(
      "Compliance workspace",
      `Create it first: POST ${ctx.baseUrl}/v1/workspace {"framework":"soc2","report":"type1"} (MCP comply_create_workspace).`,
    );
  return w;
}

function scopeNextSteps(ctx: Ctx, open: Question[]): string[] {
  const steps: string[] = [];
  const agent = open.filter((q) => q.answered_by === "agent");
  const person = open.filter((q) => q.answered_by === "person");
  if (agent.length)
    steps.push(
      `Answer from the repo and send it: PUT ${ctx.baseUrl}/v1/scope with ${agent.map((q) => q.field).join(", ")} (MCP comply_set_scope). Each question's "how" says where to look.`,
    );
  if (person.length)
    steps.push(`Ask your person once, in one message: ${person.map((q) => q.question).join(" ")} Then PUT /v1/scope with the answers.`);
  steps.push(
    `GET ${ctx.baseUrl}/v1/readiness (MCP comply_get_readiness): every control, whether it passes, who fixes it and the exact fix.`,
  );
  return steps;
}

function workspaceAnswer<X extends object>(ctx: Ctx, w: WorkspaceRow, extra: X) {
  const scope = readScope(w.scope);
  const open = openQuestions(scope);
  return {
    workspace: workspaceView(w),
    ...extra,
    scope,
    scoping_questions: open,
    next_steps: scopeNextSteps(ctx, open),
  };
}

/** POST /v1/workspace. Idempotent: one workspace per project; asking again returns it (and switches the report type if it differs). */
export async function createWorkspace(ctx: Ctx, raw: unknown) {
  const input = parse(createWorkspaceSchema, raw ?? {});
  await ensureLocalAccount(ctx.env, ctx.accountId);
  const existing = await loadWorkspace(ctx);
  if (existing) {
    if (existing.report === input.report) return workspaceAnswer(ctx, existing, { existing: true });
    await record(ctx, {
      kind: "workspace.updated",
      ref: existing.id,
      body: { workspace: existing.id, report: input.report, previous_report: existing.report },
    });
    const now = Date.now();
    await ctx.env.DB.prepare("UPDATE workspaces SET report = ?, updated_at = ? WHERE account_id = ?")
      .bind(input.report, now, ctx.accountId)
      .run();
    return workspaceAnswer(ctx, { ...existing, report: input.report, updated_at: now }, { existing: true, changed: ["report"] });
  }
  const now = Date.now();
  const id = newId("cws");
  const ins = await ctx.env.DB.prepare(
    "INSERT OR IGNORE INTO workspaces (account_id, id, framework, report, scope, scope_version, created_at, updated_at) VALUES (?, ?, ?, ?, '{}', 0, ?, ?)",
  )
    .bind(ctx.accountId, id, input.framework, input.report, now, now)
    .run();
  if (!ins.meta.changes) return createWorkspace(ctx, raw); // another request created it first
  try {
    await record(ctx, { kind: "workspace.created", ref: id, body: { workspace: id, framework: input.framework, report: input.report } });
  } catch (e) {
    // Not in the ledger, so it didn't happen: take the row back and let the caller retry.
    await ctx.env.DB.prepare("DELETE FROM workspaces WHERE account_id = ? AND id = ? AND scope_version = 0").bind(ctx.accountId, id).run();
    throw e;
  }
  const w = await requireWorkspace(ctx);
  return workspaceAnswer(ctx, w, { existing: false });
}

/** GET /v1/workspace */
export async function getWorkspace(ctx: Ctx) {
  return workspaceAnswer(ctx, await requireWorkspace(ctx), {});
}

/** GET /v1/scope */
export async function getScope(ctx: Ctx) {
  const w = await requireWorkspace(ctx);
  const scope = readScope(w.scope);
  const open = openQuestions(scope);
  return { workspace_id: w.id, version: w.scope_version, scope, open_questions: open, next_steps: scopeNextSteps(ctx, open) };
}

/**
 * PUT /v1/scope: sections sent replace the stored ones, null clears one, the rest stay. Each
 * change is a new scope version and a ledger entry; sending what's already there changes nothing.
 */
export async function setScope(ctx: Ctx, raw: unknown) {
  const input = parse(scopeInputSchema, raw ?? {});
  for (let attempt = 0; attempt < 3; attempt++) {
    const w = await requireWorkspace(ctx);
    const current = readScope(w.scope);
    const { scope, changed } = mergeScope(current, input);
    if (!changed.length) {
      const open = openQuestions(current);
      return {
        workspace_id: w.id,
        version: w.scope_version,
        scope: current,
        changed: [],
        ledger: null,
        open_questions: open,
        next_steps: scopeNextSteps(ctx, open),
      };
    }
    const version = w.scope_version + 1;
    const now = Date.now();
    const upd = await ctx.env.DB.prepare(
      "UPDATE workspaces SET scope = ?, scope_version = ?, updated_at = ? WHERE account_id = ? AND scope_version = ?",
    )
      .bind(JSON.stringify(scope), version, now, ctx.accountId, w.scope_version)
      .run();
    if (!upd.meta.changes) continue; // changed meanwhile: merge into the newer version
    let entry: Awaited<ReturnType<typeof record>>;
    try {
      entry = await record(ctx, { kind: "scope.set", ref: w.id, body: { workspace: w.id, version, changed, scope } });
    } catch (e) {
      // Not in the ledger, so it didn't happen: put the previous version back.
      await ctx.env.DB.prepare(
        "UPDATE workspaces SET scope = ?, scope_version = ?, updated_at = ? WHERE account_id = ? AND scope_version = ?",
      )
        .bind(w.scope, w.scope_version, w.updated_at, ctx.accountId, version)
        .run();
      throw e;
    }
    const open = openQuestions(scope);
    return {
      workspace_id: w.id,
      version,
      scope,
      changed,
      ledger: { seq: entry.seq, entry_hash: entry.entry_hash },
      open_questions: open,
      next_steps: scopeNextSteps(ctx, open),
    };
  }
  throw conflict("The scope kept changing while this request ran.", "GET /v1/scope, then send your change again.");
}

export type { Scope };
