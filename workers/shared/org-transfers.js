/**
 * Handing an org to somebody else.
 *
 * An owner names the new holder. That person proves the org's name, as for a
 * claim, and approves within five days. Then both sides have a week in which
 * either can still stop it, because a thief with a stolen account could
 * otherwise give an org away in minutes. Until `finishTransfers` runs,
 * nothing about the org changes.
 *
 * The statement that changes a transfer checks everything again. The reads
 * before it only say why something is refused.
 */

import { MAX_ORGS_PER_USER, memberRole, orgsHeldBy, provenBy, sha256Text, unixNow } from "./registry-db.js";

const DAY = 86400;
export const APPROVE_SECONDS = 5 * DAY;
export const WAIT_SECONDS = 7 * DAY;
/** After a transfer, how long the org stays put, so that a wrong one can be reversed. */
export const REST_SECONDS = 30 * DAY;
export const MAX_DAILY_STARTS = 5;

const isActive = (user) => `EXISTS (SELECT 1 FROM users WHERE id = ${user} AND disabled_at IS NULL)`;
const isOwner = (user, org) =>
  `EXISTS (SELECT 1 FROM org_members WHERE org = ${org} AND user_id = ${user} AND role = 'owner')`;
/** `t` is the transfer. Whoever approved it stays its receiver, also when the named account moves. */
const isReceiver = (user) =>
  `(t.to_user = ${user} OR (t.to_user IS NULL AND EXISTS (SELECT 1 FROM identities
    WHERE provider = t.to_provider AND subject = t.to_subject AND user_id = ${user})))`;
/** Still the org that was offered, by somebody who may still offer it. */
const STILL_OFFERED = `${isOwner("t.started_by", "t.org")} AND ${isActive("t.started_by")}
  AND EXISTS (SELECT 1 FROM orgs WHERE slug = t.org AND id = t.org_id)`;

/** Write `action` to the log for each transfer that `where` finds. `actor` is SQL. */
function log(db, now, action, actor, where, ...values) {
  return db
    .prepare(
      `INSERT INTO audit_log (at, actor, action, org, subject)
       SELECT ?1, ${actor}, ${action}, t.org, t.to_provider || ':' || t.to_login FROM org_transfers t WHERE ${where}`,
    )
    .bind(now, ...values);
}

/** Close requests that nobody answered in time. */
function expire(db, now) {
  const late = "t.ended_at IS NULL AND t.approved_at IS NULL AND t.expires_at <= ?1";
  return [
    log(db, now, "'org.transfer.expired'", "t.started_by", late),
    db.prepare(`UPDATE org_transfers AS t SET ended_at = t.expires_at, outcome = 'expired' WHERE ${late}`).bind(now),
  ];
}

/** `to` is the named account: its provider, permanent id and present name. */
export async function startTransfer(db, userId, org, to, now = unixNow()) {
  await db.batch(expire(db, now));
  const found = await db
    .prepare(
      `SELECT o.verified_by, ${isOwner("?2", "o.slug")} AS owner,
         EXISTS (SELECT 1 FROM org_transfers WHERE org = ?1 AND ended_at IS NULL) AS open,
         EXISTS (SELECT 1 FROM org_transfers WHERE org = ?1 AND outcome = 'done' AND ended_at > ?3) AS resting,
         EXISTS (SELECT 1 FROM identities WHERE provider = ?4 AND subject = ?5 AND user_id = ?2) AS self
       FROM orgs o WHERE o.slug = ?1`,
    )
    .bind(org, userId, now - REST_SECONDS, to.provider, to.subject)
    .first();
  if (!found?.owner) return { error: "not_an_owner" };
  if (found.verified_by === null || found.verified_by === "operator") return { error: "operator_only" };
  if (found.self) return { error: "already_yours" };
  if (found.open) return { error: "transfer_open" };
  if (found.resting) return { error: "transferred_recently" };
  const id = crypto.randomUUID();
  const [inserted] = await db.batch([
    db
      .prepare(
        `INSERT INTO org_transfers (id, org, org_id, started_by, to_provider, to_subject, to_login, started_at, expires_at)
         SELECT ?1, o.slug, o.id, ?3, ?4, ?5, ?6, ?7, ?8 FROM orgs o
         WHERE o.slug = ?2 AND o.verified_by <> 'operator' AND ${isOwner("?3", "?2")} AND ${isActive("?3")}
           AND NOT EXISTS (SELECT 1 FROM org_transfers WHERE org = ?2 AND outcome = 'done' AND ended_at > ?9)
           AND (SELECT count(*) FROM org_transfers WHERE started_by = ?3 AND started_at > ?10) < ?11
         ON CONFLICT DO NOTHING`,
      )
      .bind(id, org, userId, to.provider, to.subject, to.login, now, now + APPROVE_SECONDS, now - REST_SECONDS, now - DAY, MAX_DAILY_STARTS),
    log(db, now, "'org.transfer.start'", "t.started_by", "t.id = ?2", id),
  ]);
  if (inserted.meta.changes === 1) return { id };
  const open = await db.prepare("SELECT 1 FROM org_transfers WHERE org = ? AND ended_at IS NULL").bind(org).first();
  return { error: open ? "transfer_open" : "too_many_transfers" };
}

/**
 * The named person agrees. They need a fresh proof of the org's name, so an
 * org never points to an account that its holder does not have.
 *
 * Nobody depends on an org that never had a version, so that one is due at once.
 */
export async function approveTransfer(db, userId, id, now = unixNow()) {
  const waiting = `t.id = ?2 AND t.ended_at IS NULL AND t.approved_at IS NULL AND t.expires_at > ?1
    AND ${isReceiver("?3")} AND ${isActive("?3")}`;
  const proof = `(${provenBy("?3", "(SELECT collision_key FROM orgs WHERE slug = t.org)", "?1")})`;
  const found = await db
    .prepare(
      `SELECT ${proof} IS NOT NULL AS proven, ${STILL_OFFERED} AS offered, ${orgsHeldBy("?3")} AS held
       FROM org_transfers t WHERE ${waiting}`,
    )
    .bind(now, id, userId)
    .first();
  if (!found) return { error: "no_such_transfer" };
  if (!found.offered) return { error: "no_longer_offered" };
  if (found.held >= MAX_ORGS_PER_USER) return { error: "too_many_orgs" };
  if (!found.proven) return { error: "org_unproven" };
  const allowed = `${waiting} AND ${STILL_OFFERED} AND ${proof} IS NOT NULL AND ${orgsHeldBy("?3")} < ?4`;
  const [, updated] = await db.batch([
    log(db, now, "'org.transfer.approve'", "?3", allowed, id, userId, MAX_ORGS_PER_USER),
    db
      .prepare(
        `UPDATE org_transfers AS t SET to_user = ?3, approved_at = ?1, proof = ${proof},
           finish_at = ?1 + CASE WHEN EXISTS (SELECT 1 FROM versions WHERE org = t.org) THEN ?5 ELSE 0 END
         WHERE ${allowed}`,
      )
      .bind(now, id, userId, MAX_ORGS_PER_USER, WAIT_SECONDS),
  ]);
  if (updated.meta.changes !== 1) return { error: "no_such_transfer" };
  const { finish_at: finishAt } = await db.prepare("SELECT finish_at FROM org_transfers WHERE id = ?").bind(id).first();
  if (finishAt <= now) await finish(db, id, now);
  return { id, finishAt };
}

/** Any owner, or the named person, can end a transfer until it is done. */
export async function endTransfer(db, userId, id, now = unixNow()) {
  const mine = `t.id = ?2 AND t.ended_at IS NULL AND (${isOwner("?3", "t.org")} OR ${isReceiver("?3")}) AND ${isActive("?3")}`;
  const outcome = `CASE WHEN t.approved_at IS NOT NULL THEN 'stopped'
    WHEN ${isOwner("?3", "t.org")} THEN 'cancelled' ELSE 'declined' END`;
  const [, ended] = await db.batch([
    log(db, now, `'org.transfer.' || ${outcome}`, "?3", mine, id, userId),
    db.prepare(`UPDATE org_transfers AS t SET outcome = ${outcome}, ended_at = ?1 WHERE ${mine}`).bind(now, id, userId),
  ]);
  return ended.meta.changes === 1;
}

/** Hand over every org whose waiting time is over. Safe to repeat. Returns how many changed hands. */
export async function finishTransfers(db, now = unixNow()) {
  await db.batch(expire(db, now));
  const { results } = await db
    .prepare("SELECT id FROM org_transfers WHERE ended_at IS NULL AND finish_at <= ? ORDER BY finish_at LIMIT 20")
    .bind(now)
    .all();
  let done = 0;
  for (const { id } of results) done += await finish(db, id, now);
  return done;
}

/**
 * For as long as transfers are switched off: nobody sees a notice or can stop
 * one, so the week starts again. Safe to repeat.
 */
export async function holdTransfers(db, now = unixNow()) {
  await db
    .prepare("UPDATE org_transfers SET finish_at = ?1 WHERE ended_at IS NULL AND finish_at < ?1")
    .bind(now + WAIT_SECONDS)
    .run();
}

async function finish(db, id, now) {
  const newId = crypto.randomUUID();
  // The first statement decides, and is the only one to write `newId`. The
  // others act only if it is there. The batch is one transaction.
  const decided = "SELECT org FROM org_transfers WHERE new_org_id = ?1";
  const [handed] = await db.batch([
    db
      .prepare(
        `UPDATE org_transfers AS t SET new_org_id = ?1, ended_at = ?3, outcome = 'done'
         WHERE t.id = ?2 AND t.ended_at IS NULL AND t.finish_at <= ?3 AND ${STILL_OFFERED}
           AND ${isActive("t.to_user")} AND ${orgsHeldBy("t.to_user")} < ?4`,
      )
      .bind(newId, id, now, MAX_ORGS_PER_USER),
    db.prepare(`UPDATE tokens SET revoked_at = ?2 WHERE org IN (${decided}) AND revoked_at IS NULL`).bind(newId, now),
    db.prepare(`DELETE FROM org_members WHERE org IN (${decided})`).bind(newId),
    db
      .prepare("INSERT INTO org_members (org, user_id, role) SELECT org, to_user, 'owner' FROM org_transfers WHERE new_org_id = ?1")
      .bind(newId),
    // Repositories vouch for an org by its id. Those of the old holder must
    // not vouch for the new one. `created_by` goes too, because `claimOrg`
    // makes that person an owner.
    db
      .prepare(
        `UPDATE orgs SET id = ?1, created_by = NULL, verified_by = (SELECT proof FROM org_transfers WHERE new_org_id = ?1)
         WHERE slug IN (${decided})`,
      )
      .bind(newId),
    log(db, now, "'org.transfer.done'", "t.to_user", "t.new_org_id = ?2", newId),
    // Due, but no longer possible.
    log(db, now, "'org.transfer.void'", "t.started_by", "t.id = ?2 AND t.ended_at IS NULL AND t.finish_at <= ?1", id),
    db
      .prepare("UPDATE org_transfers SET ended_at = ?2, outcome = 'void' WHERE id = ?1 AND ended_at IS NULL AND finish_at <= ?2")
      .bind(id, now),
  ]);
  return handed.meta.changes;
}

/**
 * Whether an upload may still be stored. It can take a while, and the org may
 * have changed hands since the token was first checked.
 */
export async function stillMayPublish(db, { userId, tokenId }, org, orgId, now = unixNow()) {
  const row = await db
    .prepare(
      `SELECT 1 FROM orgs o JOIN org_members m ON m.org = o.slug JOIN tokens t ON t.user_id = m.user_id
       WHERE o.slug = ?1 AND o.id = ?2 AND m.user_id = ?3 AND ${isActive("?3")}
         AND t.id = ?4 AND t.revoked_at IS NULL AND t.expires_at > ?5`,
    )
    .bind(org, orgId, userId, tokenId, now)
    .first();
  return row !== null;
}

/** Whether this session began in the last few minutes, for steps a stolen cookie must not be enough for. */
export async function signedInWithin(db, secret, seconds, now = unixNow()) {
  if (!secret) return false;
  const row = await db
    .prepare("SELECT 1 FROM sessions WHERE token_sha256 = ? AND created_at > ? AND expires_at > ?")
    .bind(await sha256Text(secret), now - seconds, now)
    .first();
  return row !== null;
}

const DETAILS = `t.id, t.org, t.to_provider, t.to_login, t.started_at, t.expires_at, t.approved_at, t.finish_at, t.ended_at, t.outcome,
  (SELECT login FROM users WHERE id = t.started_by) AS from_login, ${isReceiver("?1")} AS receiving,
  (${STILL_OFFERED}) AS offered`;
/** An owner sees the org's open transfer. The two people of a transfer see it afterwards too. */
const MAY_SEE = `(${isReceiver("?1")} OR t.started_by = ?1 OR (t.ended_at IS NULL AND ${isOwner("?1", "t.org")}))`;
/** An unanswered request is over at its deadline, even before the schedule closes it. */
function present(row, now) {
  const receiving = row.receiving === 1;
  const late = row.outcome === null && row.approved_at === null && row.expires_at <= now;
  return { ...row, receiving, offered: row.offered === 1, ...(late && { outcome: "expired", ended_at: row.expires_at }) };
}

/**
 * An offer to this person that they have not taken up. Strangers can make
 * these, so they must never push anything else off a page.
 */
const IS_OFFER = "(t.to_user IS NULL AND t.started_by <> ?1 AND NOT " + isOwner("?1", "t.org") + ")";

/** This person's transfers: those of their own orgs first, then offers to them, the newest first. */
export async function transfersOf(db, userId, now = unixNow()) {
  const { results } = await db
    .prepare(
      `SELECT ${DETAILS} FROM org_transfers t WHERE ${MAY_SEE}
       ORDER BY ${IS_OFFER}, t.started_at DESC, t.rowid DESC LIMIT 50`,
    )
    .bind(userId)
    .all();
  return results.map((row) => present(row, now));
}

const MAX_OFFER_NOTICES = 3;

/** Those to tell this person about on every page: all that concern an org of theirs, and a few offers. */
export async function noticesFor(db, userId, now = unixNow()) {
  const current = `((t.ended_at IS NULL AND (t.approved_at IS NOT NULL OR t.expires_at > ?2))
    OR (t.outcome = 'done' AND t.ended_at > ?2 - ${REST_SECONDS}))`;
  const some = (which, limit) =>
    db
      .prepare(`SELECT ${DETAILS} FROM org_transfers t WHERE ${MAY_SEE} AND ${current} AND ${which} ORDER BY t.started_at DESC ${limit}`)
      .bind(userId, now);
  const [own, offers] = await db.batch([some(`NOT ${IS_OFFER}`, ""), some(IS_OFFER, `LIMIT ${MAX_OFFER_NOTICES}`)]);
  return [...own.results, ...offers.results].map((row) => present(row, now));
}

/** What an owner would hand over, or null for anybody else. */
export async function offerOf(db, userId, org) {
  return (await memberRole(db, userId, org)) === "owner" ? contentsOf(db, org) : null;
}

async function contentsOf(db, org) {
  const [packages, members, versions] = await db.batch([
    db.prepare("SELECT name FROM packages WHERE org = ? ORDER BY name").bind(org),
    db.prepare("SELECT u.login, m.role FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org = ? ORDER BY m.role, u.login").bind(org),
    db.prepare("SELECT 1 FROM versions WHERE org = ? LIMIT 1").bind(org),
  ]);
  return { org, packages: packages.results.map(({ name }) => name), members: members.results, published: versions.results.length > 0 };
}

/** One transfer, or null unless this person has to do with it. While it waits for their answer, also what they would get. */
export async function transferFor(db, userId, id, now = unixNow()) {
  const row = await db.prepare(`SELECT ${DETAILS} FROM org_transfers t WHERE t.id = ?2 AND ${MAY_SEE}`).bind(userId, id).first();
  if (!row) return null;
  const transfer = present(row, now);
  if (transfer.outcome !== null || !transfer.receiving || transfer.approved_at !== null) return transfer;
  const [contents, [proof, tokens]] = await Promise.all([
    contentsOf(db, transfer.org),
    db.batch([
      db.prepare(provenBy("?1", "(SELECT collision_key FROM orgs WHERE slug = ?2)", "?3")).bind(userId, transfer.org, now),
      db
        .prepare("SELECT name FROM tokens WHERE user_id = ? AND org IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY name")
        .bind(userId, now),
    ]),
  ]);
  return { ...transfer, ...contents, proven: proof.results.length > 0, tokens: tokens.results.map(({ name }) => name) };
}
