#!/usr/bin/env node
/**
 * Keep a copy of every published package file on GitHub Releases, so a locked
 * install still works when zpkg.net, its Workers and R2 are all down.
 *
 * A file's address follows from its SHA-256 alone:
 *
 *   https://github.com/<repo>/releases/download/files-<first 3 hex>/<sha256>.tar.gz
 *
 * A client that has a lockfile needs nothing else, and checks the bytes against
 * the hash it already holds. One release takes at most 1000 files, so they are
 * spread over 4096 releases. Anybody can publish files whose hashes start with
 * the same three digits and fill one of them, so a file that does not fit gets
 * a release of its own, `file-<sha256>`.
 *
 * It runs in a workflow of the repository that holds the copies, with that
 * repository's own GITHUB_TOKEN. The registry has no GitHub credential. How far
 * it got is kept in the text of the release `copy-state`, so the work of a run
 * depends on what is new and not on everything ever published.
 */
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const SHA256 = /^[a-f0-9]{64}$/;
const FORMATS = [["tar.gz", "application/gzip"], ["zip", "application/zip"]];
const STATE_TAG = "copy-state";
/** GitHub allows this token 1000 requests an hour. A file takes six when its group is full. */
const MAX_NEW = 140;
const MAX_RETRIES = 20;
const MAX_LISTED = 10_000;
/** The text of a release holds 125,000 characters. */
const MAX_WAITING = 1000;
const SAVE_EVERY = 25;

export const releaseTag = (sha256) => `files-${sha256.slice(0, 3)}`;
export const ownReleaseTag = (sha256) => `file-${sha256}`;

function github({ repository, token, fetcher }) {
  const api = `https://api.github.com/repos/${repository}/releases`;
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "zpkg-release-copies",
    "x-github-api-version": "2022-11-28",
  };
  const ask = (url, init = {}) => fetcher(url, { ...init, headers: { ...headers, ...init.headers } });
  const read = async (response, what) => {
    if (!response.ok) throw new Error(`${what}: GitHub answered ${response.status}`);
    return response.json();
  };
  const releases = new Map();

  /** Find a release by its tag, or create it. */
  async function release(tag, body) {
    if (releases.has(tag)) return releases.get(tag);
    const found = await ask(`${api}/tags/${tag}`);
    const row = found.status === 404
      ? await read(
          await ask(api, { method: "POST", body: JSON.stringify({ tag_name: tag, name: tag, body, make_latest: "false" }) }),
          `create ${tag}`,
        )
      : await read(found, tag);
    releases.set(tag, row);
    return row;
  }

  /** Remove what is left of an upload that broke off. It cannot be downloaded, and blocks its name. */
  async function removeBroken(id, name) {
    for (let page = 1; page <= 10; page += 1) {
      const assets = await read(await ask(`${api}/${id}/assets?per_page=100&page=${page}`), "list files");
      const asset = assets.find((row) => row.name === name);
      if (asset?.state === "uploaded") return true;
      if (asset) await ask(`${api}/assets/${asset.id}`, { method: "DELETE" });
      if (asset || assets.length < 100) return false;
    }
    return false;
  }

  /** Whether the file could be stored in this release. */
  async function store(tag, name, type, bytes) {
    const { id } = await release(tag, "Package files, named by their SHA-256.");
    const response = await ask(`https://uploads.github.com/repos/${repository}/releases/${id}/assets?name=${name}`, {
      method: "POST",
      headers: { "content-type": type },
      body: bytes,
    });
    if (response.ok) return true;
    if (response.status !== 422) throw new Error(`upload: GitHub answered ${response.status}`);
    const { errors = [] } = await response.json().catch(() => ({}));
    if (!errors.some((error) => error.code === "already_exists")) return false;
    if (await removeBroken(id, name)) return true;
    throw new Error("an earlier upload broke off; it is removed, and the next run tries again");
  }

  return {
    store,
    /** Asked on the public download address, which has no hourly limit. */
    async has(sha256) {
      for (const tag of [releaseTag(sha256), ownReleaseTag(sha256)]) {
        for (const [extension] of FORMATS) {
          const url = `https://github.com/${repository}/releases/download/${tag}/${sha256}.${extension}`;
          const { status } = await fetcher(url, { method: "HEAD", redirect: "manual" });
          if (status === 200 || status === 302) return true;
          if (status !== 404) throw new Error(`looking for a copy: GitHub answered ${status}`);
        }
      }
      return false;
    },
    async readState() {
      const { body } = await release(STATE_TAG, JSON.stringify({ after: 0, waiting: [] }));
      const state = JSON.parse(body);
      if (!Number.isSafeInteger(state.after) || !Array.isArray(state.waiting)) throw new Error(`${STATE_TAG} is damaged`);
      return state;
    },
    async writeState(state) {
      const { id } = await release(STATE_TAG);
      await read(await ask(`${api}/${id}`, { method: "PATCH", body: JSON.stringify({ body: JSON.stringify(state) }) }), "save");
    },
  };
}

async function listChanges(fetcher, registry, after) {
  const response = await fetcher(`${registry}/v1/changes?limit=1000&after=${after}`);
  if (!response.ok) throw new Error(`the registry answered ${response.status}`);
  const page = await response.json();
  let last = after;
  for (const { seq, sha256 } of page.items) {
    if (!SHA256.test(sha256)) throw new Error(`the registry listed a bad hash: ${sha256}`);
    if (!(seq > last)) throw new Error("the registry's list does not advance");
    last = seq;
  }
  return page.items;
}

/** Whether the registry still lists this file at this place. */
async function isListed(fetcher, registry, [sha256, , seq]) {
  const response = await fetcher(`${registry}/v1/changes?limit=1&after=${seq - 1}`);
  if (!response.ok) throw new Error(`the registry answered ${response.status}`);
  const [first] = (await response.json()).items;
  return first?.seq === seq && first.sha256 === sha256;
}

/** Null when the CDN has no such file. */
async function download(fetcher, cdn, sha256, size) {
  for (const [extension, type] of FORMATS) {
    const response = await fetcher(`${cdn}/artifacts/${sha256}.${extension}`);
    if (response.status === 404) continue;
    if (!response.ok) throw new Error(`download answered ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== sha256 || bytes.length !== size) throw new Error(`got ${bytes.length} bytes with sha256 ${actual}`);
    return { bytes, extension, type };
  }
  return null;
}

/**
 * New files first, then some that failed before. A file that fails waits in a
 * line of its own, so it never holds up the others.
 *
 * @returns {Promise<{copied: number, more: boolean, waiting: number, failed: string[], dropped: string[]}>}
 */
export async function copyNew({
  repository, token, registry, cdn, fetcher = fetch, limit = MAX_NEW, retries = MAX_RETRIES, fromStart = false,
}) {
  const hub = github({ repository, token, fetcher });
  const state = await hub.readState();
  if (fromStart) state.after = 0;
  const result = { copied: 0, more: false, waiting: 0, failed: [], dropped: [] };
  const old = state.waiting.splice(0, retries);

  const copy = async (file) => {
    const [sha256, size] = file;
    try {
      if (await hub.has(sha256)) return;
      const found = await download(fetcher, cdn, sha256, size);
      if (!found) {
        // Taken down. A file that was published twice is listed twice, and is
        // still there as long as one of the two is.
        if (!(await isListed(fetcher, registry, file))) return;
        throw new Error("the registry lists it, but the CDN does not have it");
      }
      const { bytes, extension, type } = found;
      const name = `${sha256}.${extension}`;
      if (!(await hub.store(releaseTag(sha256), name, type, bytes))
          && !(await hub.store(ownReleaseTag(sha256), name, type, bytes))) {
        throw new Error("GitHub refused the file");
      }
      result.copied += 1;
    } catch (error) {
      result.failed.push(`${sha256}: ${error.message}`);
      if (!state.waiting.some(([waiting]) => waiting === sha256)) state.waiting.push(file);
    }
  };

  let listed = 0;
  let tried = 0;
  reading: while (listed < MAX_LISTED) {
    const items = await listChanges(fetcher, registry, state.after);
    if (items.length === 0) break;
    for (const { seq, sha256, size } of items) {
      if (tried >= limit) {
        result.more = true;
        break reading;
      }
      const before = result.copied + result.failed.length;
      await copy([sha256, size, seq]);
      state.after = seq;
      listed += 1;
      if (result.copied + result.failed.length > before) {
        tried += 1;
        // `old` is not in the line yet, so it has to be saved with it.
        if (tried % SAVE_EVERY === 0) await hub.writeState({ after: state.after, waiting: [...state.waiting, ...old].slice(-MAX_WAITING) });
      }
    }
  }
  for (const file of old) await copy(file);
  result.dropped = state.waiting.splice(0, Math.max(0, state.waiting.length - MAX_WAITING)).map(([sha256]) => sha256);
  result.waiting = state.waiting.length;
  await hub.writeState(state);
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token, FROM_START } = process.env;
  if (!repository || !token) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  const result = await copyNew({
    repository,
    token,
    registry: "https://registry.zpkg.net",
    cdn: "https://cdn.zpkg.net",
    fromStart: FROM_START === "true",
  });
  console.log(`copied ${result.copied}, waiting for another try ${result.waiting}${result.more ? ", more in the next run" : ""}`);
  for (const failure of result.failed) console.error(failure);
  for (const sha256 of result.dropped) console.error(`${sha256}: given up, because too many files are waiting`);
  if (result.failed.length || result.dropped.length) process.exitCode = 1;
}
