/**
 * Whether the publisher controls the repository a manifest names.
 *
 * The same rule and the same file as `zed-api-server.rs`: a line with the
 * org's own id, in the repository or in its owner's `.github` repository.
 *
 * Names on GitHub can change hands, and an old name may lead to somebody
 * else's repository. So a redirected name is refused, and the `.github`
 * repository counts only if the same account, by its permanent id, owns both.
 */

export const CONTROL_FILE = ".well-known/zpkg-verify.txt";
const MAX_CONTROL_FILE_BYTES = 64 * 1024;
const API = "https://api.github.com";
const GITHUB = /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/;

const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/;
const MAX_URL_LENGTH = 2048;

/**
 * An address we are willing to keep and show: `https` with a public host name
 * and no user name or port, or GitHub's `git@github.com:owner/repo`. Other
 * programs turn these into links, so a script or a local address must not
 * get in.
 */
export function isPublicUrl(value) {
  if (typeof value !== "string" || value.length > MAX_URL_LENGTH || /[^\x21-\x7e]|[<>"'`\\]/.test(value)) return false;
  if (value.startsWith("git@")) return GITHUB.test(value);
  if (!value.startsWith("https://") || !URL.canParse(value)) return false;
  const { hostname, username, password, port } = new URL(value);
  return HOST.test(hostname) && !/\.(?:localhost|local|internal)$/.test(hostname)
    && username === "" && password === "" && port === "";
}

export const controlLine = (orgId) => `zpkg-verify=${orgId}`;

/**
 * `{ check, repoId }`. `check` is "proven", "unproven", "unreadable", or
 * "unchecked_host" for a host we cannot check. `repoId` is GitHub's permanent
 * id of a proven repository, otherwise null.
 */
export async function repoControl(repoUrl, orgId, { credentials = null, get = fetch } = {}) {
  if (!isPublicUrl(repoUrl)) return { check: "unreadable", repoId: null };
  const match = GITHUB.exec(repoUrl);
  if (!match || /^\.+$/.test(match[1]) || /^\.+$/.test(match[2])) {
    return { check: namesGithub(repoUrl) ? "unreadable" : "unchecked_host", repoId: null };
  }
  const [, owner, repo] = match;
  const read = (path, accept) => githubGet(path, accept, credentials, get);
  const refused = (check) => ({ check, repoId: null });

  const found = await repository(owner, repo, read);
  if (found === "missing") return refused("unproven");
  if (found === "renamed") return refused("unreadable");
  const proven = { check: "proven", repoId: found.id };
  if (await namesOrg(owner, repo, orgId, read)) return proven;
  if (repo === ".github") return refused("unproven");
  const shared = await repository(owner, ".github", read);
  if (shared.ownerId !== found.ownerId) return refused("unproven");
  return (await namesOrg(owner, ".github", orgId, read)) ? proven : refused("unproven");
}

/** An address written so that it could mean GitHub without looking like it. */
function namesGithub(repoUrl) {
  const authority = repoUrl.split("://").at(-1).split("/")[0];
  return authority.includes("%") || repoUrl.toLowerCase().includes("github.com");
}

/** `{ id, ownerId }`, "missing", or "renamed" when GitHub sends the name elsewhere. */
async function repository(owner, repo, read) {
  const response = await read(`/repos/${owner}/${repo}`, "application/vnd.github+json");
  if (response.status !== 200) {
    await response.body?.cancel();
    return response.status === 404 ? "missing" : "renamed";
  }
  const { id, owner: account } = await response.json();
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(account?.id)) {
    throw new Error("GitHub answered without a repository id");
  }
  return { id, ownerId: account.id };
}

async function namesOrg(owner, repo, orgId, read) {
  const response = await read(`/repos/${owner}/${repo}/contents/${CONTROL_FILE}`, "application/vnd.github.raw+json");
  if (response.status !== 200) {
    await response.body?.cancel();
    return false;
  }
  const text = await response.text();
  return text.length <= MAX_CONTROL_FILE_BYTES
    && text.split("\n").some((line) => line.trim() === controlLine(orgId));
}

/**
 * Asks as our OAuth app when it is configured. That shows only public data,
 * and has a quota of its own instead of the one for everybody on Cloudflare.
 */
async function githubGet(path, accept, credentials, get) {
  const headers = { accept, "user-agent": "zpkg-registry" };
  if (credentials) headers.authorization = `Basic ${btoa(`${credentials.id}:${credentials.secret}`)}`;
  const response = await get(`${API}${path}`, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) });
  if ([401, 403, 429].includes(response.status) || response.status >= 500) {
    await response.body?.cancel();
    throw new Error(`GitHub answered ${response.status}`);
  }
  return response;
}
