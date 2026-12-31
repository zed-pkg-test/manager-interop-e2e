# Proposal: materialized dependency closure receipt v1

Status: DRAFT design only, no new wire schema, generated types, CLI command or resolver implementation. Extend, do not replace, the existing [dependency graph v1 contract](../schemas/dependency-graph-v1.json) (DEN-2864), lockfile and environment plan. Generic consumer feature for hermetic build systems; no package manager or language-specific resolver added.

## Motivation and boundaries

A frozen lock pins artifacts and VCS provenance. A resolved dependency graph adds typed edges, roots, registry identity, resolution provenance and completeness. Neither a self-reported complete graph nor a digest proves that all required dependencies were resolved and verified, or that the exact bytes have been materialized. A build system should be able to consume machine-readable evidence without walking mutable installation paths or reimplementing resolution.

Propose a versioned receipt produced by a pinned Zed resolver/materialization adapter. Bind exact lock bytes/digest, validated graph digest (complete resolution, or independently admitted explicit target/feature/kind projection with parent digest), resolver version and immutable implementation identity, target/features, root identities, registry checkpoints, selected artifact digests and sizes, manifest evidence, VCS tag/commit, and verified materialization identities. Use existing graph node identity rather than inventing package IDs. Environment plan digest is separate. Specify canonical bytes and provenance scope before ratifying a schema.

## Semantics

- Reuse existing normalized graph and validation; verify consistency against the exact lock and authenticated pinned package manifests, including all selected runtime/build/tooling edges and requirements. Every edge endpoint and root must exist; selected nodes must be reachable and materialized, and all required enabled dependencies must be represented. A graph that simply omits a required edge is not complete.
- Reject a missing artifact digest, manifest, checkpoint, incompatible target, unsupported version, incomplete projection, missing or unexpected node/edge, stale or contradictory lock, or unresolved dependency in the selected scope. Optional and peer semantics must follow the existing resolver contract; no new guesses.
- A receipt for package bytes must not claim installation hooks, native adapter outputs or toolchain binaries are verified unless their own identities and execution evidence are explicitly included. Preserve package and install-mode ownership boundaries.
- Offline read-only export is a candidate consumer surface, not a documented existing command. Never fetch, resolve floating versions, rewrite locks or run hooks implicitly. Report missing prerequisites as typed errors. Frozen install is not necessarily offline.
- Separate a canonical payload digest from trusted provenance. Self-asserted digest/complete flag alone is not admission evidence. Define a local verified adapter trust boundary or an independently authenticated attestation for remote transport, including replay/context rules. Keep absolute host paths, credentials and environment secrets out of portable receipt payloads. Materialized object access/retention requires separate handle/lease semantics.
- No lockfile v1 breaking change is required for this exploration. Do not add another authoritative lockfile.

## Implementation order

1. Confirm current graph production/validation in zed-lib-core and CLI, including coverage of selected target/features; extend existing types only if necessary.
2. Define Rust source authority or independently authored TypeSpec and JSON Schema peer authorities according to the applicable repository pipeline; run pinned generation/parity gates rather than hand-edit generated schemas.
3. Implement producer in zed-lib-core, then pinned read-only CLI adapter in zed-cli. Coordinate with existing AttoLang import paths bridge (zed-cli #543), language contract issue zed-interfaces #182 and end-to-end tracker zed-e2e #71; paths alone are not closure receipts.
4. Add roundtrip and negative vectors: omitted edge, projected graph mismatch, mutated lock, duplicate IDs, unexpected node, absent artifact, wrong target, stale checkpoint, materialization identity mismatch, hook not authorized, offline missing closure. Verify deterministic ordering and exact digest across implementations.
5. Test real frozen install and offline consumer build independently. No compatibility, security or reproducibility certification from schema/model alone.

No generated outputs or runtime behavior changed by this proposal. All executable checks NOT_EXECUTED. Review linked graph work and existing implementation before expanding the contract.
