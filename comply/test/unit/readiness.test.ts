import { describe, expect, it } from "vitest";
import { evaluate, type Receipt } from "../../src/service/readiness";

const NOW = Date.UTC(2026, 11, 9);
const DAY = 86_400_000;
const base = "https://comply.example";
const github = { org: "acme", repos: ["acme/api"] };
const receipt = (id: string, pass: boolean, ageDays = 0, finding?: string): Receipt => ({
  id,
  observed_at: NOW - ageDays * DAY,
  result: { pass, ...(finding ? { finding } : {}) },
});
const byId = (r: ReturnType<typeof evaluate>, id: string) => r.checks.find((c) => c.id === id)!;

describe("readiness evaluation", () => {
  it("without GitHub in scope: every GitHub control is missing, the agent fixes the scope, one next step", () => {
    const r = evaluate({ report: "type1", scope: {}, receipts: {}, now: NOW, base });
    expect(r.checks.map((c) => [c.id, c.status, c.owner])).toEqual([
      ["access.github_2fa_required", "missing", "agent"],
      ["change.branch_protection", "missing", "agent"],
      ["ops.vuln_scanning", "missing", "agent"],
    ]);
    expect(r.next_steps).toHaveLength(2);
    expect(r.next_steps[0]).toContain(`PUT ${base}/v1/scope`);
    expect(r.ready).toBe(false);
    expect(r.counts.missing).toBe(3);
  });

  it("with GitHub in scope and no evidence: unavailable, no made-up fix", () => {
    const r = evaluate({ report: "type1", scope: { github }, receipts: {}, now: NOW, base });
    expect(r.checks.every((c) => c.status === "unavailable" && !c.fix)).toBe(true);
    expect(r.summary).toContain("3 can't be checked yet");
    expect(r.next_steps).toEqual([]);
  });

  it("judges receipts: pass, fail (with the control's fix and owner), too old", () => {
    const r = evaluate({
      report: "type1",
      scope: { github },
      receipts: {
        "access.github_2fa_required": receipt("rcpt_1", false, 0, "2FA isn't required; 2 members don't have it."),
        "change.branch_protection": receipt("rcpt_2", true, 1),
        "ops.vuln_scanning": receipt("rcpt_3", true, 8),
      },
      now: NOW,
      base,
    });
    const twofa = byId(r, "access.github_2fa_required");
    expect(twofa).toMatchObject({ status: "failing", owner: "person:github_owner", receipts: ["rcpt_1"] });
    expect(twofa.detail).toContain("2 members");
    expect(twofa.fix).toContain("https://github.com/organizations/acme/settings/security");
    expect(byId(r, "change.branch_protection")).toMatchObject({ status: "ok", receipts: ["rcpt_2"] });
    expect(byId(r, "change.branch_protection").fix).toBeUndefined();
    expect(byId(r, "ops.vuln_scanning")).toMatchObject({ status: "warning", owner: "agent" });
    expect(r.summary).toMatch(/^1 of 3 checks pass\. The agent can fix 1 now; 1 wait on people\./);
    // The person's step is relayed, not done by the agent.
    expect(r.next_steps.some((s) => s.startsWith("Person (github owner), for access.github_2fa_required (only they can)"))).toBe(true);
    expect(r.report_markdown).toContain(
      "| ❌ | Everyone in the GitHub organization uses two-factor authentication | Person (github owner) |",
    );
  });

  it("never says ready while the catalog is incomplete, even when everything passes", () => {
    const receipts = Object.fromEntries(
      ["access.github_2fa_required", "change.branch_protection", "ops.vuln_scanning", "ops.vuln_remediation", "change.reviewed_merges"].map(
        (id, i) => [id, receipt(`rcpt_${i}`, true)],
      ),
    );
    const r = evaluate({ report: "type2", scope: { github }, receipts, now: NOW, base });
    expect(r.counts.ok).toBe(5);
    expect(r.ready).toBe(false);
    expect(r.not_checked.length).toBeGreaterThan(0);
    expect(r.summary).toContain("covers GitHub only");
  });
});
