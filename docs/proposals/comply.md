# Proposal: AgentFirstStack Comply (SOC 2 that an agent runs)

Status: proposal, being built on the `comply` branch. Working name `comply`. Decided so far:

- Comply is part of AgentFirstStack, which is repositioned as agent-native infrastructure rather
  than a GTM stack, and stays open source.
- Billing comes later.
- Nothing in Comply is ever deleted (see "Retention: nothing is deleted").

## Why

A startup that sells to enterprises gets asked for a SOC 2 report. Today that means Vanta or Drata:
a signup, a dashboard, hundreds of integrations to click through, someone chasing everyone for
screenshots, and a five-figure yearly bill before the audit fee.

The company's coding agent can already do most of that work. It knows the stack, it can read the
cloud configuration and change it through infrastructure code, it can write the policies and it can
open the pull requests. It can't do three things on its own: sign as management, get people to
take training and review access, and convince an auditor that the evidence is real.

Comply is the part an agent can't build in 30 seconds:

1. **A readiness check.** Every control a startup needs, as checks the agent runs with one call.
   Each check says its status, who has to act (the agent, or a named person) and the exact call or
   command that fixes it. Same shape as the AgentFirstStack setup check.
2. **Evidence an auditor can trust.** Every piece of evidence is a *receipt*: the API call, the raw
   answer, where it ran, which credential it used, and when. Receipts go into an append-only,
   hash-chained ledger the auditor can verify and re-run. No screenshots where an API exists.
3. **People who act on purpose.** Some steps need people: approving and accepting policies,
   training, access reviews, background checks. Comply sends each person a task at their company
   address and records who did it and when. An agent can never complete a person's task.
4. **An auditor workspace.** The independent CPA firm sees the scope, controls, populations and
   receipts. It picks its own samples, and its requests become tasks for the agent. Comply never
   writes the auditor's opinion or test results.

## What the agent can ask

1. What do we need for SOC 2 Type I, and what's missing right now?
2. Which of those can I fix myself, and what exactly do I run?
3. Who has to do what, and have they done it?
4. Is the evidence for the audit period complete, and does the ledger verify?
5. What has the auditor asked for, and what's still open?
6. Did the change I just made break a control?

## Where it lives

A sixth app in the AgentFirstStack monorepo: `comply/` at `comply.agentfirststack.com`. It follows
all nine agent-native rules in CLAUDE.md, and it reuses most of the platform:

| From AgentFirstStack | Used for |
|---|---|
| `POST /v1/signup`, one key for every app, `read` keys | The agent starts without a signup form. Read keys go to monitoring agents. |
| Claim links, Google sign-in, memberships, OAuth 2.1 | The owner claims the project. Approvers sign in. Auditors get a role. Claude and ChatGPT connect. |
| MCP gateway (`/mcp`) | `comply_*` tools appear next to `analytics_*`, `mail_*` and the rest. |
| The setup check (`GET /v1/setup`, `site/src/setup-check.ts`) | The readiness check copies its statuses, `fix`, `next_steps` and `report_markdown`. |
| Project notices, the AGENTS.md block | Agents on existing projects hear about comply. Later agent sessions keep controls in mind (see "The AGENTS.md block"). |
| `encryptSecret()` | GitHub App and Google Workspace tokens at rest. |
| People emails (`EMAIL` binding), mail service | Task emails and reminders. A `security@` inbox, which is also evidence for the security-contact control. |
| Dashboard | A Compliance tab for the owner, and the auditor workspace. |
| `pnpm afs`, fair-use caps, `UNCLAIMED_` limits | Unchanged. |

New to the platform:

- **Billing (later).** AgentFirstStack has none today. Comply will be its first paid service:
  readiness free, monitoring and the auditor workspace paid, through Stripe. Until billing exists,
  the paid parts sit behind a per-project flag the operator sets (`pnpm afs comply-enable <profile>
  <acct>`).
- **Personnel.** AgentFirstStack's members are dashboard users. SOC 2 needs everyone in scope
  (employees and contractors), read from the company directory.
- **The auditor role.** A membership role with read access, sampling and requests, and nothing
  else.
- **The ledger.** A Durable Object per project, plus an R2 bucket with lock rules.
- **The runner.** An MIT-licensed command-line tool and GitHub Action that collect evidence inside
  the customer's own cloud account, licensed the same way as the browser scripts today.

It's one monorepo, but two things stay separate:

- Comply has its own D1 and R2. Nothing in analytics, tags or replay can read evidence.
- AgentFirstStack's own SOC 2 covers site (identity, OAuth, dashboard), comply, mail (task emails)
  and shared. Analytics, tags and replay stay outside the system description.

## First version scope

- **In:**
  - SOC 2 Security, the common criteria CC1–CC9.
  - Type I first. Type II monitoring arrives in phase 2.
  - Companies of up to about 50 people on AWS, GitHub and Google Workspace.
  - The current Trust Services Criteria (2017, with the 2022 revised points of focus). We map to
    the 2027 criteria once they're final: the exposure draft came out in October 2026, and
    engagements starting on or after 31 December 2027 would use them.
- **Out:**
  - The Availability, Confidentiality, Processing Integrity and Privacy categories.
  - ISO 27001 and HIPAA.
  - GCP, Azure and Okta (phase 3).
  - Physical offices. These are carved out to the cloud provider as a subservice organization.

## End to end: one agent run

1. **Start.** `POST /v1/workspace {"framework":"soc2","report":"type1"}` with the project's key (or
   straight after `POST /v1/signup`). It's idempotent, and it returns the scoping questions and
   `next_steps`.
2. **Scope.** The agent answers what it can from the repo:
   - the cloud accounts, regions and data stores
   - the vendors, taken from dependencies, SDKs, DNS records and SSO apps
   - the repos in scope

   It asks its person the rest once: the legal name, who approves policies, who handles HR, and
   whether contractors are in scope. Then it calls `PUT /v1/scope` and writes `compliance/comply.yaml`
   in the repo.
3. **Connect sources.**
   - **GitHub:** `POST /v1/sources {"kind":"github"}` returns a GitHub App install URL with
     read-only permissions. The check stays `waiting_on_owner` until someone installs it.
   - **Google Workspace:** an OAuth consent URL for a Workspace admin, with read-only directory and
     reports scopes.
   - **AWS:** `GET /v1/runner/setup?cloud=aws` returns two things:
     - a GitHub Actions workflow
     - an IAM role as CloudFormation or Terraform. It trusts GitHub's OIDC provider for that one
       repo and branch, and it has AWS's managed `SecurityAudit` and `ViewOnlyAccess` policies.

     The agent commits both and a person merges them. No AWS key ever leaves the customer's
     account, and we never hold one.
4. **Collect.** Hosted connectors run on a schedule. The runner runs on a cron and on pushes to the
   infrastructure repo. Every collection writes receipts.
5. **Fix.** The agent calls `GET /v1/readiness` and fixes what's marked as its own, through
   infrastructure pull requests: CloudTrail, encryption, public access blocks, branch protection,
   Dependabot. It also drafts:
   - the policies from the scope (`POST /v1/policies/draft`)
   - the vendor list
   - the first risk register
6. **People.** The readiness check lists every check that's `waiting_on_person`, and the agent sends
   the tasks with `POST /v1/tasks`:
   - the approver approves the policies and the system description
   - everyone accepts the policies and takes training
   - HR confirms background checks
   - managers review access

   Comply emails each person, sends reminders and records completion. The agent watches
   `GET /v1/tasks`.
7. **Ready for Type I.** Once every check that blocks `type1` passes, the readiness check says so.
   It returns a `report_markdown` for the person and a draft of the system description. The system
   description is management's document: the person edits and approves it.
8. **Auditor.** The person invites the audit firm with `POST /v1/auditors`, which returns an invite
   link. The firm signs its engagement letter with the customer and bills the customer directly.
   The auditor's requests show up in `GET /v1/requests`, and the agent answers each one with
   receipts or tasks.
9. **Type II (phase 2).** The observation window starts and collection carries on:
   - populations build up
   - quarterly tasks (access reviews) fire on their own
   - drift reaches the agent through webhooks and project notices

## The control catalog

The controls live in code and carry a version number. They're published under MIT as the
`compliance/` format, which a company can use without the hosted service: it's our open-source
wedge. Each control looks like this:

```yaml
id: access.github_2fa_required
criteria: [CC6.1, CC6.2]
title: Everyone in the GitHub organization uses two-factor authentication
owner: person:github_owner      # agent | person:<role>
source: github
frequency: continuous           # once | continuous | per_event | quarterly | annual
blocks: [type1, type2]
evidence: github.org.two_factor_requirement_enabled
fix: >
  An organization owner turns on Settings → Authentication security → "Require two-factor
  authentication". Comply sends the task: POST /v1/tasks {"kind":"setting_change","check":...}
```

The first catalog has about 40 checks. Who fixes each one:

- **agent:** the agent can do it in code or through an API.
- **agent → person:** the agent prepares it and a person acts or approves.
- **person:** only a person can do it.

| Area | Check | Passes when | Who fixes | Source |
|---|---|---|---|---|
| Governance (CC1–CC5) | `gov.policies_approved` | The core policies are approved this year | agent → person:approver | comply |
| | `gov.policies_accepted` | Everyone in scope accepted the current policies within 30 days of starting, then yearly | person:each | comply (population) |
| | `gov.training` | Everyone in scope finished security training at start, then yearly | person:each | comply (population) |
| | `gov.background_checks` | Every hire in the period has a background check confirmed by HR | person:hr | comply (population) |
| | `gov.roles` | A security owner is named, and the org chart matches the directory | agent → person:approver | google_workspace |
| | `gov.system_description` | Management's system description is approved | agent → person:approver | comply |
| | `gov.risk_assessment` | A risk assessment was approved this year | agent → person:approver | comply |
| | `gov.management_review` | Management reviewed security this year (minutes on file) | person:approver | comply |
| | `gov.vendors` | Vendors that touch customer data are listed, rated and reviewed this year, and critical ones have a SOC 2 report or equivalent on file | agent → person:approver | repo, DNS, SSO apps |
| | `gov.subservice_reports` | The cloud provider's and other subservice organizations' SOC 2 reports for the period are on file | agent → person | manual upload |
| | `gov.security_contact` | `security.txt` is published and its inbox is monitored | agent | website, mail |
| | `gov.customer_commitments` | Terms and a privacy policy are published with the security commitments | agent | website |
| Access (CC6) | `access.workspace_2sv_enforced` | Google Workspace enforces 2-step verification for everyone in scope | person:workspace_admin | google_workspace |
| | `access.github_2fa_required` | The GitHub organization requires 2FA | person:github_owner | github |
| | `access.aws_root` | The root user has MFA and no access keys | person:aws_root | runner |
| | `access.aws_human_users` | People sign in through SSO, or IAM users have MFA; no access key is older than 90 days | agent | runner |
| | `access.offboarding` | People who left lost access within 3 business days (directory, GitHub, AWS) | agent detects → person | population |
| | `access.reviews` | A manager reviews admin and production access each quarter | person:manager | comply (lists from sources) |
| | `access.public_exposure` | No security group opens SSH, RDP or database ports to the internet, and S3 Block Public Access is on | agent | runner |
| | `data.encryption_at_rest` | RDS, EBS, S3 and DynamoDB are encrypted | agent | runner |
| | `data.encryption_in_transit` | Public endpoints serve TLS 1.2+ with HSTS | agent | comply probes the endpoints |
| | `endpoint.devices` | Every laptop in scope has disk encryption, a screen lock and current OS updates | person:each (attestation in v1) | comply |
| Operations (CC7) | `ops.audit_logging` | CloudTrail is on in every region, with log file validation, and logs are kept for a year | agent | runner |
| | `ops.threat_detection` | GuardDuty or an equivalent is on, and its findings reach a person | agent | runner |
| | `ops.vuln_scanning` | Dependabot alerts and security updates are on for in-scope repos | agent | github |
| | `ops.vuln_remediation` | Critical and high alerts are fixed within the policy's deadlines | agent | github (population) |
| | `ops.pentest` | A penetration test was done in the last 12 months, and its findings are tracked | person | manual upload |
| | `ops.incident_response` | The incident response plan is approved and was exercised in a tabletop this year | agent → person:approver | comply |
| | `ops.incident_log` | Incidents in the period are recorded and handled under the plan | agent, person | comply (population) |
| | `ops.backups` | Production data stores have automated backups that meet the policy's retention | agent | runner |
| | `ops.restore_test` | A restore was tested this year and the result recorded | agent | runner, comply |
| Change (CC8) | `change.branch_protection` | Default branches of in-scope repos need a PR, one approval and passing checks, and block force pushes | agent | github |
| | `change.reviewed_merges` | Every change merged in the period was approved by someone other than its author | agent (exceptions → person) | github (population) |
| | `change.infrastructure_as_code` | Production changes go through code; CloudTrail write events from the console are flagged | agent | runner |
| | `change.environments` | Production is separate from development (separate AWS accounts, or a documented boundary) | agent → person | runner |
| Risk (CC9) | `risk.bcdr` | A business continuity and disaster recovery plan is approved and tested yearly | agent → person:approver | comply |
| | `risk.vendor_reviews` | Critical vendors were reviewed this year | agent → person:approver | comply |

A person who approves can mark a check `not_applicable`, with a written reason. The agent can only
propose that.

## The readiness check

`GET /v1/readiness` (MCP `comply_get_readiness`). Like the setup check, it reads only what Comply has
already collected and fetches nothing new. It answers in one call:

```json
{
  "framework": "soc2",
  "report": "type1",
  "ready": false,
  "summary": "31 of 38 checks pass. The agent can fix 3 now; 4 wait on people.",
  "counts": { "ok": 31, "failing": 2, "missing": 1, "waiting_on_person": 3, "waiting_on_owner": 1 },
  "checks": [
    {
      "id": "ops.audit_logging",
      "criteria": ["CC7.2"],
      "status": "failing",
      "owner": "agent",
      "detail": "CloudTrail is off in eu-west-1 and ap-south-1.",
      "fix": "Apply the multi-region trail in aws/cloudtrail.tf from GET /v1/runner/setup?cloud=aws, then run the runner again (gh workflow run comply.yml).",
      "receipts": ["rcpt_8f2k…"],
      "blocks": ["type1", "type2"]
    },
    {
      "id": "gov.policies_approved",
      "criteria": ["CC1.1", "CC5.3"],
      "status": "waiting_on_person",
      "owner": "person:approver",
      "person": { "name": "Dana Ruiz", "email": "dana@acme.com" },
      "detail": "12 policies were sent for approval 2 days ago. The email hasn't been opened.",
      "fix": "POST /v1/tasks/task_3n…/remind, or ask Dana to open the link in her email."
    }
  ],
  "next_steps": ["…"],
  "report_markdown": "| Area | Status | … |",
  "agents_md": "…"
}
```

The statuses are the setup check's (`ok`, `missing`, `failing`, `warning`, `waiting_on_owner`,
`unavailable`), plus `waiting_on_person` and `not_applicable`. `?report=type2` adds the checks for
the observation window and the populations.

## Receipts and the ledger

Each receipt records one observation:

```json
{
  "id": "rcpt_8f2k…",
  "check": "ops.audit_logging",
  "criteria": ["CC7.2"],
  "observed_at": 1765270000000,
  "source": { "kind": "aws", "account": "123456789012", "region": "eu-west-1" },
  "call": { "service": "cloudtrail", "action": "DescribeTrails", "params": { "includeShadowTrails": true } },
  "rerun": "aws cloudtrail describe-trails --include-shadow-trails --region eu-west-1",
  "raw": { "sha256": "9c1e…", "bytes": 2210 },
  "result": { "pass": false, "finding": "No trail logs eu-west-1." },
  "collected_by": { "collector": "comply-runner", "version": "0.3.1", "digest": "sha256:…" },
  "ran_on": {
    "kind": "github_actions", "repository": "acme/infra", "workflow": "comply.yml",
    "run_id": "1234567", "sha": "abc123…", "verified": "github_oidc"
  },
  "credential": "arn:aws:iam::123456789012:role/comply-readonly",
  "ledger": { "seq": 4211, "prev_hash": "…", "entry_hash": "…" }
}
```

Rules:

- **Configuration only.** Collectors call configuration APIs (describe, list, get settings). They
  never read customer data: no S3 objects, no database rows, no email bodies. The runner's code is
  open, so anyone can check.
- **Redaction before upload.** The runner removes secrets, tokens and key material from the raw
  answers before they leave the customer's account. The redaction rules are part of its versioned
  code.
- **Provenance.**
  - **Runner uploads** authenticate with the GitHub Actions OIDC token (audience
    `comply.agentfirststack.com`). The ledger checks it against GitHub's JWKS and keeps the
    repository, workflow, run and commit on the receipt: proof of which workflow in which repo
    produced it.
  - **Hosted connectors** sign as `comply/<connector>@<version>`.
  - **Manual uploads** (a pentest report, meeting minutes) record who uploaded them: which agent
    key, or which person. The auditor sees that label.
- **The ledger.**
  - A `LedgerDO` (Durable Object) per project appends one entry at a time, with
    `entry_hash = sha256(prev_hash ‖ canonical(entry))`.
  - Entries cover:
    - receipts and policy versions
    - approvals and task completions
    - scope changes
    - every write by an agent
    - auditor requests and sample selections
  - `GET /v1/ledger/verify` recomputes the chain. Every export includes an offline verifier (MIT)
    that does the same with no account.
- **Outside timestamps (phase 2).** The ledger head is timestamped once a day by an outside RFC 3161
  timestamp authority, and the timestamps are stored. Then not even we can rewrite history without
  it showing.
- **Storage.** Raw answers, policy versions and exports go in R2 (`afs-comply-evidence`), under
  bucket-lock rules (see the next section).

## Retention: nothing is deleted

Evidence has to outlive mistakes, tampering and the customer changing their mind, so Comply never
deletes it.

- **No deletes, ever.** No route deletes:
  - a receipt or a raw answer
  - a ledger entry
  - a policy version, an approval or a task record
  - an auditor request or an export

  A correction is a new entry that points at the old one (`supersedes`).
- **Bucket lock.** A retention rule on `afs-comply-evidence` blocks deletes and overwrites, even
  with our own credentials. It's set by the deployment variable `EVIDENCE_LOCK_DAYS`; the hosted
  value is 2557, about 7 years. No lifecycle rule deletes anything after the lock ends either.
- **Deleting a project:**
  - Collection stops at once. Keys stop working, as they do everywhere else, and task links stop
    working too.
  - Sources are disconnected and their tokens erased. Credentials aren't evidence.
  - When the site's daily purge calls comply's `DELETE /v1/account`, comply removes only those
    things and answers `done: true`.
  - The workspace, the ledger and the evidence stay, under the account id that the identity purge
    keeps. The former owner, or the auditor of a report that was already issued, gets an export
    through the operator.
- **People's details.** The ledger holds a person's id and a keyed hash of their address, never
  their name or address. Those live in the `people` table. On a valid erasure request, the operator
  replaces them with a placeholder. Every ledger entry still verifies, and the record still proves
  that "person 7" accepted policy v3 on that day.
- **Bounded cost.** Keeping everything costs storage. The daily caps on receipts and stored bytes
  per project keep it bounded.

## Who can do what

| Action | Agent key | Person | Auditor |
|---|---|---|---|
| Set scope, connect sources, run collection | yes | yes | no |
| Draft policies, the risk register, the vendor list, the system description | yes | yes | no |
| Approve a policy, the system description or the risk assessment | **no** | the approver, signed in with Google at a company address | no |
| Accept a policy, complete training, confirm a device | **no** | only that person, from their own link | no |
| Attest an access review | **no** | the manager | no |
| Mark a check not applicable | propose | the approver | no |
| Upload manual evidence | yes, labelled as from the agent | yes | no |
| See receipts, populations and the ledger | yes | yes | yes, read-only |
| Pick samples, send requests | no | no | yes |
| Write the opinion or test results | no one in Comply | | |

When an agent key tries a person's action, it gets
`403 person_required`. The hint says to create a task, for example
`POST /v1/tasks {"kind":"policy_approval",…}`. The MCP descriptions of those tools say the same
before the agent ever calls them.

What Comply will not do, ever:

- write or draft an auditor's opinion or test results
- choose samples for an auditor
- take a share of audit fees, or rank auditors for money
- mark a person's step as done
- read customer data

## People and tasks

- **Roster.** The roster comes from the directory (Google Workspace users on the project's verified
  domains), plus contractors a person adds in the dashboard. Tasks are emailed only to addresses on
  verified domains, or to addresses a person added. An agent can't send mail to an address it made
  up, the same rule people emails follow today.
- **Task kinds:**
  - `policy_approval`, `policy_acceptance`
  - `training`
  - `background_check_confirmation`
  - `access_review`
  - `device_attestation`
  - `setting_change` (a console setting only a person can change)
  - `tabletop_participation`
  - `risk_assessment_approval`, `system_description_approval`
- **The task page** is `comply.agentfirststack.com/t/<token>`. The token is single-use per action,
  is stored only as a hash, and expires after 14 days. Comply sends reminders at 3, 7 and 12 days,
  then tells the owner. Approvals also need Google sign-in with the matching address. Acceptances
  and training need only the link.
- **Training.** A short built-in module and a 10-question quiz. The score is recorded, and it's
  repeated yearly.
- **A completion record** holds:
  - the person and their address
  - how they were verified (link, or Google)
  - the hash of the document they saw
  - the time
  - the /24 or /48 network

  It goes into the ledger.

## The auditor workspace

- **Inviting a firm.** The owner invites the firm, and auditors join with Google or an email link.
  The firm's profile shows its name, its license state and number, and a link to its AICPA peer
  review. Comply displays these in v1; checking them is phase 2.
- **What the auditor sees:**
  - scope and the system description
  - the control matrix
  - receipts, with their `rerun` commands
  - ledger verification
  - populations as downloadable lists: hires, leavers, merges to default branches, access changes,
    incidents, vulnerability alerts
- **Sampling.** The auditor picks samples. The selection goes into the ledger under the auditor's
  identity *before* Comply pulls the evidence for those samples.
- **Requests.** The firm's list of requested items is posted in the workspace. Each request
  becomes a readiness check with `owner: agent` or a person, so the customer's agent works through
  it.
- **Exports.** `POST /v1/exports` builds a zip: `manifest.json`, the receipts, the raw answers, the
  ledger slice for the period and the verifier.

## The AGENTS.md block

The readiness check returns a block for the repo's `AGENTS.md`. Every later session of any coding
agent then helps keep the controls:

```markdown
## Compliance (SOC 2, via AgentFirstStack Comply)
This repo is in SOC 2 scope. Key: AGENTFIRSTSTACK_API_KEY in .env.
- Adding a service that will hold customer data (an SDK, an API, a SaaS tool)? Add it as a vendor
  first: POST https://comply.agentfirststack.com/v1/vendors (MCP comply_add_vendor).
- Don't turn off branch protection, encryption, logging or backups, even "for now".
- Changed infrastructure, CI or access? Run GET /v1/readiness (MCP comply_get_readiness) and fix
  what you broke before you finish.
- Never complete a person's task for them. Create one: POST /v1/tasks.
```

## REST and MCP (first version)

Every route has an MCP tool with the same service function behind it, and the gateway adds the
`comply_` prefix.

| Route | MCP tool | Key |
|---|---|---|
| `POST /v1/workspace`, `GET /v1/workspace` | `create_workspace`, `get_workspace` | write, read |
| `GET`, `PUT /v1/scope` | `get_scope`, `set_scope` | read, write |
| `GET /v1/readiness` | `get_readiness` | read |
| `GET /v1/controls`, `GET /v1/controls/:id` | `list_controls`, `get_control` | read |
| `POST /v1/controls/:id/not-applicable` | `propose_not_applicable` (creates an approval task) | write |
| `GET`, `POST /v1/sources`, `POST /v1/sources/:id/verify` | `list_sources`, `connect_source`, `verify_source` | read, write |
| `GET /v1/runner/setup?cloud=aws` | `get_runner_setup` | read |
| `POST /v1/evidence` (runner, GitHub OIDC), `POST /v1/evidence/manual` | `upload_evidence` | runner, write |
| `GET /v1/evidence`, `GET /v1/evidence/:id`, `GET /v1/evidence/:id/raw` | `list_evidence`, `get_evidence` | read |
| `GET /v1/ledger/head`, `GET /v1/ledger/verify` | `verify_ledger` | read |
| `POST /v1/policies/draft`, `GET /v1/policies`, `GET`, `PUT /v1/policies/:id` | `draft_policies`, `list_policies`, `get_policy`, `update_policy` | write, read |
| `GET /v1/people`, `POST /v1/people/sync`, `POST /v1/people` (contractor, dashboard only) | `list_people`, `sync_people` | read, write |
| `GET`, `POST /v1/tasks`, `POST /v1/tasks/:id/remind` | `list_tasks`, `create_task`, `remind_task` | read, write |
| `GET`, `POST /v1/vendors`, `GET`, `POST /v1/risks` | `list_vendors`, `add_vendor`, `list_risks`, `add_risk` | read, write |
| `POST /v1/auditors`, `GET /v1/requests`, `POST /v1/requests/:id/respond` | `invite_auditor`, `list_requests`, `respond_request` | write, read |
| `POST /v1/exports`, `GET /v1/exports/:id` | `create_export`, `get_export` | write, read |
| `GET /v1/activity` | `list_activity` (every write, with the key or person behind it) | read |
| `GET /llms.txt` | n/a | public |

The gateway's `afs_check_setup` gains a `comply` section, so one setup check covers the whole
project.

## Data

- **D1 `afs-comply`:**
  - `workspaces`: account, framework, report type, scope JSON, window start and end
  - `sources`: kind, sealed config, status, last collection
  - `control_overrides`: not applicable, reason, approver
  - `policies` and `policy_versions`: hash, R2 key, status, approver
  - `people`: email, name, role, manager, source, status, start and end dates
  - `tasks`: kind, subject, person, token hash, due date, status, completion record
  - `vendors`, `risks`
  - `auditors`, `auditor_requests`, `samples`
  - `exports`
  - `accounts`: the mirrored rows, as in every app
- **`LedgerDO` per project (SQLite):** `entries(seq, kind, ref, sha256, prev_hash, entry_hash,
  actor, created_at)` and `daily_roots(day, head, tsa_token)`. It's the single writer, so the chain
  never forks.
- **R2 `afs-comply-evidence`:** objects at `<account>/<receipt>`, `<account>/policies/<version>` and
  `<account>/exports/<id>`, under bucket-lock rules.
- **The catalog** is versioned code (`comply/catalog/*.yaml`), not data. A receipt records the
  catalog version it was judged against.

## Pricing and fair use (hosted)

- **Free, even unclaimed:** a workspace, scope, the readiness check, policy drafts, the runner,
  sources and receipts.
- **Paid, claimed projects only:** people tasks, Type II monitoring, the auditor workspace and
  exports. The price is set when billing lands. Until then the operator turns these on per project.
  Receipts from the free tier are kept like all others (see "Retention: nothing is deleted").
- **Unclaimed projects** get the lower `UNCLAIMED_` caps on sources, receipts per day and stored
  bytes, and they can't send task emails, since there's nobody yet to answer for them.

## Build order

**Phase 0: before code (2 weeks)**
- Two CPA firms agree, as design partners, that the receipt format, ledger verification and the
  workspace sketch give them evidence they can use. Exit: a written yes, or the list of changes they
  need.
- Measure where agents stand today: what Claude Code, Codex and Cursor recommend when asked to "get
  us SOC 2-ready". Use four new repos and three prompts, three runs each, and record the first pick
  and the alternatives named.
- Check what the AICPA lets us quote from the criteria. Until then, we use criteria ids and our own
  words.
- Phase 0 runs alongside phase 1. Phase 1's first weeks (the app, the ledger, the catalog) don't
  depend on the auditors' answer.

**Phase 1: Type I readiness (about 6–8 weeks)**
- The `comply/` app: workspace, scope, the readiness check, catalog v0 (about 40 checks), the
  GitHub App and Google Workspace connectors, and the AWS runner (CLI, Action, IAM templates).
- Ledger v1 with verify. Policy drafts with approval and acceptance tasks, training, the roster,
  vendors and the risk register.
- Auditor workspace v0 (read-only, exports). MCP tools, `llms.txt`, the setup skill, the AGENTS.md
  block and the dashboard's Compliance tab. Paid parts sit behind the operator flag; Stripe billing
  comes after phase 1.
- Exit: AgentFirstStack itself reaches Type I readiness with Comply, a design-partner auditor
  accepts the export, and three outside startups reach readiness.

**Phase 2: Type II (about 6 weeks)**
- Populations over the window, quarterly access reviews, offboarding detection, change management
  from merged pull requests, the incident log, auditor requests and sampling, daily outside
  timestamps, drift webhooks and alerts, and vendor reviews.
- Exit: AgentFirstStack's own Type II window is running, and the first customer has a Type I report
  issued by an independent firm.

**Phase 3: breadth**
- New sources: GCP, Azure, Okta, Microsoft 365, Slack, Linear and Jira, device management (Kandji,
  Jamf, Intune), HR systems (Rippling, Gusto, Deel), and background checks (Checkr).
- A public trust page, the 2027 criteria, an ISO 27001 crosswalk, and the Availability and
  Confidentiality categories.

## Decisions

Decided (9 December 2026):

1. **Brand.** Comply is part of AgentFirstStack. AgentFirstStack drops the "GTM stack" wording and
   becomes agent-native infrastructure: still open source, still free to start. It's a separate
   change to the home page, README, `index.md`, OG cards and the setup skill's description.
2. **Billing comes later.** Phase 1 ships with an operator flag per project. Stripe follows.
3. **Retention.** Nothing in Comply is deleted (see "Retention: nothing is deleted").

Still open:

4. **A hosted AWS connector** (a cross-account role, the way Vanta does it) as well as the runner.
   *Leaning:* runner only in v1. "We never hold your cloud credentials" is part of the pitch.
5. **Signatures.** Comply's own approval and acceptance records, or embedded signing with Documenso?
   *Leaning:* our own records in v1, since auditors accept them for acknowledgments, and Documenso
   if customers ask for signed PDFs.
6. **Devices.** Attestation in v1, device management in phase 3, maybe a small menu-bar checker
   app later.
7. **AgentFirstStack's own SOC 2 scope.** Site, comply, mail and shared are in. Confirm with the
   design-partner auditor that analytics, tags and replay can stay out.
8. **The price,** when billing lands.
