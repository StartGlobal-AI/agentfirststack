/**
 * The GitHub controls' judgments, as pure functions of what GitHub answered. `pass` is true,
 * false, or null when the answers can't tell (the app can't see something): a receipt never
 * guesses.
 */

export type Tri = boolean | null;

export interface Judgment {
  pass: Tri;
  finding: string;
  /** A fix specific to what was found (overrides the control's general fix). */
  fix?: string;
  /** Per repository, for repository controls. */
  repos?: { repo: string; pass: Tri; missing?: string[]; note?: string }[];
}

const list = (xs: string[]) => (xs.length <= 1 ? (xs[0] ?? "") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Combine repository verdicts: any false fails, any null (and no false) can't tell. */
function overall(repos: { pass: Tri }[]): Tri {
  if (repos.some((r) => r.pass === false)) return false;
  if (repos.some((r) => r.pass === null)) return null;
  return true;
}

// ---------------------------------------------------------------- access.github_2fa_required

export interface OrgObservation {
  org: string;
  /** GET /orgs/{org} two_factor_requirement_enabled (null: GitHub didn't show it to the app). */
  twoFactorRequired: Tri;
  /** Members without 2FA (null: GitHub didn't list them for the app). */
  membersWithout2fa: number | null;
}

export function judge2fa(o: OrgObservation): Judgment {
  const without = o.membersWithout2fa;
  const members = without === null ? "" : without === 0 ? " No member is without it." : ` ${plural(without, "member")} don't have it.`;
  if (o.twoFactorRequired === true) return { pass: true, finding: `${o.org} requires two-factor authentication.${members}` };
  if (o.twoFactorRequired === false) return { pass: false, finding: `${o.org} doesn't require two-factor authentication.${members}` };
  return {
    pass: null,
    finding: `GitHub didn't show the app whether ${o.org} requires two-factor authentication.`,
    fix: `An owner of ${o.org} checks that the app has "Administration: read" for the organization (https://github.com/organizations/${o.org}/settings/installations, Configure, then accept any pending permission request), then collect again: POST /v1/sources/:id/verify.`,
  };
}

// ---------------------------------------------------------------- change.branch_protection

/** A rule that applies to the branch (GET /repos/{o}/{r}/rules/branches/{branch}), trimmed. */
export interface BranchRule {
  type: string;
  required_approving_review_count?: number;
  required_status_checks?: number;
}

/** Classic branch protection, trimmed; "none" when the branch has none (404), null when the app can't read it. */
export type Classic =
  | {
      required_approving_review_count: number | null;
      required_status_checks: number | null;
      allow_force_pushes: boolean;
      allow_deletions: boolean;
    }
  | "none"
  | null;

export interface RepoBranch {
  repo: string;
  /** null: the app can't see the repository (not in the installation, or renamed). */
  default_branch: string | null;
  archived?: boolean;
  rules: BranchRule[] | null;
  classic: Classic;
}

export const REQUIREMENTS = {
  pull_request: "a pull request with an approval",
  status_checks: "passing status checks",
  no_force_push: "no force pushes",
  no_deletion: "no deletion",
} as const;
export type Requirement = keyof typeof REQUIREMENTS;

function protectionOf(b: RepoBranch): { pass: Tri; missing: Requirement[] } {
  const have = new Set<Requirement>();
  for (const r of b.rules ?? []) {
    if (r.type === "pull_request" && (r.required_approving_review_count ?? 0) >= 1) have.add("pull_request");
    if (r.type === "required_status_checks" && (r.required_status_checks ?? 0) >= 1) have.add("status_checks");
    if (r.type === "non_fast_forward") have.add("no_force_push");
    if (r.type === "deletion") have.add("no_deletion");
  }
  const c = b.classic;
  if (c && c !== "none") {
    if ((c.required_approving_review_count ?? 0) >= 1) have.add("pull_request");
    if ((c.required_status_checks ?? 0) >= 1) have.add("status_checks");
    if (!c.allow_force_pushes) have.add("no_force_push");
    if (!c.allow_deletions) have.add("no_deletion");
  }
  const missing = (Object.keys(REQUIREMENTS) as Requirement[]).filter((k) => !have.has(k));
  if (!missing.length) return { pass: true, missing };
  // Rules alone don't do it, and classic protection is unreadable: can't tell.
  if (c === null || b.rules === null) return { pass: null, missing };
  return { pass: false, missing };
}

export function judgeBranchProtection(org: string, repos: RepoBranch[]): Judgment {
  const out = repos.map((b) => {
    if (b.default_branch === null) return { repo: b.repo, pass: null as Tri, note: "the app can't see this repository" };
    if (b.archived) return { repo: b.repo, pass: true as Tri, note: "archived, so nothing can change it (take it out of the scope)" };
    const p = protectionOf(b);
    return {
      repo: b.repo,
      pass: p.pass,
      ...(p.missing.length ? { missing: p.missing.map((m) => REQUIREMENTS[m]) } : {}),
      ...(p.pass === null ? { note: "the app can't read its classic branch protection" } : {}),
    };
  });
  const pass = overall(out);
  const failing = out.filter((r) => r.pass === false);
  const unknown = out.filter((r) => r.pass === null);
  if (pass === true)
    return {
      pass,
      finding: `${out.length === 1 ? `${out[0]!.repo} protects its default branch` : `All ${out.length} in-scope repositories protect their default branch`}: ${list(Object.values(REQUIREMENTS))}.`,
      repos: out,
    };
  const parts = failing.map((r) => `${r.repo} is missing ${list(r.missing ?? [])}`);
  const unseen = unknown.map((r) => `${r.repo}: ${r.note}`);
  const finding = [parts.length ? `${parts.join("; ")}.` : "", unseen.length ? `Can't tell for ${unseen.join("; ")}.` : ""]
    .filter(Boolean)
    .join(" ");
  const invisible = unknown.filter((r) => r.note === "the app can't see this repository").map((r) => r.repo);
  return {
    pass,
    finding,
    repos: out,
    ...(pass === null && invisible.length
      ? {
          fix: `Add ${list(invisible)} to the GitHub App's installation (an owner: https://github.com/organizations/${org}/settings/installations, Configure, Repository access), or correct the names in the scope; then POST /v1/sources/:id/verify.`,
        }
      : pass === null
        ? {
            fix: `An owner of ${org} checks that the app has "Administration: read" for repositories (https://github.com/organizations/${org}/settings/installations), or move the protection to a ruleset, which the app can always read; then POST /v1/sources/:id/verify.`,
          }
        : {}),
  };
}

// ---------------------------------------------------------------- ops.vuln_scanning

export interface RepoScanning {
  repo: string;
  visible: boolean;
  archived?: boolean;
  /** Dependabot alerts on (204), off (404), or unreadable (null). */
  alerts: Tri;
  /** Dependabot security updates on and not paused, off, or unreadable (null). */
  securityUpdates: Tri;
}

export function judgeVulnScanning(org: string, repos: RepoScanning[]): Judgment {
  const out = repos.map((r) => {
    if (!r.visible) return { repo: r.repo, pass: null as Tri, note: "the app can't see this repository" };
    if (r.archived) return { repo: r.repo, pass: true as Tri, note: "archived (take it out of the scope)" };
    const missing = [
      r.alerts === false ? "Dependabot alerts" : "",
      r.securityUpdates === false ? "Dependabot security updates" : "",
    ].filter(Boolean);
    const pass: Tri = missing.length ? false : r.alerts === null || r.securityUpdates === null ? null : true;
    return {
      repo: r.repo,
      pass,
      ...(missing.length ? { missing } : {}),
      ...(pass === null ? { note: "the app can't read these settings" } : {}),
    };
  });
  const pass = overall(out);
  if (pass === true)
    return {
      pass,
      finding: `Dependabot alerts and security updates are on for ${out.length === 1 ? out[0]!.repo : `all ${out.length} in-scope repositories`}.`,
      repos: out,
    };
  const off = out.filter((r) => r.pass === false).map((r) => `${r.repo} has ${list(r.missing ?? [])} off`);
  const unknown = out.filter((r) => r.pass === null).map((r) => `${r.repo}: ${r.note}`);
  return {
    pass,
    finding: [off.length ? `${off.join("; ")}.` : "", unknown.length ? `Can't tell for ${unknown.join("; ")}.` : ""]
      .filter(Boolean)
      .join(" "),
    repos: out,
    ...(pass === null
      ? {
          fix: `An owner of ${org} checks the app's installation includes these repositories and has "Administration: read" (https://github.com/organizations/${org}/settings/installations); then POST /v1/sources/:id/verify.`,
        }
      : {}),
  };
}
