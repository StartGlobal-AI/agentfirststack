# AgentFirstStack Comply

SOC 2 readiness that an agent runs. The design is in [docs/proposals/comply.md](../docs/proposals/comply.md);
the manual agents read is `GET /llms.txt` ([src/llms.ts](src/llms.ts)).

Built so far (phase 1, first slice):

- **Workspace and scope.** `POST /v1/workspace` (one per project, idempotent) returns the scoping
  questions; `PUT /v1/scope` sets sections of the scope (company, GitHub, AWS, data stores, Google
  Workspace, contractors). The scope holds no personal data: roles come with the people roster.
- **The readiness check.** `GET /v1/readiness` judges every control of the catalog from the scope
  and the receipts in the ledger: status, who acts next, the exact fix, `next_steps`,
  `report_markdown` and `agents_md`, like the platform's setup check. It reads only what Comply has.
- **Catalog v0** ([src/catalog](src/catalog)): five GitHub controls, as versioned code. Until the
  catalog is complete the check never says `ready: true`.
- **The ledger** ([src/do/ledger-do.ts](src/do/ledger-do.ts), [src/ledger/chain.ts](src/ledger/chain.ts)):
  one SQLite Durable Object per project, append-only and hash-chained. Every write is an entry,
  with who made it. `GET /v1/ledger/verify` recomputes the chain.
- **GitHub evidence** ([src/github](src/github), [src/service/collect.ts](src/service/collect.ts),
  [src/routes/github.ts](src/routes/github.ts)): `POST /v1/sources {"kind":"github"}` returns a
  connect link for an owner of the organization. Comply verifies them through GitHub's OAuth flow
  (an owner, and an installation their own token can see) and then collects daily with a one-hour
  installation token. Each of the three point-in-time GitHub controls gets a receipt in the
  ledger: the read-only calls, the answers trimmed to what was judged, `rerun` commands, and a
  pass, fail or can't-tell result. `GET /v1/evidence/:id` shows one.

Not yet: the two population controls (Type II), Google Workspace, the AWS runner, evidence
uploads, people and tasks, policies, vendors and risks, the auditor workspace and exports.

Nothing in Comply is deleted: no route removes a workspace, a scope version or a ledger entry, and
`DELETE /v1/account` (the platform's purge) keeps them.

## Develop

```sh
cp .dev.vars.example .dev.vars
pnpm db:migrate:local
pnpm dev            # http://localhost:8791
pnpm smoke          # in another terminal
pnpm typecheck && pnpm test
```

## Config

| Var | Default | What it does |
|---|---|---|
| `MAX_LEDGER_ENTRIES_PER_ACCOUNT_PER_DAY` | 1000 | Ledger entries (every write) per project per UTC day; `UNCLAIMED_` variant for projects no person has claimed. Past it: `429 daily_limit`. |
| `SIGNUP_MODE`, `SIGNUP_TOKEN`, `ADMIN_TOKEN`, `INTERNAL_TOKEN` | | As in every app (`@afs/shared`). |
| `GITHUB_APP_ID`, `GITHUB_APP_SLUG`, `GITHUB_APP_CLIENT_ID` (vars), `GITHUB_APP_CLIENT_SECRET`, `GITHUB_APP_PRIVATE_KEY` (secrets) | | The deployment's GitHub App. `pnpm afs github-app <profile>` registers it and writes all five (docs/self-hosting.md, GitHub evidence for comply). Without them GitHub evidence is unavailable. |

Bindings: `DB` (D1 `afs-comply`), `AUTH_DB` (the shared identity DB), `LEDGER` (Durable Object
`LedgerDO`), `SITE_WORKER` (the site, for signup reporting). An hourly cron collects the sources
that are due. The site binds to this Worker as `COMPLY`; its MCP gateway lists these tools with
the `comply_` prefix.
