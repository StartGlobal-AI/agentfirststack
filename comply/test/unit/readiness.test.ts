import { describe, expect, it } from "vitest";
import { evaluate, type GitHubState, type Receipt, type ReadinessInput } from "../../src/service/readiness";

const NOW = Date.UTC(2026, 11, 9);
const DAY = 86_400_000;
const base = "https://comply.example";
const github = { org: "acme", repos: ["acme/api"] };
const connected: GitHubState = {
  configured: true,
  source: { id: "src_0000000000000000", status: "connected", org: "acme", last_error: null },
};
const receipt = (
  id: string,
  pass: boolean | null,
  ageDays = 0,
  extra: Partial<Receipt["result"]> = {},
  covers?: Receipt["covers"],
): Receipt => ({
  id,
  observed_at: NOW - ageDays * DAY,
  ...(covers ? { covers } : {}),
  result: { pass, ...extra },
});
const run = (over: Partial<ReadinessInput>) =>
  evaluate({ report: "type1", scope: { github }, receipts: {}, github: connected, now: NOW, base, ...over });
const byId = (r: ReturnType<typeof evaluate>, id: string) => r.checks.find((c) => c.id === id)!;
const statuses = (r: ReturnType<typeof evaluate>) => r.checks.map((c) => [c.status, c.owner]);

describe("readiness: before there is evidence", () => {
  it("without GitHub in scope: missing, the agent fixes the scope, one next step", () => {
    const r = run({ scope: {} });
    expect(statuses(r)).toEqual([
      ["missing", "agent"],
      ["missing", "agent"],
      ["missing", "agent"],
    ]);
    expect(r.next_steps).toHaveLength(2);
    expect(r.next_steps[0]).toContain(`PUT ${base}/v1/scope`);
    expect(r.ready).toBe(false);
  });

  it("a deployment without a GitHub App: unavailable, no made-up fix", () => {
    const r = run({ github: { configured: false, source: null } });
    expect(r.checks.every((c) => c.status === "unavailable" && !c.fix)).toBe(true);
    expect(r.summary).toContain("3 can't be checked yet");
    expect(r.next_steps).toEqual([]);
  });

  it("no source: the agent connects GitHub", () => {
    const r = run({ github: { configured: true, source: null } });
    expect(statuses(r).every(([s, o]) => s === "missing" && o === "agent")).toBe(true);
    expect(r.next_steps[0]).toContain(`POST ${base}/v1/sources {"kind":"github"}`);
  });

  it("a pending source waits on an owner of the org; a broken one too, with the reason", () => {
    const pending = run({ github: { configured: true, source: { ...connected.source!, status: "pending", org: null } } });
    expect(byId(pending, "change.branch_protection")).toMatchObject({ status: "waiting_on_owner", owner: "person:github_owner" });
    expect(pending.next_steps[0]).toMatch(/^Person \(github owner\)/);
    const broken = run({
      github: { configured: true, source: { ...connected.source!, status: "broken", last_error: "The GitHub App was uninstalled." } },
    });
    expect(byId(broken, "ops.vuln_scanning").detail).toContain("uninstalled");
  });

  it("connected to another org than the scope names: the agent reconnects", () => {
    const r = run({ github: { configured: true, source: { ...connected.source!, org: "old-org" } } });
    expect(byId(r, "change.branch_protection")).toMatchObject({ status: "missing", owner: "agent" });
    expect(byId(r, "change.branch_protection").detail).toContain("old-org");
  });

  it("connected, nothing collected: the agent collects now", () => {
    const r = run({});
    expect(byId(r, "ops.vuln_scanning").fix).toContain("/v1/sources/src_0000000000000000/verify");
  });

  it("type2's population controls aren't collected yet", () => {
    const r = run({ report: "type2" });
    expect(byId(r, "change.reviewed_merges")).toMatchObject({ status: "unavailable" });
    expect(byId(r, "change.reviewed_merges").fix).toBeUndefined();
  });
});

describe("readiness: judging receipts", () => {
  it("pass, fail (the control's fix and owner), can't tell (the receipt's fix, for an owner), too old", () => {
    const r = run({
      receipts: {
        "access.github_2fa_required": receipt("rcpt_1", false, 0, { finding: "acme doesn't require two-factor authentication." }),
        "change.branch_protection": receipt("rcpt_2", null, 0, {
          finding: "Can't tell for acme/api.",
          fix: "Add acme/api to the installation; then POST /v1/sources/:id/verify.",
        }),
        "ops.vuln_scanning": receipt("rcpt_3", true, 8),
      },
    });
    expect(byId(r, "access.github_2fa_required")).toMatchObject({ status: "failing", owner: "person:github_owner", receipts: ["rcpt_1"] });
    expect(byId(r, "access.github_2fa_required").fix).toContain("https://github.com/organizations/acme/settings/security");
    const bp = byId(r, "change.branch_protection");
    expect(bp).toMatchObject({ status: "unavailable", owner: "person:github_owner" });
    expect(bp.fix).toBe("Add acme/api to the installation; then POST /v1/sources/src_0000000000000000/verify.");
    expect(byId(r, "ops.vuln_scanning")).toMatchObject({ status: "warning", owner: "agent" });
    expect(r.summary).toMatch(/^0 of 3 checks pass\. The agent can fix 1 now; 2 wait on people\./);
    expect(r.next_steps.some((s) => s.startsWith("Person (github owner), for access.github_2fa_required (only they can)"))).toBe(true);
    expect(r.report_markdown).toContain(
      "| ❌ | Everyone in the GitHub organization uses two-factor authentication | Person (github owner) |",
    );
  });

  it("a receipt about another org doesn't count; one from before a repo joined the scope is a warning", () => {
    const other = run({ receipts: { "ops.vuln_scanning": receipt("rcpt_9", true, 0, {}, { org: "old-org", repos: ["old-org/api"] }) } });
    expect(byId(other, "ops.vuln_scanning").status).toBe("missing");
    const partial = run({
      scope: { github: { org: "acme", repos: ["acme/api", "acme/web"] } },
      receipts: { "ops.vuln_scanning": receipt("rcpt_8", true, 0, {}, { org: "acme", repos: ["acme/api"] }) },
    });
    expect(byId(partial, "ops.vuln_scanning")).toMatchObject({ status: "warning", owner: "agent" });
    expect(byId(partial, "ops.vuln_scanning").detail).toContain("acme/web");
  });

  it("passing evidence from a source that's now broken: a warning for an owner", () => {
    const r = run({
      github: { configured: true, source: { ...connected.source!, status: "broken", last_error: "uninstalled" } },
      receipts: { "ops.vuln_scanning": receipt("rcpt_7", true) },
    });
    expect(byId(r, "ops.vuln_scanning")).toMatchObject({ status: "warning", owner: "person:github_owner" });
  });

  it("never says ready while the catalog is incomplete, even when everything passes", () => {
    const ids = ["access.github_2fa_required", "change.branch_protection", "ops.vuln_scanning"];
    const r = run({ receipts: Object.fromEntries(ids.map((id, i) => [id, receipt(`rcpt_${i}`, true)])) });
    expect(r.counts.ok).toBe(3);
    expect(r.ready).toBe(false);
    expect(r.not_checked.length).toBeGreaterThan(0);
    expect(r.summary).toContain("covers GitHub only");
  });
});
