/**
 * Daily copy of the registry database, as gzipped JSON lines.
 *
 * A row is read before the rows it refers to. Nothing here is ever deleted
 * while something refers to it, so a copy taken during writes still has every
 * parent. `sessions` and
 * `account_proofs` are left out: people can sign in again.
 */
export const TABLES = ["org_transfers", "versions", "audit_log", "tokens", "org_members", "packages", "orgs", "identities", "users"];

const FORMAT = 1;
const PAGE = 500;
const KEEP_MS = 90 * 24 * 60 * 60 * 1000;
const PREFIX = "d1/";

async function* lines(db, at) {
  yield { format: FORMAT, at };
  const counts = {};
  for (const table of TABLES) {
    counts[table] = 0;
    for (let after = 0; ; ) {
      const { results } = await db
        .prepare(`SELECT rowid AS _rowid, * FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT ${PAGE}`)
        .bind(after)
        .all();
      for (const { _rowid, ...row } of results) {
        after = _rowid;
        counts[table] += 1;
        yield { table, row };
      }
      if (results.length < PAGE) break;
    }
  }
  // Without this last line a copy is incomplete.
  yield { counts };
}

export async function backUp(env, now) {
  const at = new Date(now).toISOString();
  const source = lines(env.DB, at);
  const encoder = new TextEncoder();
  const text = new ReadableStream({
    async pull(controller) {
      const { done, value } = await source.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
    },
  });
  const body = await new Response(text.pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
  const key = `${PREFIX}${at.slice(0, 10)}/${at}.jsonl.gz`;
  await env.BACKUPS.put(key, body, { httpMetadata: { contentType: "application/gzip" } });

  // Only after a new copy is stored, so a broken backup never uses up the old ones.
  let cursor;
  do {
    const page = await env.BACKUPS.list({ prefix: PREFIX, cursor });
    const old = page.objects.filter((object) => now - Date.parse(object.key.slice(PREFIX.length, PREFIX.length + 10)) > KEEP_MS);
    if (old.length) await env.BACKUPS.delete(old.map((object) => object.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return key;
}

export default {
  async scheduled(event, env) {
    console.log(`stored ${await backUp(env, event.scheduledTime)}`);
  },
};
