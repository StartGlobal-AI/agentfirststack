import { z } from "zod";
import { canonical } from "../ledger/chain";

/**
 * The scope: which systems the SOC 2 report covers. The agent answers most of it from the repo
 * (git remotes, infrastructure code, dependencies, DNS) and asks its person the rest once.
 *
 * No personal data: roles (who approves policies, who handles HR) arrive with the people roster,
 * where a person is an id and the ledger holds only that id and a keyed hash of the address.
 */

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
const host = z.string().trim().toLowerCase().regex(HOST_RE, "a host name, like example.com").describe("A domain, e.g. acme.com");
const GH_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GH_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const AWS_REGION = /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/;

const company = z
  .object({
    legal_name: z.string().trim().min(1).max(200).optional().describe("The company's legal name, as on the report (ask the person)."),
    domains: z.array(host).max(20).optional().describe("The company's domains: the website, the app, email."),
    product: z.string().trim().min(1).max(500).optional().describe("One sentence: what the system in scope does for customers."),
  })
  .strict();

const github = z
  .object({
    org: z.string().trim().regex(GH_NAME, "a GitHub organization name").describe("The GitHub organization, e.g. acme."),
    repos: z
      .array(z.string().trim().regex(GH_REPO, "owner/name"))
      .min(1)
      .max(200)
      .describe("The repositories in scope (production code and infrastructure), as owner/name."),
  })
  .strict()
  .refine((g) => g.repos.every((r) => r.split("/")[0]?.toLowerCase() === g.org.toLowerCase()), {
    message: "Every repo must be in the organization (org/name).",
    path: ["repos"],
  });

const aws = z
  .object({
    accounts: z
      .array(
        z
          .object({
            id: z.string().regex(/^\d{12}$/, "a 12-digit AWS account id"),
            name: z.string().trim().max(100).optional(),
            environment: z.enum(["production", "staging", "development", "shared", "security", "other"]),
          })
          .strict(),
      )
      .min(1)
      .max(50)
      .describe("The AWS accounts in scope, each with its environment."),
    regions: z.array(z.string().regex(AWS_REGION, "an AWS region, like eu-west-1")).min(1).max(30).describe("The regions in use."),
  })
  .strict();

const dataStore = z
  .object({
    name: z.string().trim().min(1).max(100),
    kind: z.string().trim().min(1).max(50).describe("postgres, mysql, dynamodb, s3, redis, elasticsearch, ..."),
    location: z.string().trim().max(200).optional().describe("Where it runs: an AWS account and region, or a vendor."),
    customer_data: z.boolean().describe("Holds customer data."),
  })
  .strict();

const googleWorkspace = z
  .object({ domains: z.array(host).min(1).max(10).describe("The Google Workspace domains people sign in with.") })
  .strict();

/** Each section of the scope. PUT /v1/scope replaces the sections it sends and keeps the others. */
export const scopeSections = {
  company,
  github,
  aws,
  data_stores: z.array(dataStore).max(100),
  google_workspace: googleWorkspace,
  contractors_in_scope: z.boolean().describe("Contractors count as people in scope (training, policies, access)."),
};

export const SECTIONS = Object.keys(scopeSections) as (keyof typeof scopeSections)[];
export type Section = keyof typeof scopeSections;

export const scopeSchema = z.object(scopeSections).partial().strict();
export type Scope = z.infer<typeof scopeSchema>;

/** PUT /v1/scope: any section, or null to clear one. */
export const scopeInput = Object.fromEntries(SECTIONS.map((s) => [s, scopeSections[s].nullable().optional()])) as {
  [K in Section]: z.ZodOptional<z.ZodNullable<(typeof scopeSections)[K]>>;
};
export const scopeInputSchema = z.object(scopeInput).strict();

export interface Question {
  field: string;
  question: string;
  /** Who answers it: the agent (from the repo and its tools) or the person. */
  answered_by: "agent" | "person";
  how: string;
}

/** The scoping questions, in the order to answer them. */
export const QUESTIONS: Question[] = [
  {
    field: "company.legal_name",
    question: "What is the company's legal name?",
    answered_by: "person",
    how: "Ask the person once. It appears on the report.",
  },
  {
    field: "company.domains",
    question: "Which domains does the company use (website, app, email)?",
    answered_by: "agent",
    how: "From the website and app configuration, DNS and the email setup.",
  },
  {
    field: "company.product",
    question: "In one sentence, what does the system in scope do for customers?",
    answered_by: "agent",
    how: "From the README and the website; the person approves it with the system description later.",
  },
  {
    field: "github",
    question: "Which GitHub organization and repositories hold the production code and infrastructure?",
    answered_by: "agent",
    how: "From git remotes (git remote -v) and gh repo list <org>. Leave out forks, experiments and archived repositories.",
  },
  {
    field: "aws",
    question: "Which AWS accounts and regions run production, staging and development?",
    answered_by: "agent",
    how: "From infrastructure code (Terraform, CDK, CloudFormation), ~/.aws/config and aws organizations list-accounts.",
  },
  {
    field: "data_stores",
    question: "Which databases, buckets and other data stores exist, and which hold customer data?",
    answered_by: "agent",
    how: "From infrastructure code, the app's configuration and its dependencies.",
  },
  {
    field: "google_workspace",
    question: "Which Google Workspace domains do people sign in with?",
    answered_by: "agent",
    how: "The MX records of the company's domains (Google's mail servers mean Workspace), or ask the person.",
  },
  {
    field: "contractors_in_scope",
    question: "Do contractors work on the system (and so need training, policies and access reviews)?",
    answered_by: "person",
    how: "Ask the person once.",
  },
];

function answered(scope: Scope, field: string): boolean {
  const [section, key] = field.split(".") as [Section, string | undefined];
  const v = scope[section];
  if (v === undefined || v === null) return false;
  if (!key) return true;
  const inner = (v as Record<string, unknown>)[key];
  return inner !== undefined && !(Array.isArray(inner) && inner.length === 0);
}

/** The questions the scope doesn't answer yet. */
export const openQuestions = (scope: Scope): Question[] => QUESTIONS.filter((q) => !answered(scope, q.field));

/** Stored JSON to a Scope (an unreadable value reads as empty rather than failing every call). */
export function readScope(raw: string | null | undefined): Scope {
  if (!raw) return {};
  try {
    const r = scopeSchema.safeParse(JSON.parse(raw));
    return r.success ? r.data : {};
  } catch {
    return {};
  }
}

/** Apply a PUT: sections sent replace the stored ones, null clears one, the rest stay. */
export function mergeScope(current: Scope, input: z.infer<typeof scopeInputSchema>): { scope: Scope; changed: Section[] } {
  const next: Record<string, unknown> = { ...current };
  const changed: Section[] = [];
  for (const s of SECTIONS) {
    if (!(s in input) || input[s] === undefined) continue;
    const before = canonical(current[s] ?? null);
    const after = canonical(input[s] ?? null);
    if (before === after) continue;
    changed.push(s);
    if (input[s] === null) delete next[s];
    else next[s] = input[s];
  }
  return { scope: next as Scope, changed };
}
