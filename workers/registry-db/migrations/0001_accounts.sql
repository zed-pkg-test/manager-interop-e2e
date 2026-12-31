-- Accounts, ownership and the package catalogue for the registry Workers.
-- Times are Unix seconds. Secrets are stored only as SHA-256 hex.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  login TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  disabled_at INTEGER
) STRICT;

-- `subject` is the provider's permanent id. A GitHub login can be renamed and
-- then taken by someone else, so it never identifies an account.
CREATE TABLE identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  login TEXT NOT NULL,
  PRIMARY KEY (provider, subject)
) STRICT;

CREATE TABLE sessions (
  token_sha256 TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;
CREATE INDEX sessions_by_expiry ON sessions(expires_at);

CREATE TABLE orgs (
  slug TEXT PRIMARY KEY,
  -- What a repository names in its verification file. A later holder of the
  -- same slug gets another id.
  id TEXT NOT NULL UNIQUE,
  -- The slug with `_` written as `-`, so `a-b` and `a_b` cannot both exist.
  collision_key TEXT NOT NULL UNIQUE,
  created_by TEXT REFERENCES users(id),
  created_at INTEGER NOT NULL,
  -- Proof of ownership, such as `github:123` or `dns:acme.com`.
  verified_by TEXT
) STRICT;

CREATE TABLE org_members (
  org TEXT NOT NULL REFERENCES orgs(slug),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'publisher')),
  PRIMARY KEY (org, user_id)
) STRICT;
CREATE INDEX org_members_by_user ON org_members(user_id);

CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_sha256 TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  -- NULL means every org the user belongs to.
  org TEXT REFERENCES orgs(slug),
  -- Some of `upload`, `yank` and `claim`, separated by spaces.
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
) STRICT;
CREATE INDEX tokens_by_user ON tokens(user_id);

-- `name` is the path segment: `project.name`, or `name` for an older
-- two-level package.
CREATE TABLE packages (
  org TEXT NOT NULL REFERENCES orgs(slug),
  name TEXT NOT NULL,
  collision_key TEXT NOT NULL,
  description TEXT,
  repo_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (org, name),
  UNIQUE (org, collision_key)
) STRICT;
CREATE INDEX packages_by_update ON packages(updated_at DESC);

CREATE TABLE versions (
  org TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  -- `orgs.id` at the time, because a slug can get another holder.
  org_id TEXT,
  -- How the publisher's hold on the repository was checked. `none` is a
  -- version from before these checks.
  repo_check TEXT NOT NULL CHECK (repo_check IN ('proven', 'unchecked_host', 'none', 'operator')),
  -- GitHub's permanent id, for a proven repository.
  repo_id INTEGER,
  -- Both are NULL when the operator credential published it.
  published_by TEXT REFERENCES users(id),
  token_id TEXT REFERENCES tokens(id),
  -- Our clock, not the time the publisher wrote.
  received_at INTEGER NOT NULL,
  yanked INTEGER NOT NULL DEFAULT 0 CHECK (yanked IN (0, 1)),
  PRIMARY KEY (org, name, version),
  FOREIGN KEY (org, name) REFERENCES packages(org, name)
) STRICT;
CREATE INDEX versions_by_publisher ON versions(published_by, received_at);

CREATE TABLE audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  org TEXT,
  subject TEXT NOT NULL
) STRICT;
CREATE INDEX audit_log_by_org ON audit_log(org, seq DESC);
