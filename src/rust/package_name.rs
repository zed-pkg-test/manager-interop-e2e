//! Package names: an owner, a project and a package.
//!
//! The last two parts are always the project and the package. Everything in
//! front of them is the owner, and it has one of three kinds:
//!
//! - `org.foo.project.package`: whoever proved that they own the domain foo.org;
//! - `@foo.project.package`: the GitHub account foo;
//! - `@com.gitlab.foo.project.package`: the account foo at another code host.
//!
//! The `@` is part of the name. A name with the wrong marker is refused, so no
//! package has two spellings.
//!
//! No part of a Zed name contains a dot. A package manager that Zed wraps may
//! allow one; such a part is written in single quotes, as in
//! `@org.'project.1'.foo`, and is accepted only by [`PackageName::parse_foreign`].
//!
//! The rules match the Atto specification, `language/package-names-v1.md`, and
//! run its cases. The older two-level `org/name` identity is not a package name
//! here. Callers that still read it use [`crate::manifest::is_dependency_key`].

use std::borrow::Cow;
use std::fmt;
use std::str::FromStr;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

/// Longest level written without quotes, in bytes.
pub const PACKAGE_NAME_LEVEL_MAX: usize = 64;
/// Longest quoted level, in bytes, not counting the quotes.
pub const PACKAGE_NAME_QUOTED_LEVEL_MAX: usize = 128;

/// Longest native name, in bytes, with its `@`. It is npm's limit.
pub const PACKAGE_NAME_MAX: usize = 214;

/// Code hosts whose accounts can own packages, written like a domain.
pub const CODE_HOSTS: &[&str] = &["com.gitlab", "org.bitbucket", "com.github"];
/// Code hosts kept for later. No name may start with one of them.
pub const RESERVED_CODE_HOSTS: &[&str] = &["org.codeberg", "co.huggingface"];

macro_rules! level {
    () => {
        "[a-z0-9][a-z0-9_-]{0,63}"
    };
}
macro_rules! label {
    () => {
        "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    };
}
macro_rules! long_owner {
    () => {
        concat!(
            label!(),
            r"(?:\.",
            label!(),
            r")+|@(?:com\.gitlab|org\.bitbucket|com\.github)\.",
            level!()
        )
    };
}

/// Pattern of a native name. It has no lookaround, so every JSON Schema
/// validator in the fleet can run it. It is wider than [`PackageName::parse`],
/// which also refuses a code host without its `@`.
pub const PACKAGE_NAME_PATTERN: &str = concat!(
    "^(?:@",
    level!(),
    "|",
    long_owner!(),
    r")\.",
    level!(),
    r"\.",
    level!(),
    "$"
);

/// Pattern of the `org` field. A GitHub account has no `@` there, because older
/// packages wrote it that way. Wider than [`is_package_owner`], as above.
pub const PACKAGE_OWNER_PATTERN: &str = concat!("^(?:[a-z0-9][a-z0-9_-]*|", long_owner!(), ")$");

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PackageNameError {
    #[error("package name `{}` must start with `@`, as in `@account.project.package`; the owner of a domain writes at least four parts, as in `org.example.project.package`", .0.escape_debug())]
    MissingAt(String),
    #[error("package name `{}` must be `@account.project.package`, or `org.example.project.package` for the owner of example.org", .0.escape_debug())]
    WrongLevelCount(String),
    #[error("package name `{}` uses `/`; write it with dots, as in `@account.project.package`", .0.escape_debug())]
    Slash(String),
    #[error("`{}` in package name `{}` must be 1 to 64 lowercase letters, digits, `-` or `_`, starting with a letter or digit", .level.escape_debug(), .name.escape_debug())]
    InvalidLevel { name: String, level: String },
    #[error("`{}` in package name `{}` cannot be part of a domain: use 1 to 63 lowercase letters, digits or inner `-`, and put the domain's ending first, as in `org.example`", .label.escape_debug(), .name.escape_debug())]
    InvalidDomainLabel { name: String, label: String },
    #[error("Drop the @: `{}` belongs to a domain, so write `{}`",
 .name.escape_debug(), .name.trim_start_matches('@').escape_debug())]
    DropAt { name: String },
    #[error("Add @: `{0}` belongs to an account, so write `@{0}`", .name.escape_debug())]
    AddAt { name: String },
    #[error("package name `{}` starts with a code host; write `@com.gitlab.account.project.package`, with com.gitlab, org.bitbucket or com.github", .0.escape_debug())]
    CodeHost(String),
    #[error("package name `{}` is longer than {PACKAGE_NAME_MAX} characters", .0.escape_debug())]
    TooLong(String),
    #[error("package name `{}` has quotes that are not closed or not needed", .0.escape_debug())]
    InvalidQuotes(String),
    #[error("the owner in package name `{}` cannot be quoted; the owner of a domain is written without `@`, as in `org.example.project.package`", .0.escape_debug())]
    QuotedOwner(String),
    #[error("package name `{}` has a quoted level; Zed names have no dots inside a level", .0.escape_debug())]
    QuotedLevel(String),
}

/// Who may publish under an owner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum PackageOwnerKind {
    /// `org.foo`: the owner of the domain foo.org.
    Domain,
    /// `@foo`: the GitHub account foo.
    Github,
    /// `@com.gitlab.foo`: an account at another code host, or a GitHub account
    /// that is named like a domain ending.
    CodeHost,
}

/// A validated package name.
///
/// Parts are stored without quotes. A project or package contains a dot only
/// when the name came from [`PackageName::parse_foreign`].
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PackageName {
    org: String,
    project: String,
    package: String,
    kind: PackageOwnerKind,
}

impl PackageName {
    /// Parse a native Zed name. A quoted level is an error.
    pub fn parse(name: &str) -> Result<Self, PackageNameError> {
        let parsed = Self::parse_foreign(name)?;
        if parsed.is_native() {
            Ok(parsed)
        } else {
            Err(PackageNameError::QuotedLevel(name.to_string()))
        }
    }

    /// Parse a name from a source other than Zed, which may have quoted parts.
    pub fn parse_foreign(name: &str) -> Result<Self, PackageNameError> {
        if !name.contains('\'') {
            return Self::parse_unquoted(name);
        }
        let levels = split_levels(name)?;
        for (level, quoted) in &levels {
            check_level(name, level, *quoted)?;
        }
        match <[(&str, bool); 3]>::try_from(levels) {
            // It would have the npm name and the folders of a domain's package.
            Ok([(_, true), _, _]) => Err(PackageNameError::QuotedOwner(name.to_string())),
            Ok([(org, false), (project, _), (package, _)]) => Ok(Self {
                org: org.to_string(),
                project: project.to_string(),
                package: package.to_string(),
                kind: PackageOwnerKind::Github,
            }),
            Err(_) => Err(PackageNameError::WrongLevelCount(name.to_string())),
        }
    }

    fn parse_unquoted(name: &str) -> Result<Self, PackageNameError> {
        let (at, rest) = match name.strip_prefix('@') {
            Some(rest) => (true, rest),
            None => (false, name),
        };
        let parts: Vec<&str> = rest.split('.').collect();
        let (owner, project, package) = match parts.as_slice() {
            [_, _, _] if !at => return Err(PackageNameError::MissingAt(name.to_string())),
            [owner @ .., project, package] if !owner.is_empty() => (owner, *project, *package),
            _ => return Err(PackageNameError::WrongLevelCount(name.to_string())),
        };
        if rest.contains('/') {
            return Err(PackageNameError::Slash(name.to_string()));
        }
        if name.len() > PACKAGE_NAME_MAX {
            return Err(PackageNameError::TooLong(name.to_string()));
        }
        check_level(name, project, false)?;
        check_level(name, package, false)?;
        let kind = owner_kind(name, at, owner)?;
        let owner = owner.join(".");
        Ok(Self {
            org: match kind {
                PackageOwnerKind::CodeHost => format!("@{owner}"),
                PackageOwnerKind::Domain | PackageOwnerKind::Github => owner,
            },
            project: project.to_string(),
            package: package.to_string(),
            kind,
        })
    }

    /// Parse the npm spelling of a native name: `@org.foo/project.package` for a
    /// domain, `@foo/project.package` for a GitHub account. npm needs an `@` in
    /// front of every owner, so the owner itself tells the two apart.
    pub fn parse_npm(name: &str) -> Result<Self, PackageNameError> {
        let wrong = || PackageNameError::WrongLevelCount(name.to_string());
        let (owner, rest) = name
            .strip_prefix('@')
            .and_then(|scoped| scoped.split_once('/'))
            .filter(|(owner, _)| !owner.starts_with('@'))
            .ok_or_else(wrong)?;
        // Without this, a dot in the wrong place would move a part into the owner.
        if rest.split('.').count() != 2 {
            return Err(wrong());
        }
        let account = !owner.contains('.') || code_host(owner, CODE_HOSTS);
        Self::parse(&format!("{}{owner}.{rest}", if account { "@" } else { "" }))
    }

    /// Split an import source such as `@org.project.package/net/http` into the
    /// name and the export it asks for. The export is a key of the package's
    /// `exports`, never a folder.
    pub fn parse_import(source: &str) -> Result<(Self, Option<&str>), PackageNameError> {
        match source.split_once('/') {
            None => Ok((Self::parse_foreign(source)?, None)),
            Some((name, export)) => match Self::parse_foreign(name) {
                Ok(parsed) => Ok((parsed, Some(export))),
                // `@org/project/package` is a common slip, so say what is wrong.
                Err(PackageNameError::WrongLevelCount(_)) => {
                    Err(PackageNameError::Slash(source.to_string()))
                }
                Err(error) => Err(error),
            },
        }
    }

    /// The owner as the `org` field and web addresses hold it: `foo` for a
    /// GitHub account, `org.foo` for a domain, `@com.gitlab.foo` for an account
    /// at another code host. [`package_identity`] turns it back into a name.
    pub fn org(&self) -> &str {
        &self.org
    }

    pub fn owner_kind(&self) -> PackageOwnerKind {
        self.kind
    }

    pub fn project(&self) -> &str {
        &self.project
    }

    pub fn package(&self) -> &str {
        &self.package
    }

    /// True when no part was quoted, so the name can exist on Zed.
    pub fn is_native(&self) -> bool {
        !self.project.contains('.') && !self.package.contains('.')
    }

    /// The levels without quotes, for folder names and web addresses.
    pub fn levels(&self) -> [&str; 3] {
        [&self.org, &self.project, &self.package]
    }

    /// The usual npm name, `@org/project.package`.
    pub fn npm_name(&self) -> String {
        let owner = self.org.trim_start_matches('@');
        format!("@{owner}/{}.{}", self.project, self.package)
    }

    /// Key under which two names count as the same, because `-` and `_` both
    /// become `_` in an Atto identifier. A registry refuses a second name with
    /// the key of an existing one.
    pub fn collision_key(&self) -> String {
        self.to_string().replace('-', "_")
    }
}

/// True when `owner` is one of `hosts` or starts with one.
fn code_host(owner: &str, hosts: &[&str]) -> bool {
    hosts.iter().any(|host| {
        owner
            .strip_prefix(host)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
    })
}

fn owner_kind(name: &str, at: bool, owner: &[&str]) -> Result<PackageOwnerKind, PackageNameError> {
    if let ([account], true) = (owner, at) {
        check_level(name, account, false)?;
        return Ok(PackageOwnerKind::Github);
    }
    let joined = owner.join(".");
    if code_host(&joined, RESERVED_CODE_HOSTS) {
        return Err(PackageNameError::CodeHost(name.to_string()));
    }
    if code_host(&joined, CODE_HOSTS) {
        let [_, _, account] = owner else {
            return Err(PackageNameError::CodeHost(name.to_string()));
        };
        check_level(name, account, false)?;
        return if at {
            Ok(PackageOwnerKind::CodeHost)
        } else {
            Err(PackageNameError::AddAt {
                name: name.to_string(),
            })
        };
    }
    let all_digits = |label: &str| label.bytes().all(|byte| byte.is_ascii_digit());
    for (index, label) in owner.iter().enumerate() {
        if !is_domain_label(label) || (index == 0 && all_digits(label)) {
            return Err(PackageNameError::InvalidDomainLabel {
                name: name.to_string(),
                label: label.to_string(),
            });
        }
    }
    if at {
        return Err(PackageNameError::DropAt {
            name: name.to_string(),
        });
    }
    Ok(PackageOwnerKind::Domain)
}

fn is_domain_label(label: &str) -> bool {
    label.len() <= 63 && crate::manifest::is_slug(label)
}

/// True for an owner as the `org` field holds it: `foo`, `org.foo` or
/// `@com.gitlab.foo`. See [`PackageName::org`].
///
/// This is about the spelling alone. It accepts `org.foo.abc`, although nobody
/// can claim a subdomain: only a registry with the Public Suffix List knows
/// that `uk.co.foo` is a domain and `org.foo.abc` is not.
pub fn is_package_owner(org: &str) -> bool {
    // A project and a package follow, each with a dot and at least one letter.
    if org.len() > PACKAGE_NAME_MAX - 4 {
        return false;
    }
    if !org.contains('.') {
        return is_package_name_part(org);
    }
    let (at, rest) = match org.strip_prefix('@') {
        Some(rest) => (true, rest),
        None => (false, org),
    };
    owner_kind(org, at, &rest.split('.').collect::<Vec<_>>()).is_ok()
}

/// Split at the dots outside quotes. Each level comes without its quotes, and
/// with a flag that says whether it had them.
fn split_levels(name: &str) -> Result<Vec<(&str, bool)>, PackageNameError> {
    let mut rest = name
        .strip_prefix('@')
        .ok_or_else(|| PackageNameError::MissingAt(name.to_string()))?;
    let bad_quotes = || PackageNameError::InvalidQuotes(name.to_string());
    let mut levels = Vec::with_capacity(3);
    loop {
        let (level, quoted, tail) = match rest.strip_prefix('\'') {
            Some(inner) => {
                let (level, tail) = inner.split_once('\'').ok_or_else(bad_quotes)?;
                (level, true, tail)
            }
            None => {
                let end = rest.find('.').unwrap_or(rest.len());
                (&rest[..end], false, &rest[end..])
            }
        };
        levels.push((level, quoted));
        if tail.is_empty() {
            return Ok(levels);
        }
        rest = tail.strip_prefix('.').ok_or_else(bad_quotes)?;
    }
}

fn check_level(name: &str, level: &str, quoted: bool) -> Result<(), PackageNameError> {
    if level.contains('/') {
        return Err(PackageNameError::Slash(name.to_string()));
    }
    if level.contains('\'') || (quoted && !level.contains('.')) {
        return Err(PackageNameError::InvalidQuotes(name.to_string()));
    }
    let valid =
        level.len() <= PACKAGE_NAME_QUOTED_LEVEL_MAX && level.split('.').all(is_package_name_part);
    if valid {
        Ok(())
    } else {
        Err(PackageNameError::InvalidLevel {
            name: name.to_string(),
            level: level.to_string(),
        })
    }
}

/// True for one level without a dot, or one dot-separated part of a quoted level.
pub fn is_package_name_part(part: &str) -> bool {
    part.len() <= PACKAGE_NAME_LEVEL_MAX
        && part
            .bytes()
            .next()
            .is_some_and(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        && part.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'-' | b'_')
        })
}

/// The identity that Zed prints, compares and locks: `@foo.project.name`,
/// `org.foo.project.name` or `@com.gitlab.foo.project.name`, or `org/name` for
/// an older two-level package.
pub fn package_identity(org: &str, project: Option<&str>, name: &str) -> String {
    match project {
        // Only a GitHub account is held without the marker its name has.
        Some(project) if org.contains('.') => format!("{org}.{project}.{name}"),
        Some(project) => format!("@{org}.{project}.{name}"),
        None => format!("{org}/{name}"),
    }
}

/// The name after the org in web addresses, object keys and mirror files:
/// `project.name`, or `name` for an older two-level package. A two-level name
/// has no dot, so the two kinds never meet. A name from another registry that
/// does not fit in one part is encoded; see [`crate::other_registry`].
pub fn package_wire_name<'a>(project: Option<&str>, name: &'a str) -> Cow<'a, str> {
    match project {
        Some(project) => Cow::Owned(format!("{project}.{name}")),
        None => crate::other_registry::encode_other_registry_name(name)
            .map_or(Cow::Borrowed(name), Cow::Owned),
    }
}

/// The folder after the org's folder where the package is installed: its wire
/// name, except for an encoded name from another registry, which is spelled so
/// that letter case does not matter.
pub fn package_folder_name<'a>(project: Option<&str>, name: &'a str) -> Cow<'a, str> {
    match project {
        Some(_) => package_wire_name(project, name),
        None => crate::other_registry::other_registry_folder_name(name)
            .map_or(Cow::Borrowed(name), Cow::Owned),
    }
}

fn spell(level: &str) -> Cow<'_, str> {
    if level.contains('.') {
        Cow::Owned(format!("'{level}'"))
    } else {
        Cow::Borrowed(level)
    }
}

impl fmt::Display for PackageName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let [_, project, package] = self.levels().map(spell);
        match self.kind {
            PackageOwnerKind::Github => write!(f, "@{}.{project}.{package}", self.org),
            _ => write!(f, "{}.{project}.{package}", self.org),
        }
    }
}

impl FromStr for PackageName {
    type Err = PackageNameError;

    fn from_str(name: &str) -> Result<Self, Self::Err> {
        Self::parse(name)
    }
}

impl Serialize for PackageName {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

/// Only native names deserialize. A document that may hold a foreign name keeps
/// it as a string beside its source and calls [`PackageName::parse_foreign`].
impl<'de> Deserialize<'de> for PackageName {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let name = String::deserialize(deserializer)?;
        Self::parse(&name).map_err(de::Error::custom)
    }
}

impl JsonSchema for PackageName {
    fn schema_name() -> Cow<'static, str> {
        "PackageName".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({
            "type": "string",
            "description": "Package name: `@account.project.package`, or `org.example.project.package` for the owner of example.org.",
            "maxLength": PACKAGE_NAME_MAX,
            "pattern": PACKAGE_NAME_PATTERN,
        })
    }
}
