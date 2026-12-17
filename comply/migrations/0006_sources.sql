-- Comply sources: where evidence comes from. One per project and kind (github first). A GitHub
-- source holds no credential: Comply mints a one-hour installation token from the deployment's
-- GitHub App for each collection. Nothing here is deleted; disconnecting is a status.
CREATE TABLE IF NOT EXISTS sources (
  id                  TEXT PRIMARY KEY,               -- src_xxx
  account_id          TEXT NOT NULL REFERENCES accounts(id),
  kind                TEXT NOT NULL,                  -- github
  status              TEXT NOT NULL,                  -- pending | connected | broken
  external_id         TEXT,                           -- github: the installation id
  external_account    TEXT,                           -- github: the organization's login
  config              TEXT NOT NULL DEFAULT '{}',     -- JSON: github {org_id, repository_selection, permissions}
  connect_nonce       TEXT,                           -- the current connect link's nonce (the link is an HMAC of it)
  connect_expires_at  INTEGER,
  connected_at        INTEGER,
  connected_by        TEXT,                           -- the GitHub login that connected it (people data: erasable, never in the ledger)
  last_collected_at   INTEGER,
  next_collect_at     INTEGER,
  last_error          TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS sources_account_kind ON sources(account_id, kind);
CREATE INDEX IF NOT EXISTS sources_due ON sources(status, next_collect_at);
