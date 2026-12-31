import { archive } from "./archive.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";

import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

import { gift, mistakeIn, questions, refusal } from "../scripts/give-org.mjs";
import { crawlModules } from "./crawl-modules.mjs";

// The real Workers in workerd, sharing one real D1 and R2. Only GitHub is faked.

const root = fileURLToPath(new URL("../", import.meta.url));
const OPERATOR = "operator-token-for-tests";
const SITE = "https://app.zpkg.net";
const AUTH = "https://auth.zpkg.net";
const REGISTRY = "https://registry.zpkg.net";

let mf;
let db;
let github;
let profile;
/** What GitHub says about the person's organizations, by page, and what was given back. */
let memberships = [];
const givenBack = [];
/** What each `/owner/repo` says in its verification file. */
const controlFiles = new Map();
/** GitHub accounts that can be looked up by name. */
const people = new Map();
/** Runs once, while an upload waits for the repository check. */
let duringUpload = null;

const modules = (entry) =>
  crawlModules(entry).map((path) => ({ type: "ESModule", path: `${root}${path}` }));

before(async () => {
  github = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/login/oauth/access_token") {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        const { code, code_verifier: verifier } = JSON.parse(body);
        response.end(JSON.stringify(code === "good" && verifier ? { access_token: "gho_x" } : { error: "bad" }));
      });
      return;
    }
    response.end(JSON.stringify(profile));
  });
  await new Promise((resolve) => github.listen(0, "127.0.0.1", resolve));
  const githubPort = github.address().port;
  const shared = {
    modulesRoot: root,
    compatibilityDate: "2026-08-28",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: { DB: "registry" },
    // GitHub is the only host these Workers reach here. The old API server is
    // up but empty, and everything else is down.
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.hostname === "api.zpkg.net") return new Response("{}", { status: 404 });
      if (url.hostname === "api.github.com" && url.pathname.startsWith("/repos/")) {
        const [, , owner, repo, contents] = url.pathname.split("/");
        if (!contents) return Response.json({ id: 77, owner: { id: owner.length } });
        const meanwhile = duringUpload;
        duringUpload = null;
        await meanwhile?.();
        const file = controlFiles.get(`/${owner}/${repo}`);
        return new Response(file ?? "404", { status: file ? 200 : 404 });
      }
      if (url.hostname === "api.github.com" && url.pathname === "/user/memberships/orgs") {
        if (request.headers.get("authorization") !== "Bearer gho_x" || !memberships) return new Response("{}", { status: 403 });
        const from = (Number(url.searchParams.get("page")) - 1) * 100;
        return Response.json(memberships.slice(from, from + 100));
      }
      if (url.hostname === "api.github.com" && url.pathname.startsWith("/users/")) {
        assert.equal(request.headers.get("authorization"), `Basic ${btoa("id:secret")}`);
        const found = people.get(url.pathname.slice("/users/".length));
        return Response.json(found ?? {}, { status: found ? 200 : 404 });
      }
      const what = url.href.match(/^https:\/\/api\.github\.com\/applications\/id\/(token|grant)$/)?.[1];
      if (what && request.method === "DELETE") {
        assert.equal(request.headers.get("authorization"), `Basic ${btoa("id:secret")}`);
        givenBack.push([what, (await request.json()).access_token]);
        return new Response(null, { status: 204 });
      }
      if (url.pathname !== "/login/oauth/access_token" && url.href !== "https://api.github.com/user") {
        return new Response("down", { status: 503 });
      }
      return fetch(`http://127.0.0.1:${githubPort}${url.pathname}`, {
        method: request.method,
        body: request.method === "POST" ? await request.text() : undefined,
      });
    },
  };
  mf = new Miniflare(
    convertV4MiniflareOptions({
      log: new Log(LogLevel.ERROR),
      workers: [
        {
          ...shared,
          name: "registry",
          modules: modules("registry-proxy/src/entry.js"),
          r2Buckets: { ARTIFACTS: "artifacts" },
          ratelimits: { READ_LIMIT: { namespace_id: "7301", simple: { limit: 60, period: 60 } } },
          bindings: { EDGE_PUBLISH_ENABLED: "true", EDGE_PUBLISH_TOKEN: OPERATOR, REGISTRY_BACKEND: "edge", ORIGIN_URL: "" },
        },
        {
          ...shared,
          name: "accounts",
          modules: modules("accounts/src/index.js"),
          serviceBindings: { REGISTRY: { name: "registry", entrypoint: "site" } },
          bindings: { PUBLIC_URL: SITE, CALLBACK_URL: `${AUTH}/callback`, GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "secret", TRANSFERS_ENABLED: "true" },
        },
        {
          ...shared,
          name: "accounts-as-deployed",
          modules: modules("accounts/src/index.js"),
          serviceBindings: { REGISTRY: { name: "registry", entrypoint: "site" } },
          bindings: { PUBLIC_URL: SITE },
        },
        {
          ...shared,
          name: "app",
          modules: modules("app-proxy/src/index.js"),
          serviceBindings: { ACCOUNTS: "accounts" },
        },
        {
          name: "asks-registry",
          modules: true,
          compatibilityDate: "2026-08-28",
          serviceBindings: { REGISTRY: { name: "registry", entrypoint: "site" } },
          script: `export default { fetch(request, env) { return env.REGISTRY.fetch(request); } }`,
        },
        {
          // Miniflare refuses a foreign Origin header from the test itself, so
          // this stands in for the browser and sets it.
          name: "browser",
          modules: true,
          compatibilityDate: "2026-08-28",
          serviceBindings: { ACCOUNTS: "app" },
          script: `export default { fetch(request, env) {
            const headers = new Headers(request.headers);
            headers.set("origin", headers.get("x-test-origin"));
            return env.ACCOUNTS.fetch(new Request(request, { headers }));
          } }`,
        },
      ],
    }),
  );
  db = await mf.getD1Database("DB", "registry");
  const migrations = new URL("../registry-db/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8").replace(/--.*$/gm, "");
    for (const statement of sql.split(";").filter((part) => part.trim())) await db.prepare(statement).run();
  }
});

after(async () => {
  await mf?.dispose();
  github?.close();
});

const call = async (worker, url, init = {}) =>
  (await mf.getWorker(worker)).fetch(url, { redirect: "manual", ...init });

const cookieFrom = (response, name) =>
  response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";")[0];

async function signIn(id, login, to = "") {
  profile = { id, login };
  const started = await call("app", `${SITE}/login${to}`);
  const github = new URL(started.headers.get("location")).searchParams;
  assert.equal(github.get("redirect_uri"), `${AUTH}/callback`);
  const returned = await call("accounts", `${AUTH}/callback?code=good&state=${github.get("state")}&next=https://evil.test`);
  assert.equal(returned.headers.get("location"), `${SITE}/callback?code=good&state=${github.get("state")}`);
  const finished = await call("app", returned.headers.get("location"), {
    headers: { cookie: cookieFrom(started, "__Host-zpkg_login") },
  });
  assert.equal(finished.status, 303);
  assert.equal(finished.headers.get("location"), ({ "?to=orgs": "/orgs", "?to=github-orgs": "/orgs", "?to=transfers": "/transfers" })[to] ?? "/");
  return cookieFrom(finished, "__Host-zpkg_session");
}

/** The Origin that a browser sends with a form on our own page. */
async function formOrigin(cookie) {
  const policy = (await call("app", `${SITE}/`, { headers: { cookie } })).headers.get("referrer-policy");
  return policy === "no-referrer" ? "null" : SITE;
}

const post = async (path, cookie, fields = {}, origin) => {
  origin ??= await formOrigin(cookie);
  const body = new URLSearchParams(
    Object.entries(fields).flatMap(([name, value]) => [value].flat().map((one) => [name, one])),
  ).toString();
  return call("browser", `${SITE}${path}`, {
    method: "POST",
    body,
    headers: {
      cookie,
      "x-test-origin": origin,
      "content-type": "application/x-www-form-urlencoded",
      "content-length": String(body.length),
    },
  });
};

async function tokenFor(cookie, fields = {}) {
  const response = await post("/tokens", cookie, {
    name: "test", days: "90", org: "", scope: fields.org ? ["upload", "yank"] : ["upload", "yank", "claim"], ...fields,
  });
  return (await response.text()).match(/zpkg_[\w-]+/)?.[0];
}

/** As if the person had just signed in with the GitHub account that `slug` belongs to. */
const prove = (where, value, slug) =>
  db
    .prepare(
      `INSERT OR REPLACE INTO account_proofs (user_id, provider, subject, account, expires_at)
       SELECT u.id, 'github', 'for-' || ?2, ?2, unixepoch() + 60 FROM users u WHERE u.id = (${where})`,
    )
    .bind(value, slug.replaceAll("_", "-"))
    .run();
const proveLogin = (login, slug) => prove("SELECT id FROM users WHERE login = ?1", login, slug);

async function claim(token, slug) {
  const hash = createHash("sha256").update(token).digest("hex");
  await prove("SELECT user_id FROM tokens WHERE token_sha256 = ?1", hash, slug);
  return claimOnly(token, slug);
}

const claimOnly = (token, slug) =>
  call("registry", `${REGISTRY}/v1/orgs`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ slug }),
  });

async function publish(token, org, segment, version = "1.0.0", content = `${org}${segment}${version}`, repo, extra = {}) {
  const bytes = Buffer.from(archive(content));
  if (repo === undefined) {
    // An ordinary publisher has set up the repository once.
    repo = `https://github.com/${org}/x`;
    const row = await db.prepare("SELECT id FROM orgs WHERE slug = ?").bind(org).first();
    controlFiles.set(`/${org}/x`, `zpkg-verify=${row?.id}`);
  }
  const levels = segment.split(".");
  const form = new FormData();
  form.set(
    "meta",
    JSON.stringify({
      manifest: {
        package: {
          org,
          ...(levels.length === 2 ? { project: levels[0], name: levels[1] } : { name: segment }),
          version,
          description: `about ${segment}`,
          ...(repo !== null && { repository: { vcs: "git", url: repo } }),
        },
      },
      published_at: "2001-01-01T00:00:00Z",
      vcs_tag: `v${version}`,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size: bytes.length,
      format: "tar.gz",
      ...extra,
    }),
  );
  form.set("artifact", new Blob([bytes]), "p.tar.gz");
  const encoded = new Response(form);
  const body = Buffer.from(await encoded.arrayBuffer());
  return call("registry", `${REGISTRY}/v1/packages/${org}/${segment}/versions/${version}`, {
    method: "PUT",
    body,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": encoded.headers.get("content-type"),
      "content-length": String(body.length),
    },
  });
}

const status = async (promise) => {
  const response = await promise;
  return [response.status, (await response.json()).error];
};

test("a person signs in, claims an org, publishes, and anyone can read it", async () => {
  const token = await tokenFor(await signIn(1, "ana"));
  assert.equal((await claim(token, "acme")).status, 201);
  assert.equal((await claim(token, "acme")).status, 200);
  const published = await publish(token, "acme", "net.http_cli");
  assert.equal(published.status, 201);
  assert.equal(published.headers.get("x-zpkg-ghcr"), "not_allowed", "our GitHub token never follows a user's org name");
  const { project, name } = await published.json();
  assert.deepEqual([project, name], ["net", "http_cli"]);

  const version = await (await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli/versions/1.0.0`)).json();
  assert.deepEqual([version.org, version.project, version.name], ["acme", "net", "http_cli"]);
  const listing = await (await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli`)).json();
  assert.deepEqual(listing.versions, ["1.0.0"]);
  const found = await (await call("registry", `${REGISTRY}/v1/search?q=http_cli`)).json();
  assert.deepEqual(found.items, [
    { org: "acme", project: "net", name: "http_cli", description: "about net.http_cli", latest: "1.0.0" },
  ]);
  // An org is not the GitHub account of the same name, so nothing is guessed.
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/acme/net.absent`)).status, 404);
  // `_` is a letter here, not a wildcard.
  assert.equal((await (await call("registry", `${REGISTRY}/v1/search?q=http_c_i`)).json()).items.length, 0);

  assert.deepEqual(await status(publish(token, "acme", "net.http_cli", "1.0.0", "other")), [409, "version_already_published"]);
  assert.deepEqual(await status(publish(token, "acme", "net.http-cli")), [409, "name_taken"]);
  const log = await db.prepare("SELECT action FROM audit_log WHERE org = 'acme' ORDER BY seq").all();
  assert.deepEqual(log.results.map((row) => row.action), ["org.claim", "version.publish"]);
});

test("nobody else can publish to, claim or yank in that org", async () => {
  const token = await tokenFor(await signIn(2, "bo"));
  assert.deepEqual(await status(publish(token, "acme", "net.other")), [403, "not_an_org_member"]);
  assert.deepEqual(await status(claim(token, "acme")), [409, "org_taken"]);
  const yank = (bearer) =>
    call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli/versions/1.0.0/yank`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ yanked: true }),
    });
  assert.deepEqual(await status(yank(token)), [403, "not_an_org_member"]);
  assert.deepEqual(await status(yank("zpkg_made-up")), [401, "unauthorized"]);
  assert.deepEqual(await status(yank(OPERATOR)), [403, "org_has_owner"]);
  assert.deepEqual(await status(publish(OPERATOR, "acme", "net.other")), [403, "org_has_owner"]);
  assert.equal((await yank(await tokenFor(await signIn(1, "ana")))).status, 200);
  // Hidden from resolution, still there for a lockfile.
  assert.notEqual((await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli`)).status, 200);
  const version = await (await call("registry", `${REGISTRY}/v1/packages/acme/net.http_cli/versions/1.0.0`)).json();
  assert.equal(version.yanked, true);
});

test("reserved names, other spellings and orgs with older packages cannot be claimed", async () => {
  assert.equal((await publish(OPERATOR, "legacy-co", "tool")).status, 201);
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  await bucket.put("metadata/before-accounts/tool/versions/1.0.0.json", "{}");
  const token = await tokenFor(await signIn(3, "cy"));
  assert.equal((await claim(token, "my_co")).status, 201);
  for (const [slug, code, error] of [
    ["com", 409, "org_reserved"],
    ["us", 409, "org_reserved"],
    ["atto_lang", 409, "org_reserved"],
    ["npm", 409, "org_reserved"],
    ["terraform", 409, "org_reserved"],
    ["conda_forge", 409, "org_reserved"],
    ["swift", 409, "org_reserved"],
    ["docker__hub", 409, "org_reserved"],
    ["maven-", 409, "org_reserved"],
    ["zed__pkg", 409, "org_reserved"],
    ["conan-center", 409, "org_reserved"],
    ["before-accounts", 409, "org_has_packages"],
    ["before_accounts", 409, "org_has_packages"],
    ["legacy-co", 409, "org_taken"],
    ["my-co", 409, "org_taken"],
    ["has.dot", 422, "invalid_org"],
    ["UPPER", 422, "invalid_org"],
  ]) {
    assert.deepEqual(await status(claim(token, slug)), [code, error], slug);
  }
});

test("the website says why a name cannot be claimed", async () => {
  const cookie = await signIn(3, "cy");
  for (const [org, reason] of [
    ["ores", /this name is reserved/],
    ["before-accounts", /packages from before accounts/],
    ["legacy-co", /legacy-co: this org exists already/],
  ]) {
    const response = await post("/orgs", cookie, { org });
    assert.equal(response.status, 409);
    assert.match(await response.text(), reason);
  }
});

test("an operator gives a reserved name to a person who has signed in", async () => {
  await signIn(77, "gail");
  await signIn(78, "hugo");
  const run = async (statements) =>
    (await db.batch(statements.map(({ sql, params }) => db.prepare(sql).bind(...params)))).map(({ results }) => results);
  const why = async (org, githubId) => refusal(org, ...(await run(questions(org, githubId))));
  const give = (org, githubId) => run(gift({ org, githubId, actor: "op", id: `id-${org}-${githubId}`, now: 5 }));
  const owners = async (org) =>
    (await db.prepare("SELECT u.login FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org = ?").bind(org).all())
      .results.map(({ login }) => login);

  assert.match(await why("ores", "7777"), /never signed in/);
  await give("ores", "7777");
  assert.equal(await db.prepare("SELECT 1 FROM orgs WHERE slug = 'ores'").first(), null);

  assert.equal(await why("ores", "77"), null);
  await give("ores", "77");
  assert.deepEqual(await owners("ores"), ["gail"]);
  const entries = async () => (await db.prepare("SELECT actor, action FROM audit_log WHERE org = 'ores'").all()).results;
  assert.deepEqual(await entries(), [{ actor: "operator:op", action: "org.give" }]);
  const page = await view("/orgs/ores", await signIn(77, "gail"));
  assert.match(page.html, /Ownership: given by the registry operator/);

  // A second gift changes nothing, for the same person or another one.
  assert.match(await why("ores", "78"), /already has members/);
  await give("ores", "77");
  await give("ores", "78");
  assert.deepEqual(await owners("ores"), ["gail"]);
  assert.equal((await entries()).length, 1);

  // An org that exists without an owner, and one in another spelling.
  assert.equal((await publish(OPERATOR, "older-co", "tool")).status, 201);
  assert.equal(await why("older-co", "78"), null);
  await give("older-co", "78");
  assert.deepEqual(await owners("older-co"), ["hugo"]);
  assert.match(await why("older_co", "78"), /differs only in/);
  await give("older_co", "78");
  assert.deepEqual(await owners("older_co"), []);

  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'hugo'").run();
  assert.match(await why("official", "78"), /switched off/);
  await give("official", "78");
  assert.equal(await db.prepare("SELECT 1 FROM orgs WHERE slug = 'official'").first(), null);

  const asked = { org: "zed-pkg", login: "gail", githubId: "77" };
  assert.equal(mistakeIn(asked), null);
  for (const wrong of [{ org: "a.b" }, { org: "npm" }, { login: "a/b" }, { githubId: "7x" }, { githubId: "" }]) {
    assert.notEqual(mistakeIn({ ...asked, ...wrong }), null, JSON.stringify(wrong));
  }
});

test("an org with another registry's name can neither publish nor be listed", async () => {
  const token = await tokenFor(await signIn(40, "early"));
  assert.equal((await claim(token, "early-org")).status, 201);
  const { user_id } = await db.prepare("SELECT user_id FROM org_members WHERE org = 'early-org'").first();
  await db.batch([
    db.prepare("INSERT INTO orgs (slug, collision_key, created_by, created_at, id) VALUES ('terraform', 'terraform', ?, 1, 'early')").bind(user_id),
    db.prepare("INSERT INTO org_members (org, user_id, role) VALUES ('terraform', ?, 'owner')").bind(user_id),
  ]);
  const search = async () => (await call("registry", `${REGISTRY}/v1/search?q=lookalike`)).json();
  const changes = async () => (await (await call("registry", `${REGISTRY}/v1/changes`)).json()).items.map(({ org }) => org);

  assert.deepEqual(await status(publish(token, "terraform", "net.lookalike")), [403, "org_reserved"]);
  assert.deepEqual(await status(publish(OPERATOR, "conda", "lookalike")), [403, "org_reserved"]);

  assert.equal((await publish(token, "early-org", "net.lookalike")).status, 201);
  assert.equal((await search()).items.length, 1);
  await db.batch([
    db.prepare("PRAGMA defer_foreign_keys = on"),
    ...["packages", "versions"].map((table) =>
      db.prepare(`UPDATE ${table} SET org = 'terraform' WHERE org = 'early-org'`),
    ),
  ]);
  assert.deepEqual((await search()).items, []);
  assert.ok(!(await changes()).includes("terraform"));
});

test("only the GitHub account of the same name can claim an org, soon after signing in", async () => {
  const row = (slug) => db.prepare("SELECT slug, verified_by FROM orgs WHERE slug = ?").bind(slug).first();
  const cookie = await signIn(500, "Pat-Doe");
  const token = await tokenFor(cookie);
  for (const slug of ["somebody", "pat", "pat-doe-co", "patdoe"]) {
    assert.deepEqual(await status(claimOnly(token, slug)), [403, "org_unproven"], slug);
    assert.equal(await row(slug), null);
  }
  const refused = await post("/orgs", cookie, { org: "somebody" });
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /only the GitHub account of the same name, or an owner/);

  await db.prepare("UPDATE account_proofs SET expires_at = unixepoch() WHERE subject = '500'").run();
  assert.deepEqual(await status(claimOnly(token, "pat-doe")), [403, "org_unproven"]);
  assert.match((await view("/orgs", cookie)).html, /Connect GitHub/);

  // Another person's proof is no help.
  const other = await tokenFor(await signIn(501, "quinn"));
  await signIn(500, "Pat-Doe", "?to=orgs");
  await signIn(500, "Pat-Doe", "?to=//evil.test");
  assert.deepEqual(await status(claimOnly(other, "pat-doe")), [403, "org_unproven"]);

  assert.equal((await claimOnly(token, "pat_doe")).status, 201);
  assert.deepEqual(await row("pat_doe"), { slug: "pat_doe", verified_by: "github:500" });
  assert.match((await view("/orgs/pat_doe", cookie)).html, /proved with github\.com\/pat-doe \(GitHub id 500\)/);
});

test("an owner of a GitHub organization can claim its name, and a member cannot", async () => {
  const org = (id, login, role = "admin", state = "active") => ({ state, role, organization: { id, login } });
  const many = Array.from({ length: 100 }, (_, i) => org(7000 + i, `filler-${i}`, "member"));
  memberships = [...many, org(6001, "Big-Co"), org(6002, "just-member", "member"), org(6003, "invited", "admin", "pending"), org("6004", "odd-id")];
  givenBack.length = 0;

  const plain = await call("app", `${SITE}/login`);
  assert.equal(new URL(plain.headers.get("location")).searchParams.get("scope"), null, "signing in asks for nothing");
  const asked = await call("app", `${SITE}/login?to=github-orgs`);
  assert.equal(new URL(asked.headers.get("location")).searchParams.get("scope"), "read:org");

  await signIn(530, "owner-one");
  assert.deepEqual(givenBack.splice(0), [["token", "gho_x"]]);
  const cookie = await signIn(530, "owner-one", "?to=github-orgs");
  assert.deepEqual(givenBack, [["grant", "gho_x"]], "the permission ends too");
  const { html } = await view("/orgs", cookie);
  assert.deepEqual([...html.matchAll(/Claim (@[\w-]+)<\/button>/g)].map(([, name]) => name), ["@big-co", "@owner-one"]);

  const token = await tokenFor(cookie);
  for (const slug of ["just-member", "invited", "odd-id"]) {
    assert.deepEqual(await status(claimOnly(token, slug)), [403, "org_unproven"], slug);
  }
  assert.equal((await claimOnly(token, "big_co")).status, 201);
  const row = await db.prepare("SELECT verified_by FROM orgs WHERE slug = 'big_co'").first();
  assert.equal(row.verified_by, "github:6001");
  assert.doesNotMatch((await view("/orgs", cookie)).html, /Claim @big-co/);

  // Someone who is no longer an owner loses the proof the next time we look.
  memberships = [org(6005, "short-lived")];
  await signIn(530, "owner-one", "?to=github-orgs");
  memberships = [];
  await signIn(530, "owner-one", "?to=github-orgs");
  assert.deepEqual(await status(claimOnly(token, "short-lived")), [403, "org_unproven"]);
});

/** A sign-in that must not succeed. */
async function failSignIn(to) {
  const started = await call("app", `${SITE}/login${to}`);
  const state = new URL(started.headers.get("location")).searchParams.get("state");
  const finished = await call("app", `${SITE}/callback?code=good&state=${state}`, {
    headers: { cookie: cookieFrom(started, "__Host-zpkg_login") },
  });
  assert.equal(cookieFrom(finished, "__Host-zpkg_session"), undefined);
  return { status: finished.status, html: await finished.text() };
}

test("nothing changes when GitHub does not show the organizations", async () => {
  memberships = null;
  profile = { id: 531, login: "shy" };
  const { status, html } = await failSignIn("?to=github-orgs");
  memberships = [];
  assert.equal(status, 502);
  assert.match(html, /did not show your organizations/);
});

test("GitHub's access is given back however the sign-in ends", async () => {
  await signIn(532, "switched-off");
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE login = 'switched-off'").run();
  for (const [to, what] of [["", "token"], ["?to=github-orgs", "grant"]]) {
    givenBack.length = 0;
    profile = { message: "bad" };
    assert.equal((await failSignIn(to)).status, 502);
    profile = { id: 532, login: "switched-off" };
    assert.equal((await failSignIn(to)).status, 403);
    await db.prepare("ALTER TABLE identities RENAME TO identities_away").run();
    try {
      assert.equal((await failSignIn(to)).status, 503);
    } finally {
      await db.prepare("ALTER TABLE identities_away RENAME TO identities").run();
    }
    assert.deepEqual(givenBack, Array(3).fill([what, "gho_x"]));
  }
});

test("a name that changed hands at GitHub does not take the org along", async () => {
  const first = await tokenFor(await signIn(510, "handle"));
  assert.equal((await claimOnly(first, "handle")).status, 201);
  // Someone else has the name now, and the first person has another.
  const second = await tokenFor(await signIn(511, "handle"));
  assert.deepEqual(await status(claimOnly(second, "handle")), [409, "org_taken"]);
  await signIn(510, "renamed");
  assert.equal((await claimOnly(first, "handle")).status, 200, "still the owner");

  // Before a claim, a rename gives up the old name at once.
  const third = await tokenFor(await signIn(512, "early-name"));
  await signIn(512, "later-name");
  assert.deepEqual(await status(claimOnly(third, "early-name")), [403, "org_unproven"]);

  // And so does the new holder's sign-in, when the first person never comes back.
  const org = (id, login) => ({ state: "active", role: "admin", organization: { id, login } });
  const old = await tokenFor(await signIn(513, "swapped"));
  await signIn(514, "swapped");
  assert.deepEqual(await status(claimOnly(old, "swapped")), [403, "org_unproven"]);
  memberships = [org(6010, "swapped-org"), org(6011, "kept-org")];
  await signIn(513, "elsewhere", "?to=github-orgs");
  memberships = [org(6012, "swapped-org"), org(6011, "kept-org")];
  await signIn(515, "new-owner", "?to=github-orgs");
  memberships = [];
  assert.deepEqual(await status(claimOnly(old, "swapped-org")), [403, "org_unproven"]);
  assert.equal((await claimOnly(old, "kept-org")).status, 201);
});

test("a GitHub account that a company manages gets no claim button", async () => {
  const { html } = await view("/orgs", await signIn(516, "jo_bigco"));
  assert.doesNotMatch(html, /<button[^>]*>Claim/);
  assert.match(html, /company manages this GitHub account/);
});

test("a domain ending cannot be claimed, even with the GitHub account", async () => {
  const token = await tokenFor(await signIn(520, "museum"));
  for (const slug of ["museum", "photography", "xn--p1ai", "xn--anything", "co_op", "com"]) {
    const expected = slug === "co_op" ? 201 : 409;
    assert.equal((await claim(token, slug)).status, expected, slug);
  }
});

test("a race for one org has one winner", async () => {
  const tokens = [await tokenFor(await signIn(10, "r1")), await tokenFor(await signIn(11, "r2"))];
  const codes = await Promise.all(
    ["race_org", "race-org", "race_org", "race-org"].map(async (slug, i) => (await claim(tokens[i % 2], slug)).status),
  );
  assert.equal(codes.filter((code) => code === 201).length, 1);
  const owners = await db.prepare("SELECT count(*) AS n FROM org_members WHERE org IN ('race_org', 'race-org')").first();
  assert.equal(owners.n, 1);
});

test("one-org tokens, revoked tokens and expired tokens are held to their limits", async () => {
  const cookie = await signIn(4, "di");
  const full = await tokenFor(cookie);
  for (const slug of ["di-one", "di-two"]) assert.equal((await claim(full, slug)).status, 201);
  const limited = await tokenFor(cookie, { name: "ci", org: "di-one" });
  assert.equal((await publish(limited, "di-one", "p.a")).status, 201);
  assert.deepEqual(await status(publish(limited, "di-two", "p.a")), [403, "not_an_org_member"]);
  assert.deepEqual(await status(claim(limited, "di-three")), [403, "forbidden"]);
  assert.equal(await tokenFor(cookie, { org: "acme" }), undefined);
  assert.equal(await tokenFor(cookie, { days: "9999" }), undefined);

  const { id } = await db.prepare("SELECT id FROM tokens WHERE name = 'ci'").first();
  await post("/tokens/revoke", await signIn(2, "bo"), { id });
  assert.equal((await publish(limited, "di-one", "p.b")).status, 201, "a stranger cannot revoke it");
  await post("/tokens/revoke", cookie, { id });
  assert.deepEqual(await status(publish(limited, "di-one", "p.c")), [401, "unauthorized"]);
  await db.prepare("UPDATE tokens SET expires_at = 1 WHERE user_id = (SELECT id FROM users WHERE login = 'di')").run();
  assert.deepEqual(await status(publish(full, "di-one", "p.c")), [401, "unauthorized"]);
});

test("sign-in rejects a forged or replayed answer, and forms from other sites", async () => {
  const started = await call("app", `${SITE}/login`);
  const cookie = cookieFrom(started, "__Host-zpkg_login");
  assert.equal((await call("app", `${SITE}/callback?code=good&state=forged`, { headers: { cookie } })).status, 400);
  assert.equal((await call("app", `${SITE}/callback?code=good&state=x`)).status, 400);
  const session = await signIn(5, "<b>eve</b>");
  assert.equal((await post("/tokens", session, { name: "x", days: "90" }, "https://evil.example")).status, 403);
  const home = await (await call("app", `${SITE}/`, { headers: { cookie: session } })).text();
  assert.ok(!home.includes("<b>eve"));
  await post("/logout", session);
  assert.match(await (await call("app", `${SITE}/`, { headers: { cookie: session } })).text(), /Sign in to zpkg/);
});

test("a renamed GitHub login keeps its account, and its old name gets a new one", async () => {
  await signIn(6, "old-name");
  await signIn(6, "new-name");
  await signIn(7, "old-name");
  const rows = await db.prepare("SELECT login FROM identities WHERE subject IN ('6', '7') ORDER BY subject").all();
  assert.deepEqual(rows.results.map((row) => row.login), ["new-name", "old-name"]);
});

const yankAs = (token, org, name, version, yanked) =>
  call("registry", `${REGISTRY}/v1/packages/${org}/${name}/versions/${version}/yank`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ yanked }),
  });

test("a token does only what it was made for", async () => {
  const cookie = await signIn(12, "ivy");
  const claimer = await tokenFor(cookie, { scope: ["claim"] });
  assert.equal((await claim(claimer, "ivy-co")).status, 201);
  assert.deepEqual(await status(publish(claimer, "ivy-co", "p.a")), [403, "token_scope"]);
  const uploader = await tokenFor(cookie, { scope: ["upload"] });
  assert.equal((await publish(uploader, "ivy-co", "p.a")).status, 201);
  assert.deepEqual(await status(yankAs(uploader, "ivy-co", "p.a", "1.0.0", true)), [403, "token_scope"]);
  assert.deepEqual(await status(claim(uploader, "ivy-two")), [403, "token_scope"]);
  for (const fields of [{ scope: [] }, { scope: ["admin"] }, { scope: ["upload", "admin"] }, { org: "ivy-co", scope: ["claim"] }]) {
    assert.equal(await tokenFor(cookie, fields), undefined, JSON.stringify(fields));
  }
});

test("a yank keeps the order of versions and the record of each", async () => {
  const token = await tokenFor(await signIn(13, "jo"));
  await claim(token, "jo-co");
  for (const version of ["1.0.0", "2.0.0"]) assert.equal((await publish(token, "jo-co", "p.a", version)).status, 201);
  const read = (path = "") => call("registry", `${REGISTRY}/v1/packages/jo-co/p.a${path}`).then((r) => r.json());
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  const record = async () => (await bucket.head("metadata/jo-co/p.a/versions/1.0.0.json")).customMetadata;
  const [before, document] = [await record(), await read("/versions/1.0.0")];
  for (const yanked of [true, false]) assert.equal((await yankAs(token, "jo-co", "p.a", "1.0.0", yanked)).status, 200);
  assert.deepEqual((await read()).versions, ["2.0.0", "1.0.0"]);
  assert.equal((await read()).latest, "2.0.0");
  assert.deepEqual(await record(), { ...before, yanked: "false" });
  assert.deepEqual(await read("/versions/1.0.0"), document);
});

test("a signed release needs the time it was signed with", async () => {
  const signed = (published_at) =>
    publish(OPERATOR, "legacy-co", "signed", "1.0.0", "signed", undefined, { published_at, signatures: [{ key_id: "k" }] });
  for (const time of [undefined, "yesterday", 5]) {
    assert.deepEqual(await status(signed(time)), [422, "invalid_publish_meta"]);
  }
  assert.equal((await signed("2026-12-29T10:00:00Z")).status, 201);
});

test("repeating a publish repairs a version that was stored but not recorded", async () => {
  assert.equal((await publish(OPERATOR, "legacy-co", "repair")).status, 201);
  await db.prepare("DELETE FROM versions WHERE name = 'repair'").run();
  assert.equal((await publish(OPERATOR, "legacy-co", "repair")).status, 409);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM versions WHERE name = 'repair'").first()).n, 1);
});

test("the list of changes pages through every version once", async () => {
  const seen = [];
  for (let after = 0; after !== null; ) {
    const page = await (await call("registry", `${REGISTRY}/v1/changes?limit=2&after=${after}`)).json();
    assert.ok(page.items.length <= 2);
    seen.push(...page.items);
    after = page.next;
  }
  const { results } = await db.prepare("SELECT org, name, version, sha256, size FROM versions WHERE org <> 'terraform' ORDER BY rowid").all();
  assert.deepEqual(seen.map(({ seq, yanked, ...rest }) => rest), results);
  assert.equal(seen.find((item) => item.name === "net.http_cli").yanked, true);
  assert.deepEqual(Object.keys(seen[0]).sort(), ["name", "org", "seq", "sha256", "size", "version", "yanked"]);
});

test("a version that was taken down leaves the list, and its number is not used again", async () => {
  const changes = async (after) => (await (await call("registry", `${REGISTRY}/v1/changes?limit=1000&after=${after}`)).json()).items;
  assert.equal((await publish(OPERATOR, "legacy-co", "gone")).status, 201);
  const [{ seq }] = (await changes(0)).slice(-1);
  await db.prepare("UPDATE versions SET removed_at = unixepoch() WHERE name = 'gone'").run();
  assert.deepEqual(await changes(seq - 1), []);
  assert.equal((await publish(OPERATOR, "legacy-co", "after-gone")).status, 201);
  assert.deepEqual((await changes(seq)).map((item) => item.name), ["after-gone"]);

  for (const yanked of [true, false]) {
    const response = await call("registry", `${REGISTRY}/v1/packages/legacy-co/gone/versions/1.0.0/yank`, {
      method: "POST",
      headers: { authorization: `Bearer ${OPERATOR}` },
      body: JSON.stringify({ yanked }),
    });
    assert.equal(response.status, 404);
  }
});

test("a refused version leaves no file behind", async () => {
  const bucket = await mf.getR2Bucket("ARTIFACTS", "registry");
  const files = async () => (await bucket.list({ prefix: "artifacts/" })).objects.length;
  assert.equal((await publish(OPERATOR, "legacy-co", "once")).status, 201);
  const before = await files();
  assert.equal((await publish(OPERATOR, "legacy-co", "once", "1.0.0", "other bytes")).status, 409);
  assert.equal(await files(), before);
});

test("one account cannot publish without end", async () => {
  const token = await tokenFor(await signIn(14, "kim"));
  await claim(token, "kim-co");
  assert.equal((await publish(token, "kim-co", "p.a", "1.0.0")).status, 201);
  const mine = "WHERE org = 'kim-co'";
  await db.prepare(`UPDATE versions SET size = ${1024 ** 3} ${mine}`).run();
  assert.deepEqual(await status(publish(token, "kim-co", "p.a", "1.0.1")), [429, "daily_limit"]);
  await db.prepare(`UPDATE versions SET received_at = received_at - 86401 ${mine}`).run();
  assert.equal((await publish(token, "kim-co", "p.a", "1.0.1")).status, 201);
});

const view = async (path, cookie) => {
  const response = await call("app", `${SITE}${path}`, { headers: { cookie: cookie ?? "" } });
  return { status: response.status, headers: response.headers, html: await response.text() };
};

test("a person claims an org, and withdraws and restores a version on the website", async () => {
  const ann = await signIn(9001, "site-ann");
  assert.match((await view("/", ann)).html, /None yet/);
  await proveLogin("site-ann", "site-acme");
  assert.match((await view("/orgs", ann)).html, /Claim @site-acme<\/button>/);
  const claimed = await post("/orgs", ann, { org: "@site-acme" });
  assert.equal(claimed.headers.get("location"), "/orgs/site-acme");
  const token = await tokenFor(ann);
  assert.equal((await publish(token, "site-acme", "net.http")).status, 201);

  const id = (await db.prepare("SELECT id FROM orgs WHERE slug = 'site-acme'").first()).id;
  const org = await view("/orgs/site-acme", ann);
  assert.ok(org.html.includes(`zpkg-verify=${id}`));
  assert.match(org.html, /site-ann/);
  assert.match(org.html, /published <code>net.http@1.0.0<\/code>/);
  assert.match((await view("/", ann)).html, /@site-acme\.net\.http/);

  const fields = { org: "site-acme", name: "net.http", version: "1.0.0" };
  const read = async () =>
    (await call("registry", `${REGISTRY}/v1/packages/site-acme/net.http/versions/1.0.0`)).json();
  for (const [yanked, word] of [["yes", "Restore"], ["no", "Withdraw"]]) {
    const done = await post("/packages/yank", ann, { ...fields, yanked });
    assert.equal(done.status, 303);
    assert.equal(done.headers.get("location"), "/packages/site-acme/net.http");
    assert.equal((await read()).yanked ?? false, yanked === "yes");
    assert.ok((await view("/packages/site-acme/net.http", ann)).html.includes(`<button>${word}</button>`));
  }
});

test("someone outside the org sees and changes nothing there", async () => {
  const eve = await signIn(9002, "site-eve");
  for (const path of ["/orgs/site-acme", "/packages/site-acme/net.http", "/orgs/no-such-org"]) {
    const { status: code, html } = await view(path, eve);
    assert.equal(code, 404, path);
    assert.doesNotMatch(html, /site-ann|zpkg-verify/);
  }
  assert.doesNotMatch((await view("/", eve)).html, /site-acme/);
  const fields = { org: "site-acme", name: "net.http", version: "1.0.0", yanked: "yes" };
  assert.equal((await post("/packages/yank", eve, fields)).status, 404);
  assert.equal((await post("/orgs", eve, { org: "site_acme" })).status, 409);
  const row = await db.prepare("SELECT yanked FROM versions WHERE org = 'site-acme'").first();
  assert.equal(row.yanked, 0);
});

test("the website needs a session, and refuses another site's form for every change", async () => {
  const ann = await signIn(9001, "site-ann");
  for (const path of ["/orgs", "/orgs/site-acme", "/packages/site-acme/net.http", "/tokens"]) {
    const { status: code, headers } = await view(path);
    assert.deepEqual([code, headers.get("location")], [303, "/"], path);
  }
  const fields = { org: "site-acme", name: "net.http", version: "1.0.0", yanked: "yes", slug: "x" };
  for (const path of ["/orgs", "/tokens", "/tokens/revoke", "/packages/yank", "/logout"]) {
    for (const origin of ["https://evil.test", AUTH, "null"]) {
      assert.equal((await post(path, ann, fields, origin)).status, 403, `${path} from ${origin}`);
    }
  }
  for (const path of ["/packages/yank", "/orgs"]) {
    assert.equal((await post(path, "", fields, SITE)).headers.get("location"), "/");
  }
  assert.equal((await db.prepare("SELECT yanked FROM versions WHERE org = 'site-acme'").first()).yanked, 0);
});

test("the registry refuses a switched-off account even when the website asks", async () => {
  const site = (await mf.getWorker("asks-registry")).fetch;
  const eve = await db.prepare("SELECT id FROM users WHERE login = 'site-eve'").first();
  await proveLogin("site-eve", "eve-late");
  const ask = async (userId) =>
    (await site("https://registry.zpkg.net/claim", { method: "POST", body: JSON.stringify({ userId, org: "eve-late" }) })).status;
  await db.prepare("UPDATE users SET disabled_at = 1 WHERE id = ?").bind(eve.id).run();
  assert.equal(await ask(eve.id), 401);
  assert.equal(await ask("nobody"), 401);
  await db.prepare("UPDATE users SET disabled_at = NULL WHERE id = ?").bind(eve.id).run();
  assert.equal(await ask(eve.id), 201);
});

test("a file in a form changes nothing", async () => {
  const ann = await signIn(9001, "site-ann");
  const form = new FormData();
  form.set("id", new Blob(["x"]), "x");
  const encoded = new Response(form);
  const body = Buffer.from(await encoded.arrayBuffer());
  const response = await call("browser", `${SITE}/tokens/revoke`, {
    method: "POST",
    body,
    headers: { cookie: ann, "x-test-origin": SITE, "content-type": encoded.headers.get("content-type"), "content-length": String(body.length) },
  });
  assert.equal(response.status, 303);
});

test("text from a package or a name cannot become markup", async () => {
  const ann = await signIn(9001, "site-ann");
  const bad = '<img src=x onerror="alert(1)">';
  await db.prepare("UPDATE packages SET description = ?, repo_url = ? WHERE org = 'site-acme'").bind(bad, "javascript:alert(1)").run();
  await db.prepare("UPDATE users SET login = ? WHERE login = 'site-ann'").bind(bad).run();
  for (const path of ["/", "/orgs/site-acme", "/packages/site-acme/net.http"]) {
    const { html, headers } = await view(path, ann);
    assert.doesNotMatch(html, /<img|javascript:/, path);
    assert.match(headers.get("content-security-policy"), /default-src 'none'/);
    assert.equal(headers.get("cache-control"), "no-store");
  }
});

test("the older address only leads to the website", async () => {
  for (const [path, location] of [
    ["/", `${SITE}/`],
    ["/tokens?next=https://evil.test", `${SITE}/`],
    ["/callback?code=a%0d%0ab&state=x", `${SITE}/`],
    ["/callback?code=abc&state=//evil.test", `${SITE}/`],
    ["/callback?code=abc&state=x-_1", `${SITE}/callback?code=abc&state=x-_1`],
  ]) {
    const response = await call("accounts", `${AUTH}${path}`);
    assert.deepEqual([response.status, response.headers.get("location")], [303, location], path);
  }
});

test("the registry's own addresses do not reach what the website uses", async () => {
  for (const path of ["/yank", "/claim"]) {
    const response = await call("registry", `${REGISTRY}${path}`, {
      method: "POST",
      body: JSON.stringify({ userId: "x", org: "site-acme", name: "net.http", version: "1.0.0", yanked: true }),
    });
    assert.equal(response.status, 404, path);
  }
});

test("secrets are stored only as hashes", async () => {
  const token = await tokenFor(await signIn(8, "gil"));
  const rows = JSON.stringify([
    (await db.prepare("SELECT * FROM tokens").all()).results,
    (await db.prepare("SELECT * FROM sessions").all()).results,
  ]);
  assert.ok(!rows.includes(token) && !rows.includes(token.slice(5)));
});

test("publishing needs a repository that names the org, and says how to add it", async () => {
  const token = await tokenFor(await signIn(9, "hal"));
  await claim(token, "hal-co");
  const from = (repo, name) => publish(token, "hal-co", name, "1.0.0", name, repo);
  const refused = await from("https://github.com/popular/tool", "p.a");
  const { error, detail } = await refused.json();
  assert.deepEqual([refused.status, error], [403, "repository_not_verified"]);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM packages WHERE org = 'hal-co'").first()).n, 0);
  assert.deepEqual(await status(from("https://GITHUB.com/popular/tool", "p.a")), [400, "invalid_repository_url"]);

  controlFiles.set("/hal/.github", detail.match(/zpkg-verify=[0-9a-f-]{36}/)[0]);
  assert.equal((await from("https://github.com/hal/any", "p.a")).status, 201);
  const version = await (await call("registry", `${REGISTRY}/v1/packages/hal-co/p.a/versions/1.0.0`)).json();
  assert.equal(version.published_at, "2001-01-01T00:00:00Z", "a signature covers the publisher's time");
  assert.ok(Date.now() - Date.parse(version.registry_received_at) < 60_000, "our clock says how old it is");
  assert.deepEqual(await status(from(null, "p.b")), [400, "invalid_repository_url"]);
  assert.deepEqual(version.checks, { repository: "proven", vcs_tag: "unchecked" });
  assert.equal((await from("https://gitlab.com/hal/any", "p.c")).status, 201);
  const other = await (await call("registry", `${REGISTRY}/v1/packages/hal-co/p.c`)).json();
  assert.deepEqual(other.checks, { repository: "unchecked_host" });
  for (const repo of ["javascript:alert(1)", "http://gitlab.com/hal/any", "https://localhost/hal"]) {
    assert.deepEqual(await status(from(repo, "p.d")), [400, "invalid_repository_url"], repo);
    assert.deepEqual(await status(publish(OPERATOR, "legacy-co", "d", "1.0.0", "d", repo)), [400, "invalid_repository_url"], repo);
  }
  const mirrored = (mirrors) => publish(token, "hal-co", "p.e", "1.0.0", "e", "https://github.com/hal/any", { mirrors });
  assert.deepEqual(await status(mirrored([{ url: "javascript:alert(1)" }])), [422, "invalid_publish_meta"]);
  assert.deepEqual(await status(mirrored([{ alternate_urls: ["file:///etc/passwd"] }])), [422, "invalid_publish_meta"]);
  const rows = await db.prepare(
    `SELECT v.name, v.repo_check, v.repo_id, v.org_id = o.id AS org, v.token_id = t.id AS token
     FROM versions v JOIN orgs o ON o.slug = v.org JOIN tokens t ON t.user_id = v.published_by
     WHERE v.org = 'hal-co' ORDER BY v.name`,
  ).all();
  assert.deepEqual(rows.results, [
    { name: "p.a", repo_check: "proven", repo_id: 77, org: 1, token: 1 },
    { name: "p.c", repo_check: "unchecked_host", repo_id: null, org: 1, token: 1 },
  ]);
});

test("one address cannot search without end", async () => {
  const search = (address) =>
    call("registry", `${REGISTRY}/v1/search?q=x`, { headers: { "cf-connecting-ip": address } }).then((response) => response.status);
  // The count starts again every full minute, and must not do so in between.
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 10_000) await new Promise((resolve) => setTimeout(resolve, left + 100));
  const answers = [];
  for (let host = 1; host <= 61; host += 1) answers.push(await search(`2001:db8:1:2::${host.toString(16)}`));
  assert.equal(answers.at(-1), 429, "the whole /64 shares one budget");
  assert.equal(answers[0], 200);
  const changes = await call("registry", `${REGISTRY}/v1/changes`, { headers: { "cf-connecting-ip": "2001:db8:1:2::1" } });
  assert.equal(changes.status, 429);
  assert.equal(await search("2001:db8:1:3::1"), 200);
});

test("installs keep working when the database is gone", async () => {
  await publish(OPERATOR, "legacy-co", "offline");
  await db.prepare("ALTER TABLE tokens RENAME TO tokens_gone").run();
  try {
    assert.equal((await call("registry", `${REGISTRY}/v1/packages/legacy-co/offline/versions/1.0.0`)).status, 200);
    assert.deepEqual(await status(publish("zpkg_anything", "legacy-co", "x")), [503, "registry_unavailable"]);
  } finally {
    await db.prepare("ALTER TABLE tokens_gone RENAME TO tokens").run();
  }
});

test("an upload is not stored when the org changes hands meanwhile", async () => {
  const token = await tokenFor(await signIn(870, "slow-sam"));
  assert.equal((await claim(token, "slow-sam")).status, 201);
  assert.equal((await publish(token, "slow-sam", "net.http")).status, 201);
  duringUpload = () => db.prepare("UPDATE orgs SET id = 'next-holder' WHERE slug = 'slow-sam'").run();
  assert.deepEqual(await status(publish(token, "slow-sam", "net.http", "1.0.1")), [403, "not_an_org_member"]);
  assert.equal((await call("registry", `${REGISTRY}/v1/packages/slow-sam/net.http/versions/1.0.1`)).status, 404);
  assert.equal((await publish(token, "slow-sam", "net.http", "1.0.2")).status, 201, "the next upload uses the new id");
});

test("an org is handed to another person on the website", async () => {
  const get = async (path, cookie) => (await call("app", `${SITE}${path}`, { headers: { cookie } })).text();
  const age = (login) =>
    db.prepare("UPDATE sessions SET created_at = created_at - 601 WHERE user_id = (SELECT id FROM users WHERE login = ?)").bind(login).run();
  const seller = await signIn(880, "seller");
  assert.equal((await claim(await tokenFor(seller), "seller")).status, 201);
  assert.equal((await publish(await tokenFor(seller), "seller", "net.http")).status, 201);
  assert.match(await get("/orgs/seller", seller), /transfers\/new\?org=seller/);
  people.set("buyer", { id: 881, login: "buyer", type: "User" });
  people.set("some-org", { id: 882, login: "some-org", type: "Organization" });

  const text = async (path, cookie, fields) => {
    const response = await post(path, cookie, fields);
    return [response.status, response.headers.get("location") ?? (await response.text())];
  };
  assert.match((await text("/transfers/check", seller, { org: "seller", login: "some-org" }))[1], /Nobody was found/);
  const stranger = await signIn(883, "stranger");
  assert.equal((await text("/transfers/check", stranger, { org: "seller", login: "buyer" }))[0], 403);
  assert.equal((await text("/transfers", stranger, { org: "seller", login: "buyer", id: "881" }))[0], 409);
  const [, checked] = await text("/transfers/check", seller, { org: "seller", login: "buyer" });
  assert.match(checked, /GitHub id 881/);
  assert.match(checked, /net\.http/);
  assert.match((await text("/transfers", seller, { org: "seller", login: "buyer", id: "999" }))[1], /Nobody was found/, "the name moved meanwhile");
  await age("seller");
  assert.equal((await text("/transfers", seller, { org: "seller", login: "buyer", id: "881" }))[0], 403, "an old session is not enough");

  const again = await signIn(880, "seller");
  const [started, path] = await text("/transfers", again, { org: "seller", login: "buyer", id: "881" });
  assert.equal(started, 303);
  assert.match(path, /^\/transfers\/[0-9a-f-]{36}$/);
  const id = path.split("/").at(-1);
  assert.match(await get("/", again), /is offered to/);
  assert.match(await get(path, stranger), /meant for somebody else/);

  // The buyer signs in here for the first time, and proves the name after the account moved to them.
  const buyer = await signIn(881, "buyer", "?to=transfers");
  await tokenFor(buyer, { name: "buyer <laptop>" });
  assert.match(await get("/", buyer), /seller wants to hand/);
  assert.doesNotMatch(await get(path, buyer), /action="\/transfers\/approve"/);
  assert.match((await text("/transfers/approve", buyer, { id }))[1], /First show that the name is yours/);
  await proveLogin("buyer", "seller");
  const offer = await get(path, buyer);
  assert.match(offer, /action="\/transfers\/approve"/);
  assert.match(offer, /buyer &#60;laptop&#62;/);
  await age("buyer");
  assert.equal((await text("/transfers/approve", buyer, { id }))[0], 403);
  await db.prepare("UPDATE sessions SET created_at = created_at + 601 WHERE user_id = (SELECT id FROM users WHERE login = 'buyer')").run();
  assert.equal((await text("/transfers/approve", buyer, { id }))[0], 303);

  const schedule = async () =>
    assert.equal((await (await mf.getWorker("accounts")).scheduled({ scheduledTime: new Date(), cron: "41 * * * *" })).outcome, "ok");
  await schedule();
  assert.match(await get("/orgs/seller", again), /Hand this organization/, "still the seller's");
  await db.prepare("UPDATE org_transfers SET finish_at = unixepoch() WHERE id = ?").bind(id).run();
  await schedule();
  assert.match(await get("/orgs/seller", again), /Not found/);
  assert.match(await get("/orgs/seller", buyer), /took over the organization/);
  assert.match(await get("/", again), /went from seller to/, "the old owner is told");
  assert.deepEqual(await status(publish(await tokenFor(again), "seller", "net.http", "1.0.1")), [403, "not_an_org_member"]);
  assert.equal((await publish(await tokenFor(buyer), "seller", "net.http", "1.0.1")).status, 201);
  const ownerOf = async (version) =>
    (await (await call("registry", `${REGISTRY}/v1/packages/seller/net.http/versions/${version}`)).json()).owner_id;
  const row = await db.prepare("SELECT org_id, new_org_id FROM org_transfers WHERE id = ?").bind(id).first();
  assert.deepEqual([await ownerOf("1.0.0"), await ownerOf("1.0.1")], [row.org_id, row.new_org_id], "each version says who published it");
});

test("either person can stop a transfer from an old session", async () => {
  const owner = await signIn(890, "keeper");
  assert.equal((await claim(await tokenFor(owner), "keeper")).status, 201);
  people.set("taker", { id: 891, login: "taker", type: "User" });
  const { headers } = await post("/transfers", owner, { org: "keeper", login: "taker", id: "891" });
  const id = headers.get("location").split("/").at(-1);
  const taker = await signIn(891, "taker");
  const page = async () => (await call("app", `${SITE}/transfers/${id}`, { headers: { cookie: taker } })).text();
  assert.doesNotMatch(await page(), /can no longer hand/);
  await db.prepare("UPDATE org_members SET role = 'publisher' WHERE org = 'keeper'").run();
  assert.match(await page(), /can no longer hand/);
  await db.prepare("UPDATE org_members SET role = 'owner' WHERE org = 'keeper'").run();
  await db.prepare("UPDATE sessions SET created_at = 1").run();
  assert.equal((await post("/transfers/end", taker, { id })).status, 303);
  assert.equal((await post("/transfers/end", owner, { id })).status, 409);
  assert.match(await (await call("app", `${SITE}/transfers`, { headers: { cookie: owner } })).text(), /the other person declined/);
});

test("without the switch there are no transfers", async () => {
  const cookie = await signIn(895, "early");
  assert.equal((await claim(await tokenFor(cookie), "early")).status, 201);
  const get = (path) => call("accounts-as-deployed", `${SITE}${path}`, { headers: { cookie } });
  assert.equal((await get("/transfers")).status, 404);
  assert.equal((await get("/transfers/new?org=early")).status, 404);
  const org = await get("/orgs/early");
  assert.equal(org.status, 200);
  assert.doesNotMatch(await org.text(), /transfers/);
  assert.equal((await (await mf.getWorker("accounts-as-deployed")).scheduled({ cron: "41 * * * *" })).outcome, "ok");
});
