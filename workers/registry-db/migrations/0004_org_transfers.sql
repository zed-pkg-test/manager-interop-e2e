-- Handing an org to somebody else. Rows are never deleted: finished ones are
-- the history of who held an org.
CREATE TABLE org_transfers (
  id TEXT PRIMARY KEY,
  org TEXT NOT NULL REFERENCES orgs(slug),
  -- `orgs.id` at the start. The new holder gets `new_org_id`.
  org_id TEXT NOT NULL,
  started_by TEXT NOT NULL REFERENCES users(id),
  -- The account the owner named, by the provider's permanent id. It may never
  -- have signed in here.
  to_provider TEXT NOT NULL,
  to_subject TEXT NOT NULL,
  to_login TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  -- The last moment to approve.
  expires_at INTEGER NOT NULL,
  -- These four are set when the new holder approves.
  to_user TEXT REFERENCES users(id),
  proof TEXT,
  approved_at INTEGER,
  finish_at INTEGER,
  ended_at INTEGER,
  -- `void` is a transfer that stopped being possible, for example because the
  -- person who started it is no longer an owner.
  outcome TEXT CHECK (outcome IN ('done', 'cancelled', 'declined', 'stopped', 'expired', 'void')),
  new_org_id TEXT,
  CHECK ((ended_at IS NULL) = (outcome IS NULL))
) STRICT;
CREATE UNIQUE INDEX org_transfers_open ON org_transfers(org) WHERE ended_at IS NULL;
CREATE INDEX org_transfers_by_receiver ON org_transfers(to_provider, to_subject);
CREATE INDEX org_transfers_by_starter ON org_transfers(started_by, started_at);
