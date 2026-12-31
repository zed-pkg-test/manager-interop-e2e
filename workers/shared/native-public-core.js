/**
 * Anonymous, public-only native registry adapters.
 *
 * Catalog membership is not network authorization. A registry is active only
 * after its metadata shape, package-coordinate grammar, artifact path, redirect
 * behavior, body bounds, and wire-format mapping are covered by tests.
 */

import { USER_AGENT } from "./github-fallback.js";
import {
  NATIVE_REGISTRIES,
  decodeAndValidateNativeCoordinate,
  isAllowedNativeHost,
  nativeRegistryFromOrg,
  normalizeEcosystem,
} from "./native-registry-catalog.js";

const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
const SAFE_NATIVE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.!_+~-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const GO_PATH_SEGMENT = /^[A-Za-z0-9._~-]+$/;
const GO_FIRST_SEGMENT = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
export const MAX_NATIVE_METADATA_BYTES = 1024 * 1024;

const MAVEN_CENTRAL = "https://repo1.maven.org/maven2/";

function activeRegistry(id, metadata, artifactHosts) {
  const catalog = NATIVE_REGISTRIES[id];
  if (!catalog) {
    throw new Error(`unknown native registry: ${id}`);
  }
  return Object.freeze({
    ...catalog,
    metadata,
    artifactHosts: Object.freeze(artifactHosts),
  });
}

export const PUBLIC_NATIVE_HOSTS = Object.freeze({
  npm: activeRegistry("npm", "https://registry.npmjs.org", ["registry.npmjs.org"]),
  "crates-io": activeRegistry("crates-io", "https://crates.io/api/v1", [
    "crates.io",
    "static.crates.io",
  ]),
  pypi: activeRegistry("pypi", "https://pypi.org/pypi", ["files.pythonhosted.org"]),
  maven: activeRegistry("maven", MAVEN_CENTRAL, [
    "repo1.maven.org",
  ]),
  nuget: activeRegistry("nuget", "https://api.nuget.org/v3-flatcontainer", [
    "api.nuget.org",
  ]),
  "go-proxy": activeRegistry("go-proxy", "https://proxy.golang.org", [
    "proxy.golang.org",
  ]),
  hackage: activeRegistry("hackage", "https://hackage.haskell.org/package", [
    "hackage.haskell.org",
  ]),
  jsr: activeRegistry("jsr", "https://npm.jsr.io", ["npm.jsr.io"]),
});

export function publicNativeFallbackIds() {
  return Object.keys(PUBLIC_NATIVE_HOSTS);
}

export function normalizeOrgToken(org) {
  return normalizeEcosystem(org);
}

export function publicNativeHostFromOrg(org) {
  const catalog = nativeRegistryFromOrg(org);
  if (!catalog) {
    return null;
  }
  return PUBLIC_NATIVE_HOSTS[catalog.id] || null;
}

/** Legacy helper retained for simple-coordinate callers and tests. */
export function isSafePackageName(name) {
  return (
    typeof name === "string" &&
    NAME.test(name) &&
    !name.includes("..") &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

function nativeCoordinate(host, encodedOrLegacy) {
  if (!host) {
    return null;
  }
  return decodeAndValidateNativeCoordinate(host, encodedOrLegacy);
}

function isSafeNativeVersion(version) {
  return (
    typeof version === "string" &&
    SAFE_NATIVE_VERSION.test(version) &&
    !version.includes("..") &&
    !version.includes("/") &&
    !version.includes("\\")
  );
}

export function isHighLikelihoodPublic(host, name) {
  const coordinate = nativeCoordinate(host, name);
  if (!coordinate) {
    return false;
  }
  if (host?.id === "jsr") {
    return Boolean(jsrCompatCoordinate(coordinate));
  }
  if (host?.id === "go-proxy") {
    return Boolean(goEscapeModulePath(coordinate));
  }
  return true;
}

export function nativeHeaders(accept = "application/json") {
  return { Accept: accept, "User-Agent": USER_AGENT };
}

export function nativePackageMetadataUrl(host, name) {
  const coordinate = nativeCoordinate(host, name);
  if (!coordinate) {
    return null;
  }

  switch (host.id) {
    case "npm":
      return `${host.metadata}/${encodeURIComponent(coordinate)}`;
    case "crates-io":
      return `${host.metadata}/crates/${encodeURIComponent(coordinate)}`;
    case "pypi":
      return `${host.metadata}/${encodeURIComponent(coordinate)}/json`;
    case "maven":
      return mavenMetadataUrl(coordinate);
    case "nuget":
      return `${host.metadata}/${encodeURIComponent(coordinate.toLowerCase())}/index.json`;
    case "go-proxy": {
      const escaped = goEscapeModulePath(coordinate);
      if (!escaped) {
        return null;
      }
      return `${host.metadata}/${escaped}/@v/list`;
    }
    case "hackage":
      return `${host.metadata}/${encodeURIComponent(coordinate)}`;
    case "jsr":
      return jsrPackumentUrl(host, coordinate);
    default:
      return null;
  }
}

export function nativeVersionMetadataUrl(host, name, version) {
  const coordinate = nativeCoordinate(host, name);
  if (!coordinate || !isSafeNativeVersion(version)) {
    return null;
  }

  switch (host.id) {
    case "npm":
      return `${host.metadata}/${encodeURIComponent(coordinate)}/${encodeURIComponent(version)}`;
    case "crates-io":
      return `${host.metadata}/crates/${encodeURIComponent(coordinate)}/${encodeURIComponent(version)}`;
    case "pypi":
      return `${host.metadata}/${encodeURIComponent(coordinate)}/${encodeURIComponent(version)}/json`;
    case "maven":
      return mavenMetadataUrl(coordinate);
    case "nuget":
      return `${host.metadata}/${encodeURIComponent(coordinate.toLowerCase())}/index.json`;
    case "go-proxy": {
      const escapedPath = goEscapeModulePath(coordinate);
      const escapedVersion = goEscapeVersion(version);
      if (!escapedPath || !escapedVersion) {
        return null;
      }
      return `${host.metadata}/${escapedPath}/@v/${escapedVersion}.info`;
    }
    case "hackage":
      return `${host.metadata}/${encodeURIComponent(coordinate)}`;
    case "jsr":
      return jsrPackumentUrl(host, coordinate);
    default:
      return null;
  }
}

export function nativeTarballUrls(host, name, version, filename) {
  const coordinate = nativeCoordinate(host, name);
  if (!coordinate || !isSafeNativeVersion(version)) {
    return [];
  }

  switch (host.id) {
    case "npm": {
      const baseName = coordinate.split("/").at(-1);
      const expected = `${baseName}-${version}.tgz`;
      if (filename && filename !== expected) {
        return [];
      }
      return [
        `https://registry.npmjs.org/${encodeURIComponent(coordinate)}/-/${encodeURIComponent(expected)}`,
      ];
    }
    case "crates-io": {
      const expected = `${coordinate}-${version}.crate`;
      if (filename && filename !== expected) {
        return [];
      }
      return [
        `https://static.crates.io/crates/${encodeURIComponent(coordinate)}/${encodeURIComponent(expected)}`,
      ];
    }
    case "maven": {
      const parts = mavenCoordinate(coordinate);
      if (!parts) {
        return [];
      }
      const [group, artifact] = parts;
      const expected = `${artifact}-${version}.jar`;
      if (filename && filename !== expected) {
        return [];
      }
      return [
        `https://repo1.maven.org/maven2/${mavenGroupPath(group)}/${encodeURIComponent(artifact)}/${encodeURIComponent(version)}/${encodeURIComponent(expected)}`,
      ];
    }
    case "nuget": {
      const id = coordinate.toLowerCase();
      const normalizedVersion = version.toLowerCase();
      const expected = `${id}.${normalizedVersion}.nupkg`;
      if (filename && filename.toLowerCase() !== expected) {
        return [];
      }
      return [
        `https://api.nuget.org/v3-flatcontainer/${encodeURIComponent(id)}/${encodeURIComponent(normalizedVersion)}/${encodeURIComponent(expected)}`,
      ];
    }
    case "go-proxy": {
      const escapedPath = goEscapeModulePath(coordinate);
      const escapedVersion = goEscapeVersion(version);
      if (!escapedPath || !escapedVersion) {
        return [];
      }
      const expected = `${escapedVersion}.zip`;
      if (filename && filename !== expected) {
        return [];
      }
      return [`https://proxy.golang.org/${escapedPath}/@v/${expected}`];
    }
    case "hackage": {
      const expected = `${coordinate}-${version}.tar.gz`;
      if (filename && filename !== expected) {
        return [];
      }
      return [
        `https://hackage.haskell.org/package/${encodeURIComponent(coordinate)}-${encodeURIComponent(version)}/${encodeURIComponent(expected)}`,
      ];
    }
    default:
      return [];
  }
}

export function isAllowedNativeDownloadUrl(host, rawUrl, name, version) {
  const coordinate = nativeCoordinate(host, name);
  if (!host || !coordinate || !isSafeNativeVersion(version)) {
    return false;
  }
  if (!isAllowedNativeHost(host, rawUrl)) {
    return false;
  }

  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }

  if (!host.artifactHosts.includes(url.hostname.toLowerCase())) {
    return false;
  }
  if (url.search || url.hash) {
    return false;
  }

  if (host.id === "npm") {
    if (url.hostname !== "registry.npmjs.org") {
      return false;
    }
    const baseName = coordinate.split("/").at(-1);
    const decodedPath = safeDecodedPath(url.pathname);
    if (!decodedPath) {
      return false;
    }
    return decodedPath === `/${coordinate}/-/${baseName}-${version}.tgz`;
  }

  if (host.id === "crates-io") {
    const encodedName = encodeURIComponent(coordinate);
    const encodedVersion = encodeURIComponent(version);
    return (
      (url.hostname === "crates.io" &&
        url.pathname === `/api/v1/crates/${encodedName}/${encodedVersion}/download`) ||
      (url.hostname === "static.crates.io" &&
        url.pathname === `/crates/${encodedName}/${encodedName}-${encodedVersion}.crate`)
    );
  }

  if (host.id === "pypi") {
    if (url.hostname !== "files.pythonhosted.org" || !url.pathname.startsWith("/packages/")) {
      return false;
    }
    const filename = safeDecodedFilename(url.pathname);
    if (!filename || (!filename.endsWith(".tar.gz") && !filename.endsWith(".zip"))) {
      return false;
    }
    return pypiFilenameMatches(filename, coordinate, version);
  }

  if (host.id === "maven") {
    if (url.hostname !== "repo1.maven.org") {
      return false;
    }
    return nativeTarballUrls(host, name, version)[0] === url.toString();
  }

  if (host.id === "nuget") {
    if (url.hostname !== "api.nuget.org") {
      return false;
    }
    return nativeTarballUrls(host, name, version)[0] === url.toString();
  }

  if (host.id === "go-proxy") {
    if (url.hostname !== "proxy.golang.org") {
      return false;
    }
    return nativeTarballUrls(host, name, version)[0] === url.toString();
  }

  if (host.id === "hackage") {
    if (url.hostname !== "hackage.haskell.org") {
      return false;
    }
    return nativeTarballUrls(host, name, version)[0] === url.toString();
  }

  if (host.id === "jsr") {
    if (url.hostname !== "npm.jsr.io") {
      return false;
    }
    const compat = jsrCompatCoordinate(coordinate);
    const decodedPath = safeDecodedPath(url.pathname);
    if (!compat || !decodedPath) {
      return false;
    }
    const slug = compat.slice("@jsr/".length);
    const expected = new RegExp(
      `^(?:/~/[0-9]+/@jsr/${escapeRegExp(slug)}/|/@jsr/${escapeRegExp(slug)}/-/${escapeRegExp(slug)}-)${escapeRegExp(version)}\\.tgz$`,
    );
    return expected.test(decodedPath);
  }

  return false;
}

export function isPrivateOrUnpublished(host, body) {
  if (!body || typeof body !== "object" || body.private === true || body.unpublished) {
    return true;
  }
  if (typeof body.error === "string" && /not found|unpublished|private/i.test(body.error)) {
    return true;
  }

  switch (host?.id) {
    case "npm":
    case "jsr":
      return Boolean(body._unpublished || (!body.versions && !body.version && !body.dist));
    case "crates-io":
      return !body.crate && !body.version && !body.versions;
    case "pypi":
      return !body.info || (!body.releases && !Array.isArray(body.urls));
    case "maven":
      return !body.maven?.versions.length;
    case "nuget":
      return !Array.isArray(body.versions) || body.versions.length === 0;
    case "go-proxy":
      return !(
        (Array.isArray(body.versions) && body.versions.length > 0) ||
        (typeof body.Version === "string" && isSafeNativeVersion(body.Version))
      );
    case "hackage":
      return Object.keys(body).filter(isSafeNativeVersion).length === 0;
    default:
      return true;
  }
}

/** The body, or null as soon as it is longer than allowed. */
export async function readBounded(response, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) {
      return null;
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

export async function readBoundedJson(response, maxBytes = MAX_NATIVE_METADATA_BYTES) {
  const contentType = response.headers.get("content-type") || "";
  const declared = Number(response.headers.get("content-length") || 0);
  if (declared > maxBytes) {
    return null;
  }
  const bytes = await readBounded(response, maxBytes);
  if (!bytes) {
    return null;
  }

  if (/^application\/(?:[a-z0-9.+-]*\+)?json(?:\s*;|$)/i.test(contentType)) {
    try {
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
  }

  if (/^(?:text|application)\/xml(?:\s*;|$)/i.test(contentType)) {
    return mavenListing(new TextDecoder().decode(bytes));
  }

  if (isGoVersionListResponse(response, contentType)) {
    const text = new TextDecoder().decode(bytes);
    const versions = text
      .split(/\r?\n/)
      .map((value) => value.trim())
      .filter((value) => value.length > 0)
      .filter(isSafeGoVersion);
    return { versions };
  }

  return null;
}

export function versionsFromNativeBody(host, body, name = null) {
  if (!body || typeof body !== "object") {
    return [];
  }

  switch (host?.id) {
    case "npm":
    case "jsr":
      return Object.keys(body.versions || {}).filter(isSafeNativeVersion).sort(sortVersionsDesc);
    case "crates-io":
      return (body.versions || [])
        .filter((row) => !row.yanked)
        .map((row) => row.num || row.vers)
        .filter(isSafeNativeVersion)
        .sort(sortVersionsDesc);
    case "pypi":
      return Object.entries(body.releases || {})
        .filter(([, files]) => Array.isArray(files) && files.some(isInstallablePypiFile))
        .map(([version]) => version)
        .filter(isSafeNativeVersion)
        .sort(sortVersionsDesc);
    case "maven":
      return [...new Set(body.maven?.versions ?? [])]
        .filter(isSafeNativeVersion)
        .sort(sortVersionsDesc);
    case "nuget":
      return (body.versions || [])
        .filter(isSafeNativeVersion)
        .sort(sortVersionsDesc);
    case "go-proxy":
      return (body.versions || [])
        .filter(isSafeGoVersion)
        .sort(sortVersionsDesc);
    case "hackage":
      return Object.keys(body)
        .filter(isSafeNativeVersion)
        .sort(sortVersionsDesc);
    default:
      return [];
  }
}

export function downloadFromNativeVersion(host, name, version, body) {
  const coordinate = nativeCoordinate(host, name);
  if (!coordinate || !body || typeof body !== "object" || !isSafeNativeVersion(version)) {
    return null;
  }

  if (host?.id === "npm") {
    const dist = body.dist || body.versions?.[version]?.dist;
    if (!dist?.tarball || !isAllowedNativeDownloadUrl(host, dist.tarball, name, version)) {
      return null;
    }
    return {
      url: dist.tarball,
      sha256: integrityToSha256(dist.integrity),
      size: 0,
      format: "tar.gz",
    };
  }

  if (host?.id === "jsr") {
    const dist = body.versions?.[version]?.dist;
    if (!dist?.tarball || !isAllowedNativeDownloadUrl(host, dist.tarball, name, version)) {
      return null;
    }
    return {
      url: dist.tarball,
      sha256: integrityToSha256(dist.integrity),
      size: 0,
      format: "tar.gz",
    };
  }

  if (host?.id === "crates-io") {
    const row = body.version || body.crate;
    if (!row || (row.num || row.vers || version) !== version || row.yanked) {
      return null;
    }
    const url = row.dl_path
      ? new URL(row.dl_path, "https://crates.io").toString()
      : nativeTarballUrls(host, name, version)[0];
    if (!url || !isAllowedNativeDownloadUrl(host, url, name, version)) {
      return null;
    }
    return {
      url,
      sha256: SHA256.test(row.checksum || "") ? row.checksum : "",
      size: Number.isSafeInteger(row.crate_size) && row.crate_size > 0 ? row.crate_size : 0,
      format: "tar.gz",
    };
  }

  if (host?.id === "pypi") {
    const files = Array.isArray(body.urls) ? body.urls : body.releases?.[version];
    if (!Array.isArray(files)) {
      return null;
    }
    const file = files
      .filter(isInstallablePypiFile)
      .sort((a, b) => pypiFormatRank(a) - pypiFormatRank(b))[0];
    if (!file?.url || !isAllowedNativeDownloadUrl(host, file.url, name, version)) {
      return null;
    }
    const urlFilename = safeDecodedFilename(new URL(file.url).pathname);
    if (!urlFilename || urlFilename !== file.filename) {
      return null;
    }
    const sha256 = file.digests?.sha256 || file.sha256_digest || "";
    if (!SHA256.test(sha256)) {
      return null;
    }
    const size = Number(file.size);
    return {
      url: file.url,
      sha256,
      size: Number.isSafeInteger(size) && size > 0 ? size : 0,
      format: file.filename.endsWith(".zip") ? "zip" : "tar.gz",
      published_at: file.upload_time_iso_8601 || file.upload_time || null,
    };
  }

  if (host?.id === "maven") {
    if (!body.maven?.versions.includes(version)) {
      return null;
    }
    const url = nativeTarballUrls(host, name, version)[0];
    if (!url || !isAllowedNativeDownloadUrl(host, url, name, version)) {
      return null;
    }
    return {
      url,
      sha256: "",
      size: 0,
      format: "zip",
      published_at: null,
    };
  }

  if (host?.id === "nuget") {
    const normalizedVersion = version.toLowerCase();
    const canonicalVersion = (body.versions || []).find(
      (candidate) =>
        typeof candidate === "string" && candidate.toLowerCase() === normalizedVersion,
    );
    if (!canonicalVersion) {
      return null;
    }
    const url = nativeTarballUrls(host, name, canonicalVersion)[0];
    if (!url || !isAllowedNativeDownloadUrl(host, url, name, canonicalVersion)) {
      return null;
    }
    return {
      url,
      sha256: "",
      size: 0,
      format: "zip",
    };
  }

  if (host?.id === "go-proxy") {
    if (body.Version !== version || !isSafeGoVersion(body.Version)) {
      return null;
    }
    const url = nativeTarballUrls(host, name, version)[0];
    if (!url || !isAllowedNativeDownloadUrl(host, url, name, version)) {
      return null;
    }
    return {
      url,
      sha256: "",
      size: 0,
      format: "zip",
      published_at: safeRfc3339(body.Time),
    };
  }

  if (host?.id === "hackage") {
    if (!Object.prototype.hasOwnProperty.call(body, version)) {
      return null;
    }
    const url = nativeTarballUrls(host, name, version)[0];
    if (!url || !isAllowedNativeDownloadUrl(host, url, name, version)) {
      return null;
    }
    return {
      url,
      sha256: "",
      size: 0,
      format: "tar.gz",
    };
  }

  return null;
}

export function toPackageMetadata(host, org, name, body) {
  const versions = versionsFromNativeBody(host, body, name);
  return {
    org,
    name,
    description: packageDescription(host, body),
    vcs: "git",
    repo_url: publicRepoUrl(host, name, body),
    latest: nativeLatestVersion(host, body, versions),
    tags: [],
    versions,
    // Go versions start with a `v`, which is not semver to zed.
    ...(host.id === "go-proxy" ? { version_scheme: "opaque" } : {}),
    native_host: host.id,
  };
}

/**
 * Whether the answer is about the package under exactly this name.
 *
 * crates.io answers for `serde-json` with `serde_json`. The registry must have
 * one name for one package, so only the owner's spelling counts.
 */
export function answersForExactName(host, name, body) {
  if (!["crates-io", "maven"].includes(host.id)) return true;
  const coordinate = nativeCoordinate(host, name);
  if (host.id === "maven") return body.maven?.coordinate === coordinate;
  return (body.version?.crate ?? body.crate?.id) === coordinate;
}

export function toVersionMetadata(host, org, name, version, body, download) {
  return {
    org,
    name,
    version,
    sha256: download.sha256 || "",
    size: download.size || 0,
    format: download.format,
    vcs_tag: version,
    vcs_commit: null,
    download_url: download.url,
    published_at:
      download.published_at || body.time?.[version] || body.version?.created_at || "1970-01-01T00:00:00Z",
    yanked: Boolean(body.yanked || body.version?.yanked),
    mirrors: [],
    native_host: host.id,
  };
}

function packageDescription(host, body) {
  if (host?.id === "pypi") {
    return body.info?.summary || body.info?.description || null;
  }
  return body.description || body.crate?.description || null;
}

function nativeLatestVersion(host, body, versions) {
  const candidates = [];
  if (host?.id === "npm" || host?.id === "jsr") {
    candidates.push(body["dist-tags"]?.latest);
  }
  if (host?.id === "crates-io") {
    // Not `newest_version`: that is the last upload, often a fix for an old line.
    candidates.push(body.crate?.max_stable_version, body.crate?.max_version);
  }
  if (host?.id === "pypi") {
    candidates.push(body.info?.version);
  }
  if (host?.id === "maven") {
    candidates.push(newestStableMaven(versions, body.maven?.release));
  }
  if (host?.id === "nuget") {
    const listed = versions.filter((version) => body.listed.includes(version.toLowerCase()));
    return listed.find((version) => !version.includes("-")) ?? listed[0] ?? null;
  }
  if (host?.id === "go-proxy") {
    // Go's proxy can be behind on a module from before modules.
    if (body.latest?.endsWith("+incompatible")) {
      candidates.push(
        versions.find((version) => version.endsWith("+incompatible") && !version.includes("-")),
      );
    }
    candidates.push(body.latest);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && versions.includes(candidate)) {
      return candidate;
    }
  }
  return versions[0] || body.version || null;
}

function publicRepoUrl(host, name, body) {
  const coordinate = nativeCoordinate(host, name) || name;
  const candidates = [
    body.repository?.url,
    body.repository,
    body.crate?.repository,
    body.info?.project_urls?.Source,
    body.info?.project_urls?.Repository,
    body.info?.project_urls?.Homepage,
    body.info?.home_page,
  ];
  for (const candidate of candidates) {
    const safe = safeHttpsUrl(candidate);
    if (safe) {
      return safe;
    }
  }

  if (host.id === "npm") {
    return `https://www.npmjs.com/package/${encodeURIComponent(coordinate)}`;
  }
  if (host.id === "crates-io") {
    return `https://crates.io/crates/${encodeURIComponent(coordinate)}`;
  }
  if (host.id === "pypi") {
    return `https://pypi.org/project/${encodeURIComponent(coordinate)}/`;
  }
  if (host.id === "maven") {
    const parts = mavenCoordinate(coordinate);
    if (!parts) {
      return null;
    }
    return `https://central.sonatype.com/artifact/${encodeURIComponent(parts[0])}/${encodeURIComponent(parts[1])}`;
  }
  if (host.id === "nuget") {
    return `https://www.nuget.org/packages/${encodeURIComponent(coordinate)}`;
  }
  if (host.id === "go-proxy") {
    return `https://${coordinate}`;
  }
  if (host.id === "hackage") {
    return `https://hackage.haskell.org/package/${encodeURIComponent(coordinate)}`;
  }
  if (host.id === "jsr") {
    return `https://jsr.io/${coordinate.split("/").map(encodeURIComponent).join("/")}`;
  }
  return null;
}

function safeHttpsUrl(value) {
  if (typeof value !== "string") {
    return null;
  }
  const candidate = value.replace(/^git\+/, "").replace(/\.git$/, "");
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    return null;
  }
  return url.toString().replace(/\/$/, "");
}

function isInstallablePypiFile(file) {
  if (!file || typeof file !== "object" || file.yanked) {
    return false;
  }
  if (file.packagetype !== "sdist") {
    return false;
  }
  if (typeof file.filename !== "string") {
    return false;
  }
  return file.filename.endsWith(".tar.gz") || file.filename.endsWith(".zip");
}

function pypiFormatRank(file) {
  return file.filename?.endsWith(".tar.gz") ? 0 : 1;
}

function pypiFilenameMatches(filename, coordinate, version) {
  const extension = filename.endsWith(".tar.gz") ? ".tar.gz" : filename.endsWith(".zip") ? ".zip" : "";
  if (!extension) {
    return false;
  }
  const stem = filename.slice(0, -extension.length);
  const normalizedStem = normalizePythonToken(stem);
  const normalizedName = normalizePythonToken(coordinate);
  const normalizedVersion = normalizePythonToken(version);
  return normalizedStem === `${normalizedName}-${normalizedVersion}`;
}

function normalizePythonToken(value) {
  return String(value).trim().toLowerCase().replace(/[-_.]+/g, "-");
}

function integrityToSha256(integrity) {
  if (typeof integrity !== "string") {
    return "";
  }
  const match = integrity.match(/^sha256-([A-Za-z0-9+/=]+)$/);
  if (!match) {
    return "";
  }
  try {
    const bytes = Uint8Array.from(atob(match[1]), (character) => character.charCodeAt(0));
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return SHA256.test(hex) ? hex : "";
  } catch {
    return "";
  }
}

function mavenCoordinate(coordinate) {
  const parts = coordinate.split(":");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return parts;
}

function mavenGroupPath(group) {
  return group.split(".").map(encodeURIComponent).join("/");
}

/** Maven Central's own list of versions. Its search service is slow, and incomplete. */
function mavenMetadataUrl(coordinate) {
  const parts = mavenCoordinate(coordinate);
  if (!parts) {
    return null;
  }
  const [group, artifact] = parts;
  return `${MAVEN_CENTRAL}${mavenGroupPath(group)}/${encodeURIComponent(artifact)}/maven-metadata.xml`;
}

function mavenListing(xml) {
  const [start, ...rest] = xml.split("<!--");
  const text = start + rest.map((part) => part.split("-->").slice(1).join("-->")).join("");
  const first = (tag) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(text)?.[1].trim();
  return {
    maven: {
      coordinate: `${first("groupId")}:${first("artifactId")}`,
      versions: [...text.matchAll(/<version>([^<]*)<\/version>/g)].map((match) => match[1].trim()),
      release: first("release"),
    },
  };
}

const MAVEN_PRE_RELEASE =
  /[.\-_\d](?:alpha|beta|milestone|preview|snapshot|nightly|test|eap|pre|dev|rc|cr|ea|pr|[bm](?=[.\-_]?\d))[.\-_]?\d*(?=$|[.\-_])/i;

/**
 * Maven's `release` is the last upload, which can be a beta or a fix for an old
 * line. Some old packages also have dates for versions, such as 20040616.
 */
export function newestStableMaven(versions, release) {
  const stable = versions.filter(
    (version) => /^\d{1,7}(?:\D|$)/.test(version) && !MAVEN_PRE_RELEASE.test(version),
  );
  return stable[0] ?? release;
}

function jsrCompatCoordinate(coordinate) {
  if (typeof coordinate !== "string" || !coordinate.startsWith("@")) {
    return null;
  }
  const parts = coordinate.slice(1).split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  return `@jsr/${parts[0]}__${parts[1]}`;
}

function jsrPackumentUrl(host, coordinate) {
  const compat = jsrCompatCoordinate(coordinate);
  if (!compat) {
    return null;
  }
  const slug = compat.slice("@jsr/".length);
  return `${host.metadata}/@jsr/${encodeURIComponent(slug)}`;
}

function goEscapeModulePath(coordinate) {
  if (typeof coordinate !== "string" || coordinate.includes("!") || coordinate.includes("\\")) {
    return null;
  }
  const parts = coordinate.split("/");
  if (parts.length < 2 || parts.length > 32 || !GO_FIRST_SEGMENT.test(parts[0]) || !parts[0].includes(".")) {
    return null;
  }
  if (!parts.slice(1).every((part) => GO_PATH_SEGMENT.test(part))) {
    return null;
  }
  return escapeGoUppercase(coordinate);
}

function goEscapeVersion(version) {
  if (!isSafeGoVersion(version) || version.includes("!")) {
    return null;
  }
  return escapeGoUppercase(version);
}

function escapeGoUppercase(value) {
  let result = "";
  for (const character of value) {
    if (character >= "A" && character <= "Z") {
      result += `!${character.toLowerCase()}`;
    } else {
      result += character;
    }
  }
  return result;
}

function isSafeGoVersion(value) {
  return (
    isSafeNativeVersion(value) &&
    value.startsWith("v") &&
    !value.includes("!") &&
    /^[vV][0-9A-Za-z.+~-]+$/.test(value)
  );
}

function isGoVersionListResponse(response, contentType) {
  if (!/^text\/plain(?:\s*;|$)/i.test(contentType)) {
    return false;
  }
  if (typeof response.url !== "string" || !response.url) {
    return false;
  }
  let url;
  try {
    url = new URL(response.url);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    url.hostname === "proxy.golang.org" &&
    !url.username &&
    !url.password &&
    !url.port &&
    !url.search &&
    !url.hash &&
    url.pathname.endsWith("/@v/list")
  );
}

function safeRfc3339(value) {
  if (typeof value !== "string") {
    return null;
  }
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  return new Date(timestamp).toISOString();
}

function safeDecodedPath(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function safeDecodedFilename(pathname) {
  const path = safeDecodedPath(pathname);
  if (!path) {
    return null;
  }
  return path.split("/").at(-1) || null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sortVersionsDesc(a, b) {
  return String(b).localeCompare(String(a), undefined, { numeric: true, sensitivity: "base" });
}

export function statusMeansPrivateOrMissing(status) {
  return status === 401 || status === 403 || status === 404 || status === 451;
}
