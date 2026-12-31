import {
  NATIVE_REGISTRIES,
  decodeAndValidateNativeCoordinate,
} from "./native-registry-catalog.js";

const TERRAFORM_MODULE_BASE = "https://registry.terraform.io/v1/modules";
const COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._+@-]{0,191}$/;
const VERSION = /^[0-9][0-9A-Za-z.!_+~-]{0,127}$/;
const GITHUB_COMPONENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
// A tag or branch can move, and zed installs only from a full commit.
const GIT_COMMIT = /^[0-9a-f]{40}$/;

export function terraformModuleCoordinate(encodedOrLegacy) {
  const coordinate = decodeAndValidateNativeCoordinate(
    NATIVE_REGISTRIES.terraform,
    encodedOrLegacy,
  );
  if (!coordinate) {
    return null;
  }
  const parts = coordinate.split("/");
  if (parts.length !== 3 || !parts.every((part) => COMPONENT.test(part))) {
    return null;
  }
  return Object.freeze({
    coordinate,
    namespace: parts[0],
    name: parts[1],
    system: parts[2],
  });
}

export function terraformModuleVersionsUrl(encodedOrLegacy) {
  const module = terraformModuleCoordinate(encodedOrLegacy);
  if (!module) {
    return null;
  }
  return `${TERRAFORM_MODULE_BASE}/${encodeURIComponent(module.namespace)}/${encodeURIComponent(module.name)}/${encodeURIComponent(module.system)}/versions`;
}

/** Describes the module, under the name its owner gave it. */
export function terraformModuleUrl(encodedOrLegacy) {
  const module = terraformModuleCoordinate(encodedOrLegacy);
  return (
    module &&
    `${TERRAFORM_MODULE_BASE}/${[module.namespace, module.name, module.system].map(encodeURIComponent).join("/")}`
  );
}

export function terraformModuleDownloadUrl(encodedOrLegacy, version) {
  const module = terraformModuleCoordinate(encodedOrLegacy);
  if (!module || !isSafeTerraformVersion(version)) {
    return null;
  }
  return `${TERRAFORM_MODULE_BASE}/${encodeURIComponent(module.namespace)}/${encodeURIComponent(module.name)}/${encodeURIComponent(module.system)}/${encodeURIComponent(version)}/download`;
}

export function terraformModuleVersions(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.modules)) {
    return [];
  }
  const first = body.modules[0];
  if (!first || !Array.isArray(first.versions)) {
    return [];
  }
  return [...new Set(
    first.versions
      .map((row) => row?.version)
      .filter(isSafeTerraformVersion),
  )].sort(sortVersionsDesc);
}

/**
 * Parse the public registry's module download response without interpreting
 * arbitrary go-getter syntax.
 *
 * The Terraform protocol permits many source forms and relative URLs. The
 * degraded Zed adapter accepts only a whole GitHub repository at a full
 * commit, rewrites it to an immutable codeload endpoint, and rejects
 * everything else until a source-specific adapter exists.
 */
export function terraformModuleDownloadCandidate(response, encodedOrLegacy, version) {
  const module = terraformModuleCoordinate(encodedOrLegacy);
  if (!module || !isSafeTerraformVersion(version) || response?.status !== 204) {
    return null;
  }
  const raw = response.headers?.get?.("x-terraform-get");
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) {
    return null;
  }
  const parsed = parseGithubGetter(raw);
  if (!parsed) {
    return null;
  }
  return {
    url: `https://codeload.github.com/${parsed.owner}/${parsed.repo}/tar.gz/${parsed.reference}`,
    sha256: "",
    size: 0,
    format: "tar.gz",
    validation: {
      kind: "terraform-module-github-tarball",
      owner: parsed.owner,
      repo: parsed.repo,
      reference: parsed.reference,
      module: module.coordinate,
      version,
    },
  };
}

export function isAllowedTerraformModuleArtifact(rawUrl, candidate) {
  const validation = candidate?.validation;
  if (
    validation?.kind !== "terraform-module-github-tarball" ||
    !GITHUB_COMPONENT.test(validation.owner || "") ||
    !GITHUB_COMPONENT.test(validation.repo || "") ||
    !GIT_COMMIT.test(validation.reference || "")
  ) {
    return false;
  }
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "codeload.github.com" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash
  ) {
    return false;
  }
  return url.pathname ===
    `/${validation.owner}/${validation.repo}/tar.gz/${validation.reference}`;
}

/**
 * Reads the two forms the registry has used for a whole GitHub repository:
 *   git::https://github.com/OWNER/REPO?ref=COMMIT
 *   https://api.github.com/repos/OWNER/REPO/tarball/COMMIT//*?archive=tar.gz
 */
function parseGithubGetter(raw) {
  const match =
    raw.match(/^git::https:\/\/github\.com\/([^/?#]+)\/([^/?#]+)\?ref=([^&#]+)$/) ??
    raw.match(/^https:\/\/api\.github\.com\/repos\/([^/?#]+)\/([^/?#]+)\/tarball\/([^/?#]+)\/\/\*\?archive=tar\.gz$/);
  if (!match) return null;
  const [, owner, repository, reference] = match;
  const repo = repository.replace(/\.git$/, "");
  if (!GITHUB_COMPONENT.test(owner) || !GITHUB_COMPONENT.test(repo) || !GIT_COMMIT.test(reference)) {
    return null;
  }
  return { owner, repo, reference };
}

function isSafeTerraformVersion(value) {
  return (
    typeof value === "string" &&
    VERSION.test(value) &&
    !value.includes("..") &&
    !value.includes("/") &&
    !value.includes("\\")
  );
}

function sortVersionsDesc(a, b) {
  return String(b).localeCompare(String(a), undefined, {
    numeric: true,
    sensitivity: "base",
  });
}
