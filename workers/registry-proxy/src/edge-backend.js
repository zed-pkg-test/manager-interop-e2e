/**
 * The registry operations this Worker completes from D1 and R2, for as long
 * as the Workers are the backend (`REGISTRY_BACKEND = "edge"`).
 */

import { authenticate, handleEdgePublish, handleEdgeYank, refuseScope } from "../../shared/edge-publish.js";
import { jsonResponse, parseRegistryPath } from "../../shared/github-fallback.js";
import { publicNativeHostFromOrg } from "../../shared/native-public.js";
import { collisionKey } from "../../shared/package-segment.js";
import { claimOrg, listChanges, searchPackages } from "../../shared/registry-db.js";

const MAX_ORG_PAGES = 20;
const CLAIM_STATUS = { invalid_org: 422, org_reserved: 409, org_has_packages: 409, org_taken: 409, org_unproven: 403, too_many_orgs: 429 };
const CLAIM_DETAIL = {
  invalid_org: "an org is 1 to 64 lowercase letters, digits, `-` or `_`, starting with a letter or digit",
  org_reserved:
    "this name is reserved, so nobody can claim it. Choose another name. " +
    "If it is your project's own name, ask for it at https://github.com/zed-pkg/zed-infra/issues",
  org_has_packages:
    "this org has packages from before accounts existed, so nobody can claim it. " +
    "If they are yours, ask for it at https://github.com/zed-pkg/zed-infra/issues",
  org_taken: "this org exists already. Ask one of its owners, or choose another name",
  org_unproven:
    "only the GitHub account of the same name, or an owner of the GitHub organization of that name, can claim this org. " +
    "Show that it is yours at https://app.zpkg.net/orgs, then claim within an hour",
  too_many_orgs: "this account has claimed as many orgs as it may",
};

export function edgeIsBackend(env) {
  return env.REGISTRY_BACKEND === "edge" && Boolean(env.DB && env.ARTIFACTS);
}

/** Answer the request, or return null when it is not one of these operations. */
export async function handleEdgeBackend(request, env, routeName) {
  const operation = {
    version: request.method === "PUT" ? publish : null,
    yank,
    claim_org: claim,
    search: list,
    list_packages: list,
    changes,
  }[routeName];
  if (!operation) return null;
  try {
    return await operation(request, env, new URL(request.url));
  } catch (error) {
    console.error("edge backend failed", error);
    return answer(503, { error: "registry_unavailable", detail: "try again shortly" });
  }
}

/** One result shape for every publish, whichever path reached it. */
export function publishResponse(result) {
  const headers = {};
  // The response body stays exactly the published contract; the mirror outcome
  // rides in a header so an operator can see it.
  if (result.ghcr) headers["x-zpkg-ghcr"] = result.ghcr.ok ? "mirrored" : result.ghcr.reason;
  return jsonResponse(result.body, result.status, { source: "edge-r2", headers });
}

async function publish(request, env, url) {
  return publishResponse(await handleEdgePublish(request, env, parseRegistryPath(url.pathname)));
}

async function yank(request, env, url) {
  const { status, body } = await handleEdgeYank(
    request,
    env,
    parseRegistryPath(url.pathname.replace(/\/yank$/, "")),
  );
  return answer(status, body);
}

async function claim(request, env) {
  const principal = await authenticate(request, env);
  if (!principal) return answer(401, { error: "unauthorized", detail: "claiming an org requires a token" });
  if (principal.operator || principal.tokenOrg !== null) {
    return answer(403, { error: "forbidden", detail: "claiming an org needs a user token that is not limited to one org" });
  }
  if (!principal.scopes.includes("claim")) {
    const { status, body } = refuseScope("claim");
    return answer(status, body);
  }
  const body = await request.json().catch(() => null);
  return claimFor(principal.userId, body?.slug, env);
}

export async function claimFor(userId, slug, env) {
  const result = await claimOrg(env.DB, userId, slug, (org) => orgIsInUse(env, org));
  if (result.error) {
    return answer(CLAIM_STATUS[result.error], {
      error: result.error,
      detail: result.slug ? `${result.slug}: ${CLAIM_DETAIL[result.error]}` : CLAIM_DETAIL[result.error],
    });
  }
  return answer(result.created ? 201 : 200, result);
}

/**
 * Packages from before accounts existed, or a name that means another
 * registry. `a_b` is in use when `a-b` has packages, so this looks at every
 * org with the same first part.
 */
export async function orgIsInUse(env, org) {
  if (publicNativeHostFromOrg(org)) return true;
  const key = collisionKey(org);
  const prefix = `metadata/${org.split(/[-_]/)[0]}`;
  let cursor;
  for (let pages = 0; pages < MAX_ORG_PAGES; pages += 1) {
    const page = await env.ARTIFACTS.list({ prefix, delimiter: "/", cursor });
    if (page.delimitedPrefixes.some((found) => collisionKey(found.split("/")[1]) === key)) return true;
    if (!page.truncated) return false;
    cursor = page.cursor;
  }
  throw new Error("too many orgs to compare");
}

async function list(request, env, url) {
  if (await overReadLimit(request, env)) return tooManyReads();
  const query = (url.searchParams.get("q") ?? "").slice(0, 200);
  const limit = boundedInteger(url.searchParams.get("limit"), 50, 1, 100);
  const offset = boundedInteger(url.searchParams.get("offset"), 0, 0, 100000);
  const { items, total } = await searchPackages(env.DB, query, limit, offset);
  const body = url.pathname === "/v1/search" ? { query, items } : { items, total };
  const response = jsonResponse(body, 200, { source: "edge-d1" });
  return request.method === "HEAD" ? new Response(null, response) : response;
}

/** Every published version in the order it arrived, for those who keep copies. */
async function changes(request, env, url) {
  if (await overReadLimit(request, env)) return tooManyReads();
  const after = boundedInteger(url.searchParams.get("after"), 0, 0, 999999999);
  const limit = boundedInteger(url.searchParams.get("limit"), 500, 1, 1000);
  const response = answer(200, await listChanges(env.DB, after, limit));
  return request.method === "HEAD" ? new Response(null, response) : response;
}

/**
 * These requests need no token and read the database, so each address gets a
 * budget. One household holds a whole /64 of IPv6 addresses.
 */
async function overReadLimit(request, env) {
  if (!env.READ_LIMIT) return false;
  const address = request.headers.get("cf-connecting-ip") ?? "";
  const key = address.includes(":") ? address.split("::")[0].split(":").slice(0, 4).join(":") : address;
  return !(await env.READ_LIMIT.limit({ key })).success;
}

function tooManyReads() {
  return jsonResponse({ error: "rate_limited", detail: "too many requests; try again in a minute" }, 429, {
    source: "edge-d1",
    headers: { "cache-control": "no-store", "retry-after": "60" },
  });
}

function boundedInteger(raw, fallback, min, max) {
  return /^\d{1,9}$/.test(raw ?? "") ? Math.min(max, Math.max(min, Number(raw))) : fallback;
}

function answer(status, body) {
  return jsonResponse(body, status, { source: "edge-d1", headers: { "cache-control": "no-store" } });
}
