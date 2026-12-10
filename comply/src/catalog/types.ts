/**
 * The control catalog's format. Controls are versioned code, not data: a receipt records the
 * catalog version it was judged against, and the readiness check names the version it used.
 */

export const REPORTS = ["type1", "type2"] as const;
export type Report = (typeof REPORTS)[number];

export const FRAMEWORKS = ["soc2"] as const;
export type Framework = (typeof FRAMEWORKS)[number];

/** Who fixes a failing control: the agent, or a person in a role (person:github_owner, ...). */
export type Owner = "agent" | `person:${string}`;

export type Source = "github";
export type Frequency = "once" | "continuous" | "per_event" | "quarterly" | "annual";
export type Area = "governance" | "access" | "data" | "operations" | "change" | "risk";

export interface Control {
  /** Stable id, <area>.<name>. */
  id: string;
  area: Area;
  /** Trust Services Criteria ids (2017 TSC, 2022 points of focus). Ids only: the titles are our own words. */
  criteria: string[];
  /** What is checked, as a statement that's true when it passes. */
  title: string;
  /** When it passes, in more detail than the title. */
  passes_when: string;
  owner: Owner;
  /** Where the evidence comes from. */
  source: Source;
  frequency: Frequency;
  /** The reports this control must pass for. Population controls (over a period) block only type2. */
  blocks: Report[];
  /** Built from a population over the observation window (every merge, every alert), not one setting. */
  population: boolean;
  /** The observations a receipt for this control records. */
  evidence: string[];
  /** The read-only API calls a collector makes, so anyone can run them again. */
  collect: string[];
  /** What fixes it when it fails. */
  fix: string;
  /** The collector that writes its receipts (comply/github, ...); null while nothing collects it yet. */
  collector: string | null;
}

/** Days after which a passing receipt is too old to count, by frequency (null: never). */
export const STALE_AFTER_DAYS: Record<Frequency, number | null> = {
  continuous: 7,
  per_event: 7,
  quarterly: 92,
  annual: 366,
  once: null,
};
