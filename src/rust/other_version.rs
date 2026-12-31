//! Versions of packages in other registries.
//!
//! Most registries number their versions in their own way: `7.1.5.1` on NuGet,
//! `33.0.0-jre` on Maven, `2.0rc1` on PyPI, `1.0-3` on CRAN. Here each version
//! is ordered by the rules of its registry, so that a range neither skips a
//! release nor picks a pre-release.
//!
//! The ranges are the ones Zed uses everywhere: `^1.2`, `~1.2`, `>=1.2 <2`,
//! `1.2.*` and `*`, and a version alone means `^`. `=` means exactly that text.
//! npm, crates.io, JSR and Terraform have semantic versions and use
//! [`Requirement`]. Go modules have no ranges, only exact versions.

use std::cmp::Ordering;

use crate::version::{Requirement, parse_version};

/// Whether a published version is one the requirement allows.
pub fn other_registry_requirement_matches(
    registry: &str,
    requirement: &str,
    published: &str,
) -> bool {
    match Rules::of(registry) {
        Rules::Semantic => Requirement::parse(requirement).matches(published),
        Rules::Exact => without_equals(requirement) == published,
        rules => Range::parse(rules, requirement).is_ok_and(|range| range.allows(rules, published)),
    }
}

/// The newest published version that the requirement allows.
pub fn newest_other_registry_version<'a>(
    registry: &str,
    requirement: &str,
    versions: &'a [String],
) -> Option<&'a str> {
    versions
        .iter()
        .map(String::as_str)
        .filter(|version| other_registry_requirement_matches(registry, requirement, version))
        .max_by(|left, right| compare_other_registry_versions(registry, left, right))
}

/// The requirement to write down for a package that was asked for without one.
pub fn other_registry_requirement_for(registry: &str, latest: &str) -> String {
    let range = format!("^{latest}");
    let is_range = match Rules::of(registry) {
        Rules::Semantic => parse_version(latest).is_some(),
        Rules::Exact => return format!("={latest}"),
        rules => Range::parse(rules, &range).is_ok(),
    };
    if is_range { range } else { latest.to_string() }
}

/// Reports a requirement that can never match.
pub fn validate_other_registry_requirement(
    registry: &str,
    requirement: &str,
) -> Result<(), String> {
    match Rules::of(registry) {
        Rules::Semantic => match Requirement::parse(requirement) {
            // Every version there is a semantic one, so a word never matches.
            Requirement::Exact(text) if parse_version(&text).is_none() => {
                Err(format!("`{requirement}` is not a version or a range"))
            }
            _ => Requirement::validate(requirement),
        },
        Rules::Exact => {
            let version = without_equals(requirement);
            let is_version = |text: &str| {
                text.starts_with(|first: char| first.is_ascii_digit())
                    && text.chars().all(is_version_letter)
            };
            if version.strip_prefix('v').is_some_and(is_version) {
                return Ok(());
            }
            // `^v1.4.2` and `1.4.2` name a version all the same.
            let named = version.trim_start_matches(['^', '~', 'v']);
            let example = if is_version(named) && named.split('.').count() > 2 {
                named
            } else {
                "1.4.0"
            };
            Err(format!(
                "`{requirement}` is not a version of a Go module; there are no ranges, so write one version: `=v{example}`"
            ))
        }
        rules => Range::parse(rules, requirement).map(|_| ()),
    }
}

fn without_equals(requirement: &str) -> &str {
    requirement.trim().trim_start_matches('=').trim_start()
}

/// Orders two published versions, older first.
pub fn compare_other_registry_versions(registry: &str, left: &str, right: &str) -> Ordering {
    let order = match Rules::of(registry) {
        // A text that is no version comes first.
        Rules::Semantic | Rules::Exact => parse_version(left).cmp(&parse_version(right)),
        rules => Version::parse(rules, left).cmp(&Version::parse(rules, right)),
    };
    order.then_with(|| left.cmp(right))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rules {
    Semantic,
    Exact,
    /// Maven and Clojars.
    Maven,
    NuGet,
    Python,
    Ruby,
    Composer,
    Perl,
    /// Numbers alone: Hackage and CRAN.
    Numbers,
}

impl Rules {
    fn of(registry: &str) -> Self {
        match registry {
            "maven" | "clojars" => Self::Maven,
            "nuget" => Self::NuGet,
            "pypi" => Self::Python,
            "rubygems" => Self::Ruby,
            "packagist" => Self::Composer,
            "cpan" => Self::Perl,
            "hackage" | "cran" => Self::Numbers,
            "go-proxy" => Self::Exact,
            _ => Self::Semantic,
        }
    }

    /// Where a word after the numbers puts a version: before the release with
    /// the same numbers (below 0), at it (0), or after it.
    fn rank(self, word: &str, before_number: bool) -> i8 {
        match (self, word) {
            (Self::NuGet, _) => WORD,
            (Self::Ruby | Self::Perl, _) => -1,
            (Self::Maven, "ga" | "final" | "release") | (Self::Composer, "stable") => 0,
            (Self::Maven, "sp") => 1,
            (Self::Python, "post" | "rev" | "r") | (Self::Composer, "patch" | "pl" | "p") => 1,
            (_, "dev") => -6,
            (Self::Maven, "ea" | "eap" | "nightly" | "pre" | "preview" | "test") => -6,
            (_, "alpha") => -5,
            (_, "beta") => -4,
            (Self::Maven, "milestone") => -3,
            (_, "rc") | (Self::Maven, "cr" | "pr") | (Self::Python, "c" | "pre" | "preview") => -2,
            (Self::Maven, "snapshot") => -1,
            // pip reads `1.1a` as `1.1a0`.
            (_, "a") if before_number || self == Self::Python => -5,
            (_, "b") if before_number || self == Self::Python => -4,
            (Self::Maven, "m") if before_number => -3,
            // The name of a branch.
            (Self::Composer, _) => -6,
            _ => WORD,
        }
    }
}

const WORD: i8 = 2;
const NUMBER: i8 = 3;
/// Eight digits are a date and not a version.
const FIRST_DATE: u64 = 10_000_000;

/// A part after the numbers of the release. The end of a version has rank 0.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Part {
    rank: i8,
    number: u64,
    word: String,
}

impl Part {
    const END: Part = Part {
        rank: 0,
        number: 0,
        word: String::new(),
    };

    fn number(digits: &str) -> Self {
        Self {
            rank: NUMBER,
            number: number(digits),
            word: String::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Version {
    /// A higher one makes every number newer. Python writes it as `1!2.0`.
    /// For Maven, dates such as `20040616` and texts without a number at the
    /// start have 0, and all others have 1.
    epoch: u64,
    release: Vec<u64>,
    rest: Vec<Part>,
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        let rest = || {
            let parts = |version: &Self, at| version.rest.get(at).cloned().unwrap_or(Part::END);
            (0..self.rest.len().max(other.rest.len()))
                .map(|at| parts(self, at).cmp(&parts(other, at)))
                .find(|order| order.is_ne())
                .unwrap_or(Ordering::Equal)
        };
        self.epoch
            .cmp(&other.epoch)
            .then_with(|| compare_numbers(&self.release, &other.release))
            .then_with(rest)
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl Version {
    /// Never fails: a text without a number at the start is older than any
    /// version with one.
    fn parse(rules: Rules, text: &str) -> Self {
        let text = text.trim().to_ascii_lowercase();
        let (has_v, text) = match text.strip_prefix('v') {
            Some(rest) if rest.starts_with(|first: char| first.is_ascii_digit()) => (true, rest),
            _ => (false, text.as_str()),
        };
        let (mut epoch, text) = match text.split_once('!') {
            Some((epoch, rest)) if rules == Rules::Python => (number(epoch), rest),
            _ => (0, text),
        };
        let text = match rules {
            // Build metadata does not count.
            Rules::NuGet | Rules::Composer => text.split('+').next().unwrap_or(text),
            _ => text,
        };
        // With a `v`, each number counts by itself: `v1.10` is after `v1.9`.
        if rules == Rules::Perl
            && !has_v
            && let Some(version) = perl_decimal(text)
        {
            return version;
        }

        let mut release = Vec::new();
        let mut rest = text;
        loop {
            let digits = leading(rest, |letter| letter.is_ascii_digit());
            if digits.is_empty() {
                break;
            }
            release.push(number(digits));
            rest = &rest[digits.len()..];
            let separator =
                rest.starts_with('.') || rules == Rules::Numbers && rest.starts_with('-');
            if !separator || !rest[1..].starts_with(|next: char| next.is_ascii_digit()) {
                break;
            }
            rest = &rest[1..];
        }
        if rules != Rules::Numbers {
            while release.len() > 1 && release.last() == Some(&0) {
                release.pop();
            }
        }
        if rules == Rules::Maven {
            epoch = u64::from(release.first().is_some_and(|first| *first < FIRST_DATE));
        }
        Self {
            epoch,
            release,
            rest: parts(rules, rest),
        }
    }

    fn is_pre_release(&self) -> bool {
        self.rest.iter().any(|part| part.rank < 0)
    }

    /// `jre` in `33.0.0-jre`, and `jre8` in `12.10.2.jre8`: another build of the
    /// same release, not an order.
    fn variant(&self) -> Option<String> {
        let is_name = |part: &Part| part.rank == WORD && !part.word.is_empty();
        let at = self.rest.iter().rposition(is_name)?;
        let word = &self.rest[at].word;
        let java = matches!(word.as_str(), "java" | "jdk" | "jre");
        Some(match self.rest.get(at + 1) {
            Some(next) if java && next.rank == NUMBER => format!("{word}{}", next.number),
            _ => word.clone(),
        })
    }
}

fn parts(rules: Rules, rest: &str) -> Vec<Part> {
    let mut parts = Vec::new();
    if rules == Rules::NuGet {
        // As in semantic versions: `-beta.2`, and `beta10` is one word.
        if let Some(rest) = rest.strip_prefix('-') {
            parts.push(Part {
                rank: -1,
                ..Part::END
            });
            parts.extend(rest.split('.').map(|part| {
                if !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()) {
                    // Numbers come before words here.
                    Part {
                        rank: 1,
                        ..Part::number(part)
                    }
                } else {
                    Part {
                        rank: WORD,
                        number: 0,
                        word: part.to_string(),
                    }
                }
            }));
        }
        return parts;
    }

    // `1.0-1` is another spelling of `1.0.post1`.
    if rules == Rules::Python
        && let Some(after) = rest.strip_prefix('-')
        && after.starts_with(|first: char| first.is_ascii_digit())
    {
        parts.push(Part {
            rank: 1,
            ..Part::END
        });
    }
    let mut rest = rest;
    while let Some(first) = rest.chars().next() {
        if first.is_ascii_digit() {
            let digits = leading(rest, |letter| letter.is_ascii_digit());
            rest = &rest[digits.len()..];
            if rules == Rules::Maven && digits.len() == 8 && starts_with_time(rest) {
                // `1.0-20240131.120000-1` is a snapshot.
                parts.push(Part {
                    rank: -1,
                    ..Part::END
                });
            }
            parts.push(Part::number(digits));
        } else if first.is_ascii_alphabetic() {
            let word = leading(rest, |letter| letter.is_ascii_alphabetic());
            rest = &rest[word.len()..];
            let next = rest.trim_start_matches(['.', '-', '_']);
            let rank = rules.rank(word, next.starts_with(|next: char| next.is_ascii_digit()));
            if rank != 0 {
                let known = !matches!(rules, Rules::Ruby | Rules::Perl) && rank != WORD;
                parts.push(Part {
                    rank,
                    number: 0,
                    word: if known {
                        String::new()
                    } else {
                        word.to_string()
                    },
                });
            }
        } else {
            rest = &rest[first.len_utf8()..];
        }
    }
    parts
}

/// `.120000-1`, the end of a snapshot's version.
fn starts_with_time(text: &str) -> bool {
    text.strip_prefix('.')
        .and_then(|text| text.split_once('-'))
        .is_some_and(|(time, _)| time.len() == 6 && time.bytes().all(|byte| byte.is_ascii_digit()))
}

/// Perl reads `1.1` as `1.100`: the digits after the point are a fraction.
fn perl_decimal(text: &str) -> Option<Version> {
    let (whole, fraction) = text.split_once('.').unwrap_or((text, ""));
    let digits = |part: &str| {
        part.bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'_')
    };
    if whole.is_empty() || !digits(whole) || !digits(fraction) {
        return None;
    }
    let pre_release = fraction.contains('_');
    let mut fraction = fraction.replace('_', "");
    while fraction.len() % 3 != 0 {
        fraction.push('0');
    }
    let groups = fraction.as_bytes().chunks(3);
    let mut release = vec![number(whole)];
    release.extend(groups.map(|group| number(&String::from_utf8_lossy(group))));
    while release.len() > 1 && release.last() == Some(&0) {
        release.pop();
    }
    let rest = if pre_release {
        vec![Part {
            rank: -1,
            ..Part::END
        }]
    } else {
        Vec::new()
    };
    Some(Version {
        epoch: 0,
        release,
        rest,
    })
}

fn leading(text: &str, belongs: impl Fn(char) -> bool) -> &str {
    &text[..text.find(|letter| !belongs(letter)).unwrap_or(text.len())]
}

/// A number too long to hold is just very large.
fn number(digits: &str) -> u64 {
    digits.parse().unwrap_or(u64::MAX)
}

/// Trailing zeros were left out where they don't count, so a missing number
/// comes before any other.
fn compare_numbers(left: &[u64], right: &[u64]) -> Ordering {
    left.cmp(right)
}

#[derive(Debug)]
enum Range {
    Exactly(String),
    /// All of them must hold.
    Bounds(Vec<Bound>),
}

#[derive(Debug)]
enum Bound {
    Any,
    /// The epoch, and the numbers before `.*`.
    StartsWith(u64, Vec<u64>),
    AtLeast(Version),
    Above(Version),
    AtMost(Version),
    Below(Version),
    /// Every release of this epoch or an older one whose numbers come before
    /// these.
    BelowNumbers(u64, Vec<u64>),
}

impl Range {
    fn parse(rules: Rules, text: &str) -> Result<Self, String> {
        let text = text.trim();
        let exact = text.trim_start_matches('=').trim_start();
        let starts_with_digit = |text: &str| {
            text.trim_start_matches(['v', 'V'])
                .starts_with(|first: char| first.is_ascii_digit())
        };
        let is_range = text.starts_with(['^', '~', '<', '>', '*']) || starts_with_digit(text);
        let parts = text.contains([',', ' ']) && !text.starts_with('=');
        if !parts && !exact.ends_with('*') && (text.starts_with('=') || !is_range) {
            if exact.is_empty() || !exact.chars().all(is_version_letter) {
                return Err(format!("`{text}` is not a version"));
            }
            return Ok(Self::Exactly(exact.to_string()));
        }

        let mut bounds = Vec::new();
        let mut operator = "";
        for word in text.split([',', ' ']).filter(|word| !word.is_empty()) {
            let found = leading(word, |letter| "^~<>=".contains(letter));
            let version = &word[found.len()..];
            if !found.is_empty() && !operator.is_empty() {
                return Err(format!("`{text}` has two operators in a row"));
            }
            if !found.is_empty() {
                operator = found;
            }
            if version.is_empty() {
                continue;
            }
            bound(rules, operator, version, &mut bounds)
                .ok_or_else(|| format!("`{text}` is not a version range"))?;
            operator = "";
        }
        if bounds.is_empty() || !operator.is_empty() {
            return Err(format!("`{text}` is not a version range"));
        }
        Ok(Self::Bounds(bounds))
    }

    fn allows(&self, rules: Rules, published: &str) -> bool {
        let bounds = match self {
            Self::Exactly(wanted) => return wanted.eq_ignore_ascii_case(published),
            Self::Bounds(bounds) => bounds,
        };
        let version = Version::parse(rules, published);
        let named = || bounds.iter().filter_map(Bound::version);
        // A pre-release must be asked for by one of the same release.
        if version.is_pre_release()
            && !named().any(|bound| bound.is_pre_release() && bound.release == version.release)
        {
            return false;
        }
        // `<3` does not ask for a build from 2004.
        let dated = |version: &Version| rules == Rules::Maven && version.epoch == 0;
        if dated(&version) && named().next().is_some() && !named().any(dated) {
            return false;
        }
        // Asking for `33.0.0-android` never gives a `-jre`.
        if rules == Rules::Maven
            && named()
                .any(|bound| bound.variant().is_some() && bound.variant() != version.variant())
        {
            return false;
        }
        bounds.iter().all(|bound| match bound {
            Bound::Any => true,
            Bound::StartsWith(epoch, numbers) => {
                version.epoch == *epoch
                    && (numbers.iter().enumerate())
                        .all(|(at, number)| version.release.get(at).unwrap_or(&0) == number)
            }
            Bound::AtLeast(bound) => version >= *bound,
            Bound::Above(bound) => version > *bound,
            Bound::AtMost(bound) => version <= *bound,
            Bound::Below(bound) => version < *bound,
            Bound::BelowNumbers(epoch, numbers) => (version.epoch.cmp(epoch))
                .then_with(|| compare_numbers(&version.release, numbers))
                .is_lt(),
        })
    }
}

impl Bound {
    fn version(&self) -> Option<&Version> {
        match self {
            Self::AtLeast(version)
            | Self::Above(version)
            | Self::AtMost(version)
            | Self::Below(version) => Some(version),
            Self::Any | Self::StartsWith(..) | Self::BelowNumbers(..) => None,
        }
    }
}

fn is_version_letter(letter: char) -> bool {
    letter.is_ascii_alphanumeric() || "._-+!~".contains(letter)
}

fn without_epoch(rules: Rules, text: &str) -> &str {
    match text.split_once('!') {
        Some((_, rest)) if rules == Rules::Python => rest,
        _ => text,
    }
}

fn bound(rules: Rules, operator: &str, text: &str, bounds: &mut Vec<Bound>) -> Option<()> {
    if text == "*" {
        bounds.push(Bound::Any);
        return operator.is_empty().then_some(());
    }
    let wildcard = [".*", ".x", ".X"]
        .iter()
        .find_map(|end| text.strip_suffix(end));
    if let Some(start) = wildcard {
        let numbers = without_epoch(rules, start)
            .split('.')
            .map(|part| part.parse().ok());
        let numbers = numbers.collect::<Option<_>>()?;
        let epoch = Version::parse(rules, start).epoch;
        bounds.push(Bound::StartsWith(epoch, numbers));
        return matches!(operator, "" | "=" | "==").then_some(());
    }
    let digits = text.trim_start_matches(['v', 'V']);
    if !digits.starts_with(|first: char| first.is_ascii_digit())
        || !text.chars().all(is_version_letter)
    {
        return None;
    }
    let version = Version::parse(rules, text);
    match operator {
        ">" => bounds.push(Bound::Above(version)),
        ">=" => bounds.push(Bound::AtLeast(version)),
        "<" => bounds.push(Bound::Below(version)),
        "<=" => bounds.push(Bound::AtMost(version)),
        "=" | "==" => {
            bounds.push(Bound::AtLeast(version.clone()));
            bounds.push(Bound::AtMost(version));
        }
        "" | "^" | "~" => {
            // The numbers as written: `~1.2.0` stays in 1.2, `~1` in 1.
            let end = |letter: char| !letter.is_ascii_digit() && letter != '.';
            let digits = without_epoch(rules, digits);
            let written = digits.split(end).next().unwrap_or(digits);
            let written: Vec<u64> = written
                .split('.')
                .filter(|n| !n.is_empty())
                .map(number)
                .collect();
            if written.is_empty() {
                return None;
            }
            let changes = if rules == Rules::Perl {
                0
            } else if operator == "~" {
                usize::from(written.len() > 1)
            } else {
                let last = written.len() - 1;
                written
                    .iter()
                    .position(|number| *number > 0)
                    .unwrap_or(last)
            };
            let mut above = written[..=changes].to_vec();
            above[changes] = above[changes].saturating_add(1);
            bounds.push(Bound::BelowNumbers(version.epoch, above));
            bounds.push(Bound::AtLeast(version));
        }
        _ => return None,
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_in_the_order_of_their_registry() {
        for (registry, oldest_first) in [
            (
                "maven",
                "r09 20040616 1.0-test1 1.0-alpha-1 1.0-beta2 1.0-M1 1.0-RC1 1.0-SNAPSHOT 1.0-20240131.120000-1 1.0 1.0-sp1 1.0-jre 1.0-1 1.0.1",
            ),
            (
                "nuget",
                "7.1.5-beta.2 7.1.5-beta.10 7.1.5-beta10 7.1.5-beta2 7.1.5 7.1.5.1 7.1.10",
            ),
            (
                "pypi",
                "1.0.dev1 1.0a 1.0a1.dev1 1.0a1 1.0b 1.0b2 1.0rc1 1.0 1.0-1 1.0.post2 1.0.1 2004d 2024.1 1!0.5",
            ),
            (
                "rubygems",
                "8.0.0.alpha1 8.0.0.beta2 8.0.0.rc1 8.0.0 8.0.0.1 8.0.10",
            ),
            (
                "packagist",
                "dev-main 1.0-dev 1.0-alpha1 1.0-beta1 1.0-RC1 v1.0 1.0-p1 1.0.0.1",
            ),
            ("cpan", "0.09 1.000 1.002003 v1.9 v1.10 1.10 v1.101.0 1.9"),
            ("cran", "1.0 1.0-2 1.0-10 1.1"),
            ("hackage", "0.11.3.1 0.12 1.2.3.4.5"),
            ("npm", "nonsense 1.0.0-rc.1 1.0.0 1.10.0"),
        ] {
            let versions: Vec<_> = oldest_first.split(' ').collect();
            for pair in versions.windows(2) {
                let order = compare_other_registry_versions(registry, pair[0], pair[1]);
                assert_eq!(order, Ordering::Less, "{registry}: {pair:?}");
            }
        }
    }

    #[test]
    fn a_range_takes_the_newest_release_it_allows() {
        for (registry, requirement, versions, picked) in [
            ("nuget", "^7.1", "7.1.5 7.1.5.1 8.0.0", "7.1.5.1"),
            ("nuget", "=7.1.5.1", "7.1.5 7.1.5.1 7.1.6", "7.1.5.1"),
            ("nuget", "~7.1.5", "7.1.5 7.1.9 7.2.0", "7.1.9"),
            (
                "maven",
                ">=20",
                "23.0 33.8.0-android 33.8.0-jre",
                "33.8.0-jre",
            ),
            (
                "maven",
                "=33.0.0-jre",
                "33.0.0-jre 33.8.0-jre",
                "33.0.0-jre",
            ),
            (
                "maven",
                "33.0.0-android",
                "33.8.0-android 33.8.0-jre",
                "33.8.0-android",
            ),
            (
                "maven",
                "^4",
                "4.2.22.Final 4.2.23.Beta1 5.0.0.Alpha2",
                "4.2.22.Final",
            ),
            ("maven", "=r09", "r09 1.0", "r09"),
            ("maven", ">=3.2.2", "3.2.2 20040616", "3.2.2"),
            ("maven", "*", "3.2.2 20040616", "3.2.2"),
            ("maven", "*", "20040616 20050101", "20050101"),
            ("maven", "^20040616", "3.2.2 20040616", "20040616"),
            ("maven", "^2.9", "2.9.0 2.10.0.pr3 2.10.0-nightly", "2.9.0"),
            (
                "maven",
                "^12.1.0.jre8",
                "12.1.0.jre8 12.10.2.jre11 12.10.2.jre8",
                "12.10.2.jre8",
            ),
            ("pypi", "^2", "2.1 3!0.1", "2.1"),
            ("pypi", "1.0.*", "1.0.4 1!1.0.5", "1.0.4"),
            ("pypi", "1!1.0.*", "1.0.4 1!1.0.5", "1!1.0.5"),
            ("pypi", "^1.0", "1.0 1.1a 1.1b", "1.0"),
            ("cpan", ">=v1.9", "v1.9 v1.10", "v1.10"),
            ("maven", ">=1.0-rc1 <2", "1.0-rc1 1.0-rc2", "1.0-rc2"),
            ("pypi", "^2", "2.0 2.1.post1 2.2rc1 3.0a1", "2.1.post1"),
            (
                "pypi",
                ">= 2024.1, < 2025",
                "2024.1 2024.2 2025.1",
                "2024.2",
            ),
            ("rubygems", "~7.1.0", "7.1.5 7.1.5.1 7.2.0", "7.1.5.1"),
            ("rubygems", "7.1.*", "7.0.9 7.1.5.1 7.10.0", "7.1.5.1"),
            ("packagist", "^3", "v3.0.0 v3.0.2 4.0.0", "v3.0.2"),
            ("cpan", "^0.31", "0.32 1.0", "0.32"),
            ("cran", "^0.2", "0.2-5 0.3-1", "0.2-5"),
            ("hackage", "*", "2.1.1 2.1.5", "2.1.5"),
            ("npm", "=1.0.0-rc.1", "1.0.0-rc.1 1.0.0", "1.0.0-rc.1"),
            ("go-proxy", "v1.4.0", "v1.4.0 v1.5.0", "v1.4.0"),
            ("go-proxy", "=v1.4.0", "v1.4.0 v1.5.0", "v1.4.0"),
        ] {
            let versions: Vec<_> = versions.split(' ').map(str::to_string).collect();
            assert_eq!(
                validate_other_registry_requirement(registry, requirement),
                Ok(())
            );
            let found = newest_other_registry_version(registry, requirement, &versions);
            assert_eq!(found, Some(picked), "{registry} {requirement}");
        }
    }

    #[test]
    fn a_range_takes_nothing_it_does_not_allow() {
        for (registry, requirement, versions) in [
            ("maven", "^5", "5.0.0.Alpha2 5.0-SNAPSHOT 6.0"),
            ("maven", "=1.0", "1.0.0 1.0.1"),
            ("maven", "<3", "20040616 3.0"),
            ("nuget", "^7", "7.0.0-preview.1 8.0.0-rc.1"),
            ("pypi", "<2", "2.0a1 2.0"),
            ("rubygems", "^0.2.3", "0.2.2 0.3.0"),
            ("go-proxy", "^1", "v1.0.0"),
        ] {
            let versions: Vec<_> = versions.split(' ').collect();
            for version in versions {
                assert!(
                    !other_registry_requirement_matches(registry, requirement, version),
                    "{registry} {requirement} {version}"
                );
            }
        }
    }

    #[test]
    fn the_requirement_for_the_latest_version_allows_it() {
        for (registry, latest, requirement) in [
            ("npm", "1.2.3", "^1.2.3"),
            ("nuget", "7.1.5.1", "^7.1.5.1"),
            ("maven", "33.8.0-jre", "^33.8.0-jre"),
            ("maven", "r09", "r09"),
            ("packagist", "dev-main", "dev-main"),
            ("pypi", "2004d", "^2004d"),
            ("pypi", "1!2.0", "^1!2.0"),
            ("go-proxy", "v1.4.0", "=v1.4.0"),
        ] {
            let found = other_registry_requirement_for(registry, latest);
            assert_eq!(found, requirement, "{registry}");
            assert!(other_registry_requirement_matches(registry, &found, latest));
        }
    }

    #[test]
    fn a_requirement_that_makes_no_sense_is_refused() {
        for requirement in [
            "",
            "=",
            "^",
            ">= ",
            "^x",
            ">=1 || <3",
            "^>1",
            "^1.*",
            "~*",
            "1.y.*",
            "a b",
        ] {
            for registry in ["maven", "nuget", "pypi"] {
                let result = validate_other_registry_requirement(registry, requirement);
                assert!(result.is_err(), "{registry} `{requirement}`");
            }
        }
        for (registry, requirement) in [
            ("go-proxy", "^1"),
            ("go-proxy", "*"),
            ("go-proxy", "latest"),
            ("npm", "latest"),
            ("crates-io", "one"),
            ("pypi", "^1!"),
        ] {
            let result = validate_other_registry_requirement(registry, requirement);
            assert!(result.is_err(), "{registry} `{requirement}`");
        }
    }

    #[test]
    fn a_go_requirement_that_is_no_version_is_answered_with_the_line_to_write() {
        for (requirement, line) in [
            ("1.4.2", "`=v1.4.2`"),
            ("^v1.4.2", "`=v1.4.2`"),
            ("^1", "`=v1.4.0`"),
            ("latest", "`=v1.4.0`"),
        ] {
            let error = validate_other_registry_requirement("go-proxy", requirement).unwrap_err();
            assert!(error.ends_with(line), "{error}");
        }
    }
}
