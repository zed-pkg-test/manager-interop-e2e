//! Runs the shared name cases: `conformance/package-names-v1.json`, a copy of the
//! file in atto-spec, and `conformance/cases/package-name.v1.json` for quoted
//! parts and imports.

use serde_json::Value;
use zed_interfaces::package_name::{
    CODE_HOSTS, PACKAGE_NAME_MAX, PACKAGE_NAME_PATTERN, PackageName, PackageNameError,
    PackageOwnerKind, RESERVED_CODE_HOSTS, is_package_owner, package_identity,
};

const SPEC: &str = include_str!("../../../conformance/package-names-v1.json");
const CASES: &str = include_str!("../../../conformance/cases/package-name.v1.json");

fn cases(group: &str) -> Vec<Value> {
    let document: Value = serde_json::from_str(CASES).expect("case file is JSON");
    let list = document["input"][group].as_array().expect(group).clone();
    assert!(!list.is_empty(), "{group} has cases");
    list
}

fn text<'a>(case: &'a Value, key: &str) -> &'a str {
    case[key]
        .as_str()
        .unwrap_or_else(|| panic!("{key} in {case}"))
}

#[test]
fn valid_names_round_trip() {
    for case in cases("valid") {
        let name = text(&case, "name");
        let parsed = PackageName::parse_foreign(name).expect(name);
        let native = case["native"].as_bool().expect("native");
        assert_eq!(parsed.to_string(), name);
        assert_eq!(parsed.is_native(), native, "{name}");
        assert_eq!(PackageName::parse(name).is_ok(), native, "{name}");
        assert_eq!(serde_json::json!(parsed.levels()), case["levels"], "{name}");
        assert_eq!(parsed.npm_name(), text(&case, "npm"), "{name}");
        let json = serde_json::to_string(&parsed).unwrap();
        assert_eq!(serde_json::from_str::<PackageName>(&json).is_ok(), native);
        if native {
            assert_eq!(PackageName::parse_npm(&parsed.npm_name()).unwrap(), parsed);
        }
    }
}

#[test]
fn invalid_names_are_refused_everywhere() {
    for case in cases("invalid") {
        let name = case.as_str().expect("invalid case is a string");
        assert!(PackageName::parse(name).is_err(), "{name:?}");
        assert!(PackageName::parse_foreign(name).is_err(), "{name:?}");
    }
}

#[test]
fn imports_split_at_the_first_slash() {
    for case in cases("imports") {
        let source = text(&case, "source");
        match case["name"].as_str() {
            Some(name) => {
                let (parsed, export) = PackageName::parse_import(source).expect(source);
                assert_eq!(parsed.to_string(), name);
                assert_eq!(export, case["export"].as_str(), "{source}");
            }
            None => assert!(PackageName::parse_import(source).is_err(), "{source}"),
        }
    }
}

#[test]
fn hyphen_and_underscore_share_a_collision_key() {
    let key = |name: &str| PackageName::parse(name).unwrap().collision_key();
    assert_eq!(key("@acme.net.flags-2-env"), key("@acme.net.flags_2_env"));
    assert_ne!(key("@acme.net.http"), key("@acme.net.https"));
}

#[test]
fn the_schema_pattern_is_the_native_grammar() {
    let schema = serde_json::to_value(schemars::schema_for!(PackageName)).unwrap();
    assert_eq!(schema["pattern"], PACKAGE_NAME_PATTERN);
}

fn spec() -> Value {
    serde_json::from_str(SPEC).expect("spec case file is JSON")
}

#[test]
fn the_constants_are_the_specs() {
    let spec = spec();
    assert_eq!(serde_json::json!(CODE_HOSTS), spec["codeHosts"]);
    assert_eq!(
        serde_json::json!(RESERVED_CODE_HOSTS),
        spec["reservedHosts"]
    );
    assert_eq!(PACKAGE_NAME_MAX, spec["maxLength"]);
}

#[test]
fn every_name_the_spec_allows_has_one_spelling() {
    for case in spec()["valid"].as_array().unwrap() {
        let name = text(case, "name");
        let parsed = PackageName::parse(name).expect(name);
        let kind = match text(case, "kind") {
            "domain" => PackageOwnerKind::Domain,
            "github" => PackageOwnerKind::Github,
            "code-host" => PackageOwnerKind::CodeHost,
            other => panic!("unknown kind {other}"),
        };
        assert_eq!(parsed.owner_kind(), kind, "{name}");
        assert_eq!(parsed.project(), text(case, "project"));
        assert_eq!(parsed.package(), text(case, "package"));
        assert_eq!(parsed.to_string(), name);
        assert_eq!(parsed.npm_name(), text(case, "npm"));
        assert_eq!(PackageName::parse_npm(text(case, "npm")).unwrap(), parsed);
        assert_eq!(parsed.levels().join("/"), text(case, "folder"));

        // The three fields of a manifest or lock entry give the name back.
        let [org, project, package] = parsed.levels();
        assert!(is_package_owner(org), "{org}");
        assert_eq!(package_identity(org, Some(project), package), name);
    }
}

#[test]
fn every_name_the_spec_refuses_is_refused_for_its_reason() {
    for case in spec()["invalid"].as_array().unwrap() {
        let name = text(case, "name");
        let error = PackageName::parse(name).expect_err(name);
        let reason = match error {
            PackageNameError::MissingAt(_) | PackageNameError::WrongLevelCount(_) => "parts",
            PackageNameError::TooLong(_) => "length",
            PackageNameError::Slash(_)
            | PackageNameError::InvalidLevel { .. }
            | PackageNameError::InvalidDomainLabel { .. } => "part",
            PackageNameError::CodeHost(_) => "code-host",
            PackageNameError::DropAt { .. } => "drop-at",
            PackageNameError::AddAt { .. } => "add-at",
            other => panic!("{name}: {other}"),
        };
        assert_eq!(reason, text(case, "reason"), "{name:?}");
        assert!(PackageName::parse_foreign(name).is_err(), "{name:?}");
    }
}

#[test]
fn a_wrong_marker_says_what_to_write() {
    let message = |name: &str| PackageName::parse(name).unwrap_err().to_string();
    assert!(message("@org.foo.abc.xyz").starts_with("Drop the @"));
    assert!(message("@org.foo.abc.xyz").ends_with("write `org.foo.abc.xyz`"));
    assert!(message("com.gitlab.foo.abc.xyz").starts_with("Add @"));
    assert!(message("com.gitlab.foo.abc.xyz").ends_with("write `@com.gitlab.foo.abc.xyz`"));
}

#[test]
fn an_error_shows_control_characters_as_text() {
    for name in [
        "@foo.abc.x\u{1b}[31m",
        "@org.f\no.abc.xyz",
        "\u{1b}",
        "@foo/\r.a.b",
    ] {
        let message = PackageName::parse(name).unwrap_err().to_string();
        assert!(!message.chars().any(char::is_control), "{message:?}");
    }
}

#[test]
fn owners_and_npm_names_that_would_move_a_part_are_refused() {
    for org in [
        "",
        "@foo",
        "@org.foo",
        "org.",
        "org.foo_bar",
        "com.gitlab.foo",
        "com.gitlab",
        "@com.gitlab",
        "@com.gitlab.foo.bar",
        "@org.codeberg.foo",
        "@@com.gitlab.foo",
        "org.foo/bar",
        "../..",
        "'org.foo'",
    ] {
        assert!(!is_package_owner(org), "{org:?}");
    }
    let long = format!("org.{0}.{0}.{0}", "a".repeat(63));
    assert!(is_package_owner(&long));
    assert!(!is_package_owner(&format!("{long}.{}", "a".repeat(63))));
    for npm in [
        "org.foo/abc.xyz",
        "@org.foo/abc.xyz.more",
        "@org.foo/abc",
        "@org.foo/abc.xyz/more",
        "@org.codeberg.foo/abc.xyz",
        "@@com.gitlab.foo/abc.xyz",
        "@/abc.xyz",
    ] {
        assert!(PackageName::parse_npm(npm).is_err(), "{npm:?}");
    }
}
