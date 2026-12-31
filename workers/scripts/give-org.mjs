#!/usr/bin/env node
/**
 * Give an organization that nobody can claim, such as a reserved name, to a
 * person who has signed in.
 *
 *   node scripts/give-org.mjs <org> <GitHub name> <GitHub id> [--write]
 *
 * Without `--write` it only says what it would do. It needs D1 access in
 * CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, and is meant to run in the
 * workflow `give-organization.yml`.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "smol-toml";

import { isOtherRegistryName } from "../shared/native-registry-catalog.js";
import { collisionKey, isLevel } from "../shared/package-segment.js";

/** Why the request cannot be right, whatever the database holds, or null. */
export function mistakeIn({ org, login, githubId }) {
  if (!isLevel(org)) return "the organization is not a valid name";
  if (isOtherRegistryName(org)) return `${org} is the name of another package registry, so it can never publish here`;
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(login)) return "that is not a GitHub name";
  if (!/^[1-9][0-9]{0,18}$/.test(githubId)) return "the GitHub id is a number";
  return null;
}

/** What decides whether the organization can be given. */
export function questions(org, githubId) {
  return [
    {
      sql: `SELECT u.id, u.login, u.disabled_at FROM identities i JOIN users u ON u.id = i.user_id
            WHERE i.provider = 'github' AND i.subject = ?1`,
      params: [githubId],
    },
    {
      sql: `SELECT o.slug, (SELECT count(*) FROM org_members m WHERE m.org = o.slug) AS members
            FROM orgs o WHERE o.collision_key = ?1`,
      params: [collisionKey(org)],
    },
  ];
}

export function refusal(org, [person], [existing]) {
  if (!person) return "this person has never signed in on app.zpkg.net";
  if (person.disabled_at !== null) return "this account is switched off";
  if (existing && existing.slug !== org) return `the organization ${existing.slug} exists, and differs only in - and _`;
  if (existing?.members > 0) return "this organization already has members";
  return null;
}

/**
 * The organization with its proof, the log entry and the owner, in the order
 * of `claimOrg`.
 * Each one checks again that the organization has no members, so somebody who
 * gets it in the meantime keeps it. `created_by` stays empty, because this
 * does not count as one of the person's own claims.
 */
export function gift({ org, githubId, actor, id, now }) {
  const person = `SELECT u.id FROM identities i JOIN users u ON u.id = i.user_id
                  WHERE i.provider = 'github' AND i.subject = ?2 AND u.disabled_at IS NULL`;
  const free = "NOT EXISTS (SELECT 1 FROM org_members WHERE org = ?1)";
  return [
    {
      sql: `INSERT INTO orgs (slug, collision_key, created_at, id)
            SELECT ?1, ?3, ?4, ?5 WHERE EXISTS (${person})
            ON CONFLICT DO NOTHING`,
      params: [org, githubId, collisionKey(org), String(now), id],
    },
    {
      sql: `UPDATE orgs SET verified_by = 'operator' WHERE slug = ?1 AND ${free} AND EXISTS (${person})`,
      params: [org, githubId],
    },
    {
      sql: `INSERT INTO audit_log (at, actor, action, org, subject)
            SELECT ?3, ?4, 'org.give', o.slug, p.id FROM orgs o, (${person}) p
            WHERE o.slug = ?1 AND ${free}`,
      params: [org, githubId, String(now), `operator:${actor}`],
    },
    {
      sql: `INSERT INTO org_members (org, user_id, role)
            SELECT o.slug, p.id, 'owner' FROM orgs o, (${person}) p
            WHERE o.slug = ?1 AND ${free}
            ON CONFLICT DO NOTHING`,
      params: [org, githubId],
    },
  ];
}

async function githubIdOf(login) {
  const response = await fetch(`https://api.github.com/users/${encodeURIComponent(login)}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "zpkg-operator" },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${login}`);
  return String((await response.json()).id);
}

function database() {
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!account || !token) throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are needed");
  const config = parse(readFileSync(new URL("../registry-proxy/wrangler.toml", import.meta.url), "utf8"));
  const { database_id: id } = config.d1_databases.find(({ binding }) => binding === "DB");
  return async (batch) => {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/d1/database/${id}/query`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ batch }),
    });
    const body = await response.json();
    if (!response.ok || !body.success) throw new Error(`D1 answered ${response.status}: ${JSON.stringify(body.errors)}`);
    return body.result.map(({ results }) => results);
  };
}

async function main([org, login, githubId, mode]) {
  const mistake = mistakeIn({ org, login: login ?? "", githubId: githubId ?? "" });
  if (mistake) throw new Error(mistake);
  if (mode !== undefined && mode !== "--write") throw new Error(`unknown option ${mode}`);
  // A GitHub name can move to somebody else, the number cannot.
  if ((await githubIdOf(login)) !== githubId) throw new Error(`${login} has another id at GitHub`);

  const ask = database();
  const [people, orgs] = await ask(questions(org, githubId));
  const reason = refusal(org, people, orgs);
  if (reason) throw new Error(reason);
  if (mode === "--write" && !process.env.OPERATOR) throw new Error("OPERATOR must name who runs this");
  console.log(`Organization: ${org} (${orgs.length ? "exists without an owner" : "new"})`);
  console.log(`Owner: ${login}, GitHub id ${githubId}, signed in here as ${people[0].login}`);
  console.log("Writes: the organization if it is new, its proof (operator), one log entry, one owner");
  if (mode !== "--write") return console.log("Nothing was written.");

  const actor = process.env.OPERATOR;
  await ask(gift({ org, githubId, actor, id: crypto.randomUUID(), now: Math.floor(Date.now() / 1000) }));
  const [owners] = await ask([
    { sql: "SELECT user_id FROM org_members WHERE org = ?1 AND role = 'owner'", params: [org] },
  ]);
  if (owners.length !== 1 || owners[0].user_id !== people[0].id) throw new Error("somebody else got it first");
  console.log("Written.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
