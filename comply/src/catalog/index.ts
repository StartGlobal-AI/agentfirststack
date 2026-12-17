import { GITHUB_CONTROLS } from "./github";
import type { Control, Report } from "./types";

export * from "./types";

/**
 * Catalog v0: the GitHub controls. The first full catalog (about 40 checks over CC1-CC9) adds
 * governance, AWS, Google Workspace and the rest; until it does, `COMPLETE` is false and the
 * readiness check never says a project is ready.
 */
export const CATALOG_VERSION = "0.1.0";
export const CATALOG_COMPLETE = false;

/** What catalog v0 doesn't check yet, as the readiness check's `not_checked` says it. */
export const NOT_CHECKED_YET = [
  "Governance (CC1-CC5): policies, training, background checks, the system description, risk assessment, vendors",
  "Access (CC6) outside GitHub: Google Workspace 2-step verification, the AWS root user and IAM users, offboarding, access reviews, devices",
  "Data (CC6.1, CC6.7): encryption at rest and in transit",
  "Operations (CC7) outside GitHub: audit logging, threat detection, backups and restore tests, the incident response plan, penetration tests",
  "Change (CC8) outside GitHub: infrastructure as code, separate environments",
  "Risk (CC9): business continuity and vendor reviews",
];

export const CONTROLS: readonly Control[] = [...GITHUB_CONTROLS];

const BY_ID = new Map(CONTROLS.map((c) => [c.id, c]));

export const controlById = (id: string): Control | undefined => BY_ID.get(id);

/** The controls a report needs, in catalog order. */
export const controlsFor = (report: Report): Control[] => CONTROLS.filter((c) => c.blocks.includes(report));
