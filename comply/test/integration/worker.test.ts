import { describe, expect, it } from "vitest";
import { call, E, hosted, ledger, mcp, readKey, signup, tool } from "./helpers";

const GITHUB = { org: "acme", repos: ["acme/api", "acme/infra"] };

describe("workspace", () => {
  it("is created once per project: 201, then 200 existing; it says what to answer next", async () => {
    const { key } = await signup();
    const first = await call("POST", "/v1/workspace", { key, body: { framework: "soc2", report: "type1" } });
    expect(first.status).toBe(201);
    expect(first.json.existing).toBe(false);
    expect(first.json.workspace).toMatchObject({ framework: "soc2", report: "type1", scope_version: 0 });
    expect(first.json.workspace.id).toMatch(/^cws_/);
    expect(first.json.scoping_questions.map((q: { field: string }) => q.field)).toContain("github");
    expect(first.json.next_steps.join(" ")).toContain("/v1/scope");

    const again = await call("POST", "/v1/workspace", { key, body: {} });
    expect(again.status).toBe(200);
    expect(again.json.existing).toBe(true);
    expect(again.json.workspace.id).toBe(first.json.workspace.id);

    // A different report type switches it, and that's recorded.
    const t2 = await call("POST", "/v1/workspace", { key, body: { report: "type2" } });
    expect(t2.json).toMatchObject({ existing: true, changed: ["report"], workspace: { report: "type2" } });
    expect((await call("GET", "/v1/workspace", { key })).json.workspace.report).toBe("type2");
    const head = (await call("GET", "/v1/ledger/head", { key })).json.head;
    expect(head.seq).toBe(2);
  });

  it("answers 404 with the call that creates it", async () => {
    const { key } = await signup();
    const r = await call("GET", "/v1/scope", { key });
    expect(r.status).toBe(404);
    expect(r.json.error.hint).toContain("POST");
    expect(r.json.error.hint).toContain("/v1/workspace");
  });

  it("refuses unknown frameworks and fields", async () => {
    const { key } = await signup();
    expect((await call("POST", "/v1/workspace", { key, body: { framework: "iso27001" } })).status).toBe(400);
    expect((await call("POST", "/v1/workspace", { key, body: { report: "type1", extra: 1 } })).status).toBe(400);
  });
});

describe("scope", () => {
  it("sets sections, keeps the others, records each change once, and skips no-op retries", async () => {
    const { key, account } = await signup();
    await call("POST", "/v1/workspace", { key, body: {} });

    const a = await call("PUT", "/v1/scope", { key, body: { github: GITHUB, company: { domains: ["acme.com"] } } });
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({ version: 1, changed: ["company", "github"] });
    expect(a.json.ledger.seq).toBe(2);

    const b = await call("PUT", "/v1/scope", { key, body: { contractors_in_scope: true } });
    expect(b.json.version).toBe(2);
    expect(b.json.scope).toMatchObject({ github: GITHUB, company: { domains: ["acme.com"] }, contractors_in_scope: true });

    // The same again: no new version, no ledger entry.
    const same = await call("PUT", "/v1/scope", { key, body: { github: GITHUB } });
    expect(same.json).toMatchObject({ version: 2, changed: [], ledger: null });

    const cleared = await call("PUT", "/v1/scope", { key, body: { contractors_in_scope: null } });
    expect(cleared.json.version).toBe(3);
    expect(cleared.json.scope.contractors_in_scope).toBeUndefined();

    const got = await call("GET", "/v1/scope", { key });
    expect(got.json.version).toBe(3);
    expect(got.json.open_questions.map((q: { field: string }) => q.field)).toContain("contractors_in_scope");

    // Every version is in the ledger, with who changed it.
    const last = await ledger(account).latest(account, "scope.set", [got.json.workspace_id]);
    if ("error" in last) throw new Error(last.error.message);
    const entry = last.entries[got.json.workspace_id]!;
    expect(JSON.parse(entry.body)).toMatchObject({ version: 3, changed: ["contractors_in_scope"] });
    expect(entry.actor).toMatch(/^key:key_/);
    expect((await call("GET", "/v1/ledger/head", { key })).json.head.seq).toBe(4);
  });

  it("validates input and says which field is wrong", async () => {
    const { key } = await signup();
    await call("POST", "/v1/workspace", { key, body: {} });
    const r = await call("PUT", "/v1/scope", { key, body: { github: { org: "acme", repos: ["other/api"] } } });
    expect(r.status).toBe(400);
    expect(r.json.error.details[0].path).toBe("github.repos");
    // No people's details in the scope.
    expect((await call("PUT", "/v1/scope", { key, body: { approver: { email: "dana@acme.com" } } })).status).toBe(400);
  });
});

describe("readiness", () => {
  it("without a workspace: says how to start", async () => {
    const { key } = await signup();
    const r = await call("GET", "/v1/readiness", { key });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ workspace: null, ready: false, checks: [] });
    expect(r.json.next_steps[0]).toContain("/v1/workspace");
  });

  it("goes from missing scope to judging the receipts in the ledger", async () => {
    const { key, account } = await signup();
    await call("POST", "/v1/workspace", { key, body: { report: "type1" } });
    const before = await call("GET", "/v1/readiness", { key });
    expect(before.json.checks.map((c: { status: string }) => c.status)).toEqual(["missing", "missing", "missing"]);
    expect(before.json.catalog).toEqual({ version: "0.1.0", complete: false });
    expect(before.json.agents_md).toContain("comply_get_readiness");

    await call("PUT", "/v1/scope", { key, body: { github: GITHUB } });
    const waiting = await call("GET", "/v1/readiness", { key });
    expect(waiting.json.counts.unavailable).toBe(3);

    // Receipts as a collector will write them.
    const now = Date.now();
    const L = ledger(account);
    for (const [check, pass, finding] of [
      ["access.github_2fa_required", false, "The organization doesn't require 2FA."],
      ["change.branch_protection", true, "acme/api and acme/infra: PR, 1 approval, checks, no force pushes."],
      ["ops.vuln_scanning", true, undefined],
    ] as const) {
      const r = await L.append(
        account,
        {
          kind: "receipt",
          ref: check,
          body: { id: `rcpt_${check}`, check, observed_at: now, result: { pass, ...(finding ? { finding } : {}) } },
          actor: "comply/github@test",
        },
        null,
      );
      expect("entry" in r).toBe(true);
    }
    const after = await call("GET", "/v1/readiness", { key });
    const by = Object.fromEntries(after.json.checks.map((c: { id: string }) => [c.id, c]));
    expect(by["access.github_2fa_required"]).toMatchObject({ status: "failing", owner: "person:github_owner" });
    expect(by["change.branch_protection"]).toMatchObject({ status: "ok", receipts: ["rcpt_change.branch_protection"] });
    expect(by["ops.vuln_scanning"].status).toBe("ok");
    expect(after.json.ready).toBe(false);
    expect(after.json.report_markdown).toContain("SOC 2 Type I readiness: 2 of 3 checks pass");

    // type2 adds the population controls.
    const t2 = await call("GET", "/v1/readiness?report=type2", { key });
    expect(t2.json.checks).toHaveLength(5);
    expect((await call("GET", "/v1/readiness?report=type3", { key })).status).toBe(400);
  });
});

describe("controls", () => {
  it("lists the catalog and gets one control", async () => {
    const { key } = await signup();
    const list = await call("GET", "/v1/controls?report=type1", { key });
    expect(list.json.catalog.version).toBe("0.1.0");
    expect(list.json.controls).toHaveLength(3);
    expect((await call("GET", "/v1/controls/change.branch_protection", { key })).json.control.criteria).toEqual(["CC8.1"]);
    const none = await call("GET", "/v1/controls/nope", { key });
    expect(none.status).toBe(404);
    expect(none.json.error.hint).toContain("/v1/controls");
  });
});

describe("keys and limits", () => {
  it("read keys read (readiness, verify) and can't write", async () => {
    const { key } = await signup();
    const read = await readKey(key);
    expect((await call("POST", "/v1/workspace", { key: read, body: {} })).status).toBe(403);
    await call("POST", "/v1/workspace", { key, body: {} });
    expect((await call("PUT", "/v1/scope", { key: read, body: { github: GITHUB } })).status).toBe(403);
    expect((await call("GET", "/v1/readiness", { key: read })).status).toBe(200);
    expect((await call("GET", "/v1/ledger/verify", { key: read })).json.ok).toBe(true);
  });

  it("caps ledger entries per project per day", async () => {
    const { key } = await signup();
    const env = hosted({ MAX_LEDGER_ENTRIES_PER_ACCOUNT_PER_DAY: "2" });
    await call("POST", "/v1/workspace", { key, body: {}, env });
    expect((await call("PUT", "/v1/scope", { key, body: { contractors_in_scope: true }, env })).status).toBe(200);
    const over = await call("PUT", "/v1/scope", { key, body: { contractors_in_scope: false }, env });
    expect(over.status).toBe(429);
    expect(over.json.error.code).toBe("daily_limit");
    // Refused means not changed: the scope is still the last recorded version.
    expect((await call("GET", "/v1/scope", { key, env })).json).toMatchObject({ version: 1, scope: { contractors_in_scope: true } });
  });

  it("DELETE /v1/account is internal only and deletes no evidence", async () => {
    const { key } = await signup();
    expect((await call("DELETE", "/v1/account", { key })).status).toBe(403);
  });
});

describe("MCP", () => {
  it("lists the tools, hides writes from read keys, and runs the same services", async () => {
    const { key } = await signup();
    const names = ((await mcp(key, "tools/list")).json.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "create_workspace",
        "get_workspace",
        "get_scope",
        "set_scope",
        "get_readiness",
        "list_controls",
        "get_control",
        "verify_ledger",
      ]),
    );
    const read = await readKey(key);
    const readNames = ((await mcp(read, "tools/list")).json.result.tools as { name: string }[]).map((t) => t.name);
    expect(readNames).not.toContain("create_workspace");
    expect(readNames).not.toContain("set_scope");
    expect(readNames).toContain("get_readiness");

    const ws = await tool(key, "create_workspace", { framework: "soc2", report: "type1" });
    expect(ws.isError).toBe(false);
    expect(ws.data.workspace.id).toMatch(/^cws_/);
    const set = await tool(key, "set_scope", { github: GITHUB });
    expect(set.data.changed).toEqual(["github"]);
    const ready = await tool(key, "get_readiness");
    expect(ready.data.counts.unavailable).toBe(3);
    const v = await tool(key, "verify_ledger");
    expect(v.data).toMatchObject({ ok: true, verified_entries: 2 });
    const bad = await tool(key, "get_control", { id: "nope" });
    expect(bad.isError).toBe(true);
    expect(bad.data.error.code).toBe("not_found");
  });

  it("serves llms.txt and the root", async () => {
    const llms = await call("GET", "/llms.txt");
    expect(llms.status).toBe(200);
    for (const route of [
      "POST /v1/workspace",
      "PUT /v1/scope",
      "GET /v1/readiness",
      "GET /v1/ledger/verify",
      "verify_ledger",
      "change.branch_protection",
    ])
      expect(llms.text).toContain(route);
    expect((await call("GET", "/")).json.app).toBe("comply");
  });
});

// Keep E referenced for env typing in this file.
void E;
