# Versioned foreign dependency manifest contract

Status: proposed; implementation and execution pending.

Define ecosystem, coordinates, exact version, target, dependency edges, artifact SHA-256, source identity, ordered compile/runtime assets and pinned toolchain. Separate portable lock from local materialized paths. Reject unknown schema versions and incomplete graphs.

## Acceptance

- Add positive and negative automated tests for the contract above.
- Verify compatibility with existing grammar or package schema before adoption.
- Record actual execution evidence; do not count skipped tests.
