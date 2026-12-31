-- Which accounts elsewhere a person has just shown to be theirs. Only a fresh
-- proof lets them claim an org. Like sessions, these are not in the backup.
CREATE TABLE account_proofs (
  user_id TEXT NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL,
  -- The provider's permanent id of the account.
  subject TEXT NOT NULL,
  -- Its name there at the time, in lower case. Names can change hands.
  account TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider, subject)
) STRICT;
CREATE INDEX account_proofs_by_expiry ON account_proofs(expires_at);
