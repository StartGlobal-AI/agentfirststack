-- Comply: one compliance workspace per project (account). The scope is the current answer to the
-- scoping questions; every version of it is also in the project's ledger (LedgerDO), which is the
-- record. Nothing here is ever deleted (docs/proposals/comply.md, "Retention: nothing is deleted").
CREATE TABLE IF NOT EXISTS workspaces (
  account_id     TEXT PRIMARY KEY REFERENCES accounts(id),
  id             TEXT NOT NULL UNIQUE,          -- cws_xxx
  framework      TEXT NOT NULL,                 -- soc2
  report         TEXT NOT NULL,                 -- type1 | type2
  scope          TEXT NOT NULL DEFAULT '{}',    -- JSON (service/scope.ts)
  scope_version  INTEGER NOT NULL DEFAULT 0,    -- +1 on every change; the ledger entry carries it
  window_start   INTEGER,                       -- Type II observation window (unix ms), later
  window_end     INTEGER,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
