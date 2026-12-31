# Receipt integration boundary: existing Zed graph and package-security authorities

Status: review-only follow-up to dependency-closure-receipt-proposal-v1.md. No new schema, resolver, CLI, generated files or production admission API.

The current Zed interface has two complementary authorities:
- `dependency_graph::DependencyGraphDocument`, including `parse_verified_canonical`, exact registry-scoped package IDs, typed edges, completeness, graph digest and resolution provenance;
- `package_security::PackageDependencyClosure` and zed-lib-core's `verify_package_dependency_closure`, using existing package-security peer authorities, semantic normalization and digest checks.

Do not duplicate either. The latter currently enumerates npm, Cargo, Python, Git and Hex; do not mislabel native Zed/Atto packages as Git merely because a backing repository exists. Any added ecosystem or materialization binding must go through independent authored authorities and their normal parity/generation workflow. The former can represent cycles and multiple registries, while an Atto build-stage DAG has separate acyclicity requirements. A graph digest is semantic identity, not authentication of completeness.

Seven Rust boundary tests in src/rust/tests/materialized_closure_boundary_preview.rs reuse the existing graph fixtures and canonical parser. An expected digest in the tests is independently supplied fixture context. The tests distinguish self-consistency from expected graph identity, exact lock-byte and target binding, scope, missing artifact digests, canonical wire bytes and registry identity. They do not authenticate a resolver, parse real package locks or verify installed bytes. All Rust tests are NOT_EXECUTED (no local Rust toolchain); no contract change is certified.

An independently executed finite JavaScript check considered all 64 forward-edge subsets on four ordered vertices, with the full six-edge graph as the fixed expected resolution. Twenty-one subsets preserve root reachability; twenty of those are not the expected graph. Exactly one passes the expected-edge-set equality gate. This simple counterexample demonstrates why reachability plus a self-consistent digest cannot establish completeness. It is not execution of Zed's Rust code or a proof of its resolver.

## Required production bindings

1. Bind the graph to exact raw lock bytes, independently verified resolver provenance, selected target/features, registry checkpoint identity and authenticated declared requirements. Do not infer graph completeness from a label or from graph reachability.
2. Zed lock v1 separates packages, tools, native dependency records and Nix adapter records. Establish explicit identity mapping between each in-scope graph node and its exact pin; registry source URL alone is not an immutable registry ID. Define a separately identified local project root (not necessarily a published locked artifact). Never merge registry-scoped nodes by name/version alone. Unsupported or ambiguous projections must fail closed.
3. Verify both the downloaded archive identity (digest, size, format, provenance) and the independently qualified materialized tree identity. Archive bytes and extracted filesystem contents are not interchangeable. Hook/native-adapter outputs need their own identities and permissions. The immutable input snapshot or protected read handles/leases must survive the entire build; a path report or install index alone is insufficient.
4. Keep exact expected graph and trust roots outside the offered receipt. An offline producer may consume already-authenticated facts; it must not fetch, run hooks, rewrite locks, or resolve floating versions implicitly. A payload digest is not a signature. Local verification and remote attestation must have separately admitted trust policies.
5. Integrate into zed-lib-core only after contract review and executable existing-authority tests, then into Zed CLI and Atto CLI #61. Require actual frozen install, graph/lock binding, verified materialization and compiler execution before any backend parity claim.

The root lock fixture in these tests is only synthetic bytes for digest binding, not a valid complete lock/graph pairing. No deployment authority, filesystem state, package pins or generated contract outputs are modified by these tests.
