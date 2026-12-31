import {
  classifyRegistryRequest,
  HOP_BY_HOP,
  jsonResponse,
  originIsUnavailable,
  parseRegistryPath,
  REGISTRY_ACTION,
} from "../../shared/github-fallback.js";
import {
  edgePublishEnabled,
  handleEdgePublish,
  r2PackageMetadata,
  r2VersionMetadata,
} from "../../shared/edge-publish.js";
import {
  answersForExactName,
  downloadFromNativeVersion,
  isAllowedNativeDownloadUrl,
  isPrivateOrUnpublished,
  nativeHeaders,
  nativePackageMetadataUrl,
  nativeVersionMetadataUrl,
  publicNativeHostFromOrg,
  nativeTarballUrls,
  versionsFromNativeBody,
  readBounded,
  readBoundedJson,
  statusMeansPrivateOrMissing,
  toPackageMetadata,
  toVersionMetadata,
} from "../../shared/native-public.js";
import {
  decodeAndValidateNativeCoordinate,
  isOtherRegistryName,
  nativeAddressName,
  nativeSpelling,
} from "../../shared/native-registry-catalog.js";
import { terraformModuleUrl } from "../../shared/native-terraform-module.js";
import { edgeIsBackend, handleEdgeBackend, publishResponse } from "./edge-backend.js";
import { NonPublicObjectError } from "../../shared/public-visibility.js";


const MAX_NATIVE_DIGEST_BYTES = 32 * 1024 * 1024;
const MAX_GO_MOD_BYTES = 256 * 1024;
const MAX_LONG_LISTING_BYTES = 4 * 1024 * 1024;
const MAVEN_CENTRAL = "https://repo1.maven.org/maven2/";
const MAVEN_CENTRAL_COPY = "https://maven-central.storage-download.googleapis.com/maven2/";
const SHA256 = /^[a-f0-9]{64}$/;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const decision = classifyRegistryRequest(request.method, url.pathname);

    // The state-machine decision precedes every network call. An unknown path
    // can therefore never become a confused-deputy request to the origin.
    if (decision.action === REGISTRY_ACTION.DENY_ROUTE) {
      if (url.pathname === "/" && request.method === "GET" && request.headers.get("accept")?.includes("text/html")) {
        return forPeople();
      }
      return problem(404, "not_registry_route", "this address answers only the registry's own routes");
    }
    if (decision.action === REGISTRY_ACTION.DENY_METHOD) {
      return problem(405, "method_not_allowed", "method is not valid for this registry route", {
        allow: decision.allow.join(", "),
      });
    }
    if (decision.action === REGISTRY_ACTION.PREFLIGHT) {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(decision.allow),
      });
    }

    if (decision.action === REGISTRY_ACTION.HEALTH && env.REGISTRY_BACKEND === "edge") {
      return responseForMethod(request.method, await edgeHealth(env));
    }

    if (edgeIsBackend(env)) {
      const answered = await handleEdgeBackend(request, env, decision.route);
      if (answered) return answered;
    }

    // While the Workers are the backend, the bucket is the only authority for
    // zpkg names. The old API server does not know what was published here, so
    // its 404 must not hide a package.
    if (env.REGISTRY_BACKEND === "edge" && ["GET", "HEAD"].includes(request.method)) {
      const wanted = parseRegistryPath(url.pathname);
      if (["get_package", "get_version"].includes(wanted?.kind) && !publicNativeHostFromOrg(wanted.org)) {
        try {
          const published = await r2PublishedFallback(wanted, env);
          if (published) return responseForMethod(request.method, published);
          // An unreadable bucket also ends up here, and is not a missing package.
          await env.ARTIFACTS.head("metadata/");
        } catch (error) {
          if (!(error instanceof NonPublicObjectError)) {
            return responseForMethod(
              request.method,
              problem(503, "registry_unavailable", "try again shortly", { "retry-after": "30" }),
            );
          }
        }
        return responseForMethod(request.method, problem(404, "not_found", "no such public package"));
      }
      if (wanted?.kind === "get_artifact") {
        try {
          const artifact = await cdnArtifact(env, wanted.sha256, request);
          return artifact ?? responseForMethod(request.method, problem(404, "not_found", "no such file"));
        } catch {
          return responseForMethod(
            request.method,
            problem(503, "registry_unavailable", "try again shortly", { "retry-after": "30" }),
          );
        }
      }
    }

    // Without that backend, publishing is the one write this edge can complete by itself: the
    // bucket is the same one the CDN serves, and the uploaded bytes carry
    // their own proof in their digest. It stays closed unless an operator
    // enabled it, so the default remains "writes need the origin". Every
    // other write still does.
    //
    // A request body can be read once. Forwarding a publish to the origin
    // first would consume it, leaving nothing for the edge to store when the
    // origin turns out to be down — and would stream a whole artifact at a
    // dead host before finding that out. So a publish asks the origin whether
    // it is up with a bodiless probe, and only then decides who gets the body.
    const writeRoute =
      decision.action === REGISTRY_ACTION.ORIGIN_WRITE && request.method === "PUT"
        ? parseRegistryPath(url.pathname)
        : null;
    if (writeRoute?.kind === "get_version" && edgePublishEnabled(env)) {
      const probe = await tryOrigin(
        new Request(new URL("/healthz", request.url), { method: "GET" }),
        env,
      );
      if (!probe || originIsUnavailable(probe.status)) {
        return publishResponse(await handleEdgePublish(request, env, writeRoute));
      }
    }

    const origin = await tryOrigin(request, env);
    const originAvailable = origin && !originIsUnavailable(origin.status);

    if (decision.action === REGISTRY_ACTION.ORIGIN_WRITE) {
      if (originAvailable) return withEdge(origin, "origin", request.method);
      return problem(
        503,
        "registry_origin_unavailable",
        "registry writes require the zed-api-server origin",
        { "retry-after": "30" },
      );
    }

    if (decision.action === REGISTRY_ACTION.HEALTH) {
      if (originAvailable && origin.status === 200) {
        return withEdge(origin, "origin", request.method);
      }
      return responseForMethod(
        request.method,
        jsonResponse(
          {
            ok: true,
            db: false,
            degraded: true,
            source: "edge-fallback",
            fallbacks: ["npm-public", "crates-io-public"],
          },
          200,
          { source: "edge-fallback" },
        ),
      );
    }

    if (originAvailable && origin.status !== 404) {
      return withEdge(origin, "origin", request.method);
    }

    if (decision.action === REGISTRY_ACTION.ORIGIN_READ) {
      if (originAvailable) return withEdge(origin, "origin", request.method);

      // Content-addressed bytes need no origin to be trustworthy: the caller
      // asked for a specific digest, and only that object can answer.
      const readRoute = parseRegistryPath(url.pathname);
      if (readRoute?.kind === "get_artifact") {
        const artifact = await cdnArtifact(env, readRoute.sha256, request).catch(() => null);
        if (artifact) return artifact;
      }

      return problem(503, "registry_origin_unavailable", "registry read origin is unavailable", {
        "retry-after": "30",
      });
    }

    const route = parseRegistryPath(url.pathname);
    if (!route || (route.kind !== "get_package" && route.kind !== "get_version")) {
      return problem(500, "invalid_edge_state", "registry edge reached an invalid state");
    }

    // "No such package" is the registry's answer for its own names. An older
    // copy here must not bring back something it removed.
    if (originAvailable && !publicNativeHostFromOrg(route.org)) {
      return withEdge(origin, "origin", request.method);
    }

    try {
      const published = await r2PublishedFallback(route, env);
      if (published) return responseForMethod(request.method, published);
    } catch (error) {
      if (error instanceof NonPublicObjectError) {
        return responseForMethod(
          request.method,
          problem(404, "not_found", "no such public package"),
        );
      }
      // A bucket problem must not deny the remaining public sources.
    }

    // `project.name` exists only if someone published it here. An org is not
    // the GitHub account or registry of the same name, so never guess there.
    if (route.name.includes(".")) {
      if (originAvailable) return withEdge(origin, "origin", request.method);
      return problem(404, "not_found", "no such public package");
    }

    try {
      const native = await nativePublicFallback(route, env);
      if (native) return responseForMethod(request.method, native);
    } catch {
      // A failed secondary source does not authorize another path or reveal
      // upstream internals.
    }

    // A GitHub repository with the same name proves nothing about who owns the
    // name here, so it never answers for a package. A client restores locked
    // packages by their hash instead.

    if (originAvailable) return withEdge(origin, "origin", request.method);
    return problem(
      503,
      "registry_origin_unavailable",
      "origin is unavailable and no independently public fallback was found",
      { "retry-after": "30" },
    );
  },
};

/**
 * Answer from what this edge itself published.
 *
 * Authoritative for zed-native coordinates: these documents were written by a
 * publish that verified the digest, so they are consulted before third-party
 * registries and before guessing at GitHub.
 */
/**
 * Installs need only the bucket, so a registry without its database is
 * degraded, and one without its bucket is down.
 */
async function edgeHealth(env) {
  const works = async (check) => {
    try {
      await check();
      return true;
    } catch {
      return false;
    }
  };
  const [db, storage] = await Promise.all([
    works(() => env.DB.prepare("SELECT 1 FROM versions LIMIT 1").first()),
    works(() => env.ARTIFACTS.head("metadata/")),
  ]);
  return jsonResponse({ ok: storage, db, storage, degraded: !(db && storage), source: "edge-d1" }, storage ? 200 : 503, {
    source: "edge-d1",
    headers: { "cache-control": "no-store" },
  });
}

async function r2PublishedFallback(route, env) {
  // `npm/x` is the package on npm, whatever this bucket holds.
  if (!env.ARTIFACTS || isOtherRegistryName(route.org)) return null;
  if (route.kind === "get_version") {
    const metadata = await r2VersionMetadata(env, route);
    if (metadata) return jsonResponse(metadata, 200, { source: "edge-r2" });
    return null;
  }
  if (route.kind === "get_package") {
    const listing = await r2PackageMetadata(env, route);
    if (listing) return jsonResponse(listing, 200, { source: "edge-r2" });
  }
  return null;
}

/**
 * Content-addressed bytes, served by the CDN Worker over the service binding.
 *
 * The CDN already implements ranges, conditional requests, ETags and the
 * security headers for exactly these objects, and that implementation is the
 * audited one. Reading the bucket a second way here would be a second place
 * for `206`/`304` behaviour to be subtly wrong.
 *
 * Null when there is no such file. Throws when the CDN cannot be asked.
 */
async function cdnArtifact(env, sha256, request) {
  if (!env.CDN) throw new Error("the CDN Worker is not bound");
  const base = (env.CDN_PUBLIC_URL || "https://cdn.zpkg.net").replace(/\/+$/, "");
  // Both formats share one digest namespace, so the object is whichever exists.
  for (const extension of ["tar.gz", "zip"]) {
    const forwarded = new Request(`${base}/artifacts/${sha256}.${extension}`, {
      method: request.method,
      headers: conditionalHeaders(request.headers),
    });
    const response = await env.CDN.fetch(forwarded);
    // 206 and 304 are answers, not misses.
    if (response.status !== 404) return response;
  }
  return null;
}

/** Only the headers that select or validate a representation are forwarded. */
function conditionalHeaders(headers) {
  const forwarded = new Headers();
  for (const name of ["range", "if-none-match", "if-match", "if-modified-since", "if-range"]) {
    const value = headers.get(name);
    if (value) forwarded.set(name, value);
  }
  return forwarded;
}

async function tryOrigin(request, env) {
  if (!env.ORIGIN_URL) return null;
  const incoming = new URL(request.url);
  const origin = new URL(env.ORIGIN_URL);
  const target = new URL(incoming.pathname + incoming.search, origin);
  const forwarded = new Request(target.toString(), request);
  const headers = new Headers(forwarded.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);
  headers.set("Host", origin.host);
  try {
    return await fetch(
      new Request(forwarded, {
        headers,
        redirect: "manual",
      }),
      { signal: AbortSignal.timeout(timeout(env, "ORIGIN_TIMEOUT_MS", 4000)) },
    );
  } catch {
    return null;
  }
}

const NUGET_AUTOCOMPLETE_HOSTS = ["azuresearch-usnc.nuget.org", "azuresearch-ussc.nuget.org"];

async function nativePublicFallback(route, env) {
  const host = publicNativeHostFromOrg(route.org);
  if (!host) return null;
  // One name per package, so that a pin or a block on it holds: no aliases of
  // the registry, and no second spelling of the package.
  const coordinate = decodeAndValidateNativeCoordinate(host, route.name);
  if (!coordinate) return problem(404, "not_found", "no such public package");
  const spelled = nativeSpelling(host.id, coordinate);
  if (route.org !== host.id || spelled !== coordinate) {
    return problem(404, "not_found", `use the name ${host.id}/${spelled}`);
  }
  if (route.name !== nativeAddressName(coordinate)) {
    return problem(404, "not_found", `use the address ${host.id}/${nativeAddressName(coordinate)}`);
  }
  const metadataUrl =
    route.kind === "get_package"
      ? nativePackageMetadataUrl(host, route.name)
      : nativeVersionMetadataUrl(host, route.name, route.version);
  if (!metadataUrl) return null;

  const ask = (url, accept) => askRegistry(env, url, accept);
  const response = await ask(metadataUrl);
  if (response.status === 404 || response.status === 410) {
    return problem(404, "not_found", "no such public package");
  }
  if (statusMeansPrivateOrMissing(response.status) || !response.ok) return null;
  // RubyGems and PyPI describe every file of every version, one per platform.
  const limit = ["pypi", "rubygems"].includes(host.id) ? MAX_LONG_LISTING_BYTES : undefined;
  let body = await readBoundedJson(response, limit);
  if (!body && host.id === "npm" && route.kind === "get_package") {
    // npm keeps the readme of every version in the full answer. The short one
    // has all that an install needs.
    const short = await ask(metadataUrl, "application/vnd.npm.install-v1+json");
    if (short.ok) body = await readBoundedJson(short, MAX_LONG_LISTING_BYTES);
    if (short.ok && !body) body = await namesOfNpmVersions(coordinate, ask);
  }
  if (body && host.id === "go-proxy" && route.kind === "get_package") {
    // The list has no order, and Go passes over versions from before modules.
    const latest = await ask(metadataUrl.replace(/@v\/list$/, "@latest"));
    if (latest.ok) body.latest = (await readBoundedJson(latest))?.Version;
    else if (latest.status !== 404) return null;
    // Without tags, the list is empty and the latest commit has a version.
    if (!body.versions.length && body.latest) body.versions = [body.latest];
  }
  if (body && host.id === "nuget") {
    const known =
      route.kind === "get_package"
        ? await addListedVersions(coordinate, body, ask)
        : await addListing(coordinate, route.version, body, ask);
    if (!known) return null;
  }
  if (!body || isPrivateOrUnpublished(host, body)) return null;
  if (!(await isOwnersSpelling(host, route, body, ask))) {
    return problem(404, "not_found", "the package has another spelling in its registry");
  }

  if (route.kind === "get_package") {
    return jsonResponse(toPackageMetadata(host, route.org, route.name, body), 200, {
      source: `native-${host.id}`,
    });
  }
  const candidate = downloadFromNativeVersion(host, route.name, route.version, body);
  if (!candidate) return problem(404, "not_found", "no such version, or none that can be installed");
  const download = await completeNativeDownload(
    host,
    route.name,
    route.version,
    candidate,
    env,
  );
  if (!download) return null;
  if (download.missing) return problem(404, "not_found", "this version has no file to install");
  return jsonResponse(
    toVersionMetadata(host, route.org, route.name, route.version, body, download),
    200,
    { source: `native-${host.id}` },
  );
}

/**
 * The versions of a package whose npm answer is too long to read here, such as
 * `typescript`. jsDelivr lists just their names. What a version is, and which
 * one is the latest, still comes from npm itself.
 */
async function namesOfNpmVersions(coordinate, ask) {
  const response = await ask(`https://data.jsdelivr.com/v1/package/npm/${coordinate}`);
  const listing = response.ok ? await readBoundedJson(response) : null;
  if (!Array.isArray(listing?.versions)) return null;
  const tagged = await ask(
    `https://registry.npmjs.org/-/package/${encodeURIComponent(coordinate)}/dist-tags`,
  );
  const tags = tagged.ok ? await readBoundedJson(tagged) : null;
  // jsDelivr can be behind npm.
  if (!listing.versions.includes(tags?.latest)) return null;
  return {
    "dist-tags": tags,
    versions: Object.fromEntries(listing.versions.map((version) => [version, {}])),
  };
}

/**
 * Owners unlist a NuGet version that they withdraw, and the list of files still
 * has it. NuGet's autocomplete answers with the listed versions only.
 */
async function addListedVersions(coordinate, body, ask) {
  const query = `id=${encodeURIComponent(coordinate)}&prerelease=true&semVerLevel=2.0.0`;
  for (const host of NUGET_AUTOCOMPLETE_HOSTS) {
    const response = await ask(`https://${host}/autocomplete?${query}`).catch(() => null);
    const listed = response?.ok ? (await readBoundedJson(response))?.data : null;
    if (Array.isArray(listed)) {
      body.listed = listed.map((version) => String(version).split("+")[0].toLowerCase());
      return true;
    }
  }
  return false;
}

async function addListing(coordinate, version, body, ask) {
  const response = await ask(
    `https://api.nuget.org/v3/registration5-gz-semver2/${encodeURIComponent(coordinate)}/${encodeURIComponent(version.toLowerCase())}.json`,
  );
  const listing = response.ok ? await readBoundedJson(response) : null;
  if (typeof listing?.listed !== "boolean") return false;
  body.yanked = !listing.listed;
  // An unlisted version has the year 1900 here.
  if (listing.listed) body.time = { [version]: listing.published };
  return true;
}

/** One request to another registry, or to its copy if it turns us away. */
async function askRegistry(env, url, accept) {
  const send = (address) =>
    fetch(address, {
      headers: nativeHeaders(accept),
      redirect: "manual",
      signal: AbortSignal.timeout(timeout(env, "FALLBACK_TIMEOUT_MS", 4000)),
    });
  const response = await send(url);
  const turnedAway = [403, 429].includes(response.status) || response.status >= 500;
  if (!turnedAway || !url.startsWith(MAVEN_CENTRAL)) return response;
  // Google's copy of Maven Central has the same files, and the client still
  // downloads from Maven Central. The copy can be a day behind, so what it
  // doesn't have may exist.
  const copy = await send(url.replace(MAVEN_CENTRAL, MAVEN_CENTRAL_COPY));
  return copy.ok ? copy : response;
}

/**
 * crates.io, Terraform and Go answer for a name in several spellings. The
 * owner's is in the answer, in the description of the module, or in `go.mod`.
 */
async function isOwnersSpelling(host, { name, version }, body, ask) {
  if (host.id === "go-proxy") return isGoModule(host, name, version, body, ask);
  if (host.id !== "terraform") return answersForExactName(host, name, body);
  const response = await ask(terraformModuleUrl(name));
  const module = response.ok ? await readBoundedJson(response) : null;
  // Without an answer there is nothing to compare: not found is not certain.
  if (!module) throw new Error("the module's description is unavailable");
  return (
    `${module.namespace}/${module.name}/${module.provider}` ===
    decodeAndValidateNativeCoordinate(host, name)
  );
}

async function isGoModule(host, name, version, body, ask) {
  const checked = version ?? toPackageMetadata(host, host.id, name, body).latest;
  const [archive] = nativeTarballUrls(host, name, checked);
  if (!archive) return false;
  const response = await ask(archive.replace(/\.zip$/, ".mod"), "text/plain");
  const bytes = response.ok ? await readBounded(response, MAX_GO_MOD_BYTES) : null;
  if (!bytes) throw new Error("the module's go.mod is unavailable");
  const declared = /^[ \t]*module[ \t]+["`]?([^\s"`]+)/m.exec(new TextDecoder().decode(bytes))?.[1];
  const coordinate = decodeAndValidateNativeCoordinate(host, name);
  if (declared === coordinate) return true;
  // After a move, the list still has the versions from before it. The ones
  // from after it are refused one by one.
  return version === undefined && declared?.toLowerCase() !== coordinate.toLowerCase();
}

async function completeNativeDownload(host, name, version, candidate, env) {
  if (SHA256.test(candidate.sha256 || "") && Number.isSafeInteger(candidate.size) && candidate.size > 0) {
    return candidate;
  }

  let current = candidate.url;
  for (let redirects = 0; redirects <= 3; redirects += 1) {
    if (!isAllowedNativeDownloadUrl(host, current, name, version, candidate)) return null;
    let response;
    try {
      response = await askRegistry(env, current, "application/octet-stream");
    } catch {
      return null;
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location || redirects === 3) return null;
      current = new URL(location, current).toString();
      continue;
    }
    if (response.status === 404 || response.status === 410) return { missing: true };
    if (!response.ok) return null;
    const hashed = await sizeAndDigest(response);
    if (!hashed) return null;
    // The registry named another hash for this file.
    if (candidate.sha256 && candidate.sha256 !== hashed.sha256) return null;
    const changed = Date.parse(response.headers.get("last-modified") ?? "");
    const published_at =
      candidate.published_at ?? (changed ? new Date(changed).toISOString() : null);
    return { ...candidate, url: current, published_at, ...hashed };
  }
  return null;
}

/** Size and SHA-256 of a body, or null when it is empty, too large or cut short. */
async function sizeAndDigest(response) {
  const length = response.headers.get("content-length");
  if (length === null) return streamedSizeAndDigest(response);
  const declared = Number(length);
  if (!Number.isSafeInteger(declared) || declared <= 0 || declared > MAX_NATIVE_DIGEST_BYTES) {
    return null;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== declared) return null;
  return { size: declared, sha256: hex(await crypto.subtle.digest("SHA-256", bytes)) };
}

/**
 * GitHub makes its archives on request and does not say how long they are.
 * Hashing the chunks as they arrive keeps the file out of memory.
 */
async function streamedSizeAndDigest(response) {
  const stream = new crypto.DigestStream("SHA-256");
  // A stopped stream rejects its digest, which nobody reads then.
  stream.digest.catch(() => {});
  const writer = stream.getWriter();
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_NATIVE_DIGEST_BYTES) break;
      await writer.write(chunk);
    }
    if (size > 0 && size <= MAX_NATIVE_DIGEST_BYTES) {
      await writer.close();
      return { size, sha256: hex(await stream.digest) };
    }
  } catch {
    // Cut short: fall through to the refusal.
  }
  await writer.abort().catch(() => {});
  return null;
}

function hex(digest) {
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function timeout(env, name, fallback) {
  const value = Number(env?.[name] || fallback);
  return Number.isFinite(value) && value >= 100 && value <= 30000 ? value : fallback;
}

function withEdge(response, source, method) {
  const headers = new Headers(response.headers);
  headers.set("x-zed-source", source);
  headers.set("x-zed-edge", "registry");
  return new Response(method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function responseForMethod(method, response) {
  if (method !== "HEAD") return response;
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function problem(status, code, message, extraHeaders = {}) {
  return jsonResponse({ ok: false, error: code, message }, status, {
    source: "edge",
    headers: { ...extraHeaders, ...corsHeaders([]) },
  });
}

/** Someone opened the machines' address in a browser. */
function forPeople() {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>zpkg registry</title><style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem}</style>
<h1>zpkg registry</h1><p>Tools such as <code>zed</code> use this address to install and publish packages.
To manage your packages in a browser, open <a href="https://app.zpkg.net/">app.zpkg.net</a>.</p></html>`,
    {
      headers: {
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "content-type": "text/html; charset=utf-8",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        "x-zed-edge": "registry",
      },
    },
  );
}

function corsHeaders(allow) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": allow.length ? allow.join(",") : "GET,HEAD,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
    "access-control-max-age": "600",
  };
}
