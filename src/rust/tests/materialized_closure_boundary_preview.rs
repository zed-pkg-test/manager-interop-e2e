//! Contract-boundary tests using Zed's existing graph authority.
//! Trusted expected digests in these tests are fixture inputs, not authenticated receipts.
//! No production resolver, lock parser, signature verifier or installer is added.

use sha2::{Digest, Sha256};
use zed_interfaces::{
    DependencyGraphCompleteness, DependencyGraphData, DependencyGraphDocument,
    golden_fixture_documents,
};

#[derive(Debug, PartialEq, Eq)]
enum Rejection {
    InvalidDocument,
    Scope,
    Context,
    MissingArtifact,
}

fn digest(bytes: &[u8]) -> String {
    format!("sha256:{:x}", Sha256::digest(bytes))
}

// Candidate boundary test only. A digest supplied by the offered document is
// never its own authority. Expected context comes from a trusted test fixture.
// This does not establish actual materialization or resolution completeness.
fn check_context(
    canonical: &[u8],
    expected_graph: &str,
    exact_lock: &[u8],
    target: &str,
) -> Result<(), Rejection> {
    let document = DependencyGraphDocument::parse_verified_canonical(canonical)
        .map_err(|_| Rejection::InvalidDocument)?;
    let DependencyGraphData::Resolved {
        completeness,
        nodes,
        provenance,
        ..
    } = &document.graph
    else {
        return Err(Rejection::Scope);
    };
    if *completeness != DependencyGraphCompleteness::Complete {
        return Err(Rejection::Scope);
    }
    if document.graph_digest.as_deref() != Some(expected_graph)
        || provenance.lock_digest != digest(exact_lock)
        || provenance.target != target
    {
        return Err(Rejection::Context);
    }
    if nodes.iter().any(|node| node.artifact_digest.is_none()) {
        return Err(Rejection::MissingArtifact);
    }
    Ok(())
}

const LOCK: &[u8] = b"version = 1\n";
const TARGET: &str = "x86_64-unknown-linux-gnu";

fn fixture(name: &str) -> DependencyGraphDocument {
    let (_, mut document) = golden_fixture_documents()
        .into_iter()
        .find(|(label, _)| *label == name)
        .expect("existing graph fixture");
    if let DependencyGraphData::Resolved { provenance, .. } = &mut document.graph {
        provenance.lock_digest = digest(LOCK);
    }
    document.finalize().expect("valid synthetic graph")
}

fn canonical(document: &DependencyGraphDocument) -> Vec<u8> {
    document
        .canonical_document_bytes()
        .expect("canonical fixture")
}

fn expected(document: &DependencyGraphDocument) -> &str {
    document.graph_digest.as_deref().expect("fixture digest")
}

#[test]
fn complete_canonical_graph_matches_independent_context() {
    let graph = fixture("diamond");
    assert_eq!(
        check_context(&canonical(&graph), expected(&graph), LOCK, TARGET),
        Ok(())
    );
}

#[test]
fn digest_valid_graph_with_missing_edge_is_not_expected_graph() {
    let trusted = fixture("diamond");
    let mut offered = trusted.clone();
    if let DependencyGraphData::Resolved { edges, .. } = &mut offered.graph {
        // The other branch of the diamond still reaches the shared package.
        edges.pop().expect("diamond has edges");
    }
    let offered = offered
        .finalize()
        .expect("structurally valid different graph");
    offered.verify_digest().expect("self-consistent digest");
    assert_ne!(expected(&trusted), expected(&offered));
    assert_eq!(
        check_context(&canonical(&offered), expected(&trusted), LOCK, TARGET),
        Err(Rejection::Context)
    );
}

#[test]
fn lock_bytes_and_target_are_bound() {
    let graph = fixture("diamond");
    let bytes = canonical(&graph);
    assert_eq!(
        check_context(&bytes, expected(&graph), b"version = 1\n\n", TARGET),
        Err(Rejection::Context)
    );
    assert_eq!(
        check_context(&bytes, expected(&graph), LOCK, "wasm32-unknown-unknown"),
        Err(Rejection::Context)
    );
}

#[test]
fn declared_and_projected_graphs_are_not_complete_build_inputs() {
    for name in ["declared", "projected"] {
        let graph = fixture(name);
        assert_eq!(
            check_context(&canonical(&graph), expected(&graph), LOCK, TARGET),
            Err(Rejection::Scope)
        );
    }
}

#[test]
fn absent_artifact_identity_rejects_even_with_matching_digest() {
    let mut graph = fixture("diamond");
    if let DependencyGraphData::Resolved { nodes, .. } = &mut graph.graph {
        nodes.first_mut().expect("node").artifact_digest = None;
    }
    let graph = graph
        .finalize()
        .expect("graph allows missing artifact identity");
    assert_eq!(
        check_context(&canonical(&graph), expected(&graph), LOCK, TARGET),
        Err(Rejection::MissingArtifact)
    );
}

#[test]
fn canonical_wire_bytes_are_required() {
    let graph = fixture("diamond");
    let mut bytes = canonical(&graph);
    bytes.push(b' ');
    assert_eq!(
        check_context(&bytes, expected(&graph), LOCK, TARGET),
        Err(Rejection::InvalidDocument)
    );
}

#[test]
fn registry_identity_is_not_an_alias() {
    let graph = fixture("duplicate-registries");
    let mut offered = graph.clone();
    if let DependencyGraphData::Resolved { nodes, edges, .. } = &mut offered.graph {
        let a = nodes
            .iter()
            .find(|node| node.id.name == "util")
            .expect("util fixture")
            .id
            .clone();
        nodes.retain(|node| node.id != a);
        edges.retain(|edge| edge.from != a && edge.to != a);
    }
    let offered = offered.finalize().expect("valid different graph");
    assert_eq!(
        check_context(&canonical(&offered), expected(&graph), LOCK, TARGET),
        Err(Rejection::Context)
    );
}
