import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test, { after, before } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import { TABLES } from "../registry-backup/src/index.js";
import { restoreStatements } from "../scripts/restore-registry-backup.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const NOW = Date.UTC(2027, 0, 31, 7, 17);
const VERSIONS = 1203;
let mf;
let db;
let bucket;

async function migrate(target) {
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await target.prepare(statement).run();
  }
}

before(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR),
      name: "backup",
      modulesRoot: root,
      modules: [{ type: "ESModule", path: `${root}registry-backup/src/index.js` }],
      compatibilityDate: "2026-08-28",
      compatibilityFlags: ["nodejs_compat"],
      d1Databases: { DB: "registry", EMPTY: "restored" },
      r2Buckets: { BACKUPS: "backups" },
    }),
  );
  db = await mf.getD1Database("DB");
  bucket = await mf.getR2Bucket("BACKUPS");
  await migrate(db);
  const run = (sql, ...values) => db.prepare(sql).bind(...values).run();
  await run("INSERT INTO users VALUES ('u1', 'o''brien', 1, NULL)");
  await run("INSERT INTO identities VALUES ('github', '7', 'u1', 'o''brien')");
  await run("INSERT INTO sessions VALUES ('session-hash', 'u1', 1, 2)");
  await run("INSERT INTO orgs VALUES ('acme', 'org-1', 'acme', 'u1', 1, NULL)");
  await run("INSERT INTO org_members VALUES ('acme', 'u1', 'owner')");
  await run("INSERT INTO tokens VALUES ('t1', 'u1', 'token-hash', 'ci', 'acme', 'upload', 1, 2, NULL)");
  await run("INSERT INTO tokens VALUES ('t2', 'u1', 'other-hash', 'old', NULL, 'upload', 1, 2, 9)");
  await run("INSERT INTO packages VALUES ('acme', 'net.http', 'net.http', ?, NULL, 1, 1)", "it's; new\nline -- “x”");
  await run("INSERT INTO audit_log VALUES (41, 1, 'u1', 'claim', 'acme', 'acme')");
  await run(
    `INSERT INTO org_transfers (id, org, org_id, started_by, to_provider, to_subject, to_login, started_at, expires_at)
     VALUES ('x1', 'acme', 'org-1', 'u1', 'github', '8', 'bo', 1, 2)`,
  );
  const insert = db.prepare("INSERT INTO versions VALUES ('acme', 'net.http', ?, 'aa', 3, 'org-1', 'proven', 77, 'u1', 't1', 5, 0, NULL)");
  await db.batch(Array.from({ length: VERSIONS }, (_, patch) => insert.bind(`1.0.${patch}`)));
});

after(() => mf?.dispose());

async function runSchedule(time) {
  const worker = await mf.getWorker();
  const { outcome } = await worker.scheduled({ scheduledTime: new Date(time), cron: "17 7 * * *" });
  assert.equal(outcome, "ok");
}

test("every table is copied, apart from sessions and proofs", async () => {
  const { results } = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_cf_%' ESCAPE '\\'")
    .all();
  assert.deepEqual(results.map((row) => row.name).sort(), [...TABLES, "account_proofs", "sessions"].sort());
});

test("a backup restores into an empty database", async () => {
  await runSchedule(NOW);
  const key = "d1/2027-01-31/2027-01-31T07:17:00.000Z.jsonl.gz";
  const stored = Buffer.from(await (await bucket.get(key)).arrayBuffer());
  assert.ok(!gunzipSync(stored).includes("session-hash"));

  const empty = await mf.getD1Database("EMPTY");
  await migrate(empty);
  const statements = restoreStatements(stored);
  for (let start = 0; start < statements.length; start += 200) {
    await empty.batch(statements.slice(start, start + 200).map((sql) => empty.prepare(sql)));
  }
  for (const table of TABLES) {
    const sql = `SELECT * FROM ${table} ORDER BY rowid`;
    const [was, is] = [await db.prepare(sql).all(), await empty.prepare(sql).all()];
    assert.ok(was.results.length > 0, table);
    const expected = table === "tokens"
      ? was.results.map((row) => ({ ...row, revoked_at: row.revoked_at ?? NOW / 1000 }))
      : was.results;
    assert.deepEqual(is.results, expected, table);
  }
  const { n } = await empty.prepare("SELECT count(*) AS n FROM tokens WHERE revoked_at IS NULL").first();
  assert.equal(n, 0, "a token revoked after the backup must not work again");
});

test("a cut-off backup is refused", async () => {
  const [object] = (await bucket.list()).objects;
  const text = gunzipSync(Buffer.from(await (await bucket.get(object.key)).arrayBuffer())).toString();
  const rows = text.trimEnd().split("\n");
  assert.throws(() => restoreStatements(gzipSync(rows.slice(0, -1).join("\n"))), /incomplete/);
  assert.throws(() => restoreStatements(gzipSync(rows.toSpliced(5, 1).join("\n"))), /incomplete: versions/);
});

test("copies older than 90 days go away, and nothing else does", async () => {
  await bucket.put("d1/2026-11-03/kept.jsonl.gz", "x");
  await bucket.put("d1/2026-10-01/old.jsonl.gz", "x");
  await bucket.put("other/2020-01-01/file", "x");
  await runSchedule(NOW + 1000);
  const keys = (await bucket.list()).objects.map((object) => object.key);
  assert.ok(!keys.includes("d1/2026-10-01/old.jsonl.gz"));
  assert.ok(keys.includes("d1/2026-11-03/kept.jsonl.gz"));
  assert.ok(keys.includes("other/2020-01-01/file"));
  assert.equal(keys.length, 4);
});
