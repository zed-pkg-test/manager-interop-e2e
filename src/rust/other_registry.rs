//! Exact names of packages in other registries, such as `npm/@types/node` and
//! `terraform/terraform-aws-modules/vpc/aws`.
//!
//! Zed does not rename such a package. In a dependency key and in the lockfile
//! the registry stands in place of the org, and the name after the first slash
//! is the one that registry uses. A name that is also a plain slug, such as
//! `npm/left-pad`, has always been written this way.
//!
//! Web addresses and folders have room for one part after the org, so there
//! every other name is encoded: as `z1_` and base64url in an address, and as
//! `z1+` and lowercase base32 in a folder. Two base64url texts can differ in
//! letter case alone, and macOS and Windows see those as one folder.
//!
//! A package has one accepted name, so that a pin or a block on it cannot be
//! passed by with another spelling. Where a registry treats several spellings
//! as one package and gives a rule for it, only the result of that rule is
//! accepted: PyPI, NuGet and Packagist names are in lower case, and PyPI's have
//! `-` for every run of `-`, `_` and `.`. crates.io compares names without case
//! or `-` against `_`, but shows the one its owner chose, so there the answer of
//! the registry decides.

use std::borrow::Cow;
use std::ops::RangeInclusive;

use crate::manifest::is_slug;

/// Registries whose packages may be named, by their one accepted spelling.
pub const OTHER_REGISTRIES: [&str; 14] = [
    "clojars",
    "cpan",
    "cran",
    "crates-io",
    "go-proxy",
    "hackage",
    "jsr",
    "maven",
    "npm",
    "nuget",
    "packagist",
    "pypi",
    "rubygems",
    "terraform",
];

/// Longest name, in bytes. Its folder name must stay below the 255 bytes that
/// file systems allow.
pub const OTHER_REGISTRY_NAME_MAX: usize = 150;

const WIRE_PREFIX: &str = "z1_";
/// No slug and no wire name has a `+`.
const FOLDER_PREFIX: &str = "z1+";
const FOLDER_ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// True for the one accepted name of a package in a registry other than Zed.
pub fn is_other_registry_name(registry: &str, name: &str) -> bool {
    if name.len() > OTHER_REGISTRY_NAME_MAX
        || name.starts_with(WIRE_PREFIX)
        || other_registry_spelling(registry, name) != name
    {
        return false;
    }
    match registry {
        "npm" => match name.strip_prefix('@') {
            Some(scoped) => are_parts(scoped, '/', 2..=2, "._-"),
            None => is_part(name, "._-~"),
        },
        "jsr" => name
            .strip_prefix('@')
            .is_some_and(|scoped| scoped.split('/').count() == 2 && scoped.split('/').all(is_slug)),
        "maven" | "clojars" => are_parts(name, ':', 2..=2, "._-+"),
        "packagist" => are_parts(name, '/', 2..=2, "._-"),
        "terraform" => are_parts(name, '/', 3..=3, "_-"),
        "go-proxy" => {
            are_parts(name, '/', 1..=32, "._-~+")
                && name.split('/').next().is_some_and(|host| {
                    host.contains('.') && !host.bytes().any(|byte| byte.is_ascii_uppercase())
                })
        }
        "pypi" | "hackage" => is_part(name, "-"),
        "crates-io" => is_part(name, "_-"),
        "nuget" | "rubygems" | "cpan" => is_part(name, "._-"),
        "cran" => is_part(name, "."),
        _ => false,
    }
}

/// The accepted spelling of a name, for the registries that have a rule for it.
/// Any other name comes back as it is.
pub fn other_registry_spelling<'a>(registry: &str, name: &'a str) -> Cow<'a, str> {
    let spelled = match registry {
        "nuget" | "packagist" | "jsr" => name.to_ascii_lowercase(),
        "pypi" => {
            let mut spelled = String::with_capacity(name.len());
            for letter in name.chars() {
                match letter {
                    '-' | '_' | '.' if spelled.ends_with('-') => {}
                    '-' | '_' | '.' => spelled.push('-'),
                    other => spelled.push(other.to_ascii_lowercase()),
                }
            }
            spelled
        }
        _ => return Cow::Borrowed(name),
    };
    if spelled == name {
        Cow::Borrowed(name)
    } else {
        Cow::Owned(spelled)
    }
}

fn are_parts(name: &str, separator: char, count: RangeInclusive<usize>, also: &str) -> bool {
    count.contains(&name.split(separator).count())
        && name.split(separator).all(|part| is_part(part, also))
}

/// Letters, digits and the characters in `also`, starting with a letter or
/// digit, without `..` and without a dot at the end.
fn is_part(part: &str, also: &str) -> bool {
    part.starts_with(|first: char| first.is_ascii_alphanumeric())
        && !part.contains("..")
        && !part.ends_with('.')
        && part
            .chars()
            .all(|letter| letter.is_ascii_alphanumeric() || also.contains(letter))
}

/// The shape alone, for a name whose registry is not at hand.
fn has_shape(name: &str) -> bool {
    let (scope, rest) = match name.strip_prefix('@') {
        Some(rest) => (true, rest),
        None => (false, name),
    };
    !is_slug(name)
        && name.len() <= OTHER_REGISTRY_NAME_MAX
        && !name.starts_with(WIRE_PREFIX)
        && (!scope || rest.contains('/'))
        && rest.split(['/', ':']).all(|part| is_part(part, "._-~+"))
}

/// Encode a name that is not a plain slug. `None` when it cannot be the name of
/// a package in another registry.
pub fn encode_other_registry_name(name: &str) -> Option<String> {
    if !has_shape(name) {
        return None;
    }
    let mut wire = String::from(WIRE_PREFIX);
    for chunk in name.as_bytes().chunks(3) {
        let bits = chunk
            .iter()
            .fold(0u32, |bits, byte| bits << 8 | u32::from(*byte))
            << (8 * (3 - chunk.len()));
        for at in 0..=chunk.len() {
            wire.push(ALPHABET[(bits >> (18 - 6 * at) & 63) as usize] as char);
        }
    }
    Some(wire)
}

/// The folder of a package whose name is not a plain slug. Two names never
/// share one, also where the file system ignores letter case.
pub fn other_registry_folder_name(name: &str) -> Option<String> {
    if !has_shape(name) {
        return None;
    }
    let mut folder = String::from(FOLDER_PREFIX);
    let (mut bits, mut count) = (0u32, 0);
    for byte in name.bytes() {
        bits = bits << 8 | u32::from(byte);
        count += 8;
        while count >= 5 {
            count -= 5;
            folder.push(FOLDER_ALPHABET[(bits >> count & 31) as usize] as char);
        }
        bits &= (1 << count) - 1;
    }
    if count > 0 {
        folder.push(FOLDER_ALPHABET[(bits << (5 - count) & 31) as usize] as char);
    }
    Some(folder)
}

/// The inverse of [`encode_other_registry_name`]. `None` for any other text,
/// also for a second spelling of an encoded name.
pub fn decode_other_registry_name(wire: &str) -> Option<String> {
    let encoded = wire.strip_prefix(WIRE_PREFIX)?;
    if encoded.len() > OTHER_REGISTRY_NAME_MAX * 4 / 3 + 1 {
        return None;
    }
    let mut bytes = Vec::with_capacity(encoded.len() * 3 / 4);
    let (mut bits, mut count) = (0u32, 0);
    for letter in encoded.bytes() {
        let value = ALPHABET.iter().position(|item| *item == letter)?;
        bits = bits << 6 | value as u32;
        count += 6;
        if count >= 8 {
            count -= 8;
            bytes.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    let name = String::from_utf8(bytes).ok()?;
    (encode_other_registry_name(&name).as_deref() == Some(wire)).then_some(name)
}
