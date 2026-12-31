//! Runs `conformance/cases/package-name.v1.json`, the shared name cases.

use serde_json::Value;
use zed_interfaces::package_name::{PACKAGE_NAME_PATTERN, PackageName};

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
        } else {
            assert!(PackageName::parse_npm(&parsed.npm_name()).is_err());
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
