import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { after, before, beforeEach } from "node:test";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import {
  APPROVE_SECONDS, approveTransfer, endTransfer, finishTransfers, holdTransfers, MAX_DAILY_STARTS, noticesFor, REST_SECONDS, startTransfer,
  stillMayPublish, transferFor, transfersOf, WAIT_SECONDS,
} from "../shared/org-transfers.js";
import { claimOrg, createToken, MAX_ORGS_PER_USER, mayWrite, memberRole, orgId, signIn, tokenPrincipal } from "../shared/registry-db.js";

// The real SQL on a real D1. Each test gets its own people and its own org.

const T0 = 1_800_000_000;
let mf;
let db;
let count = 0;
let org;
let ana;
let bo;

const run = (sql, ...values) => db.prepare(sql).bind(...values).run();
const first = (sql, ...values) => db.prepare(sql).bind(...values).first();
const user = (subject, login, now = T0) => signIn(db, { provider: "github", subject: String(subject), login }, now);
const claim = (person, name, now = T0) => claimOrg(db, person, name, async () => false, now);
const outcome = async (id) => (await first("SELECT outcome FROM org_transfers WHERE id = ?", id)).outcome;
const publishOne = (name) =>
  db.batch([
    db.prepare("INSERT INTO packages VALUES (?, 'net.http', 'net.http', NULL, NULL, 1, 1)").bind(name),
    db.prepare("INSERT INTO versions VALUES (?, 'net.http', '1.0.0', 'aa', 3, 'x', 'none', NULL, NULL, NULL, 5, 0, NULL)").bind(name),
  ]);
/** As if github.com/<name> now belongs to this person. */
const prove = (person, name, now) =>
  run("INSERT OR REPLACE INTO account_proofs VALUES (?, 'github', ?, ?, ?)", person, `new-${name}`, name, now + 60);

/** An org that exists and belongs to nobody in the test. */
async function otherOrg(n) {
  const slug = `other-${count}-${n}`;
  await run("INSERT INTO orgs (slug, id, collision_key, created_at) VALUES (?1, ?1, ?1, 1)", slug);
  return slug;
}

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR),
      modules: true,
      script: "export default {}",
      compatibilityDate: "2026-08-28",
      d1Databases: { DB: "registry" },
    }),
  );
  db = await mf.getD1Database("DB");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await db.prepare(statement).run();
  }
});

after(() => mf?.dispose());

beforeEach(async () => {
  count += 1;
  org = `team-${count}`;
  ana = await user(count * 100, org);
  bo = await user(count * 100 + 1, `bo-${count}`);
  assert.equal((await claim(ana, org)).created, true);
});

const toBo = () => ({ provider: "github", subject: String(count * 100 + 1), login: `bo-${count}` });
const start = (now = T0) => startTransfer(db, ana, org, toBo(), now);

test("both approve, a week passes, and everything moves at once", async () => {
  await publishOne(org);
  const cy = await user(count * 100 + 2, `cy-${count}`);
  await run("INSERT INTO org_members VALUES (?, ?, 'publisher')", org, cy);
  const make = async (person, only) =>
    tokenPrincipal(db, (await createToken(db, person, { name: "t", org: only, days: 90, scopes: ["upload"] }, T0)).secret, T0);
  const [anaHere, anaAll, cyHere, boAll] = [await make(ana, org), await make(ana, null), await make(cy, org), await make(bo, null)];
  const before = await orgId(db, org);

  const { id } = await start();
  await prove(bo, org, T0 + 10);
  assert.deepEqual(await approveTransfer(db, bo, id, T0 + 10), { id, finishAt: T0 + 10 + WAIT_SECONDS });
  assert.equal(await finishTransfers(db, T0 + 9 + WAIT_SECONDS), 0);
  assert.equal(await memberRole(db, ana, org), "owner", "nothing changes before the last step");
  assert.equal(await stillMayPublish(db, anaAll, org, before, T0), true);

  assert.equal(await stillMayPublish(db, anaAll, org, before, T0 + 90 * 86400), false, "an expired token");
  await run("UPDATE users SET disabled_at = 1 WHERE id = ?", ana);
  assert.equal(await stillMayPublish(db, anaAll, org, before, T0), false, "a disabled account");
  await run("UPDATE users SET disabled_at = NULL WHERE id = ?", ana);

  assert.equal(await finishTransfers(db, T0 + 10 + WAIT_SECONDS), 1);
  assert.equal(await finishTransfers(db, T0 + 10 + WAIT_SECONDS), 0, "a repeated run does nothing");
  const { results: members } = await db.prepare("SELECT user_id, role FROM org_members WHERE org = ?").bind(org).all();
  assert.deepEqual(members, [{ user_id: bo, role: "owner" }]);
  const now = await first("SELECT * FROM orgs WHERE slug = ?", org);
  assert.equal(now.verified_by, `github:new-${org}`);
  assert.notEqual(now.id, before);
  assert.equal(now.created_by, null);
  assert.equal(await stillMayPublish(db, anaAll, org, before, T0), false);
  assert.deepEqual(await Promise.all([anaAll, boAll].map((token) => mayWrite(db, token, org))), [false, true]);
  const revoked = async ({ tokenId }) => (await first("SELECT revoked_at FROM tokens WHERE id = ?", tokenId)).revoked_at !== null;
  assert.deepEqual(await Promise.all([anaHere, cyHere, anaAll, boAll].map(revoked)), [true, true, false, false]);
  const { results: log } = await db.prepare("SELECT action, actor FROM audit_log WHERE org = ? AND action LIKE 'org.transfer%' ORDER BY seq").bind(org).all();
  assert.deepEqual(log, [
    { action: "org.transfer.start", actor: ana },
    { action: "org.transfer.approve", actor: bo },
    { action: "org.transfer.done", actor: bo },
  ]);
  assert.equal((await claim(ana, org)).error, "org_taken", "the old holder cannot claim it back");

  const later = T0 + 10 + WAIT_SECONDS;
  const cyAccount = { provider: "github", subject: String(count * 100 + 2), login: "cy" };
  assert.equal((await startTransfer(db, bo, org, cyAccount, later + 60)).error, "transferred_recently");
  assert.ok((await startTransfer(db, bo, org, cyAccount, later + REST_SECONDS)).id);
});

test("an org that never published changes hands on approval", async () => {
  const { id } = await start();
  await prove(bo, org, T0);
  await approveTransfer(db, bo, id, T0);
  assert.equal(await outcome(id), "done");
  assert.equal(await memberRole(db, bo, org), "owner");
});

test("the request ends after five days", async () => {
  const { id } = await start();
  assert.equal((await start(T0 + 60)).error, "transfer_open");
  await prove(bo, org, T0 + APPROVE_SECONDS);
  assert.equal((await approveTransfer(db, bo, id, T0 + APPROVE_SECONDS)).error, "no_such_transfer");
  assert.ok((await start(T0 + APPROVE_SECONDS)).id, "the owner can start again");
  assert.equal(await outcome(id), "expired");
});

test("the receiver needs a fresh proof of the name, and only the named person can approve", async () => {
  const { id } = await start();
  assert.equal((await approveTransfer(db, bo, id, T0)).error, "org_unproven");
  await prove(bo, org, T0 - 60);
  assert.equal((await approveTransfer(db, bo, id, T0)).error, "org_unproven");
  const cy = await user(count * 100 + 2, `cy-${count}`);
  await prove(cy, org, T0);
  assert.equal((await approveTransfer(db, cy, id, T0)).error, "no_such_transfer");
  assert.equal((await approveTransfer(db, ana, id, T0)).error, "no_such_transfer");
  assert.equal(await endTransfer(db, cy, id, T0), false);
});

test("either side can end it, before and after approval", async () => {
  let { id } = await start();
  assert.equal(await endTransfer(db, ana, id, T0), true);
  assert.equal(await outcome(id), "cancelled");
  ({ id } = await start());
  assert.equal(await endTransfer(db, bo, id, T0), true);
  assert.equal(await outcome(id), "declined");
  await publishOne(org);
  for (const person of [ana, bo]) {
    ({ id } = await start());
    await prove(bo, org, T0);
    await approveTransfer(db, bo, id, T0);
    assert.equal(await endTransfer(db, person, id, T0 + 60), true);
    assert.equal(await outcome(id), "stopped");
    assert.equal(await finishTransfers(db, T0 + WAIT_SECONDS), 0);
  }
  assert.equal(await endTransfer(db, ana, id, T0 + 60), false);
  assert.equal(await memberRole(db, ana, org), "owner");
});

test("who may start one", async () => {
  await run("INSERT INTO org_members VALUES (?, ?, 'publisher')", org, bo);
  assert.equal((await startTransfer(db, bo, org, toBo(), T0)).error, "not_an_owner");
  const self = { provider: "github", subject: String(count * 100), login: org };
  assert.equal((await startTransfer(db, ana, org, self, T0)).error, "already_yours");
  for (let n = 0; n < MAX_DAILY_STARTS; n += 1) await endTransfer(db, ana, (await start()).id, T0);
  assert.equal((await start()).error, "too_many_transfers");
  await run("UPDATE orgs SET verified_by = 'operator' WHERE slug = ?", org);
  assert.equal((await start(T0 + 90000)).error, "operator_only");
});

test("a transfer that stopped being possible changes nothing", async () => {
  await publishOne(org);
  const approve = async () => {
    const { id } = await start();
    await prove(bo, org, T0);
    await approveTransfer(db, bo, id, T0);
    return id;
  };
  let id = await approve();
  await run("UPDATE org_members SET role = 'publisher' WHERE org = ?", org);
  assert.equal((await transferFor(db, bo, id, T0)).offered, false);
  assert.equal(await finishTransfers(db, T0 + WAIT_SECONDS), 0);
  assert.equal(await outcome(id), "void");
  await run("UPDATE org_members SET role = 'owner' WHERE org = ?", org);

  id = await approve();
  await run("UPDATE users SET disabled_at = 1 WHERE id = ?", bo);
  assert.equal(await finishTransfers(db, T0 + WAIT_SECONDS), 0);
  assert.equal(await outcome(id), "void");
  assert.equal(await memberRole(db, ana, org), "owner");
  assert.equal(await memberRole(db, bo, org), null);
});

test("the limit counts the orgs a person holds, and a transfer cannot pass it", async () => {
  const { id } = await start();
  for (let n = 0; n < MAX_ORGS_PER_USER; n += 1) {
    await prove(bo, `held-${count}-${n}`, T0);
    assert.equal((await claim(bo, `held-${count}-${n}`)).created, true);
  }
  await prove(bo, `one-more-${count}`, T0);
  assert.equal((await claim(bo, `one-more-${count}`)).error, "too_many_orgs");
  await prove(bo, org, T0);
  assert.equal((await approveTransfer(db, bo, id, T0)).error, "too_many_orgs");
  await run("DELETE FROM org_members WHERE org = ?", `held-${count}-0`);
  await approveTransfer(db, bo, id, T0);
  assert.equal(await outcome(id), "done");
  assert.equal((await claim(bo, `one-more-${count}`)).error, "too_many_orgs");
});

test("offers from strangers cannot push a transfer of your own org out of sight", async () => {
  await publishOne(org);
  const { id } = await start();
  await prove(bo, org, T0);
  await approveTransfer(db, bo, id, T0);
  for (let n = 0; n < 60; n += 1) {
    await run(
      `INSERT INTO org_transfers (id, org, org_id, started_by, to_provider, to_subject, to_login, started_at, expires_at)
       SELECT ?1, slug, id, ?2, 'github', ?3, 'x', ?4, ?5 FROM orgs WHERE slug = ?6`,
      `spam-${count}-${n}`, bo, String(count * 100), T0 + n + 1, T0 + 999, await otherOrg(n),
    );
  }
  const notices = await noticesFor(db, ana, T0 + 100);
  assert.equal(notices[0].id, id);
  assert.equal(notices.length, 4);
  assert.equal((await transfersOf(db, ana, T0 + 100))[0].id, id);
  assert.equal((await noticesFor(db, bo, T0 + 100)).some((row) => row.id === id), true, "the receiver sees it too");
  assert.deepEqual((await noticesFor(db, ana, T0 + 1000)).map((row) => row.id), [id], "late offers are gone");
});

test("a transfer held by the switch gets a new week", async () => {
  await publishOne(org);
  const { id } = await start();
  await prove(bo, org, T0);
  await approveTransfer(db, bo, id, T0);
  const back = T0 + WAIT_SECONDS + 5000;
  await holdTransfers(db, back);
  await finishTransfers(db, back + WAIT_SECONDS - 1);
  assert.equal(await outcome(id), null);
  await finishTransfers(db, back + WAIT_SECONDS);
  assert.equal(await outcome(id), "done");
});
