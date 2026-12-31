//! Package names with three levels: organization, project and package.
//!
//! The canonical spelling is `@org.project.package`. No level of a Zed name
//! contains a dot. A package manager that Zed wraps may allow one; such a level
//! is written in single quotes, as in `@org.'project.1'.foo`, and is accepted
//! only by [`PackageName::parse_foreign`].
//!
//! The rules match the Atto specification, `language/package-dependencies-v1.md`.
//! The older two-level `org/name` identity is not a package name here. Callers
//! that still read it use [`crate::manifest::is_dependency_key`].

use std::borrow::Cow;
use std::fmt;
use std::str::FromStr;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};

/// Longest level written without quotes, in bytes.
pub const PACKAGE_NAME_LEVEL_MAX: usize = 64;
/// Longest quoted level, in bytes, not counting the quotes.
pub const PACKAGE_NAME_QUOTED_LEVEL_MAX: usize = 128;

/// Pattern of a native name. It has no lookaround, so every JSON Schema
/// validator in the fleet can run it.
pub const PACKAGE_NAME_PATTERN: &str =
    r"^@[a-z0-9][a-z0-9_-]{0,63}\.[a-z0-9][a-z0-9_-]{0,63}\.[a-z0-9][a-z0-9_-]{0,63}$";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PackageNameError {
    #[error("package name `{0}` must start with `@`, as in `@org.project.package`")]
    MissingAt(String),
    #[error("package name `{0}` must have exactly three levels: `@org.project.package`")]
    WrongLevelCount(String),
    #[error("package name `{0}` uses `/`; write `@org.project.package` with dots")]
    Slash(String),
    #[error(
        "`{level}` in package name `{name}` must be 1 to 64 lowercase letters, digits, `-` or `_`, starting with a letter or digit"
    )]
    InvalidLevel { name: String, level: String },
    #[error("package name `{0}` has quotes that are not closed or not needed")]
    InvalidQuotes(String),
    #[error("package name `{0}` has a quoted level; Zed names have no dots inside a level")]
    QuotedLevel(String),
}

/// A validated three-level package name.
///
/// Levels are stored without quotes. A level contains a dot only when the name
/// came from [`PackageName::parse_foreign`].
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct PackageName {
    org: String,
    project: String,
    package: String,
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

    /// Parse a name from a source other than Zed, which may have quoted levels.
    pub fn parse_foreign(name: &str) -> Result<Self, PackageNameError> {
        let levels = split_levels(name)?;
        for (level, quoted) in &levels {
            check_level(name, level, *quoted)?;
        }
        match <[(&str, bool); 3]>::try_from(levels) {
            Ok([(org, _), (project, _), (package, _)]) => Ok(Self {
                org: org.to_string(),
                project: project.to_string(),
                package: package.to_string(),
            }),
            Err(_) => Err(PackageNameError::WrongLevelCount(name.to_string())),
        }
    }

    /// Parse the npm spelling `@org/project.package` of a native name.
    pub fn parse_npm(name: &str) -> Result<Self, PackageNameError> {
        match name.split_once('/') {
            Some((org, rest)) if !org.contains('.') && !rest.contains('/') => {
                Self::parse(&format!("{org}.{rest}"))
            }
            _ => Err(PackageNameError::WrongLevelCount(name.to_string())),
        }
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

    pub fn org(&self) -> &str {
        &self.org
    }

    pub fn project(&self) -> &str {
        &self.project
    }

    pub fn package(&self) -> &str {
        &self.package
    }

    /// True when no level contains a dot, so the name can exist on Zed.
    pub fn is_native(&self) -> bool {
        self.levels().iter().all(|level| !level.contains('.'))
    }

    /// The levels without quotes, for folder names and web addresses.
    pub fn levels(&self) -> [&str; 3] {
        [&self.org, &self.project, &self.package]
    }

    /// The usual npm name, `@org/project.package`.
    pub fn npm_name(&self) -> String {
        format!("@{}/{}.{}", self.org, self.project, self.package)
    }

    /// Key under which two names count as the same, because `-` and `_` both
    /// become `_` in an Atto identifier. A registry refuses a second name with
    /// the key of an existing one.
    pub fn collision_key(&self) -> String {
        self.to_string().replace('-', "_")
    }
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

/// The identity that Zed prints, compares and locks: `@org.project.name`, or
/// `org/name` for an older two-level package.
pub fn package_identity(org: &str, project: Option<&str>, name: &str) -> String {
    match project {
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
        let [org, project, package] = self.levels().map(spell);
        write!(f, "@{org}.{project}.{package}")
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
            "description": "Package name with three levels: `@org.project.package`.",
            "pattern": PACKAGE_NAME_PATTERN,
        })
    }
}
