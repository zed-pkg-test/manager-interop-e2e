use std::collections::{BTreeMap, BTreeSet};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::language::{Ecosystem, Language};
use crate::native_host::{NativeHost, ReleaseChannel, UniversalHost};
use crate::nix::NixExportSection;
use crate::other_registry::{OTHER_REGISTRIES, is_other_registry_name, other_registry_spelling};
use crate::other_version::validate_other_registry_requirement;
use crate::package_name::{
    PACKAGE_OWNER_PATTERN, PackageName, is_package_name_part, is_package_owner, package_identity,
};
use crate::source::{ArtifactsSection, validate_artifacts_section};
use crate::vcs::Vcs;
use crate::version::{Requirement, VersionScheme};

/// The `.zpkg.toml` manifest at the root of every package repository.
/// TOML only — never YAML or JSON.
///
/// ```toml
/// [package]
/// org = "acme"
/// name = "http-kit"
/// version = "1.2.0"
/// description = "Tiny HTTP helpers"
/// license = "MIT"
///
/// [package.repository]
/// vcs = "git"
/// url = "https://github.com/acme/http-kit"
///
/// [dependencies]
/// "acme/logkit" = "^0.3"
///
/// [publish]
/// exclude = ["benches/**"]
/// smoke_test = "sh scripts/smoke.sh"
/// ```
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct Manifest {
    pub package: PackageSection,
    /// Monorepo workspace declaration (zed-docs issue #7); only meaningful in
    /// a workspace root manifest. When present, `zed install` at this root
    /// resolves every member against one store and writes one `.zpkg.lock`;
    /// member→member dependencies link by path instead of going through the
    /// registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceSection>,
    /// Dependencies keyed by `@org.project.name` or `org/name`, valued by a semver requirement.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub dependencies: BTreeMap<String, String>,
    /// Tools needed only while running this package's `[build]` command
    /// (compilers, codegen). They are made available in the build sandbox and
    /// never linked into a consumer's `zed_modules/`. See [`BuildSection`]
    /// and zed-docs issue #5. Canonical TOML key is Cargo-style
    /// `[build-dependencies]`; the snake_case spelling is accepted on read.
    #[serde(
        default,
        rename = "build-dependencies",
        alias = "build_dependencies",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub build_dependencies: BTreeMap<String, String>,
    /// Command-line tools this package needs **while it is being worked on** —
    /// linters, formatters, codegen CLIs, test runners. They are declared here
    /// so the required version is pinned, reviewable, and reproducible, but
    /// they are deliberately *not* materialized into the project tree and not
    /// inherited by consumers of this package.
    ///
    /// This is the npm `devDependencies`-for-a-CLI case without npm's cost: a
    /// tool a hundred projects share is one central, version-keyed copy under
    /// `<ZED_PKG_HOME>/global/profiles/<org>/<name>/<version>`, not a hundred
    /// copies under a hundred `node_modules`. See zed-docs 36. Canonical TOML
    /// key is `[tool-dependencies]`; the snake_case spelling is accepted on
    /// read.
    #[serde(
        default,
        rename = "tool-dependencies",
        alias = "tool_dependencies",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub tool_dependencies: BTreeMap<String, String>,
    /// Host-native packages required before this package's install hooks or
    /// build step can run. Keys are supported package-manager names (`apt`,
    /// `apk`, `brew`, `nix`, ...); values are package specs passed as argv,
    /// never interpolated into a shell command. Installing these prerequisites
    /// is an explicitly consented zed operation, separate from build-hook
    /// consent.
    #[serde(
        default,
        rename = "native-dependencies",
        alias = "native_dependencies",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub native_dependencies: NativeDependencies,
    /// Package-local lifecycle hooks. They run in a writable staging copy,
    /// never in the immutable source store and never in the consumer project.
    /// `pre-install` runs before `[build]`; `post-install` runs after it and
    /// before the finalized artifact is promoted to the platform cache.
    #[serde(default, skip_serializing_if = "InstallHooksSection::is_empty")]
    pub hooks: InstallHooksSection,
    /// Root-project lifecycle hooks around Zed operations. These belong to the
    /// reviewed checkout and are distinct from dependency package install
    /// hooks, which retain their separate consent and staging boundary.
    #[serde(default, skip_serializing_if = "ProjectLifecycleSection::is_empty")]
    pub lifecycle: ProjectLifecycleSection,
    /// This package's own post-extract build step (compiled extensions,
    /// codegen), run when the package ships source that needs compiling.
    /// Builds run in an isolated staging copy — never inside the immutable
    /// source store — and results are cached per (sha256, target, command).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build: Option<BuildSection>,
    /// Consumer-side patches for dependencies (e.g. fixing a dependency's
    /// broken or missing `[build]` step without waiting on upstream).
    #[serde(default, skip_serializing_if = "OverridesSection::is_empty")]
    pub overrides: OverridesSection,
    /// Executables this package exposes, keyed by command name, valued by a
    /// path relative to the package root. On install they are hoisted into
    /// `zed_modules/.bin/` and runnable via `zed run <name>` (zed-docs
    /// issue #7).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub bin: BTreeMap<String, String>,
    #[serde(default)]
    pub publish: PublishSection,
    #[serde(default)]
    pub scripts: ScriptsSection,
    /// Where zed materializes the (few, hand-picked) dependencies it sources —
    /// zed complements npm/maven/etc. rather than replacing them, so this dir
    /// sits alongside the native one and the ecosystem adapter wires it into
    /// the toolchain (NODE_PATH / node_modules, the JVM classpath, …). `dir`
    /// defaults to `zed_modules`; relocate it with e.g. `.vendor/.zed` or
    /// `.deps/.zed`.
    #[serde(default, skip_serializing_if = "InstallSection::is_empty")]
    pub install: InstallSection,
    /// Explicit interoperability intent for external package and environment
    /// managers. Detection alone never grants Zed permission to consume
    /// another tool's metadata.
    #[serde(default, skip_serializing_if = "InteropSection::is_empty")]
    pub interop: InteropSection,
    /// Optional `[signing]` table. Declares which publisher key this package
    /// uses so `zed publish` can sign version metadata for registry-down
    /// range resolution.
    #[serde(
        default,
        skip_serializing_if = "crate::signing::SigningSection::is_empty"
    )]
    pub signing: crate::signing::SigningSection,
    /// Explicit public mirrors this package publishes with. Combined with
    /// guessed GitHub/R2 locations from `[package.repository]` and
    /// `[package.artifacts]` by [`Manifest::resolved_mirrors`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mirrors: Vec<crate::mirror::MirrorDescriptorV1>,
    /// Language subtrees for a **polyglot package** — one repo shipping the
    /// same library for several ecosystems (e.g. `node/`, `python/`, `go/`).
    /// Keyed by ecosystem name; the value says which subdirectory is that
    /// ecosystem's package root. On install the consumer resolves one target
    /// and only that subtree is materialized, so a Python project gets the
    /// Python source at its import root rather than a tree it has to reach
    /// into. Absent (the common case) = single-language package, whole tree.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub targets: BTreeMap<String, TargetSection>,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "kebab-case")]
pub enum CodebaseKind {
    Contracts,
    Lib,
    Sdk,
    Server,
    Cli,
}

impl CodebaseKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Contracts => "contracts",
            Self::Lib => "lib",
            Self::Sdk => "sdk",
            Self::Server => "server",
            Self::Cli => "cli",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PackageSection {
    /// Owner the package is published under: `foo` for the GitHub account foo,
    /// `org.foo` for the domain foo.org, `@com.gitlab.foo` for the GitLab
    /// account foo. A two-level package allows only the first.
    #[schemars(length(min = 1), regex(pattern = PACKAGE_OWNER_PATTERN))]
    pub org: String,
    /// Middle level of a three-level name, `@org.project.name`. Absent for an
    /// older two-level `org/name` package, whose levels allow no underscore.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(regex(pattern = r"^[a-z0-9][a-z0-9_-]{0,63}$"))]
    pub project: Option<String>,
    /// Package name, unique within the project, or within the org of a
    /// two-level package. Lowercase slug.
    #[schemars(length(min = 1), regex(pattern = r"^[a-z0-9][a-z0-9_-]*$"))]
    pub name: String,
    /// Coarse codebase role used by package tooling and fleet policy. Optional
    /// here for legacy/generated compatibility; authored-package enforcement
    /// belongs at the CLI boundary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<CodebaseKind>,
    /// Version of this package, interpreted according to `version_scheme`
    /// (semver by default).
    pub version: String,
    /// How `version` (and published tags) should be interpreted. Semver by
    /// default; `calver` for calendar versions, `opaque` for arbitrary tags.
    #[serde(
        default,
        skip_serializing_if = "crate::version::VersionScheme::is_default"
    )]
    pub version_scheme: VersionScheme,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    pub repository: RepositorySection,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<String>,
    /// The language this package's code targets. A multi-language repository
    /// publishes one package per language, all at one version, and each names
    /// its own — `acme-clients-java`, `acme-clients-nodejs`. Defaults to
    /// `universal` (language-agnostic), which is never subject to the install
    /// ecosystem guard.
    #[serde(default, skip_serializing_if = "Language::is_default")]
    pub language: Language,
    /// How consumers take this package in: `jvm`, `npm`, `gomod`, … Drives the
    /// install-time guard that refuses to drop a Java client into a Node
    /// project, and picks the toolchain wiring `zed install` writes.
    ///
    /// Omit it and it is derived from `language` (see
    /// [`Language::ecosystem`]) — declare it only when the language does not
    /// determine consumption. Read through [`PackageSection::ecosystem`]
    /// rather than touching this field, so the fallback always applies.
    #[serde(default, skip_serializing_if = "Ecosystem::is_default")]
    pub ecosystem: Ecosystem,
    /// Public artifact locations used when `registry.zpkg.net` is unreachable.
    /// Omit the table and clients guess GitHub Release / R2 / GHCR paths from
    /// `[package.repository]` and `org`/`name`. Declare `r2_key` only when
    /// the object is not at a standard guessed path.
    #[serde(default, skip_serializing_if = "ArtifactsSection::is_empty")]
    pub artifacts: ArtifactsSection,
}

impl PackageSection {
    /// The effective ecosystem: the explicit `ecosystem` when declared, else
    /// the one implied by `language`.
    ///
    /// Always use this instead of reading the field directly — a manifest that
    /// says only `language = "java"` must still guard as `jvm`.
    pub fn ecosystem(&self) -> Ecosystem {
        if self.ecosystem.is_default() {
            self.language.ecosystem()
        } else {
            self.ecosystem
        }
    }
}

/// Where the package's source of truth lives. Any Git or Mercurial host
/// works: GitHub, GitLab, Bitbucket, or a self-hosted server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RepositorySection {
    #[serde(default)]
    pub vcs: Vcs,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct PublishSection {
    /// Extra glob patterns to exclude on top of the built-in defaults.
    pub exclude: Vec<String>,
    /// Keep README files in the published artifact (stripped by default).
    pub include_readme: bool,
    /// Command run by `zed r2g` (alias `zed test-local`) inside a throwaway
    /// consumer project that has this package installed the same way a real
    /// consumer would.
    pub smoke_test: Option<String>,
    /// Optional native-Windows smoke command. When present, Windows hosts run
    /// this command through the native PowerShell execution contract instead
    /// of the POSIX `smoke_test`. Omitted manifests retain the legacy fallback.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smoke_test_windows: Option<String>,
    /// VCS tag template that must exist and point at the published commit.
    /// `{version}` is substituted with `package.version`.
    pub tag_format: String,
    /// Optional native-registry route for a single-language package whose
    /// package-manager manifest lives at the repository root. Polyglot
    /// packages declare this metadata on each `[targets.*.native]` section
    /// instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native: Option<NativeReleaseSection>,
    /// Optional deterministic export of this single-language package as a
    /// standalone Nix flake. Nix is a typed interop adapter, not a native
    /// registry destination, so its intent remains separate from `native`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nix: Option<NixExportSection>,
}

impl Default for PublishSection {
    fn default() -> Self {
        Self {
            exclude: Vec::new(),
            include_readme: false,
            smoke_test: None,
            smoke_test_windows: None,
            tag_format: "v{version}".to_string(),
            native: None,
            nix: None,
        }
    }
}

impl PublishSection {
    /// Resolve the smoke command for a host without consulting ambient shell state.
    /// Native Windows overrides are additive; older manifests fall back to the
    /// existing POSIX/default command so the schema change is backwards-compatible.
    #[allow(clippy::needless_return)]
    pub fn smoke_test_for_host(&self, windows: bool) -> Option<&str> {
        if windows {
            return self
                .smoke_test_windows
                .as_deref()
                .or(self.smoke_test.as_deref());
        }
        return self.smoke_test.as_deref();
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct ScriptsSection {
    /// Test command run from the repository (not from published artifacts;
    /// tests are stripped at publish time).
    pub test: Option<String>,
}

/// Install-layout controls: where zed's dependency tree lands and which
/// ecosystem adapter to emit so those deps are visible to the native toolchain.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct InstallSection {
    /// Project-relative directory for the installed tree (`<dir>/<org>/<name>`).
    /// Defaults to `zed_modules`. Common overrides: `.vendor/.zed`, `.deps/.zed`.
    /// Must be a safe relative path (no leading `/`, no `..`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    /// Force the ecosystem adapter: `node`, `java`, or `none`. Omitted =
    /// auto-detect (or the CLI `--adapter`). Mirrors the CLI's values.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub adapter: Option<String>,
    /// Which language subtree to take from **polyglot** dependencies (see
    /// [`TargetSection`]). Omitted = infer from the project (`package.json` →
    /// `node`, `go.mod` → `go`, `pyproject.toml` → `python`, …). Naming a
    /// target a dependency does not publish is an error rather than a silent
    /// fallback: the consumer asked for something specific.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

impl InstallSection {
    pub fn is_empty(&self) -> bool {
        self.dir.is_none() && self.adapter.is_none() && self.target.is_none()
    }
}

/// Opt-in interoperability with repository-local metadata owned by other tools.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct InteropSection {
    #[serde(skip_serializing_if = "GitInteropSection::is_empty")]
    pub git: GitInteropSection,
    /// Canonical repository-source composition owned by .zpkg.toml. Native
    /// VCS metadata such as .gitmodules is a generated/import compatibility
    /// projection, never a second dependency-graph authority.
    #[serde(
        rename = "source-composition",
        alias = "source_composition",
        skip_serializing_if = "SourceCompositionSection::is_empty"
    )]
    pub source_composition: SourceCompositionSection,
    /// Bind installed CLI entry points to one package-owned flags-2-env contract.
    /// Zed uses this explicit path rather than discovering configuration from
    /// the consumer's working directory.
    #[serde(
        rename = "flags-2-env",
        alias = "flags2env",
        skip_serializing_if = "Flags2EnvInteropSection::is_empty"
    )]
    pub flags_2_env: Flags2EnvInteropSection,
}

impl InteropSection {
    pub fn is_empty(&self) -> bool {
        self.git.is_empty() && self.source_composition.is_empty() && self.flags_2_env.is_empty()
    }
}

/// Explicit flags-2-env binding for binaries exposed by this package.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct Flags2EnvInteropSection {
    /// Path to the package-owned `.cli-flags.toml`, relative to the package root.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<String>,
    /// `[bin]` entries whose execution must receive `FLAGS2ENV_CONFIG`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub bins: Vec<String>,
}

impl Flags2EnvInteropSection {
    pub fn is_empty(&self) -> bool {
        self.config.is_none() && self.bins.is_empty()
    }
}

/// Explicit permission for Zed to consume metadata committed for Git.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct GitInteropSection {
    /// Whether Zed may synchronize and initialize dependencies declared by the
    /// owning checkout's committed `.gitmodules` file.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub consume_gitmodules: bool,
}

impl GitInteropSection {
    pub fn is_empty(&self) -> bool {
        !self.consume_gitmodules
    }
}

/// Canonical source-composition declaration. This is authored Zed state;
/// .gitmodules/.hg metadata are transport projections or migration inputs.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct SourceCompositionSection {
    /// Default project-relative root for ordinary VCS checkouts. Omitted =
    /// .zed/vcs. Must not overlap the package materialization tree.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checkout_dir: Option<String>,
    /// Default project-relative root for Git-submodule projections. Omitted =
    /// submodules. This is separate from checkout_dir and [install].dir.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_submodule_dir: Option<String>,
    /// Stable source names mapped to their transport and ownership declaration.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub sources: BTreeMap<String, SourceCompositionEntry>,
}

impl SourceCompositionSection {
    pub fn is_empty(&self) -> bool {
        self.checkout_dir.is_none() && self.git_submodule_dir.is_none() && self.sources.is_empty()
    }

    pub fn checkout_dir(&self) -> &str {
        self.checkout_dir
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(".zed/vcs")
    }

    pub fn git_submodule_dir(&self) -> &str {
        self.git_submodule_dir
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("submodules")
    }
}

/// Why a repository source is present. Explicit classification prevents a Git
/// submodule or other checkout from silently becoming a package dependency.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum SourceCompositionRole {
    Workspace,
    Inventory,
    EmbeddedSource,
    ExperimentReference,
    Legacy,
}

/// How the source is projected into the working tree.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum SourceCompositionProjection {
    #[default]
    Checkout,
    GitSubmodule,
}

/// One VCS-backed source declared by the Zed manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SourceCompositionEntry {
    #[serde(default)]
    pub vcs: Vcs,
    pub url: String,
    pub role: SourceCompositionRole,
    #[serde(default)]
    pub projection: SourceCompositionProjection,
    /// Explicit project-relative checkout path. When omitted, the CLI derives
    /// it from the corresponding section root plus the source name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Canonical Zed package identity for workspace/package-backed sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub package: Option<String>,
    /// Optional human-authored revision or branch intent. Exact immutable
    /// provenance remains a lockfile concern.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub recursive: bool,
}

/// One ecosystem's slice of a polyglot package — and, on publish, its own
/// independently installable package.
///
/// A repo like `fiducia-clients` carrying `clients/ts`, `clients/java`, and
/// `clients/go` declares one target each. `zed publish` then emits **one
/// artifact per target**, named `<name>-<target>` by default:
///
/// ```text
/// fiducia/fiducia-clients-nodejs@1.1.2   <- clients/ts only
/// fiducia/fiducia-clients-java@1.1.2     <- clients/java only
/// fiducia/fiducia-clients-golang@1.1.2   <- clients/go only
/// ```
///
/// One source of truth and one version in the repo; N packages on the wire.
/// A Java consumer downloads only Java bytes — the decisive advantage over
/// shipping one fat artifact and slicing it at install time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TargetSection {
    /// Package-relative directory that is this ecosystem's package root, e.g.
    /// `python` or `clients/go`. Must be a safe relative path (no leading `/`,
    /// no `..`) so a target can never escape the package.
    pub dir: String,
    /// Optional role override for this polyglot slice. When absent, consumers
    /// inherit `[package].kind`; use an override only when the target genuinely
    /// serves a different role from the source package.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<CodebaseKind>,
    /// Published package name for this target. Non-root targets default to
    /// `<package.name>-<target key>` (e.g. `fiducia-clients-java`) and may
    /// override that convention here. A whole-repository target (`dir = "."`)
    /// always publishes as the root `package.name`; omit `name` there or repeat
    /// the canonical root name. A different root-target name is invalid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Ecosystem adapter consumers of THIS target should use (`node`, `java`,
    /// `none`). Recorded in the published per-target manifest so a consumer
    /// gets the right wiring without configuring it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter: Option<String>,
    /// Optional routing to this target's native ecosystem registry. This is
    /// declarative metadata only: the native manifest remains authoritative,
    /// and arbitrary commands are intentionally not representable here.
    ///
    /// Note the difference from [`TargetSection::ecosystem`]: `native` is
    /// **outbound** (where this slice is mirrored to — npm, crates.io), while
    /// `ecosystem` is **inbound** (what toolchain a consumer must have to
    /// install it from zed). They describe the same ecosystem from two sides,
    /// so when both are set they must agree — see
    /// [`NativeRegistry::ecosystem`] and the check in [`Manifest::validate`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native: Option<NativeReleaseSection>,
    /// Optional deterministic Nix export intent for this isolated target.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nix: Option<NixExportSection>,
    /// Native prerequisites added by this target. Entries merge with the
    /// package-level `[native-dependencies]` table when this target is selected.
    #[serde(
        default,
        rename = "native-dependencies",
        alias = "native_dependencies",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub native_dependencies: NativeDependencies,
    /// Target-specific lifecycle hooks, appended after package-level hooks in
    /// each phase when the target is selected.
    #[serde(default, skip_serializing_if = "InstallHooksSection::is_empty")]
    pub hooks: InstallHooksSection,
    /// Override the ecosystem this target publishes into. Omit it (the normal
    /// case) and it is derived from the target key via [`Language::ecosystem`].
    /// Declare it when the key does not determine consumption — a `rust-wasm`
    /// target is consumed by a JS bundler, not by Cargo.
    #[serde(default, skip_serializing_if = "Ecosystem::is_default")]
    pub ecosystem: Ecosystem,
}

impl TargetSection {
    /// Effective role for this slice: its explicit override, otherwise the
    /// package-level role.
    pub fn effective_kind(&self, package_kind: Option<CodebaseKind>) -> Option<CodebaseKind> {
        self.kind.or(package_kind)
    }

    /// The language this target ships, from its explicit key. `universal` when
    /// the key is not a language zed knows — such a target still publishes and
    /// installs, it just is not ecosystem-gated.
    pub fn language_for(&self, target_key: &str) -> Language {
        Language::from_token(target_key).unwrap_or_default()
    }

    /// The ecosystem a consumer must have to install this target: the explicit
    /// `ecosystem`, else the one implied by the target key.
    pub fn ecosystem_for(&self, target_key: &str) -> Ecosystem {
        if !self.ecosystem.is_default() {
            return self.ecosystem;
        }
        self.language_for(target_key).ecosystem()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NativeReleaseSection {
    pub registry: NativeRegistry,
    pub package: String,
    /// Optional VCS tag template for native ecosystems whose package is
    /// resolved from a tag rather than uploaded. It must contain `{version}`.
    /// Go modules below a repository subdirectory need the directory prefix,
    /// for example `clients/go/v{version}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tag_format: Option<String>,
    /// Optional copies in package registries run by source forges or
    /// enterprise binary repositories. The native registry remains the
    /// canonical ecosystem destination; these mirrors use the same native
    /// package format and version.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub forge: Vec<ForgeRegistry>,
    /// Default release track for this route. Overridden per release by
    /// `zed release --channel`; declared here when a target is *only* ever
    /// published to a pre-release track — a client generated from an unstable
    /// API surface, say.
    ///
    /// The version is not spelled here. How a channel becomes a version string
    /// is the host's business and differs per ecosystem, so it is resolved by
    /// [`crate::native_host::NativeHost::channel_route`] at plan time.
    #[serde(default, skip_serializing_if = "ReleaseChannel::is_default")]
    pub channel: ReleaseChannel,
}

/// The ecosystem registry a target is mirrored into.
///
/// One variant per registry zed can route to, including the three that store
/// no artifact — Zig, plain VCS, and Go's proxy — because a release plan still
/// has to name where those packages come from.
///
/// This enum is the *manifest token*. Everything else about a registry — its
/// URLs, wire protocol, auth scheme, and how it spells a release candidate —
/// lives on [`crate::native_host::NativeHost`], reached through
/// [`NativeRegistry::host`]. Keeping the token separate from the host facts is
/// what lets the manifest spelling stay frozen while endpoints move.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "kebab-case")]
pub enum NativeRegistry {
    Npm,
    CratesIo,
    #[serde(rename = "pub.dev")]
    PubDev,
    #[serde(rename = "pypi")]
    PyPi,
    /// test.pypi.org, a full mirror used as a rehearsal track.
    #[serde(rename = "test-pypi")]
    TestPyPi,
    MavenCentral,
    #[serde(rename = "rubygems")]
    RubyGems,
    #[serde(rename = "nuget")]
    NuGet,
    Packagist,
    GoModules,
    #[serde(rename = "hex")]
    Hex,
    Hackage,
    /// Curated Hackage snapshots. Resolve-only: nothing publishes here.
    Stackage,
    Clojars,
    #[serde(rename = "luarocks")]
    LuaRocks,
    #[serde(rename = "cpan")]
    Cpan,
    #[serde(rename = "cran")]
    Cran,
    ConanCenter,
    SwiftPackageIndex,
    #[serde(rename = "cocoapods")]
    CocoaPods,
    JuliaGeneral,
    #[serde(rename = "opam")]
    Opam,
    #[serde(rename = "dub")]
    Dub,
    #[serde(rename = "nimble")]
    Nimble,
    Shards,
    Racket,
    #[serde(rename = "powershell-gallery")]
    PowerShellGallery,
    /// Zig, which has no registry: dependencies are URLs pinned by hash.
    #[serde(rename = "zig")]
    Zig,
    /// A plain Git or Mercurial remote on GitHub, GitLab, or Bitbucket —
    /// first-class in zed, and a complete route on its own.
    #[serde(rename = "vcs")]
    Vcs,
}

/// A multi-format registry that re-serves a canonical registry's wire protocol
/// at its own base URL: a source forge's package registry, or an enterprise
/// binary repository that proxies public registries and hosts private ones.
///
/// These add no protocol of their own, which is why they are a separate axis
/// from [`NativeRegistry`] — an org proxying npm through Artifactory needs a
/// different URL and credential, not a different client.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "kebab-case")]
pub enum ForgeRegistry {
    GithubPackages,
    GitlabPackages,
    BitbucketPackages,
    Artifactory,
    Nexus,
    AwsCodeartifact,
    Cloudsmith,
    AzureArtifacts,
}

impl ForgeRegistry {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::GithubPackages => "github-packages",
            Self::GitlabPackages => "gitlab-packages",
            Self::BitbucketPackages => "bitbucket-packages",
            Self::Artifactory => "artifactory",
            Self::Nexus => "nexus",
            Self::AwsCodeartifact => "aws-codeartifact",
            Self::Cloudsmith => "cloudsmith",
            Self::AzureArtifacts => "azure-artifacts",
        }
    }

    /// The mirror as [`crate::native_host::UniversalHost`] models it, which is
    /// where the protocol compatibility matrix and URL rewriting live.
    pub fn universal_host(self) -> UniversalHost {
        match self {
            Self::GithubPackages => UniversalHost::GithubPackages,
            Self::GitlabPackages => UniversalHost::GitlabPackages,
            Self::BitbucketPackages => UniversalHost::BitbucketPackages,
            Self::Artifactory => UniversalHost::Artifactory,
            Self::Nexus => UniversalHost::Nexus,
            Self::AwsCodeartifact => UniversalHost::AwsCodeArtifact,
            Self::Cloudsmith => UniversalHost::Cloudsmith,
            Self::AzureArtifacts => UniversalHost::AzureArtifacts,
        }
    }

    /// Whether this mirror serves the wire protocol the canonical registry
    /// uses. Failing closed prevents a manifest from promising e.g. Cargo
    /// support in GitHub Packages when that registry has no Cargo endpoint.
    ///
    /// Keyed on the *protocol*, not the registry, so a mirror that already
    /// serves Maven automatically serves Clojars-shaped artifacts too.
    pub fn supports(self, native: NativeRegistry) -> bool {
        self.universal_host().supports(native.host().protocol())
    }
}

impl std::fmt::Display for ForgeRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

impl NativeRegistry {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Npm => "npm",
            Self::CratesIo => "crates-io",
            Self::PubDev => "pub.dev",
            Self::PyPi => "pypi",
            Self::TestPyPi => "test-pypi",
            Self::MavenCentral => "maven-central",
            Self::RubyGems => "rubygems",
            Self::NuGet => "nuget",
            Self::Packagist => "packagist",
            Self::GoModules => "go-modules",
            Self::Hex => "hex",
            Self::Hackage => "hackage",
            Self::Stackage => "stackage",
            Self::Clojars => "clojars",
            Self::LuaRocks => "luarocks",
            Self::Cpan => "cpan",
            Self::Cran => "cran",
            Self::ConanCenter => "conan-center",
            Self::SwiftPackageIndex => "swift-package-index",
            Self::CocoaPods => "cocoapods",
            Self::JuliaGeneral => "julia-general",
            Self::Opam => "opam",
            Self::Dub => "dub",
            Self::Nimble => "nimble",
            Self::Shards => "shards",
            Self::Racket => "racket",
            Self::PowerShellGallery => "powershell-gallery",
            Self::Zig => "zig",
            Self::Vcs => "vcs",
        }
    }

    /// The host this route resolves to, which carries the endpoints, wire
    /// protocol, auth scheme, and release-channel rules.
    pub fn host(self) -> NativeHost {
        match self {
            Self::Npm => NativeHost::Npm,
            Self::CratesIo => NativeHost::CratesIo,
            Self::PubDev => NativeHost::PubDev,
            Self::PyPi => NativeHost::PyPi,
            Self::TestPyPi => NativeHost::TestPyPi,
            Self::MavenCentral => NativeHost::MavenCentral,
            Self::RubyGems => NativeHost::RubyGems,
            Self::NuGet => NativeHost::NuGet,
            Self::Packagist => NativeHost::Packagist,
            Self::GoModules => NativeHost::GoProxy,
            Self::Hex => NativeHost::Hex,
            Self::Hackage => NativeHost::Hackage,
            Self::Stackage => NativeHost::Stackage,
            Self::Clojars => NativeHost::Clojars,
            Self::LuaRocks => NativeHost::LuaRocks,
            Self::Cpan => NativeHost::Cpan,
            Self::Cran => NativeHost::Cran,
            Self::ConanCenter => NativeHost::ConanCenter,
            Self::SwiftPackageIndex => NativeHost::SwiftPackageIndex,
            Self::CocoaPods => NativeHost::CocoaPods,
            Self::JuliaGeneral => NativeHost::JuliaGeneral,
            Self::Opam => NativeHost::Opam,
            Self::Dub => NativeHost::Dub,
            Self::Nimble => NativeHost::Nimble,
            Self::Shards => NativeHost::Shards,
            Self::Racket => NativeHost::Racket,
            Self::PowerShellGallery => NativeHost::PowerShellGallery,
            Self::Zig => NativeHost::Zig,
            Self::Vcs => NativeHost::Vcs,
        }
    }

    fn validate_package(self, package: &str) -> Result<(), String> {
        let valid = match self {
            Self::Npm => is_valid_npm_package(package),
            Self::CratesIo => is_valid_crates_package(package),
            Self::PubDev => is_valid_pubdev_package(package),
            Self::PyPi | Self::TestPyPi => is_valid_pypi_package(package),
            Self::MavenCentral => is_valid_maven_package(package),
            Self::RubyGems => is_valid_rubygems_package(package),
            Self::NuGet => is_valid_nuget_package(package),
            Self::Packagist => is_valid_packagist_package(package),
            Self::GoModules => is_valid_go_module(package),
            // Clojars is Maven coordinates, but its own tooling writes them
            // `group/artifact`, so accept either separator rather than making
            // one of the two spellings a validation failure.
            Self::Clojars => is_valid_maven_package(&package.replacen('/', ":", 1)),
            // Hex, opam, Nimble, Shards, and Zig all require lowercase.
            // Accepting an uppercase name here would produce a route that the
            // host rejects at upload time, long after the plan was reviewed.
            Self::Hex | Self::Opam | Self::Nimble | Self::Shards | Self::Zig => {
                is_valid_lower_identity(package)
            }
            // LuaRocks rock names and Conan references are lowercase by rule.
            Self::LuaRocks | Self::ConanCenter => is_valid_lower_identity(package),
            // CocoaPods is not. `Alamofire` is the pod; `alamofire` 404s on
            // Trunk. Lowercasing it produces a route that resolves to nothing.
            Self::CocoaPods => is_valid_simple_identity(package),
            Self::Hackage
            | Self::Stackage
            | Self::Cpan
            | Self::Cran
            | Self::JuliaGeneral
            | Self::Racket
            | Self::PowerShellGallery => is_valid_simple_identity(package),
            // SE-0292 identifies a package as `scope.name`; DUB uses
            // `package:subpackage`.
            Self::SwiftPackageIndex => package.split_once('.').is_some_and(|(scope, name)| {
                is_valid_simple_identity(scope) && is_valid_simple_identity(name)
            }),
            Self::Dub => match package.split_once(':') {
                Some((root, sub)) => is_valid_lower_identity(root) && is_valid_lower_identity(sub),
                None => is_valid_lower_identity(package),
            },
            // A VCS route names a repository, not a registry package, so it
            // carries the same shape a Go module path does.
            Self::Vcs => is_valid_go_module(package),
        };
        if valid {
            Ok(())
        } else {
            Err(format!(
                "package `{package}` is not a valid {} package identity",
                self.as_str()
            ))
        }
    }

    fn canonical_package(self, package: &str) -> String {
        match self {
            Self::PyPi | Self::TestPyPi => normalize_pypi_package(package),
            // These hosts compare names case-insensitively, so two routes that
            // differ only in case are one destination and must collide.
            Self::NuGet | Self::PowerShellGallery | Self::LuaRocks | Self::ConanCenter => {
                package.to_ascii_lowercase()
            }
            Self::Clojars => package.replacen('/', ":", 1),
            _ => package.to_string(),
        }
    }

    /// The zed [`Ecosystem`] this native registry corresponds to.
    ///
    /// The two enums describe the same thing from opposite directions —
    /// `NativeRegistry` is where a slice is *mirrored to*, `Ecosystem` is what a
    /// consumer needs to *install* it — so a target declaring both must not
    /// disagree. Delegating to the host keeps one table rather than two that
    /// can drift.
    pub fn ecosystem(self) -> Ecosystem {
        self.host().ecosystem()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NativeReleaseRoute {
    pub target: String,
    pub dir: String,
    pub registry: NativeRegistry,
    pub package: String,
    pub vcs_tag: String,
    /// The track this route declares. Carried here because a consumer reading
    /// routes — not just `zed-cli` — would otherwise see an rc-only target as
    /// an ordinary stable release and publish it as one.
    pub channel: ReleaseChannel,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ForgeReleaseRoute {
    pub target: String,
    pub dir: String,
    pub registry: ForgeRegistry,
    pub format: NativeRegistry,
    pub package: String,
    pub vcs_tag: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct NixExportRoute {
    pub target: String,
    pub dir: String,
    pub package: String,
    pub intent: NixExportSection,
}

fn is_valid_npm_component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 214
        && !value.starts_with('.')
        && !value.starts_with('_')
        && !value.contains("..")
        && value.chars().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.' | '~')
        })
}

fn is_valid_npm_package(value: &str) -> bool {
    if let Some(scoped) = value.strip_prefix('@') {
        let Some((scope, package)) = scoped.split_once('/') else {
            return false;
        };
        !package.contains('/') && is_valid_npm_component(scope) && is_valid_npm_component(package)
    } else {
        !value.contains('/') && is_valid_npm_component(value)
    }
}

fn is_valid_crates_package(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && !value.starts_with('-')
        && !value.starts_with('_')
        && !value.ends_with('-')
        && !value.ends_with('_')
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

fn is_valid_pypi_package(value: &str) -> bool {
    !value.is_empty()
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.as_bytes()[value.len() - 1].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn normalize_pypi_package(value: &str) -> String {
    let mut normalized = String::with_capacity(value.len());
    let mut separator = false;
    for byte in value.bytes() {
        if matches!(byte, b'.' | b'_' | b'-') {
            separator = true;
            continue;
        }
        if separator && !normalized.is_empty() {
            normalized.push('-');
        }
        separator = false;
        normalized.push((byte as char).to_ascii_lowercase());
    }
    normalized
}

fn is_valid_pubdev_package(value: &str) -> bool {
    const RESERVED: &[&str] = &[
        "assert", "break", "case", "catch", "class", "const", "continue", "default", "do", "else",
        "enum", "extends", "false", "final", "finally", "for", "if", "in", "is", "new", "null",
        "rethrow", "return", "super", "switch", "this", "throw", "true", "try", "var", "void",
        "while", "with", "async", "await", "yield",
    ];
    !value.is_empty()
        && !value.as_bytes()[0].is_ascii_digit()
        && !RESERVED.contains(&value)
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
}

fn is_valid_maven_component(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with(['.', '-'])
        && !value.ends_with(['.', '-'])
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
}

fn is_valid_maven_package(value: &str) -> bool {
    let Some((group, artifact)) = value.split_once(':') else {
        return false;
    };
    !artifact.contains(':') && is_valid_maven_component(group) && is_valid_maven_component(artifact)
}

fn is_valid_rubygems_package(value: &str) -> bool {
    !value.is_empty()
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.as_bytes()[value.len() - 1].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn is_valid_nuget_package(value: &str) -> bool {
    value.len() <= 100 && is_valid_rubygems_package(value)
}

fn is_valid_packagist_package(value: &str) -> bool {
    let Some((vendor, package)) = value.split_once('/') else {
        return false;
    };
    !package.contains('/') && is_valid_npm_component(vendor) && is_valid_npm_component(package)
}

/// The conservative identity shape shared by registries whose naming rules are
/// supersets of "starts and ends alphanumeric, ASCII alphanumerics plus `.`,
/// `_`, or `-` in between": Hackage, CPAN, CRAN, Julia, Racket, the PowerShell
/// Gallery.
///
/// Deliberately narrower than several of them allow. A name this rejects can
/// still be published by hand; a name it accepts is portable across all of
/// them, which is what a *route* declaration needs — the point is to fail while
/// a plan is being reviewed rather than at upload time.
fn is_valid_simple_identity(value: &str) -> bool {
    !value.is_empty()
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.as_bytes()[value.len() - 1].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// [`is_valid_simple_identity`] for the registries that additionally reject
/// uppercase — Hex, opam, Nimble, Shards, Zig, LuaRocks, and Conan.
///
/// CocoaPods is deliberately **not** in that list: pod names are
/// case-sensitive (`Alamofire` resolves, `alamofire` 404s).
fn is_valid_lower_identity(value: &str) -> bool {
    !value.bytes().any(|byte| byte.is_ascii_uppercase()) && is_valid_simple_identity(value)
}

fn is_valid_go_module(value: &str) -> bool {
    !value.is_empty()
        && value.contains('/')
        && !value.starts_with('/')
        && !value.ends_with('/')
        && !value.contains("..")
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '/' | '-' | '_' | '~'))
}

/// Supported host package managers for `[native-dependencies]`.
///
/// The manifest names *packages*, never an installer command. zed maps these
/// stable identifiers to fixed argv templates and rejects unknown keys, so a
/// package cannot disguise arbitrary privileged shell execution as dependency
/// installation.
pub const NATIVE_PACKAGE_MANAGERS: &[&str] = &[
    "apk", "apt", "brew", "choco", "dnf", "nix", "pacman", "pkg", "port", "scoop", "winget",
    "xbps", "yum", "zypper",
];

/// Manager name to package specs. A manager may intentionally map to an empty
/// list to state that it is supported without adding target-specific packages.
pub type NativeDependencies = BTreeMap<String, Vec<String>>;

/// Ordering policy for explicit root-project hooks relative to convention
/// files discovered under `.zed/` and `.zpkg/`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ProjectLifecycleMode {
    #[default]
    #[serde(
        alias = "supplement",
        alias = "supplements",
        alias = "complement",
        alias = "complements"
    )]
    Append,
    Prepend,
    #[serde(alias = "override", alias = "overrides")]
    Replace,
    #[serde(alias = "disabled", alias = "off")]
    Disable,
}

impl ProjectLifecycleMode {
    fn is_default(&self) -> bool {
        *self == Self::Append
    }
}

/// Explicit configuration for one root-project lifecycle phase.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct ProjectLifecycleHookConfig {
    #[serde(skip_serializing_if = "ProjectLifecycleMode::is_default")]
    pub mode: ProjectLifecycleMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub commands: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shell: Option<String>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
}

impl ProjectLifecycleHookConfig {
    /// Canonical explicit command order. The singular command runs first,
    /// followed by the array, and empty strings are omitted only after the
    /// manifest validator has rejected them.
    pub fn normalized_commands(&self) -> Vec<String> {
        self.command
            .iter()
            .chain(self.commands.iter())
            .map(|command| command.trim())
            .filter(|command| !command.is_empty())
            .map(str::to_owned)
            .collect()
    }
}

/// One lifecycle phase accepts a full configuration or the documented string,
/// string-array, and boolean shorthands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum ProjectLifecycleHook {
    Config(ProjectLifecycleHookConfig),
    Commands(Vec<String>),
    Command(String),
    Enabled(bool),
}

impl ProjectLifecycleHook {
    /// Expand a shorthand into the one configuration shape runtime consumers
    /// execute. `false` is the boolean spelling of `mode = "disable"`.
    pub fn into_config(self) -> ProjectLifecycleHookConfig {
        match self {
            Self::Config(config) => config,
            Self::Commands(commands) => ProjectLifecycleHookConfig {
                commands,
                ..ProjectLifecycleHookConfig::default()
            },
            Self::Command(command) => ProjectLifecycleHookConfig {
                command: Some(command),
                ..ProjectLifecycleHookConfig::default()
            },
            Self::Enabled(true) => ProjectLifecycleHookConfig::default(),
            Self::Enabled(false) => ProjectLifecycleHookConfig {
                mode: ProjectLifecycleMode::Disable,
                ..ProjectLifecycleHookConfig::default()
            },
        }
    }
}

/// Typed vocabulary for every root-project lifecycle phase recognized by Zed.
/// Keeping these as fields instead of an open map makes misspelled phases fail
/// during TOML parsing and gives the generated JSON Schema the same boundary.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(default, deny_unknown_fields)]
pub struct ProjectLifecycleSection {
    #[serde(
        rename = "pre-install",
        alias = "pre_install",
        skip_serializing_if = "Option::is_none"
    )]
    pub pre_install: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "post-install",
        alias = "post_install",
        skip_serializing_if = "Option::is_none"
    )]
    pub post_install: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "pre-build",
        alias = "pre_build",
        skip_serializing_if = "Option::is_none"
    )]
    pub pre_build: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "post-build",
        alias = "post_build",
        skip_serializing_if = "Option::is_none"
    )]
    pub post_build: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "pre-test",
        alias = "pre_test",
        skip_serializing_if = "Option::is_none"
    )]
    pub pre_test: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "post-test",
        alias = "post_test",
        skip_serializing_if = "Option::is_none"
    )]
    pub post_test: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "pre-pack",
        alias = "pre_pack",
        skip_serializing_if = "Option::is_none"
    )]
    pub pre_pack: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "post-pack",
        alias = "post_pack",
        skip_serializing_if = "Option::is_none"
    )]
    pub post_pack: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "pre-publish",
        alias = "pre_publish",
        skip_serializing_if = "Option::is_none"
    )]
    pub pre_publish: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "post-publish",
        alias = "post_publish",
        skip_serializing_if = "Option::is_none"
    )]
    pub post_publish: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "pre-uninstall",
        alias = "pre_uninstall",
        skip_serializing_if = "Option::is_none"
    )]
    pub pre_uninstall: Option<ProjectLifecycleHook>,
    #[serde(
        rename = "post-uninstall",
        alias = "post_uninstall",
        skip_serializing_if = "Option::is_none"
    )]
    pub post_uninstall: Option<ProjectLifecycleHook>,
}

impl ProjectLifecycleSection {
    pub fn is_empty(&self) -> bool {
        self.phases().all(|(_, hook)| hook.is_none())
    }

    pub fn phases(&self) -> impl Iterator<Item = (&'static str, &Option<ProjectLifecycleHook>)> {
        [
            ("pre-install", &self.pre_install),
            ("post-install", &self.post_install),
            ("pre-build", &self.pre_build),
            ("post-build", &self.post_build),
            ("pre-test", &self.pre_test),
            ("post-test", &self.post_test),
            ("pre-pack", &self.pre_pack),
            ("post-pack", &self.post_pack),
            ("pre-publish", &self.pre_publish),
            ("post-publish", &self.post_publish),
            ("pre-uninstall", &self.pre_uninstall),
            ("post-uninstall", &self.post_uninstall),
        ]
        .into_iter()
    }

    /// Look up a canonical kebab-case phase without reopening the phase
    /// vocabulary as an arbitrary string map.
    pub fn get(&self, phase: &str) -> Option<&ProjectLifecycleHook> {
        match phase {
            "pre-install" => self.pre_install.as_ref(),
            "post-install" => self.post_install.as_ref(),
            "pre-build" => self.pre_build.as_ref(),
            "post-build" => self.post_build.as_ref(),
            "pre-test" => self.pre_test.as_ref(),
            "post-test" => self.post_test.as_ref(),
            "pre-pack" => self.pre_pack.as_ref(),
            "post-pack" => self.post_pack.as_ref(),
            "pre-publish" => self.pre_publish.as_ref(),
            "post-publish" => self.post_publish.as_ref(),
            "pre-uninstall" => self.pre_uninstall.as_ref(),
            "post-uninstall" => self.post_uninstall.as_ref(),
            _ => None,
        }
    }

    /// Apply the semantic checks that JSON Schema cannot express, including
    /// command bounds, mode conflicts, shell-prefix safety, and non-secret
    /// environment policy.
    pub fn validate(&self) -> Result<(), ManifestError> {
        validate_project_lifecycle(self)
    }
}

/// Package-local lifecycle hooks. Commands are author-controlled shell code,
/// but execution is separately consented by the installer and occurs only in
/// a writable staging tree.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct InstallHooksSection {
    #[serde(
        rename = "pre-install",
        alias = "pre_install",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub pre_install: Vec<String>,
    #[serde(
        rename = "post-install",
        alias = "post_install",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub post_install: Vec<String>,
}

impl InstallHooksSection {
    pub fn is_empty(&self) -> bool {
        self.pre_install.is_empty() && self.post_install.is_empty()
    }

    /// Package hooks run before target-specific hooks in each phase.
    pub fn merged(&self, target: &Self) -> Self {
        let mut merged = self.clone();
        merged
            .pre_install
            .extend(target.pre_install.iter().cloned());
        merged
            .post_install
            .extend(target.post_install.iter().cloned());
        merged
    }
}

fn merged_native_dependencies(
    package: &NativeDependencies,
    target: &NativeDependencies,
) -> NativeDependencies {
    let mut merged = package.clone();
    for (manager, packages) in target {
        let existing = merged.entry(manager.clone()).or_default();
        let mut seen: BTreeSet<String> = existing.iter().cloned().collect();
        for package in packages {
            if seen.insert(package.clone()) {
                existing.push(package.clone());
            }
        }
    }
    merged
}

fn validate_native_dependencies(
    dependencies: &NativeDependencies,
    context: &str,
) -> Result<(), ManifestError> {
    for (manager, packages) in dependencies {
        if !NATIVE_PACKAGE_MANAGERS.contains(&manager.as_str()) {
            return Err(ManifestError::InvalidNativeDependency(
                context.to_string(),
                format!(
                    "package manager `{manager}` is unsupported; expected one of {}",
                    NATIVE_PACKAGE_MANAGERS.join(", ")
                ),
            ));
        }
        let mut seen = BTreeSet::new();
        for package in packages {
            if package.trim() != package
                || package.is_empty()
                || package.len() > 256
                || package.starts_with('-')
                || package.chars().any(char::is_whitespace)
                || package.chars().any(char::is_control)
            {
                return Err(ManifestError::InvalidNativeDependency(
                    context.to_string(),
                    format!(
                        "invalid `{manager}` package spec `{package}`; specs must be 1-256 non-whitespace, non-control characters and cannot begin with `-`"
                    ),
                ));
            }
            if !seen.insert(package) {
                return Err(ManifestError::InvalidNativeDependency(
                    context.to_string(),
                    format!("duplicate `{manager}` package spec `{package}`"),
                ));
            }
        }
    }
    Ok(())
}

fn validate_install_hooks(hooks: &InstallHooksSection, context: &str) -> Result<(), ManifestError> {
    for (phase, commands) in [
        ("pre-install", &hooks.pre_install),
        ("post-install", &hooks.post_install),
    ] {
        for (index, command) in commands.iter().enumerate() {
            if command.trim().is_empty() {
                return Err(ManifestError::InvalidInstallHook(
                    context.to_string(),
                    format!("{phase} command {} must not be empty", index + 1),
                ));
            }
            if command.contains('\0') {
                return Err(ManifestError::InvalidInstallHook(
                    context.to_string(),
                    format!("{phase} command {} contains NUL", index + 1),
                ));
            }
            if command.len() > 32 * 1024 {
                return Err(ManifestError::InvalidInstallHook(
                    context.to_string(),
                    format!("{phase} command {} exceeds 32768 bytes", index + 1),
                ));
            }
        }
    }
    Ok(())
}

fn validate_project_lifecycle(lifecycle: &ProjectLifecycleSection) -> Result<(), ManifestError> {
    for (phase, hook) in lifecycle.phases() {
        let Some(hook) = hook else {
            continue;
        };
        match hook {
            ProjectLifecycleHook::Config(config) => {
                if config.mode == ProjectLifecycleMode::Disable {
                    if config.command.is_some()
                        || !config.commands.is_empty()
                        || config.shell.is_some()
                        || !config.env.is_empty()
                    {
                        return Err(ManifestError::InvalidProjectLifecycle(
                            phase.to_string(),
                            "mode `disable` cannot declare commands, shell, or environment"
                                .to_string(),
                        ));
                    }
                    continue;
                }
                if let Some(command) = &config.command {
                    validate_project_lifecycle_command(command, phase, "command")?;
                }
                for (index, command) in config.commands.iter().enumerate() {
                    validate_project_lifecycle_command(
                        command,
                        phase,
                        &format!("commands[{}]", index + 1),
                    )?;
                }
                if let Some(shell) = &config.shell {
                    validate_project_lifecycle_shell(shell, phase)?;
                }
                validate_project_lifecycle_env(&config.env, phase)?;
            }
            ProjectLifecycleHook::Commands(commands) => {
                for (index, command) in commands.iter().enumerate() {
                    validate_project_lifecycle_command(
                        command,
                        phase,
                        &format!("commands[{}]", index + 1),
                    )?;
                }
            }
            ProjectLifecycleHook::Command(command) => {
                validate_project_lifecycle_command(command, phase, "command")?;
            }
            ProjectLifecycleHook::Enabled(_) => {}
        }
    }
    Ok(())
}

fn validate_project_lifecycle_command(
    command: &str,
    phase: &str,
    field: &str,
) -> Result<(), ManifestError> {
    if command.trim().is_empty() {
        return Err(ManifestError::InvalidProjectLifecycle(
            phase.to_string(),
            format!("{field} must not be empty"),
        ));
    }
    if command.contains('\0') {
        return Err(ManifestError::InvalidProjectLifecycle(
            phase.to_string(),
            format!("{field} contains NUL"),
        ));
    }
    if command.len() > 32 * 1024 {
        return Err(ManifestError::InvalidProjectLifecycle(
            phase.to_string(),
            format!("{field} exceeds 32768 bytes"),
        ));
    }
    Ok(())
}

fn validate_source_composition(manifest: &Manifest) -> Result<(), ManifestError> {
    let section = &manifest.interop.source_composition;
    if section.is_empty() {
        return Ok(());
    }
    if manifest.interop.git.consume_gitmodules {
        return Err(ManifestError::InvalidSourceComposition(
            "manifest-authoritative [interop.source-composition] cannot coexist with legacy [interop.git].consume_gitmodules = true; import the legacy Git metadata and keep one authority".to_string(),
        ));
    }

    let checkout_root = section.checkout_dir();
    let submodule_root = section.git_submodule_dir();
    for (label, value) in [
        ("checkout_dir", checkout_root),
        ("git_submodule_dir", submodule_root),
    ] {
        if !is_safe_relative_path(value)
            || is_reserved_source_path(value)
            || value.len() > 4096
            || value.chars().any(char::is_control)
        {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "{label} `{value}` must be a safe non-reserved project-relative path of at most 4096 bytes without control characters"
            )));
        }
        if paths_overlap(value, manifest.modules_dir()) {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "{label} `{value}` overlaps package install directory `{}`",
                manifest.modules_dir()
            )));
        }
    }
    if paths_overlap(checkout_root, submodule_root) {
        return Err(ManifestError::InvalidSourceComposition(format!(
            "checkout_dir `{checkout_root}` and git_submodule_dir `{submodule_root}` must be disjoint"
        )));
    }

    let mut claimed_paths = BTreeMap::<String, String>::new();
    let mut claimed_packages = BTreeMap::<String, String>::new();
    for (name, source) in &section.sources {
        if !is_source_name(name) {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "source name `{name}` must use 1-128 characters from [A-Za-z0-9._-] and may not start with a dot"
            )));
        }
        if !is_allowed_repo_url(&source.url)
            || source.url.chars().any(char::is_control)
            || source.url.chars().any(char::is_whitespace)
        {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "source `{name}` has an invalid repository URL"
            )));
        }
        if source.projection == SourceCompositionProjection::GitSubmodule && source.vcs != Vcs::Git
        {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "source `{name}` uses git-submodule projection but vcs is `{}`",
                source.vcs
            )));
        }
        if source.projection == SourceCompositionProjection::GitSubmodule
            && source.revision.is_some()
        {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "Git-submodule source `{name}` may not declare revision; the superproject gitlink and Zed lock own the exact commit"
            )));
        }
        if let Some(package) = source.package.as_deref() {
            if !is_dependency_key(package) {
                return Err(ManifestError::InvalidSourceComposition(format!(
                    "source `{name}` has invalid package identity `{package}`"
                )));
            }
            if let Some(previous_name) = claimed_packages.insert(package.to_string(), name.clone())
            {
                return Err(ManifestError::InvalidSourceComposition(format!(
                    "package `{package}` is declared by both source `{previous_name}` and source `{name}`"
                )));
            }
        }
        if source.role == SourceCompositionRole::Workspace && source.package.is_none() {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "workspace source `{name}` must declare package = \"@org.project.name\" or \"org/name\""
            )));
        }
        if source.revision.is_some() && source.branch.is_some() {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "source `{name}` may declare revision or branch, not both"
            )));
        }
        for (field, value) in [
            ("revision", source.revision.as_deref()),
            ("branch", source.branch.as_deref()),
        ] {
            if let Some(value) = value
                && (value.trim().is_empty()
                    || value.len() > 512
                    || value.starts_with('-')
                    || value.chars().any(char::is_control)
                    || value.chars().any(char::is_whitespace))
            {
                return Err(ManifestError::InvalidSourceComposition(format!(
                    "source `{name}` {field} must be a trimmed non-option VCS token of at most 512 bytes without whitespace or control characters"
                )));
            }
        }

        let path = source.path.as_deref().unwrap_or_else(|| {
            if source.projection == SourceCompositionProjection::GitSubmodule {
                submodule_root
            } else {
                checkout_root
            }
        });
        let derived;
        let effective = if source.path.is_some() {
            path
        } else {
            derived = format!("{path}/{name}");
            derived.as_str()
        };
        if !is_safe_relative_path(effective)
            || is_reserved_source_path(effective)
            || effective.len() > 4096
            || effective.chars().any(char::is_control)
        {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "source `{name}` path `{effective}` must be a safe non-reserved project-relative path of at most 4096 bytes without control characters"
            )));
        }
        if paths_overlap(effective, manifest.modules_dir()) {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "source `{name}` path `{effective}` overlaps package install directory `{}`",
                manifest.modules_dir()
            )));
        }
        if let Some((previous_path, previous_name)) = claimed_paths
            .iter()
            .find(|(previous_path, _)| paths_overlap(previous_path, effective))
        {
            return Err(ManifestError::InvalidSourceComposition(format!(
                "source `{name}` path `{effective}` overlaps source `{previous_name}` path `{previous_path}`"
            )));
        }
        claimed_paths.insert(effective.to_string(), name.clone());
    }
    Ok(())
}

fn is_source_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn paths_overlap(left: &str, right: &str) -> bool {
    let left = left.trim().trim_matches('/');
    let right = right.trim().trim_matches('/');
    left == right
        || left
            .strip_prefix(right)
            .is_some_and(|suffix| suffix.starts_with('/'))
        || right
            .strip_prefix(left)
            .is_some_and(|suffix| suffix.starts_with('/'))
}

fn is_reserved_source_path(path: &str) -> bool {
    let normalized = path.trim().trim_matches('/');
    let first = normalized.split('/').next().unwrap_or_default();
    matches!(first, ".git" | ".hg" | ".svn" | ".zpkg-staging")
        || matches!(normalized, ".zpkg.toml" | ".zpkg.lock" | ".gitmodules")
        || [
            ".zed/operation.lock",
            ".zed/pack",
            ".zed/tools",
            ".zed/environment.lock.toml",
            ".zed/paths.json",
            ".zed/node_path",
            ".zed/classpath",
            ".zed/go.work",
            ".zed/pythonpath",
            ".zed/cargo-paths.toml",
            ".zed/pub-deps.yaml",
        ]
        .iter()
        .any(|reserved| paths_overlap(normalized, reserved))
}

fn validate_project_lifecycle_shell(shell: &str, phase: &str) -> Result<(), ManifestError> {
    if shell.is_empty()
        || shell.trim() != shell
        || shell.len() > 512
        || shell.chars().any(char::is_control)
    {
        return Err(ManifestError::InvalidProjectLifecycle(
            phase.to_string(),
            "shell must be a trimmed 1-512 character executable/prefix without control characters"
                .to_string(),
        ));
    }
    let mut tokens = shell.split_whitespace();
    let executable = tokens.next().expect("non-empty shell has one token");
    if executable.starts_with('-')
        || std::iter::once(executable).chain(tokens).any(|token| {
            token
                .chars()
                .any(|c| matches!(c, ';' | '|' | '&' | '<' | '>'))
        })
    {
        return Err(ManifestError::InvalidProjectLifecycle(
            phase.to_string(),
            "shell must be a program-plus-arguments prefix, not a shell expression".to_string(),
        ));
    }
    Ok(())
}

fn validate_project_lifecycle_env(
    environment: &BTreeMap<String, String>,
    phase: &str,
) -> Result<(), ManifestError> {
    for (name, value) in environment {
        if name.is_empty()
            || !name.chars().enumerate().all(|(index, c)| {
                c == '_' || c.is_ascii_alphabetic() || (index > 0 && c.is_ascii_digit())
            })
        {
            return Err(ManifestError::InvalidProjectLifecycle(
                phase.to_string(),
                format!("environment key `{name}` is not a portable variable name"),
            ));
        }
        let uppercase = name.to_ascii_uppercase();
        if [
            "TOKEN",
            "SECRET",
            "PASSWORD",
            "PRIVATE_KEY",
            "API_KEY",
            "CREDENTIAL",
        ]
        .iter()
        .any(|suffix| uppercase == *suffix || uppercase.ends_with(&format!("_{suffix}")))
        {
            return Err(ManifestError::InvalidProjectLifecycle(
                phase.to_string(),
                format!(
                    "environment key `{name}` appears secret-bearing; lifecycle manifests may contain only non-secret additions"
                ),
            ));
        }
        if value.len() > 32 * 1024 || value.chars().any(char::is_control) {
            return Err(ManifestError::InvalidProjectLifecycle(
                phase.to_string(),
                format!(
                    "environment value for `{name}` must be at most 32768 characters without control characters"
                ),
            ));
        }
    }
    Ok(())
}

/// A post-extract build step. Compiled output is OS/arch-specific. The
/// default command retains the historical POSIX execution contract; Windows
/// may opt into an explicit native command and output list. The effective host
/// command is part of the build-cache identity.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BuildSection {
    /// Default/Unix command executed after extraction.
    pub command: String,
    /// Optional native-Windows build command. Zed executes this through its
    /// PowerShell contract when running on Windows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_windows: Option<String>,
    /// Paths (relative to the package root) to keep from the staging build.
    /// Empty means keep everything.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs: Vec<String>,
    /// Optional Windows-specific output paths, for example Cargo `.exe` files.
    /// An empty list falls back to `outputs` for backwards compatibility.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outputs_windows: Vec<String>,
}

impl BuildSection {
    #[allow(clippy::needless_return)]
    pub fn command_for_host(&self, windows: bool) -> &str {
        if windows {
            return self.command_windows.as_deref().unwrap_or(&self.command);
        }
        return &self.command;
    }

    #[allow(clippy::needless_return)]
    pub fn outputs_for_host(&self, windows: bool) -> &[String] {
        if windows && !self.outputs_windows.is_empty() {
            return &self.outputs_windows;
        }
        return &self.outputs;
    }
}

/// Monorepo workspace membership. `members` are glob patterns (relative to
/// the workspace root) selecting directories that each contain a `.zpkg.toml`,
/// e.g. `["packages/*", "apps/*"]`. Dependencies that resolve to a member are
/// linked straight to the member's source directory instead of going through
/// the registry.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct WorkspaceSection {
    pub members: Vec<String>,
}

/// Consumer-side dependency patches, keyed by `org/name`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(default)]
pub struct OverridesSection {
    /// Replace or provide a dependency's `[build]` step.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub build: BTreeMap<String, BuildSection>,
    /// Resolve a dependency from a developer-controlled local checkout instead
    /// of the registry. Values may be absolute or project-relative and may
    /// contain $VAR / ${VAR} references. They are data, never shell code:
    /// command substitution and backticks are rejected during validation.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub path: BTreeMap<String, String>,
}

impl OverridesSection {
    pub fn is_empty(&self) -> bool {
        self.build.is_empty() && self.path.is_empty()
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ManifestError {
    #[error(
        "invalid org `{0}`: write `foo` for the GitHub account foo; with a project, also `org.foo` for the domain foo.org or `@com.gitlab.foo` for an account at another code host"
    )]
    InvalidOrg(String),
    #[error(
        "invalid project `{0}`: must be 1 to 64 lowercase letters, digits, `-` or `_`, starting with a letter or digit"
    )]
    InvalidProject(String),
    #[error(transparent)]
    InvalidPackageName(#[from] crate::package_name::PackageNameError),
    #[error("invalid package name `{0}`: must match [a-z0-9][a-z0-9-]*[a-z0-9]")]
    InvalidName(String),
    #[error("invalid version `{0}`: {1}")]
    InvalidVersion(String, String),
    #[error(
        "invalid dependency key `{0}`: expected `@org.project.name`, `org/name`, or another registry's exact name, as in `npm/@types/node`{hint}",
        hint = accepted_key_hint(.0)
    )]
    InvalidDependencyKey(String),
    #[error("invalid requirement `{1}` for dependency `{0}`: {2}")]
    InvalidDependencyReq(String, String, String),
    #[error(
        "`{0}` is declared in both [dependencies] and [tool-dependencies]: a package is either linked into this project or run from the central tool store, not both"
    )]
    ConflictingToolDependency(String),
    #[error("invalid repository url `{0}`: {1}")]
    InvalidRepositoryUrl(String, String),
    #[error("invalid [package.artifacts]: {0}")]
    InvalidArtifacts(String),
    #[error("invalid bin entry `{0}`: {1}")]
    InvalidBin(String, String),
    #[error("invalid [interop.flags-2-env] section: {0}")]
    InvalidFlags2EnvInterop(String),
    #[error("invalid [interop.source-composition] section: {0}")]
    InvalidSourceComposition(String),
    #[error("invalid build section: {0}")]
    InvalidBuild(String),
    #[error("invalid publish section: {0}")]
    InvalidPublish(String),
    #[error("invalid native dependency declaration for `{0}`: {1}")]
    InvalidNativeDependency(String, String),
    #[error("invalid install hook declaration for `{0}`: {1}")]
    InvalidInstallHook(String, String),
    #[error("invalid project lifecycle declaration for `{0}`: {1}")]
    InvalidProjectLifecycle(String, String),
    #[error("invalid workspace member pattern `{0}`")]
    InvalidWorkspaceMember(String),
    #[error("invalid install dir `{0}`: {1}")]
    InvalidInstallDir(String, String),
    #[error("invalid local path override for `{0}`: {1}")]
    InvalidPathOverride(String, String),
    #[error("invalid target `{0}`: {1}")]
    InvalidTarget(String, String),
    #[error("invalid native release route for target `{0}`: {1}")]
    InvalidNativeRoute(String, String),
    #[error("invalid Nix export route for target `{0}`: {1}")]
    InvalidNixRoute(String, String),
    #[error("manifest toml error: {0}")]
    Toml(String),
}

/// Ecosystem adapter names accepted by `[install].adapter` and
/// `[targets.*].adapter`. Kept here rather than in the CLI so a manifest is
/// validated the same way by the CLI, the registry, and the web UI.
///
/// Each name is a toolchain zed can wire dependencies into. `none` opts out,
/// installing to `zed_modules/` only. This is deliberately smaller than
/// [`crate::language::Ecosystem`]: an ecosystem says what a package *is*, an
/// adapter says what zed can *wire*, and the second list grows more slowly.
pub const ADAPTERS: &[&str] = &["node", "java", "go", "python", "rust", "dart", "none"];

/// True for the lowercase slugs zed-pkg accepts as org and package names.
pub fn is_slug(s: &str) -> bool {
    !s.is_empty()
        && !s.starts_with('-')
        && !s.ends_with('-')
        && s.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// True for a well-formed polyglot target name (`node`, `python`, `go`, …).
/// Same shape as a slug: these appear in manifests, CLI flags, and messages.
pub fn is_target_name(s: &str) -> bool {
    is_slug(s)
}

/// Names the accepted spelling when the key is only spelled another way.
fn accepted_key_hint(key: &str) -> String {
    match key.split_once('/') {
        Some((registry, name)) => {
            let spelled = other_registry_spelling(registry, name);
            if spelled != name && is_other_registry_name(registry, &spelled) {
                format!("; write `{registry}/{spelled}`")
            } else {
                String::new()
            }
        }
        None => String::new(),
    }
}

/// True for a well-formed dependency key: a [`PackageName`], the older
/// two-level `org/name`, or a package of another registry under its exact
/// name, such as `npm/@types/node`.
pub fn is_dependency_key(key: &str) -> bool {
    if !key.contains('/') {
        return PackageName::parse(key).is_ok();
    }
    let mut parts = key.splitn(2, '/');
    match (parts.next(), parts.next()) {
        (Some(org), Some(name)) if OTHER_REGISTRIES.contains(&org) => {
            is_other_registry_name(org, name)
        }
        (Some(org), Some(name)) => is_slug(org) && is_slug(name),
        _ => false,
    }
}

/// True for a 64-character lowercase-hex sha256 digest. Registry responses
/// and lockfiles feed digests into filesystem paths, so anything else is
/// rejected before it can reach the disk layer.
pub fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64
        && s.chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

/// True when `path` is a relative path with no `..` components — the only
/// shape allowed for manifest-declared paths (bin targets, build outputs).
/// Keeps hoisted bins and build outputs contained inside the package.
pub fn is_safe_relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.starts_with('\\')
        && !path.contains('\0')
        // windows drive/UNC prefixes
        && !(path.len() >= 2 && path.as_bytes()[1] == b':')
        && !path
            .split(['/', '\\'])
            .any(|seg| seg == ".." || seg.is_empty())
}

fn is_allowed_repo_url(url: &str) -> bool {
    // The repo URL renders as a link in registry UIs and is passed to VCS
    // tooling. Never permit option-shaped URLs or embedded HTTP credentials
    // that could be committed and later echoed in logs.
    if url.starts_with('-') {
        return false;
    }
    for scheme in ["https://", "http://"] {
        if let Some(rest) = url.strip_prefix(scheme) {
            let authority = rest.split('/').next().unwrap_or_default();
            return !authority.is_empty() && !authority.contains('@');
        }
    }
    if let Some(rest) = url.strip_prefix("git://") {
        let authority = rest.split('/').next().unwrap_or_default();
        return !authority.is_empty() && !authority.contains('@');
    }
    for scheme in ["ssh://", "git+ssh://"] {
        if let Some(rest) = url.strip_prefix(scheme) {
            let authority = rest.split('/').next().unwrap_or_default();
            if authority.is_empty() {
                return false;
            }
            if let Some((userinfo, host)) = authority.rsplit_once('@') {
                return !userinfo.is_empty() && !userinfo.contains(':') && !host.is_empty();
            }
            return true;
        }
    }
    // scp-like Git syntax: git@github.com:org/repo.git. Keep the username and
    // host/path nonempty and option-safe; credentials do not belong here.
    if !url.contains("://")
        && let Some((user, host_path)) = url.split_once('@')
        && let Some((host, path)) = host_path.split_once(':')
    {
        return !user.is_empty()
            && !user.contains(':')
            && !host.is_empty()
            && !path.is_empty()
            && !path.starts_with('-');
    }
    false
}

fn validate_native_release_section(
    native: &NativeReleaseSection,
    route_name: &str,
    route_dir: &str,
    inbound: Ecosystem,
) -> Result<(), ManifestError> {
    native
        .registry
        .validate_package(&native.package)
        .map_err(|reason| ManifestError::InvalidNativeRoute(route_name.to_string(), reason))?;

    // The outbound mirror and the inbound install gate describe the same
    // ecosystem. If they disagree, one of them is wrong and the package would
    // either be mirrored to the wrong registry or refused for the wrong
    // consumers — both silent until someone hits it, so fail here instead.
    let outbound = native.registry.ecosystem();
    if !inbound.is_default() && inbound != outbound {
        return Err(ManifestError::InvalidNativeRoute(
            route_name.to_string(),
            format!(
                "routes to {} (ecosystem `{outbound}`) but installs as `{inbound}`; \
                 set the package or target ecosystem if the mirror is right",
                native.registry.as_str()
            ),
        ));
    }

    if let Some(tag_format) = &native.tag_format {
        if !tag_format.contains("{version}") {
            return Err(ManifestError::InvalidNativeRoute(
                route_name.to_string(),
                "native `tag_format` must contain `{version}`".to_string(),
            ));
        }
        if tag_format.trim() != tag_format
            || tag_format.is_empty()
            || tag_format.chars().any(char::is_whitespace)
        {
            return Err(ManifestError::InvalidNativeRoute(
                route_name.to_string(),
                "native `tag_format` must be a non-empty VCS ref without whitespace".to_string(),
            ));
        }
    }
    // A channel the host cannot express must fail here, not halfway through a
    // release. `crates-io` + `snapshot` and `luarocks` + `rc` both parsed
    // cleanly and then died at publish time, after artifacts were built.
    // The base version is irrelevant to channel support, so a placeholder is
    // enough to ask the question.
    if let Err(error) = native
        .registry
        .host()
        .channel_route("1.0.0", native.channel, 1)
    {
        return Err(ManifestError::InvalidNativeRoute(
            route_name.to_string(),
            error.to_string(),
        ));
    }
    // A host that only re-serves another registry publishes nothing of its
    // own, so a release route to it can never mean anything. Deliberately
    // narrower than "has no upload endpoint": ConanCenter takes recipes by
    // pull request and the Swift Package Index reads git tags — both are real
    // destinations reached without an HTTP upload.
    if native.registry.host().is_mirror_of_another_registry() {
        return Err(ManifestError::InvalidNativeRoute(
            route_name.to_string(),
            format!(
                "`{}` accepts no uploads; it mirrors another registry's contents",
                native.registry.as_str()
            ),
        ));
    }
    if native.registry == NativeRegistry::GoModules && route_dir != "." {
        let required_prefix = format!("{}/", route_dir.trim_end_matches('/'));
        let Some(tag_format) = &native.tag_format else {
            return Err(ManifestError::InvalidNativeRoute(
                route_name.to_string(),
                format!(
                    "Go module in `{route_dir}` requires `tag_format = \"{required_prefix}v{{version}}\"`"
                ),
            ));
        };
        if !tag_format.starts_with(&required_prefix) {
            return Err(ManifestError::InvalidNativeRoute(
                route_name.to_string(),
                format!(
                    "Go module in `{route_dir}` requires a native tag prefixed by `{required_prefix}`"
                ),
            ));
        }
    }

    let mut forge_registries = std::collections::BTreeSet::new();
    for forge in &native.forge {
        if !forge_registries.insert(*forge) {
            return Err(ManifestError::InvalidNativeRoute(
                route_name.to_string(),
                format!("forge registry `{forge}` is listed more than once"),
            ));
        }
        if !forge.supports(native.registry) {
            return Err(ManifestError::InvalidNativeRoute(
                route_name.to_string(),
                format!(
                    "forge registry `{forge}` does not support {} packages",
                    native.registry.as_str()
                ),
            ));
        }
    }
    Ok(())
}

impl Manifest {
    /// Parse and validate a `.zpkg.toml` document.
    pub fn parse(input: &str) -> Result<Self, ManifestError> {
        let manifest: Manifest =
            toml::from_str(input).map_err(|e| ManifestError::Toml(e.to_string()))?;
        manifest.validate()?;
        Ok(manifest)
    }

    pub fn to_toml_string(&self) -> Result<String, ManifestError> {
        toml::to_string_pretty(self).map_err(|e| ManifestError::Toml(e.to_string()))
    }

    /// Mirrors this package publishes and consumers should try when the
    /// registry is down: explicit `[[mirrors]]` plus guessed GitHub/R2
    /// locations from `[package.repository]` and `[package.artifacts]`.
    pub fn resolved_mirrors(
        &self,
    ) -> Result<Vec<crate::mirror::MirrorDescriptorV1>, ManifestError> {
        let mut mirrors = self.mirrors.clone();
        let repo = self.package.repository.url.as_str();
        if self.package.artifacts.github_release_enabled(Some(repo))
            && crate::mirror::parse_repo_ref(repo).is_ok()
            && !mirrors.iter().any(|mirror| {
                matches!(
                    mirror.kind,
                    crate::mirror::MirrorKindV1::GithubRelease
                        | crate::mirror::MirrorKindV1::GithubRaw
                )
            })
        {
            mirrors.push(crate::mirror::MirrorDescriptorV1::github_release_of(repo));
        }
        if let Some(base) = self.package.artifacts.r2_public_base.as_deref() {
            let trimmed = base.trim_end_matches('/');
            if !trimmed.is_empty()
                && !mirrors
                    .iter()
                    .any(|mirror| mirror.url.as_deref() == Some(trimmed))
            {
                mirrors.push(crate::mirror::MirrorDescriptorV1::object_store(trimmed));
            }
        }
        if mirrors.len() > crate::mirror::MAX_MIRRORS {
            return Err(ManifestError::InvalidArtifacts(format!(
                "more than {} mirrors",
                crate::mirror::MAX_MIRRORS
            )));
        }
        for mirror in &mirrors {
            mirror
                .validate()
                .map_err(|error| ManifestError::InvalidArtifacts(error.to_string()))?;
        }
        Ok(mirrors)
    }

    pub fn validate(&self) -> Result<(), ManifestError> {
        let valid_level = if self.package.project.is_some() {
            is_package_name_part
        } else {
            is_slug
        };
        let valid_org = if self.package.project.is_some() {
            is_package_owner
        } else {
            is_slug
        };
        if !valid_org(&self.package.org) {
            return Err(ManifestError::InvalidOrg(self.package.org.clone()));
        }
        if let Some(project) = &self.package.project
            && !valid_level(project)
        {
            return Err(ManifestError::InvalidProject(project.clone()));
        }
        if !valid_level(&self.package.name) {
            return Err(ManifestError::InvalidName(self.package.name.clone()));
        }
        // Each part is fine here, so this refuses only a name that is too long.
        if self.package.project.is_some()
            && let Err(error) = PackageName::parse(&self.full_name())
        {
            return Err(ManifestError::InvalidPackageName(error));
        }
        self.package
            .version_scheme
            .validate_version(&self.package.version)
            .map_err(|e| ManifestError::InvalidVersion(self.package.version.clone(), e))?;
        if !is_allowed_repo_url(&self.package.repository.url) {
            return Err(ManifestError::InvalidRepositoryUrl(
                self.package.repository.url.clone(),
                "expected an https/http/ssh/git URL or scp-like git syntax".to_string(),
            ));
        }
        if let Err(reason) = validate_artifacts_section(&self.package.artifacts) {
            return Err(ManifestError::InvalidArtifacts(reason));
        }
        for (key, req) in self
            .dependencies
            .iter()
            .chain(&self.build_dependencies)
            .chain(&self.tool_dependencies)
        {
            if !is_dependency_key(key) {
                return Err(ManifestError::InvalidDependencyKey(key.clone()));
            }
            // A requirement is either a semver range or an exact (opaque) tag.
            if req.trim().is_empty() {
                return Err(ManifestError::InvalidDependencyReq(
                    key.clone(),
                    req.clone(),
                    "requirement must not be empty".to_string(),
                ));
            }
            // Ranges that *look* like semver ranges but do not parse are
            // rejected rather than silently degrading to an opaque tag.
            let validated = match key.split_once('/') {
                Some((registry, _)) if OTHER_REGISTRIES.contains(&registry) => {
                    validate_other_registry_requirement(registry, req)
                }
                _ => Requirement::validate(req),
            };
            if let Err(reason) = validated {
                return Err(ManifestError::InvalidDependencyReq(
                    key.clone(),
                    req.clone(),
                    reason,
                ));
            }
        }
        // A package is either linked into the project or run from the central
        // tool store — never both in one manifest. Allowing both would leave
        // `zed run <name>` with two defensible answers.
        for key in self.tool_dependencies.keys() {
            if self.dependencies.contains_key(key) {
                return Err(ManifestError::ConflictingToolDependency(key.clone()));
            }
        }
        let mut target_dirs = BTreeMap::<&str, &str>::new();
        let mut published_names = BTreeMap::<String, &str>::new();
        let mut native_routes = BTreeMap::<(NativeRegistry, String), &str>::new();
        let mut nix_attributes = BTreeMap::<String, &str>::new();
        if let Some(native) = &self.publish.native {
            if !self.targets.is_empty() {
                return Err(ManifestError::InvalidNativeRoute(
                    "repository".to_string(),
                    "root `[publish.native]` is only valid for a single-language package; \
                     polyglot packages declare `[targets.<language>.native]`"
                        .to_string(),
                ));
            }
            validate_native_release_section(native, "repository", ".", self.package.ecosystem())?;
            native_routes.insert(
                (
                    native.registry,
                    native.registry.canonical_package(&native.package),
                ),
                "repository",
            );
        }
        if let Some(nix) = &self.publish.nix {
            if !self.targets.is_empty() {
                return Err(ManifestError::InvalidNixRoute(
                    "repository".to_string(),
                    "root `[publish.nix]` is only valid for a single-language package;                      polyglot packages declare `[targets.<language>.nix]`"
                        .to_string(),
                ));
            }
            nix.validate(&self.package.name).map_err(|error| {
                ManifestError::InvalidNixRoute("repository".to_string(), error.to_string())
            })?;
            nix_attributes.insert(nix.resolved_attribute(&self.package.name), "repository");
        }
        validate_native_dependencies(&self.native_dependencies, "package")?;
        validate_install_hooks(&self.hooks, "package")?;
        self.lifecycle.validate()?;
        for (name, target) in &self.targets {
            if !is_target_name(name) {
                return Err(ManifestError::InvalidTarget(
                    name.clone(),
                    "target names use [a-z0-9][a-z0-9-]* (e.g. `node`, `python`, `go`)".to_string(),
                ));
            }
            if !is_safe_relative_path(&target.dir) {
                return Err(ManifestError::InvalidTarget(
                    name.clone(),
                    format!("dir `{}` must be a relative path without `..`", target.dir),
                ));
            }
            if let Some(previous) = target_dirs.insert(target.dir.as_str(), name.as_str()) {
                return Err(ManifestError::InvalidTarget(
                    name.clone(),
                    format!(
                        "dir `{}` is already owned by target `{previous}`; every target must have an isolated source root",
                        target.dir
                    ),
                ));
            }
            let published_name = if target.dir == "." {
                if let Some(explicit) = target.name.as_deref()
                    && explicit != self.package.name
                {
                    return Err(ManifestError::InvalidTarget(
                        name.clone(),
                        format!(
                            "whole-repository target publishes as canonical package `{}`; omit `name` or set it to that value, not `{explicit}`",
                            self.package.name
                        ),
                    ));
                }
                self.package.name.clone()
            } else {
                target
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("{}-{name}", self.package.name))
            };
            if !valid_level(&published_name) {
                return Err(ManifestError::InvalidTarget(
                    name.clone(),
                    format!(
                        "published name `{published_name}` must match [a-z0-9][a-z0-9-]*[a-z0-9]"
                    ),
                ));
            }
            if target.dir != "." && published_name == self.package.name {
                return Err(ManifestError::InvalidTarget(
                    name.clone(),
                    format!(
                        "published name `{published_name}` collides with the polyglot source package"
                    ),
                ));
            }
            if let Some(previous) = published_names.insert(published_name.clone(), name.as_str()) {
                return Err(ManifestError::InvalidTarget(
                    name.clone(),
                    format!(
                        "published name `{published_name}` is already used by target `{previous}`"
                    ),
                ));
            }
            if let Some(nix) = &target.nix {
                nix.validate(&published_name).map_err(|error| {
                    ManifestError::InvalidNixRoute(name.clone(), error.to_string())
                })?;
                let attribute = nix.resolved_attribute(&published_name);
                if let Some(previous) = nix_attributes.insert(attribute.clone(), name.as_str()) {
                    return Err(ManifestError::InvalidNixRoute(
                        name.clone(),
                        format!(
                            "Nix attribute `{attribute}` is already used by target `{previous}`"
                        ),
                    ));
                }
            }
            if let Some(adapter) = target.adapter.as_deref()
                && !ADAPTERS.contains(&adapter)
            {
                return Err(ManifestError::InvalidTarget(
                    name.clone(),
                    format!(
                        "adapter `{adapter}` is unsupported; expected one of {}",
                        ADAPTERS.join(", ")
                    ),
                ));
            }
            validate_native_dependencies(&target.native_dependencies, &format!("target `{name}`"))?;
            validate_install_hooks(&target.hooks, &format!("target `{name}`"))?;
            if let Some(native) = &target.native {
                if target.dir == "." {
                    return Err(ManifestError::InvalidNativeRoute(
                        name.clone(),
                        "the whole-repository target cannot publish to a native registry"
                            .to_string(),
                    ));
                }
                validate_native_release_section(
                    native,
                    name,
                    &target.dir,
                    target.ecosystem_for(name),
                )?;
                let canonical_package = native.registry.canonical_package(&native.package);
                let route = (native.registry, canonical_package);
                if let Some(previous) = native_routes.insert(route, name.as_str()) {
                    return Err(ManifestError::InvalidNativeRoute(
                        name.clone(),
                        format!(
                            "{} package `{}` is already routed by target `{previous}`",
                            native.registry.as_str(),
                            native.package
                        ),
                    ));
                }
            }
        }
        // A blank request means "no target", the same way a blank
        // `[install].dir` falls back to the default rather than erroring.
        if let Some(requested) = self.requested_target()
            && !is_target_name(requested)
        {
            return Err(ManifestError::InvalidTarget(
                requested.to_string(),
                "target names use [a-z0-9][a-z0-9-]*".to_string(),
            ));
        }
        for (bin_name, target) in &self.bin {
            if bin_name.is_empty()
                || bin_name.starts_with('.')
                || bin_name
                    .chars()
                    .any(|c| !(c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.'))
            {
                return Err(ManifestError::InvalidBin(
                    bin_name.clone(),
                    "names use [A-Za-z0-9._-] and cannot start with `.`".to_string(),
                ));
            }
            if !is_safe_relative_path(target) {
                return Err(ManifestError::InvalidBin(
                    bin_name.clone(),
                    format!("target `{target}` must be a relative path without `..`"),
                ));
            }
        }
        validate_source_composition(self)?;
        if !self.interop.flags_2_env.is_empty() {
            let interop = &self.interop.flags_2_env;
            let config = interop
                .config
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| {
                    ManifestError::InvalidFlags2EnvInterop(
                        "config must name the package-owned flags contract".to_string(),
                    )
                })?;
            if !is_safe_relative_path(config) {
                return Err(ManifestError::InvalidFlags2EnvInterop(format!(
                    "config `{config}` must be a relative path without `..`"
                )));
            }
            if interop.bins.is_empty() {
                return Err(ManifestError::InvalidFlags2EnvInterop(
                    "bins must explicitly name at least one [bin] entry".to_string(),
                ));
            }
            let mut bound = BTreeSet::new();
            for bin in &interop.bins {
                if !bound.insert(bin.as_str()) {
                    return Err(ManifestError::InvalidFlags2EnvInterop(format!(
                        "bin `{bin}` is listed more than once"
                    )));
                }
                if !self.bin.contains_key(bin) {
                    return Err(ManifestError::InvalidFlags2EnvInterop(format!(
                        "bin `{bin}` is not declared in [bin]"
                    )));
                }
            }
            let build = self.build.as_ref().ok_or_else(|| {
                ManifestError::InvalidFlags2EnvInterop(
                    "build section is required to retain the flags contract".to_string(),
                )
            })?;
            if build.outputs.is_empty() || !build.outputs.iter().any(|output| output == config) {
                return Err(ManifestError::InvalidFlags2EnvInterop(format!(
                    "build.outputs must be nonempty and retain flags contract `{config}`"
                )));
            }
        }
        if let Some(command) = self.publish.smoke_test_windows.as_deref() {
            if command.trim().is_empty() {
                return Err(ManifestError::InvalidPublish(
                    "smoke_test_windows must not be empty".to_string(),
                ));
            }
            if command.contains('\0') || command.len() > 32 * 1024 {
                return Err(ManifestError::InvalidPublish(
                    "smoke_test_windows must be at most 32768 bytes and contain no NUL".to_string(),
                ));
            }
        }
        let overriding = self.overrides.build.values();
        for build in self.build.iter().chain(overriding) {
            if build.command.trim().is_empty() {
                return Err(ManifestError::InvalidBuild(
                    "command must not be empty".to_string(),
                ));
            }
            if let Some(command) = build.command_windows.as_deref() {
                if command.trim().is_empty() {
                    return Err(ManifestError::InvalidBuild(
                        "command_windows must not be empty".to_string(),
                    ));
                }
                if command.contains('\0') || command.len() > 32 * 1024 {
                    return Err(ManifestError::InvalidBuild(
                        "command_windows must be at most 32768 bytes and contain no NUL"
                            .to_string(),
                    ));
                }
            }
            for output in build.outputs.iter().chain(&build.outputs_windows) {
                if !is_safe_relative_path(output) {
                    return Err(ManifestError::InvalidBuild(format!(
                        "output `{output}` must be a relative path without `..`"
                    )));
                }
            }
        }
        for key in self
            .overrides
            .build
            .keys()
            .chain(self.overrides.path.keys())
        {
            if !is_dependency_key(key) {
                return Err(ManifestError::InvalidDependencyKey(key.clone()));
            }
        }
        for (key, value) in &self.overrides.path {
            if value.trim().is_empty() {
                return Err(ManifestError::InvalidPathOverride(
                    key.clone(),
                    "path must not be empty".to_string(),
                ));
            }
            if value.chars().any(char::is_control) {
                return Err(ManifestError::InvalidPathOverride(
                    key.clone(),
                    "path must not contain control characters".to_string(),
                ));
            }
            if value.contains("$(") || value.contains('`') {
                return Err(ManifestError::InvalidPathOverride(
                    key.clone(),
                    "only $VAR and ${VAR} interpolation are allowed; command substitution and backticks are forbidden".to_string(),
                ));
            }
        }
        if let Some(ws) = &self.workspace {
            for pat in &ws.members {
                if pat.trim().is_empty() {
                    return Err(ManifestError::InvalidWorkspaceMember(pat.clone()));
                }
            }
        }
        if let Some(dir) = &self.install.dir
            && !is_safe_relative_path(dir)
        {
            return Err(ManifestError::InvalidInstallDir(
                dir.clone(),
                "must be a relative path without `..` or a leading `/`".to_string(),
            ));
        }
        Ok(())
    }

    /// Project-relative directory dependencies install into. Honors
    /// `[install].dir` (e.g. `.vendor/.zed`), else the default `zed_modules`.
    pub fn modules_dir(&self) -> &str {
        self.install
            .dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(crate::paths::MODULES_DIR)
    }

    /// The consumer's requested polyglot target, if it named one explicitly.
    pub fn requested_target(&self) -> Option<&str> {
        self.install
            .target
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    /// True when this package ships per-ecosystem subtrees.
    pub fn is_polyglot(&self) -> bool {
        !self.targets.is_empty()
    }

    /// Effective role for a selected polyglot target. Exact target names and
    /// supported language synonyms resolve through the same path used by
    /// installation; the target override wins over `[package].kind`.
    pub fn effective_target_kind(&self, target: &str) -> Option<CodebaseKind> {
        let key = self.resolve_target_key(target)?;
        self.targets
            .get(key)
            .and_then(|section| section.effective_kind(self.package.kind))
    }

    /// The package name a target publishes under. A whole-repository target
    /// (`dir = "."`) is the canonical root package and therefore uses
    /// `package.name`; non-root targets use their explicit `name` or the
    /// `<name>-<target>` convention (`fiducia-clients` + `java` →
    /// `fiducia-clients-java`).
    pub fn target_package_name(&self, target: &str) -> Option<String> {
        self.targets.get(target).map(|section| {
            if section.dir == "." {
                self.package.name.clone()
            } else {
                section
                    .name
                    .clone()
                    .unwrap_or_else(|| format!("{}-{}", self.package.name, target))
            }
        })
    }

    /// Nix export routes sorted by target name. These contain author intent only;
    /// realization hashes and store paths live in versioned lock provenance.
    pub fn nix_export_routes(&self) -> Vec<NixExportRoute> {
        let mut routes = Vec::new();
        if let Some(intent) = &self.publish.nix {
            routes.push(NixExportRoute {
                target: "repository".to_string(),
                dir: ".".to_string(),
                package: self.package.name.clone(),
                intent: intent.clone(),
            });
        }
        for (target, section) in &self.targets {
            if let Some(intent) = &section.nix {
                routes.push(NixExportRoute {
                    target: target.clone(),
                    dir: section.dir.clone(),
                    package: self
                        .target_package_name(target)
                        .expect("target iterated from manifest exists"),
                    intent: intent.clone(),
                });
            }
        }
        routes
    }

    /// Native release routes sorted by target name, suitable for deterministic
    /// credential-free planning before any registry adapter executes.
    pub fn native_release_routes(&self) -> Vec<NativeReleaseRoute> {
        self.publish
            .native
            .iter()
            .map(|native| NativeReleaseRoute {
                target: "repository".to_string(),
                dir: ".".to_string(),
                registry: native.registry,
                package: native.package.clone(),
                vcs_tag: native
                    .tag_format
                    .as_deref()
                    .unwrap_or(&self.publish.tag_format)
                    .replace("{version}", &self.package.version),
                channel: native.channel,
            })
            .chain(self.targets.iter().filter_map(|(target, section)| {
                section.native.as_ref().map(|native| NativeReleaseRoute {
                    target: target.clone(),
                    dir: section.dir.clone(),
                    registry: native.registry,
                    package: native.package.clone(),
                    vcs_tag: native
                        .tag_format
                        .as_deref()
                        .unwrap_or(&self.publish.tag_format)
                        .replace("{version}", &self.package.version),
                    channel: native.channel,
                })
            }))
            .collect()
    }

    /// Forge package-registry mirrors, flattened and sorted by target then
    /// registry for deterministic release plans and CI matrices.
    pub fn forge_release_routes(&self) -> Vec<ForgeReleaseRoute> {
        self.publish
            .native
            .iter()
            .flat_map(|native| {
                native
                    .forge
                    .iter()
                    .copied()
                    .map(move |registry| ForgeReleaseRoute {
                        target: "repository".to_string(),
                        dir: ".".to_string(),
                        registry,
                        format: native.registry,
                        package: native.package.clone(),
                        vcs_tag: native
                            .tag_format
                            .as_deref()
                            .unwrap_or(&self.publish.tag_format)
                            .replace("{version}", &self.package.version),
                    })
            })
            .chain(self.targets.iter().flat_map(|(target, section)| {
                section.native.iter().flat_map(move |native| {
                    native
                        .forge
                        .iter()
                        .copied()
                        .map(move |registry| ForgeReleaseRoute {
                            target: target.clone(),
                            dir: section.dir.clone(),
                            registry,
                            format: native.registry,
                            package: native.package.clone(),
                            vcs_tag: native
                                .tag_format
                                .as_deref()
                                .unwrap_or(&self.publish.tag_format)
                                .replace("{version}", &self.package.version),
                        })
                })
            }))
            .collect()
    }

    /// Every `(target, published name)` pair this manifest fans out to, sorted
    /// by target for deterministic publish order and output.
    pub fn target_package_names(&self) -> Vec<(String, String)> {
        let mut names: Vec<(String, String)> = self
            .targets
            .keys()
            .filter_map(|target| {
                self.target_package_name(target)
                    .map(|name| (target.clone(), name))
            })
            .collect();
        names.sort();
        names
    }

    /// Derive the per-target manifest that ships *inside* that target's
    /// artifact: same org/version/repo, the target's own package name, its
    /// adapter, and no `[targets]` (the slice is single-language by
    /// construction). Dependencies are carried over so a target's own zed
    /// deps still resolve.
    pub fn manifest_for_target(&self, target: &str) -> Option<Manifest> {
        let name = self.target_package_name(target)?;
        let section = self.targets.get(target)?;
        let mut derived = self.clone();
        derived.package.name = name;
        derived.package.kind = section.effective_kind(self.package.kind);
        derived.package.description = Some(match &self.package.description {
            Some(base) => format!("{base} ({target})"),
            None => format!("{} ({target} client)", self.package.name),
        });
        // Once re-rooted, a polyglot slice is a standalone package. Preserve
        // its outbound native/forge routing under the single-package shape so
        // the manifest inside the Zed artifact remains self-describing.
        derived.publish.native = section.native.clone();
        derived.publish.nix = section.nix.clone();
        derived.native_dependencies =
            merged_native_dependencies(&self.native_dependencies, &section.native_dependencies);
        derived.hooks = self.hooks.merged(&section.hooks);
        derived.targets = BTreeMap::new();
        derived.workspace = None;
        // The consumer-facing wiring for this ecosystem.
        derived.install.adapter = section.adapter.clone().or(self.install.adapter.clone());
        derived.install.target = None;
        // Stamp the slice's identity so the *published* package self-describes
        // as single-language. This is what lets a consumer's install refuse to
        // drop `-java` into a Node-only project: the artifact says `jvm`, and
        // the guard has something to compare against.
        if let Some(language) = Language::from_token(target) {
            derived.package.language = language;
            derived.package.ecosystem = section.ecosystem_for(target);
        }
        Some(derived)
    }

    /// The target key matching `requested`, honoring language synonyms.
    ///
    /// Target keys are chosen by the package author (`nodejs`, `node`, `ts`)
    /// while a consumer's request comes from a flag, their manifest, or
    /// inference — so the two spellings routinely differ for the same language.
    /// Exact match wins; otherwise `requested` and each key are normalized
    /// through [`Language::from_token`] and compared, which is what makes a
    /// project detected as `node` resolve a `[targets.nodejs]` package (and
    /// `go` reach `golang`).
    pub fn resolve_target_key(&self, requested: &str) -> Option<&str> {
        if let Some((key, _)) = self.targets.get_key_value(requested) {
            return Some(key.as_str());
        }
        let wanted = Language::from_token(requested).filter(|l| !l.is_default())?;
        let mut matches = self
            .targets
            .keys()
            .filter(|key| Language::from_token(key) == Some(wanted));
        let first = matches.next()?;
        if matches.next().is_none() {
            return Some(first.as_str());
        }
        // Several targets share this language — a repo shipping separate `ts`
        // and `js` clients has two `nodejs` targets. A synonym request like
        // `node` must land somewhere predictable rather than on whichever key
        // sorts first, so prefer the one named after the language itself.
        self.targets
            .keys()
            .find(|key| key.as_str() == wanted.as_str())
            .or_else(|| {
                self.targets
                    .keys()
                    .find(|key| Language::from_token(key) == Some(wanted))
            })
            .map(String::as_str)
    }

    /// Resolve which subdirectory of *this* (dependency) package a consumer
    /// asking for `requested` should get.
    ///
    /// * Not polyglot → `Ok(None)`: the whole tree, exactly as before.
    /// * Polyglot + a matching target → `Ok(Some(dir))`.
    /// * Polyglot + `requested` names a target this package does not publish
    ///   → `Err` listing what it does publish. An explicit request that cannot
    ///   be honored is a mistake worth surfacing, not something to paper over
    ///   by installing a tree the consumer's toolchain cannot read.
    /// * Polyglot + nothing requested → `Ok(None)` (whole tree), so a consumer
    ///   that has not opted in keeps working.
    pub fn target_subdir(&self, requested: Option<&str>) -> Result<Option<&str>, ManifestError> {
        if self.targets.is_empty() {
            return Ok(None);
        }
        let Some(requested) = requested else {
            return Ok(None);
        };
        // Synonym-aware: a project inferred as `node` must resolve a package
        // that spells its target `nodejs`, or every such consumer would hit the
        // error below despite the package shipping exactly what they need.
        match self
            .resolve_target_key(requested)
            .and_then(|key| self.targets.get(key))
        {
            Some(target) => Ok(Some(target.dir.as_str())),
            None => {
                let mut available: Vec<&str> = self.targets.keys().map(String::as_str).collect();
                available.sort_unstable();
                Err(ManifestError::InvalidTarget(
                    requested.to_string(),
                    format!(
                        "package `{}` publishes no such target; it provides: {}",
                        self.full_name(),
                        available.join(", ")
                    ),
                ))
            }
        }
    }

    /// Native prerequisites for the selected polyglot target. Package-level
    /// entries are inherited; target entries append in declaration order and
    /// are deterministically de-duplicated per manager.
    pub fn effective_native_dependencies(
        &self,
        requested: Option<&str>,
    ) -> Result<NativeDependencies, ManifestError> {
        let Some(requested) = requested else {
            return Ok(self.native_dependencies.clone());
        };
        if self.targets.is_empty() {
            return Ok(self.native_dependencies.clone());
        }
        let key = self.resolve_target_key(requested).ok_or_else(|| {
            let mut available: Vec<&str> = self.targets.keys().map(String::as_str).collect();
            available.sort_unstable();
            ManifestError::InvalidTarget(
                requested.to_string(),
                format!(
                    "package `{}` publishes no such target; it provides: {}",
                    self.full_name(),
                    available.join(", ")
                ),
            )
        })?;
        let target = self.targets.get(key).expect("resolved target exists");
        Ok(merged_native_dependencies(
            &self.native_dependencies,
            &target.native_dependencies,
        ))
    }

    /// Lifecycle hooks for the selected target. Package hooks run before
    /// target hooks in each phase.
    pub fn effective_install_hooks(
        &self,
        requested: Option<&str>,
    ) -> Result<InstallHooksSection, ManifestError> {
        let Some(requested) = requested else {
            return Ok(self.hooks.clone());
        };
        if self.targets.is_empty() {
            return Ok(self.hooks.clone());
        }
        let key = self.resolve_target_key(requested).ok_or_else(|| {
            let mut available: Vec<&str> = self.targets.keys().map(String::as_str).collect();
            available.sort_unstable();
            ManifestError::InvalidTarget(
                requested.to_string(),
                format!(
                    "package `{}` publishes no such target; it provides: {}",
                    self.full_name(),
                    available.join(", ")
                ),
            )
        })?;
        Ok(self
            .hooks
            .merged(&self.targets.get(key).expect("resolved target exists").hooks))
    }

    /// True when this manifest declares a non-empty monorepo workspace.
    pub fn is_workspace_root(&self) -> bool {
        self.workspace
            .as_ref()
            .is_some_and(|w| !w.members.is_empty())
    }

    /// The effective build step for a dependency `org/name`: this manifest's
    /// `[overrides.build]` entry if present, else the dependency's own
    /// `[build]`. Returns `None` when neither declares one.
    pub fn effective_build(
        &self,
        dep_key: &str,
        dep_build: Option<&BuildSection>,
    ) -> Option<BuildSection> {
        self.overrides.build.get(dep_key).or(dep_build).cloned()
    }

    /// Developer-local source override for one dependency, if configured.
    /// Expansion and canonicalization are intentionally owned by the CLI so
    /// this shared contract remains side-effect free.
    pub fn dependency_path_override(&self, dep_key: &str) -> Option<&str> {
        self.overrides.path.get(dep_key).map(String::as_str)
    }

    /// The canonical package identifier: `@org.project.name`, or `org/name`
    /// for a two-level package.
    pub fn full_name(&self) -> String {
        package_identity(
            &self.package.org,
            self.package.project.as_deref(),
            &self.package.name,
        )
    }

    /// Parsed semver version. Only call after `validate()` has passed.
    pub fn version(&self) -> Result<semver::Version, ManifestError> {
        semver::Version::parse(&self.package.version)
            .map_err(|e| ManifestError::InvalidVersion(self.package.version.clone(), e.to_string()))
    }

    /// The VCS tag that must exist for this version, e.g. `v1.2.0`.
    pub fn vcs_tag(&self) -> String {
        self.publish
            .tag_format
            .replace("{version}", &self.package.version)
    }
}
