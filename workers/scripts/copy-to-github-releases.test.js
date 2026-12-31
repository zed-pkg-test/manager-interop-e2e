import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { copyNew, ownReleaseTag, releaseTag } from "./copy-to-github-releases.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const TOKEN = "repo-token";

/** A registry, a CDN and the parts of GitHub that are used. `limit` is the size of one release. */
function world(files, { corrupt = new Set(), missing = new Set(), zip = [], limit = 1000, pageSize = 2 } = {}) {
  const texts = [];
  const byHash = new Map();
  const removed = new Set();
  const publish = (text) => {
    texts.push(text);
    byHash.set(digest(text), text);
  };
  files.forEach(publish);
  const releases = [];
  const counts = { api: 0 };
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });

  const api = (url, init) => {
    counts.api += 1;
    const at = url.pathname.replace("/repos/zed-pkg/files/releases", "");
    const byId = releases.find((row) => at.startsWith(`/${row.id}`));
    if (url.hostname === "uploads.github.com") {
      const name = url.searchParams.get("name");
      if (byId.assets.some((asset) => asset.name === name)) return reply({ errors: [{ code: "already_exists" }] }, 422);
      if (byId.assets.length >= limit) return reply({ errors: [{ code: "custom", message: "full" }] }, 422);
      byId.assets.push({ id: Math.random(), name, state: "uploaded", text: Buffer.from(init.body).toString() });
      return reply({}, 201);
    }
    if (init.method === "DELETE") {
      for (const row of releases) row.assets = row.assets.filter((asset) => at !== `/assets/${asset.id}`);
      return new Response(null, { status: 204 });
    }
    if (init.method === "PATCH") return reply(Object.assign(byId, JSON.parse(init.body)));
    if (init.method === "POST") {
      const release = { id: `r${releases.length + 1}-`, assets: [], ...JSON.parse(init.body) };
      releases.push(release);
      return reply(release, 201);
    }
    if (at.startsWith("/tags/")) {
      const release = releases.find((row) => at === `/tags/${row.tag_name}`);
      return release ? reply(release) : reply({}, 404);
    }
    const page = Number(url.searchParams.get("page"));
    return reply(byId.assets.slice((page - 1) * 100, page * 100));
  };

  const fetcher = async (input, init = {}) => {
    const url = new URL(input);
    const asksApi = ["api.github.com", "uploads.github.com"].includes(url.hostname);
    assert.equal(Boolean(init.headers?.authorization), asksApi, "the token goes to GitHub's API only");
    if (asksApi) return api(url, init);
    if (url.hostname === "github.com") {
      const [tag, name] = url.pathname.split("/").slice(-2);
      const found = releases.find((row) => row.tag_name === tag)?.assets.some((row) => row.name === name && row.state === "uploaded");
      return new Response(null, { status: found ? 302 : 404 });
    }
    if (url.hostname === "registry.test") {
      const after = Number(url.searchParams.get("after"));
      const items = texts.map((text, i) => ({ seq: i + 1, sha256: digest(text), size: text.length }));
      const limit = Math.min(pageSize, Number(url.searchParams.get("limit")));
      return reply({ items: items.filter(({ seq }) => seq > after && !removed.has(texts[seq - 1])).slice(0, limit) });
    }
    const [, sha, extension] = url.pathname.match(/^\/artifacts\/([a-f0-9]{64})\.(.+)$/);
    const text = byHash.get(sha);
    if (missing.has(text) || removed.has(text)) return reply({}, 404);
    if ((extension === "zip") !== zip.includes(text)) return reply({}, 404);
    return new Response(corrupt.has(text) ? "evil" : text);
  };
  const run = (options) =>
    copyNew({ repository: "zed-pkg/files", token: TOKEN, registry: "https://registry.test", cdn: "https://cdn.test", fetcher, ...options });
  return {
    run, publish, releases, counts, takeDown: (text) => removed.add(text),
    assets: () => releases.flatMap((row) => row.assets.map((asset) => [row.tag_name, asset])),
  };
}

test("each file is copied once, to the address its hash gives", async () => {
  const github = world(["one", "two", "three", "four", "five", "one"], { zip: ["two"] });
  const result = await github.run();
  assert.deepEqual(result, { copied: 5, more: false, waiting: 0, failed: [], dropped: [] });
  assert.equal(github.assets().length, 5);
  for (const [tag, { name, text }] of github.assets()) {
    assert.equal(tag, releaseTag(digest(text)));
    assert.equal(name, `${digest(text)}.${text === "two" ? "zip" : "tar.gz"}`);
  }
  assert.equal((await github.run({ fromStart: true })).copied, 0, "a second look at everything copies nothing twice");
});

test("a run costs what is new, however much was copied before", async () => {
  const github = world(Array.from({ length: 120 }, (_, i) => `file ${i}`), { pageSize: 1000 });
  await github.run();
  github.publish("new");
  github.counts.api = 0;
  assert.equal((await github.run()).copied, 1);
  assert.ok(github.counts.api <= 5, `${github.counts.api} requests`);
});

test("files that keep failing never hold up the others", async () => {
  const bad = Array.from({ length: 12 }, (_, i) => `bad ${i}`);
  const corrupt = new Set(bad);
  const github = world([...bad, "good"], { corrupt });
  for (let run = 0; run < 3; run += 1) await github.run({ limit: 5, retries: 2 });
  assert.deepEqual(github.assets().map(([, { text }]) => text), ["good"]);
  github.publish("later");
  const result = await github.run({ limit: 5, retries: 2 });
  assert.deepEqual([result.copied, result.waiting, result.failed.length], [1, 12, 2]);
  assert.match(result.failed[0], /got 4 bytes/);
  // All of them get their turn, and are copied once the cause is gone.
  corrupt.clear();
  for (let run = 0; run < 6; run += 1) await github.run({ limit: 5, retries: 2 });
  assert.equal(github.assets().length, 14);
});

test("a file that is taken down while it waits is forgotten", async () => {
  const github = world(["one", "two"], { missing: new Set(["one", "two"]) });
  assert.equal((await github.run()).waiting, 2, "a listed file that is missing is an error");
  github.takeDown("one");
  const result = await github.run();
  assert.deepEqual([result.waiting, result.failed.length], [1, 1]);
  assert.match(result.failed[0], new RegExp(`^${digest("two")}: the registry lists it`));
});

test("a full run stays below GitHub's hourly limit when every group is full", async () => {
  const texts = Array.from({ length: 200 }, (_, i) => `file ${i}`);
  const github = world(texts, { limit: 1, pageSize: 1000 });
  for (const tag of new Set(texts.map((text) => releaseTag(digest(text))))) {
    github.releases.push({ id: `full-${tag}-`, tag_name: tag, assets: [{ id: tag, name: "other", state: "uploaded", text: "" }] });
  }
  assert.equal((await github.run()).copied, 140);
  assert.ok(github.counts.api < 1000, `${github.counts.api} requests`);
});

test("a run stops at its limit and the next one carries on", async () => {
  const github = world(["one", "two", "three"]);
  const first = await github.run({ limit: 2 });
  assert.deepEqual([first.copied, first.more], [2, true]);
  const second = await github.run({ limit: 2 });
  assert.deepEqual([second.copied, second.more], [1, false]);
});

test("a file gets a release of its own when its group is full", async () => {
  const sha = digest("one");
  const github = world(["one"], { limit: 1 });
  github.releases.push({ id: "full-", tag_name: releaseTag(sha), assets: [{ id: 1, name: "other", state: "uploaded", text: "" }] });
  assert.equal((await github.run()).copied, 1);
  assert.equal(github.assets().find(([, { text }]) => text === "one")[0], ownReleaseTag(sha));
  assert.equal((await github.run({ fromStart: true })).copied, 0);
});

test("an upload that broke off is replaced", async () => {
  const sha = digest("one");
  const github = world(["one"]);
  github.releases.push({ id: "old-", tag_name: releaseTag(sha), assets: [{ id: 9, name: `${sha}.tar.gz`, state: "starter" }] });
  assert.equal((await github.run()).waiting, 1);
  assert.deepEqual([(await github.run()).copied, github.assets()[0][1].state], [1, "uploaded"]);
});
