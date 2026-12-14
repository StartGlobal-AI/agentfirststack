import { describe, expect, it } from "vitest";
import { judge2fa, judgeBranchProtection, judgeVulnScanning, type RepoBranch } from "../../src/github/evaluate";

const full = [
  { type: "pull_request", required_approving_review_count: 1 },
  { type: "required_status_checks", required_status_checks: 2 },
  { type: "non_fast_forward" },
  { type: "deletion" },
];

describe("2FA", () => {
  it("passes, fails, or can't tell (with a fix for an owner)", () => {
    expect(judge2fa({ org: "acme", twoFactorRequired: true, membersWithout2fa: 0 })).toMatchObject({ pass: true });
    const off = judge2fa({ org: "acme", twoFactorRequired: false, membersWithout2fa: 2 });
    expect(off.pass).toBe(false);
    expect(off.finding).toContain("2 members don't have it");
    const unseen = judge2fa({ org: "acme", twoFactorRequired: null, membersWithout2fa: null });
    expect(unseen.pass).toBeNull();
    expect(unseen.fix).toContain("Administration: read");
  });
});

describe("branch protection", () => {
  const repo = (over: Partial<RepoBranch>): RepoBranch => ({
    repo: "acme/api",
    default_branch: "main",
    rules: [],
    classic: "none",
    ...over,
  });

  it("rulesets alone, classic protection alone, or both together can pass", () => {
    expect(judgeBranchProtection("acme", [repo({ rules: full })])).toMatchObject({
      pass: true,
      finding:
        "acme/api protects its default branch: a pull request with an approval, passing status checks, no force pushes and no deletion.",
    });
    expect(judgeBranchProtection("acme", [repo({ rules: full }), repo({ repo: "acme/web", rules: full })]).finding).toMatch(
      /^All 2 in-scope repositories protect their default branch/,
    );
    const classic = { required_approving_review_count: 1, required_status_checks: 1, allow_force_pushes: false, allow_deletions: false };
    expect(judgeBranchProtection("acme", [repo({ classic })]).pass).toBe(true);
    // Reviews from a ruleset, checks and force-push protection from classic protection.
    const mixed = repo({
      rules: [{ type: "pull_request", required_approving_review_count: 2 }, { type: "deletion" }],
      classic: { required_approving_review_count: null, required_status_checks: 3, allow_force_pushes: false, allow_deletions: true },
    });
    expect(judgeBranchProtection("acme", [mixed]).pass).toBe(true);
  });

  it("names what each failing repository misses", () => {
    const j = judgeBranchProtection("acme", [
      repo({ repo: "acme/api", rules: full }),
      repo({ repo: "acme/web", rules: [{ type: "pull_request", required_approving_review_count: 0 }, { type: "non_fast_forward" }] }),
    ]);
    expect(j.pass).toBe(false);
    expect(j.finding).toBe("acme/web is missing a pull request with an approval, passing status checks and no deletion.");
    expect(j.repos?.[1]).toMatchObject({ repo: "acme/web", pass: false });
  });

  it("can't tell when classic protection is unreadable and rules don't cover it, or the app can't see the repo", () => {
    const unreadable = judgeBranchProtection("acme", [repo({ rules: [{ type: "non_fast_forward" }], classic: null })]);
    expect(unreadable.pass).toBeNull();
    expect(unreadable.fix).toContain("ruleset");
    const unseen = judgeBranchProtection("acme", [repo({ repo: "acme/secret", default_branch: null, rules: null, classic: null })]);
    expect(unseen.pass).toBeNull();
    expect(unseen.fix).toContain("Add acme/secret to the GitHub App's installation");
    // A failing repository decides, even next to one that can't be read.
    expect(
      judgeBranchProtection("acme", [repo({ rules: [] }), repo({ repo: "acme/x", default_branch: null, rules: null, classic: null })]).pass,
    ).toBe(false);
  });

  it("counts archived repositories as passing, and says to take them out of scope", () => {
    const j = judgeBranchProtection("acme", [repo({ archived: true })]);
    expect(j.pass).toBe(true);
    expect(j.repos?.[0]?.note).toContain("archived");
  });
});

describe("Dependabot", () => {
  it("needs alerts and security updates on every repository", () => {
    const on = { repo: "acme/api", visible: true, alerts: true, securityUpdates: true };
    expect(judgeVulnScanning("acme", [on]).finding).toBe("Dependabot alerts and security updates are on for acme/api.");
    expect(judgeVulnScanning("acme", [on, { ...on, repo: "acme/web" }]).finding).toContain("on for all 2 in-scope repositories");
    const off = judgeVulnScanning("acme", [on, { ...on, repo: "acme/web", securityUpdates: false }]);
    expect(off.pass).toBe(false);
    expect(off.finding).toBe("acme/web has Dependabot security updates off.");
    expect(judgeVulnScanning("acme", [{ ...on, alerts: null }]).pass).toBeNull();
  });
});
