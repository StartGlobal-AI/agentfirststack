import type { ToolRegistrar } from "@afs/shared/mcp";
import { z } from "zod";
import type { Ctx } from "./service/context";
import { getControl, listControls, listControlsInput } from "./service/controls";
import { verifyLedger } from "./service/ledger";
import { getReadiness, readinessQuery } from "./service/readiness";
import { scopeInput } from "./service/scope";
import { createWorkspace, createWorkspaceInput, getScope, getWorkspace, setScope } from "./service/workspace";

export const MCP_INSTRUCTIONS = `SOC 2 readiness that the agent runs: a compliance workspace per project, its scope, a readiness check over a versioned control catalog, and an append-only, hash-chained ledger of every write.
Start: create_workspace {framework:"soc2", report:"type1"} (idempotent) -> answer its scoping_questions: the agent's from the repo (git remotes, infrastructure code, dependencies, DNS), the person's in one message -> set_scope (sections you send replace those sections; the rest stay; null clears one).
Then: get_readiness -> each check is ok, missing, failing, warning, waiting_on_owner, waiting_on_person, not_applicable or unavailable, with who acts next (agent, or person:<role>) and the exact fix. Fix what's marked agent; relay what's marked person:<role> to that person. Run it again after every fix and after any change to infrastructure, CI, repositories or access.
Never do a person's step for them (approving or accepting a policy, training, an access review): those need the person.
Evidence: every write is an entry in the project's ledger (who did it, when, and the hash chain); verify_ledger recomputes the chain. Nothing in Comply is ever deleted.
Catalog: list_controls and get_control (the controls, their criteria, what passes and how evidence is collected).`;

export function registerTools(t: ToolRegistrar, ctx: Ctx): void {
  t.write(
    "create_workspace",
    {
      title: "Create the compliance workspace",
      description:
        "Starts SOC 2 for this project: one workspace per project. Idempotent: calling it again returns the workspace (existing: true), and switches the report type if you pass a different one. Returns the scoping questions still open, each with who answers it (agent or person) and where to look, and next_steps. Same as POST /v1/workspace.",
      input: createWorkspaceInput,
    },
    (a) => createWorkspace(ctx, a),
  );
  t.read(
    "get_workspace",
    {
      title: "Get the compliance workspace",
      description:
        "The workspace (framework, report type, scope version), the scope and the scoping questions still open. Same as GET /v1/workspace.",
    },
    () => getWorkspace(ctx),
  );
  t.read(
    "get_scope",
    {
      title: "Get the scope",
      description:
        "The systems the report covers (company, GitHub, AWS, data stores, Google Workspace, contractors), its version and the open questions. Same as GET /v1/scope.",
    },
    () => getScope(ctx),
  );
  t.write(
    "set_scope",
    {
      title: "Set the scope",
      description:
        "Sets sections of the scope: each section you send replaces that section, null clears it, sections you leave out stay. Sending what's already there changes nothing (changed: []). Every change is a new version and a ledger entry. github: {org, repos:[\"org/name\"]}; aws: {accounts:[{id, environment}], regions}; data_stores: [{name, kind, location, customer_data}]; google_workspace: {domains}; company: {legal_name, domains, product}; contractors_in_scope. No people's names or addresses here. Same as PUT /v1/scope.",
      input: scopeInput,
      destructive: true,
    },
    (a) => setScope(ctx, a),
  );
  t.read(
    "get_readiness",
    {
      title: "Check SOC 2 readiness",
      description:
        "Every control the report needs, with status (ok, missing, failing, warning, waiting_on_owner, waiting_on_person, not_applicable, unavailable), who acts next (agent or person:<role>), what was found, the receipts it rests on and the exact fix; plus counts, a summary, next_steps in order, not_checked (what the catalog doesn't cover yet), report_markdown for the person and agents_md, a block for the repo's AGENTS.md. Reads only what Comply already has and fetches nothing. Same as GET /v1/readiness.",
      input: readinessQuery,
    },
    (a) => getReadiness(ctx, a),
  );
  t.read(
    "list_controls",
    {
      title: "List the controls",
      description:
        "The control catalog: each control's id, criteria, what passes, who fixes it, where the evidence comes from and the read-only calls that collect it. Same as GET /v1/controls.",
      input: listControlsInput,
    },
    async (a) => listControls(ctx, a),
  );
  t.read(
    "get_control",
    {
      title: "Get a control",
      description: "One control of the catalog by id, e.g. change.branch_protection. Same as GET /v1/controls/:id.",
      input: { id: z.string().describe("The control id, from list_controls or a readiness check.") },
    },
    async (a) => getControl(ctx, a.id),
  );
  t.read(
    "verify_ledger",
    {
      title: "Verify the evidence ledger",
      description:
        "Recomputes the project's ledger hash chain from its genesis and says whether every entry verifies (ok, verified_entries, head, first_break), with the algorithm, so anyone can check it the same way. Same as GET /v1/ledger/verify (GET /v1/ledger/head for the head alone).",
    },
    () => verifyLedger(ctx),
  );
}
