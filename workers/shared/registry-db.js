/**
 * Accounts and ownership in D1.
 *
 * D1 decides who may write. R2 still decides whether a version exists,
 * because its create-if-absent write is the one atomic claim, and installs
 * read only R2. So an outage here stops publishing and never installs.
 */

import { isOtherRegistryName } from "./native-registry-catalog.js";
import { collisionKey, isLevel, splitPackageSegment } from "./package-segment.js";
import { TOP_LEVEL_DOMAINS } from "./top-level-domains.js";

export const TOKEN_PREFIX = "zpkg_";
export const SESSION_SECONDS = 14 * 24 * 3600;
/** How long after signing in a person may claim with that proof. */
export const PROOF_SECONDS = 3600;
export const MAX_TOKEN_DAYS = 365;
export const MAX_ACTIVE_TOKENS = 50;
export const MAX_ORGS_PER_USER = 10;
/** What one account may publish in 24 hours. */
export const MAX_DAILY_VERSIONS = 200;
export const MAX_DAILY_BYTES = 1024 ** 3;
export const TOKEN_SCOPES = ["upload", "yank", "claim"];

/**
 * Names that would read as ours, as a toolchain library, as a package manager,
 * or as a well-known host. Every two-letter name is reserved too, because each
 * could be a country's domain. The names of other registries are in
 * `isOtherRegistryName`, and domain endings in `TOP_LEVEL_DOMAINS`.
 */
const RESERVED_ORGS = new Set([
  "admin", "alloc", "api", "atto", "atto-lang", "attolang", "cargo", "core", "crates", "crates-io",
  "go", "maven", "npm", "nuget", "official", "ores", "pip", "pypi", "root", "rubygems", "std",
  "support", "system", "zed", "zed-pkg", "zpkg", "zpkg-net",
  "bitbucket", "cloudflare", "codeberg", "docker", "github", "gitlab", "google", "sourceforge",
  "localhost", "www",
]);

function isReservedOrg(key) {
  const name = key.replace(/-+/g, "-").replace(/-$/, "");
  return name.length <= 2 || RESERVED_ORGS.has(name) || isOtherRegistryName(name)
    || TOP_LEVEL_DOMAINS.has(name) || key.startsWith("xn--");
}

export const unixNow = () => Math.floor(Date.now() / 1000);

export async function sha256Text(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function randomSecret(prefix = "") {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const text = btoa(String.fromCharCode(...bytes));
  return prefix + text.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function audit(db, now, actor, action, org, subject) {
  return db
    .prepare("INSERT INTO audit_log (at, actor, action, org, subject) VALUES (?, ?, ?, ?, ?)")
    .bind(now, actor, action, org, subject);
}

/** Find or create the account for a provider's permanent id. */
export async function signIn(db, { provider, subject, login }, now = unixNow()) {
  const find = () =>
    db
      .prepare(
        `SELECT u.id, u.disabled_at FROM identities i JOIN users u ON u.id = i.user_id
         WHERE i.provider = ? AND i.subject = ?`,
      )
      .bind(provider, subject)
      .first();
  let user = await find();
  if (!user) {
    const id = crypto.randomUUID();
    try {
      await db.batch([
        db.prepare("INSERT INTO users (id, login, created_at) VALUES (?, ?, ?)").bind(id, login, now),
        db
          .prepare("INSERT INTO identities (provider, subject, user_id, login) VALUES (?, ?, ?, ?)")
          .bind(provider, subject, id, login),
        audit(db, now, id, "user.create", null, `${provider}:${subject}`),
      ]);
    } catch (error) {
      // Two first sign-ins raced. The batch is one transaction, so the loser
      // left nothing behind and the winner's row is there to read.
      user = await find();
      if (!user) throw error;
    }
    user ??= { id, disabled_at: null };
  }
  if (user.disabled_at !== null) return null;
  await db.batch([
    // Whoever had this name before has lost it, also when their proof is still fresh.
    db
      .prepare("DELETE FROM account_proofs WHERE expires_at <= ? OR (provider = ? AND account = ? AND subject <> ?)")
      .bind(now, provider, login.toLowerCase(), subject),
    // Only the name from this sign-in counts, so a renamed account loses the old one.
    db
      .prepare(
        `INSERT INTO account_proofs (user_id, provider, subject, account, expires_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET account = excluded.account, expires_at = excluded.expires_at`,
      )
      .bind(user.id, provider, subject, login.toLowerCase(), now + PROOF_SECONDS),
    db.prepare("UPDATE users SET login = ? WHERE id = ?").bind(login, user.id),
    db
      .prepare("UPDATE identities SET login = ? WHERE provider = ? AND subject = ?")
      .bind(login, provider, subject),
  ]);
  return user.id;
}

export async function createSession(db, userId, now = unixNow()) {
  const secret = randomSecret();
  await db.batch([
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    db
      .prepare("INSERT INTO sessions (token_sha256, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Text(secret), userId, now, now + SESSION_SECONDS),
  ]);
  return secret;
}

export async function sessionUser(db, secret, now = unixNow()) {
  if (!secret) return null;
  return db
    .prepare(
      `SELECT u.id, u.login FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_sha256 = ? AND s.expires_at > ? AND u.disabled_at IS NULL`,
    )
    .bind(await sha256Text(secret), now)
    .first();
}

export async function endSession(db, secret) {
  await db.prepare("DELETE FROM sessions WHERE token_sha256 = ?").bind(await sha256Text(secret)).run();
}

/** Returns the secret once; only its hash is kept. */
export async function createToken(db, userId, { name, org = null, days, scopes }, now = unixNow()) {
  if (typeof name !== "string" || !/^[^\p{C}]{1,64}$/u.test(name.trim())) return { error: "invalid_name" };
  if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) return { error: "invalid_expiry" };
  const granted = TOKEN_SCOPES.filter((scope) => scopes?.includes(scope));
  if (granted.length === 0 || granted.length !== scopes.length) return { error: "invalid_scope" };
  if (org !== null && granted.includes("claim")) return { error: "claim_needs_all_orgs" };
  if (org !== null && !(await memberRole(db, userId, org))) return { error: "not_a_member" };
  const secret = randomSecret(TOKEN_PREFIX);
  const id = crypto.randomUUID();
  // The limit is part of the insert, so parallel requests cannot pass it.
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO tokens (id, user_id, token_sha256, name, org, created_at, expires_at, scopes)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?9
         WHERE (SELECT count(*) FROM tokens
                WHERE user_id = ?2 AND revoked_at IS NULL AND expires_at > ?6) < ?8`,
      )
      .bind(id, userId, await sha256Text(secret), name.trim(), org, now, now + days * 86400, MAX_ACTIVE_TOKENS, granted.join(" ")),
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?1, ?2, 'token.create', ?3, ?4 WHERE EXISTS (SELECT 1 FROM tokens WHERE id = ?4)`,
      )
      .bind(now, userId, org, id),
  ]);
  return inserted.meta.changes === 1 ? { id, secret } : { error: "too_many_tokens" };
}

export async function revokeToken(db, userId, id, now = unixNow()) {
  const result = await db
    .prepare("UPDATE tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
    .bind(now, id, userId)
    .run();
  if (result.meta.changes !== 1) return false;
  await audit(db, now, userId, "token.revoke", null, id).run();
  return true;
}

export async function tokenPrincipal(db, secret, now = unixNow()) {
  if (typeof secret !== "string" || !secret.startsWith(TOKEN_PREFIX) || secret.length > 128) return null;
  const row = await db
    .prepare(
      `SELECT t.id AS tokenId, t.org AS tokenOrg, t.scopes, u.id AS userId FROM tokens t JOIN users u ON u.id = t.user_id
       WHERE t.token_sha256 = ? AND t.expires_at > ? AND t.revoked_at IS NULL AND u.disabled_at IS NULL`,
    )
    .bind(await sha256Text(secret), now)
    .first();
  return row && { ...row, scopes: row.scopes.split(" ") };
}

export async function memberRole(db, userId, org) {
  const row = await db
    .prepare("SELECT role FROM org_members WHERE org = ? AND user_id = ?")
    .bind(org, userId)
    .first();
  return row?.role ?? null;
}

export async function hasMembers(db, org) {
  return (await db.prepare("SELECT 1 FROM org_members WHERE org = ? LIMIT 1").bind(org).first()) !== null;
}

/** SQL that counts towards MAX_ORGS_PER_USER. Names the operator gave do not. `user` is SQL too. */
export const orgsHeldBy = (user) =>
  `(SELECT count(*) FROM org_members held JOIN orgs o ON o.slug = held.org
    WHERE held.user_id = ${user} AND held.role = 'owner' AND o.verified_by IS NOT 'operator')`;

/** Whether this token may change packages in `org`. */
export async function mayWrite(db, principal, org) {
  if (principal.tokenOrg !== null && principal.tokenOrg !== org) return false;
  return (await memberRole(db, principal.userId, org)) !== null;
}

export async function orgId(db, org) {
  return (await db.prepare("SELECT id FROM orgs WHERE slug = ?").bind(org).first())?.id ?? null;
}

/** Replace what this sign-in proved besides the person's own account. */
export async function saveGithubOrgs(db, userId, ownId, orgs, now = unixNow()) {
  const owned = JSON.stringify(orgs.map(({ id, login }) => ({ id: String(id), account: login.toLowerCase() })));
  await db.batch([
    // The person's earlier list, and what anyone proved about a name before it changed hands.
    db
      .prepare(
        `DELETE FROM account_proofs WHERE provider = 'github' AND (
           (user_id = ?1 AND subject <> ?2)
           OR EXISTS (SELECT 1 FROM json_each(?3)
                      WHERE value ->> 'account' = account_proofs.account AND value ->> 'id' <> account_proofs.subject))`,
      )
      .bind(userId, ownId, owned),
    // One statement for all of them: D1 limits how many a request may run.
    db
      .prepare(
        `INSERT OR REPLACE INTO account_proofs (user_id, provider, subject, account, expires_at)
         SELECT ?1, 'github', value ->> 'id', value ->> 'account', ?2 FROM json_each(?3)`,
      )
      .bind(userId, now + PROOF_SECONDS, owned),
  ]);
}

/** The accounts this person has just proved, as `{ provider, account }`. */
export async function freshProofs(db, userId, now = unixNow()) {
  const { results } = await db
    .prepare("SELECT provider, account FROM account_proofs WHERE user_id = ? AND expires_at > ? ORDER BY account")
    .bind(userId, now)
    .all();
  return results;
}

/**
 * SQL for the fresh proof that `user` controls the account an org name belongs
 * to, as `proof` in the form of `orgs.verified_by`. No row means no proof. The
 * arguments are SQL; `key` is the org's collision key. Claims and transfers
 * both decide by this.
 */
export const provenBy = (user, key, now) =>
  `SELECT provider || ':' || subject AS proof FROM account_proofs
   WHERE user_id = ${user} AND provider = 'github' AND account = ${key} AND expires_at > ${now} LIMIT 1`;

/**
 * Claim an org. `foo` belongs to github.com/foo, so it takes a fresh proof of
 * that account, or of being an owner of that GitHub organization. `foo_bar`
 * belongs to github.com/foo-bar, because only GitHub accounts that a company
 * manages have a `_`, and those cannot claim a name. The org stays with its
 * owner when the GitHub account is renamed or deleted later: whoever has the
 * name next must not get the packages. `verified_by` keeps the account's
 * permanent id.
 *
 * `hasPackages(org)` reports packages that predate accounts. Such an org has a
 * real owner whom D1 does not know, so a stranger must not be able to take it.
 */
export async function claimOrg(db, userId, org, hasPackages, now = unixNow()) {
  if (!isLevel(org)) return { error: "invalid_org" };
  const key = collisionKey(org);
  if (isReservedOrg(key)) return { error: "org_reserved" };
  const existing = await db
    .prepare("SELECT slug FROM orgs WHERE collision_key = ?")
    .bind(key)
    .first();
  if (existing) {
    if (existing.slug === org && (await memberRole(db, userId, org)) === "owner") {
      return { slug: org, created: false };
    }
    return { error: "org_taken", slug: existing.slug };
  }
  if (await hasPackages(org)) return { error: "org_has_packages" };
  // Checked again by the insert, which has the last word.
  const proven = await db.prepare(provenBy("?1", "?2", "?3")).bind(userId, key, now).first();
  if (!proven) return { error: "org_unproven" };
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO orgs (slug, collision_key, created_by, created_at, id, verified_by)
         SELECT ?1, ?2, ?3, ?4, ?6, proof FROM (${provenBy("?3", "?2", "?4")})
         WHERE ${orgsHeldBy("?3")} < ?5
         ON CONFLICT DO NOTHING`,
      )
      .bind(org, key, userId, now, MAX_ORGS_PER_USER, crypto.randomUUID()),
    // Both read back the row just inserted, so a lost race or a reached limit
    // grants nothing. The audit entry goes first, while no owner exists yet.
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?1, ?2, 'org.claim', ?3, ?3 FROM orgs
         WHERE slug = ?3 AND created_by = ?2 AND NOT EXISTS (SELECT 1 FROM org_members WHERE org = ?3)`,
      )
      .bind(now, userId, org),
    db
      .prepare(
        `INSERT INTO org_members (org, user_id, role)
         SELECT slug, created_by, 'owner' FROM orgs WHERE slug = ?1 AND created_by = ?2
         ON CONFLICT DO NOTHING`,
      )
      .bind(org, userId),
  ]);
  if (inserted.meta.changes === 1) return { slug: org, created: true };
  const winner = await db.prepare("SELECT slug FROM orgs WHERE collision_key = ?").bind(key).first();
  return winner ? { error: "org_taken", slug: winner.slug } : { error: "too_many_orgs" };
}

/**
 * Reserve the package name before anything is uploaded. Returns null, or the
 * existing org or package whose spelling differs only in `-` and `_`.
 *
 * The operator credential may publish to an org nobody has claimed. That
 * records the org without an owner, so nobody can claim it afterwards.
 */
export async function reservePackage(db, principal, org, name, now = unixNow()) {
  if (principal.operator) {
    await db
      .prepare("INSERT INTO orgs (slug, collision_key, created_at, id) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(org, collisionKey(org), now, crypto.randomUUID())
      .run();
    const holder = await db
      .prepare("SELECT slug FROM orgs WHERE collision_key = ?")
      .bind(collisionKey(org))
      .first();
    if (holder.slug !== org) return holder.slug;
  }
  await db
    .prepare(
      `INSERT INTO packages (org, name, collision_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
    )
    .bind(org, name, collisionKey(name), now, now)
    .run();
  const holder = await db
    .prepare("SELECT name FROM packages WHERE org = ? AND collision_key = ?")
    .bind(org, collisionKey(name))
    .first();
  return holder.name === name ? null : holder.name;
}

/** Parallel uploads can pass this a little; it only has to stop a flood. */
export async function overDailyLimit(db, userId, size, now = unixNow()) {
  const { versions, bytes } = await db
    .prepare(
      `SELECT count(*) AS versions, coalesce(sum(size), 0) AS bytes FROM versions
       WHERE published_by = ? AND received_at > ?`,
    )
    .bind(userId, now - 86400)
    .first();
  return versions >= MAX_DAILY_VERSIONS || bytes + size > MAX_DAILY_BYTES;
}

/**
 * Record a version that R2 already holds. Safe to repeat. `record` is what R2
 * keeps beside the version; a version from before accounts has only its time.
 */
export async function recordVersion(db, { org, name, version }, metadata, record) {
  const received = Math.floor(Date.parse(record.receivedAt) / 1000);
  const isNew = "NOT EXISTS (SELECT 1 FROM versions WHERE org = ?1 AND name = ?2 AND version = ?3)";
  // The version row goes last, so the first two statements still see whether
  // it is new. The batch is one transaction.
  await db.batch([
    db
      .prepare(
        `INSERT INTO audit_log (at, actor, action, org, subject)
         SELECT ?4, ?5, 'version.publish', ?1, ?2 || '@' || ?3 WHERE ${isNew}`,
      )
      .bind(org, name, version, received, record.userId ?? "operator"),
    db
      .prepare(
        `UPDATE packages SET description = ?4, repo_url = ?5, updated_at = ?6
         WHERE org = ?1 AND name = ?2 AND ${isNew}`,
      )
      .bind(org, name, version, metadata.package?.description ?? null, metadata.package?.repo_url ?? null, received),
    db
      .prepare(
        `INSERT INTO versions (org, name, version, sha256, size, org_id, repo_check, repo_id,
           published_by, token_id, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .bind(
        org, name, version, metadata.sha256, metadata.size, record.orgId ?? null, record.repoCheck ?? "none",
        record.repoId === undefined ? null : Number(record.repoId), record.userId ?? null, record.tokenId ?? null, received,
      ),
  ]);
}

export async function wasRemoved(db, { org, name, version }) {
  const row = await db
    .prepare("SELECT removed_at FROM versions WHERE org = ? AND name = ? AND version = ?")
    .bind(org, name, version)
    .first();
  return row !== null && row.removed_at !== null;
}

/** False for an account that is switched off or does not exist. */
export async function isActiveUser(db, userId) {
  return (await db.prepare("SELECT 1 FROM users WHERE id = ? AND disabled_at IS NULL").bind(userId).first()) !== null;
}

export async function recordYank(db, principal, { org, name, version }, yanked, now = unixNow()) {
  await db.batch([
    db
      .prepare("UPDATE versions SET yanked = ? WHERE org = ? AND name = ? AND version = ?")
      .bind(yanked ? 1 : 0, org, name, version),
    audit(db, now, principal.userId ?? "operator", yanked ? "version.yank" : "version.unyank", org, `${name}@${version}`),
  ]);
}

/** Published versions after `after`, oldest first, without those taken down. `next` is null at the end. */
export async function listChanges(db, after, limit) {
  const { results } = await db
    .prepare(
      `SELECT rowid AS seq, org, name, version, sha256, size, yanked FROM versions
       WHERE rowid > ? AND removed_at IS NULL ORDER BY rowid LIMIT ?`,
    )
    .bind(after, limit)
    .all();
  return {
    items: results
      .filter((row) => !isOtherRegistryName(row.org))
      .map((row) => ({ ...row, yanked: row.yanked === 1 })),
    next: results.length === limit ? results.at(-1).seq : null,
  };
}

/** Packages with at least one version, newest first, optionally matching `query`. */
export async function searchPackages(db, query, limit, offset = 0) {
  const pattern = `%${query.replace(/[\\%_]/g, "\\$&")}%`;
  const where = `EXISTS (SELECT 1 FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0)
    AND (p.org || '/' || p.name LIKE ?1 ESCAPE '\\' OR p.description LIKE ?1 ESCAPE '\\')`;
  const [items, total] = await db.batch([
    db
      .prepare(
        `SELECT p.org, p.name, p.description,
           (SELECT v.version FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.yanked = 0
            ORDER BY v.received_at DESC, v.rowid DESC LIMIT 1) AS latest
         FROM packages p WHERE ${where} ORDER BY p.updated_at DESC, p.org, p.name LIMIT ?2 OFFSET ?3`,
      )
      .bind(pattern, limit, offset),
    db.prepare(`SELECT count(*) AS n FROM packages p WHERE ${where}`).bind(pattern),
  ]);
  const shown = items.results.filter((row) => !isOtherRegistryName(row.org));
  return {
    items: shown.map(({ org, name, ...rest }) =>
      Object.fromEntries(
        Object.entries({ org, ...splitPackageSegment(name), ...rest }).filter(([, value]) => value !== null),
      ),
    ),
    total: total.results[0].n - (items.results.length - shown.length),
  };
}

export async function accountOverview(db, userId, now = unixNow()) {
  const [orgs, tokens] = await db.batch([
    db
      .prepare(
        `SELECT m.org, m.role, o.verified_by FROM org_members m JOIN orgs o ON o.slug = m.org
         WHERE m.user_id = ? ORDER BY m.org`,
      )
      .bind(userId),
    db
      .prepare(
        `SELECT id, name, org, scopes, expires_at FROM tokens
         WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC`,
      )
      .bind(userId, now),
  ]);
  return { orgs: orgs.results, tokens: tokens.results };
}

export const PACKAGES_PER_PAGE = 50;

/** Packages in all orgs of this person, the last changed first. */
export async function packagesOfUser(db, userId, offset) {
  const { results } = await db
    .prepare(
      `SELECT p.org, p.name, p.description, p.updated_at,
         (SELECT count(*) FROM versions v WHERE v.org = p.org AND v.name = p.name AND v.removed_at IS NULL) AS versions
       FROM org_members m JOIN packages p ON p.org = m.org
       WHERE m.user_id = ? ORDER BY p.updated_at DESC, p.org, p.name LIMIT ? OFFSET ?`,
    )
    .bind(userId, PACKAGES_PER_PAGE + 1, offset)
    .all();
  return { items: results.slice(0, PACKAGES_PER_PAGE), more: results.length > PACKAGES_PER_PAGE };
}

/** One package with its last 200 versions, or null unless this person belongs to its org. */
export async function packageOfUser(db, userId, org, name) {
  const [found, versions] = await db.batch([
    db
      .prepare(
        `SELECT p.org, p.name, p.description, p.repo_url FROM packages p JOIN org_members m ON m.org = p.org
         WHERE m.user_id = ? AND p.org = ? AND p.name = ?`,
      )
      .bind(userId, org, name),
    db
      .prepare(
        `SELECT v.version, v.size, v.received_at, v.yanked, u.login AS publisher
         FROM versions v JOIN org_members m ON m.org = v.org LEFT JOIN users u ON u.id = v.published_by
         WHERE m.user_id = ? AND v.org = ? AND v.name = ? AND v.removed_at IS NULL
         ORDER BY v.received_at DESC, v.rowid DESC LIMIT 200`,
      )
      .bind(userId, org, name),
  ]);
  return found.results.length === 1 ? { ...found.results[0], versions: versions.results } : null;
}

/** An org with its members and latest changes, or null unless this person belongs to it. */
export async function orgOfUser(db, userId, org) {
  const belongs = "EXISTS (SELECT 1 FROM org_members WHERE org = ?1 AND user_id = ?2)";
  const [found, members, activity] = await db.batch([
    db.prepare(`SELECT slug, id, verified_by FROM orgs WHERE slug = ?1 AND ${belongs}`).bind(org, userId),
    db
      .prepare(
        `SELECT u.login, m.role FROM org_members m JOIN users u ON u.id = m.user_id
         WHERE m.org = ?1 AND ${belongs} ORDER BY m.role, u.login`,
      )
      .bind(org, userId),
    db
      .prepare(
        `SELECT a.at, a.action, a.subject, coalesce(u.login, a.actor) AS actor
         FROM audit_log a LEFT JOIN users u ON u.id = a.actor
         WHERE a.org = ?1 AND ${belongs} ORDER BY a.seq DESC LIMIT 50`,
      )
      .bind(org, userId),
  ]);
  if (found.results.length !== 1) return null;
  return { ...found.results[0], members: members.results, activity: activity.results };
}
