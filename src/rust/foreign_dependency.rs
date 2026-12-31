//! Preliminary resolved Maven/NuGet graph contract.
//! Native resolvers remain authoritative for version selection and asset selection.
//! Validation here checks structural consistency, not resolver completeness or trust.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const FOREIGN_GRAPH_SCHEMA_V1: &str = "zed.foreign-dependency-graph/v1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ForeignEcosystem {
    Maven,
    Nuget,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignArtifact {
    pub sha256: String,
    pub size: u64,
}

impl ForeignArtifact {
    pub fn verify_bytes(&self, bytes: &[u8]) -> bool {
        self.size > 0
            && self.size == bytes.len() as u64
            && self.sha256 == hex::encode(Sha256::digest(bytes))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignNode {
    // Maven: group:artifact:type[:classifier]; NuGet: normalized lowercase ID.
    pub coordinate: String,
    pub version: String,
    // Logical configured registry identity, not a URL or credential.
    pub registry_id: String,
    pub artifact: ForeignArtifact,
    pub dependencies: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignGraph {
    pub schema: String,
    pub ecosystem: ForeignEcosystem,
    // One resolver target per graph (e.g. JDK 25 or .NET TFM/RID).
    pub target: String,
    pub resolver_version: String,
    pub roots: BTreeSet<String>,
    pub nodes: BTreeMap<String, ForeignNode>,
}

fn token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn coordinate_valid(ecosystem: ForeignEcosystem, s: &str) -> bool {
    match ecosystem {
        ForeignEcosystem::Maven => {
            let parts: Vec<_> = s.split(':').collect();
            (parts.len() == 3 || parts.len() == 4) && parts.into_iter().all(token)
        }
        ForeignEcosystem::Nuget => token(s) && s == s.to_ascii_lowercase(),
    }
}

// NuGet's exact project.assets.json target key may include TFM/RID.
fn target_valid(ecosystem: ForeignEcosystem, target: &str) -> bool {
    match ecosystem {
        ForeignEcosystem::Maven => token(target),
        ForeignEcosystem::Nuget => match target.split_once('/') {
            Some((tfm, rid)) => token(tfm) && token(rid),
            None => token(target),
        },
    }
}

fn exact_version(s: &str) -> bool {
    token(s)
        && s.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && !s.to_ascii_lowercase().contains("snapshot")
}

impl ForeignGraph {
    /// Structural checks for the initial restricted exact-version subset.
    /// Does not authenticate the resolver or prove it included every dependency.
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.schema != FOREIGN_GRAPH_SCHEMA_V1 {
            return Err("unsupported foreign graph schema");
        }
        if !target_valid(self.ecosystem, &self.target) || !exact_version(&self.resolver_version) {
            return Err("invalid target or resolver pin");
        }
        if self.roots.is_empty() || self.nodes.len() > 50_000 {
            return Err("empty or oversized graph");
        }
        let mut edge_count = 0usize;
        for (key, node) in &self.nodes {
            if key != &node.coordinate
                || !coordinate_valid(self.ecosystem, key)
                || !exact_version(&node.version)
                || !token(&node.registry_id)
            {
                return Err("invalid foreign package identity");
            }
            if node.artifact.size == 0
                || node.artifact.sha256.len() != 64
                || !node
                    .artifact
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            {
                return Err("invalid artifact identity");
            }
            edge_count = edge_count.saturating_add(node.dependencies.len());
            if edge_count > 500_000 {
                return Err("too many dependency edges");
            }
            if node
                .dependencies
                .iter()
                .any(|dep| !self.nodes.contains_key(dep))
            {
                return Err("dangling dependency edge");
            }
        }
        let mut visited = BTreeSet::new();
        let mut pending: Vec<&String> = self.roots.iter().collect();
        while let Some(key) = pending.pop() {
            if visited.insert(key) {
                let node = self.nodes.get(key).ok_or("missing root")?;
                pending.extend(node.dependencies.iter());
            }
        }
        if visited.len() != self.nodes.len() {
            return Err("unreachable dependency node");
        }
        Ok(())
    }

    /// Stable for a given graph; no claim of cross-language canonical JSON.
    pub fn canonical_bytes(&self) -> Result<Vec<u8>, &'static str> {
        self.validate()?;
        serde_json::to_vec(self).map_err(|_| "serialization failed")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn graph(ecosystem: ForeignEcosystem) -> ForeignGraph {
        let coordinate = match ecosystem {
            ForeignEcosystem::Maven => "org.example:demo:jar",
            ForeignEcosystem::Nuget => "example.demo",
        }
        .to_string();
        let node = ForeignNode {
            coordinate: coordinate.clone(),
            version: "1.2.3".into(),
            registry_id: "fixture".into(),
            artifact: ForeignArtifact {
                sha256: hex::encode(Sha256::digest(b"fixture")),
                size: 7,
            },
            dependencies: BTreeSet::new(),
        };
        ForeignGraph {
            schema: FOREIGN_GRAPH_SCHEMA_V1.into(),
            ecosystem,
            target: "linux-x64".into(),
            resolver_version: "3.9.9".into(),
            roots: BTreeSet::from([coordinate.clone()]),
            nodes: BTreeMap::from([(coordinate, node)]),
        }
    }

    #[test]
    fn both_ecosystems_round_trip_and_verify() {
        for ecosystem in [ForeignEcosystem::Maven, ForeignEcosystem::Nuget] {
            let g = graph(ecosystem);
            let bytes = g.canonical_bytes().unwrap();
            let parsed: ForeignGraph = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(g, parsed);
            assert_eq!(bytes, parsed.canonical_bytes().unwrap());
            let artifact = &g.nodes.values().next().unwrap().artifact;
            assert!(artifact.verify_bytes(b"fixture"));
            assert!(!artifact.verify_bytes(b"changed"));
        }
    }

    #[test]
    fn rejects_unresolved_edges_and_floating_versions() {
        let mut g = graph(ForeignEcosystem::Maven);
        g.nodes
            .values_mut()
            .next()
            .unwrap()
            .dependencies
            .insert("missing".into());
        assert!(g.validate().is_err());
        let mut g = graph(ForeignEcosystem::Maven);
        g.nodes.values_mut().next().unwrap().version = "1.0-SNAPSHOT".into();
        assert!(g.validate().is_err());
        let mut g = graph(ForeignEcosystem::Nuget);
        g.nodes.values_mut().next().unwrap().version = "[1.0,2.0)".into();
        assert!(g.validate().is_err());
    }

    // Exhaust every directed graph over three nodes (including self edges)
    // and every nonempty root set. Floyd-Warshall is independent of the
    // production stack traversal; cycles are valid when fully reachable.
    #[test]
    fn graph_closure_exhaustive_three_nodes() {
        const IDS: [&str; 3] = ["example.a", "example.b", "example.c"];
        let template = graph(ForeignEcosystem::Nuget);
        let artifact = template.nodes.values().next().unwrap().artifact.clone();
        let mut cases = 0;
        for edges in 0usize..512 {
            let nodes = IDS
                .iter()
                .enumerate()
                .map(|(i, id)| {
                    let dependencies = IDS
                        .iter()
                        .enumerate()
                        .filter(|(j, _)| edges & (1 << (i * 3 + j)) != 0)
                        .map(|(_, dep)| (*dep).to_string())
                        .collect();
                    (
                        (*id).to_string(),
                        ForeignNode {
                            coordinate: (*id).to_string(),
                            version: "1.0.0".into(),
                            registry_id: "fixture".into(),
                            artifact: artifact.clone(),
                            dependencies,
                        },
                    )
                })
                .collect::<BTreeMap<_, _>>();
            let mut reach = [[false; 3]; 3];
            for (i, row) in reach.iter_mut().enumerate() {
                for (j, cell) in row.iter_mut().enumerate() {
                    *cell = i == j || edges & (1 << (i * 3 + j)) != 0;
                }
            }
            for k in 0..3 {
                let through = reach[k];
                for row in &mut reach {
                    if row[k] {
                        for (cell, reachable) in row.iter_mut().zip(through) {
                            *cell |= reachable;
                        }
                    }
                }
            }
            for roots in 1usize..8 {
                let expected = (0..3).all(|j| (0..3).any(|i| roots & (1 << i) != 0 && reach[i][j]));
                let mut candidate = template.clone();
                candidate.nodes = nodes.clone();
                candidate.roots = IDS
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| roots & (1 << i) != 0)
                    .map(|(_, id)| (*id).to_string())
                    .collect();
                assert_eq!(candidate.validate().is_ok(), expected);
                cases += 1;
            }
        }
        assert_eq!(cases, 3584);
    }

    #[test]
    fn rejects_missing_root_and_unknown_schema() {
        let mut g = graph(ForeignEcosystem::Nuget);
        g.roots = BTreeSet::from(["missing".into()]);
        assert!(g.validate().is_err());
        let mut g = graph(ForeignEcosystem::Nuget);
        g.schema = "future".into();
        assert!(g.validate().is_err());
    }
}

/// A portable compiler input plan, distinct from local filesystem materialization.
/// The installer must verify the package archive and the selected member bytes
/// before exposing any of these assets to a compiler.
pub const FOREIGN_COMPILER_PLAN_SCHEMA_V1: &str = "zed.foreign-compiler-plan/v1";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignCompilerAsset {
    pub package: String,
    /// None for a Maven JAR; a normalized archive member for a NuGet asset.
    pub member: Option<String>,
    pub artifact: ForeignArtifact,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignCompilerPlan {
    pub schema: String,
    pub graph_sha256: String,
    pub ecosystem: ForeignEcosystem,
    pub target: String,
    pub toolchain_version: String,
    /// Resolver order is significant; do not sort these arrays.
    pub compile: Vec<ForeignCompilerAsset>,
    pub runtime: Vec<ForeignCompilerAsset>,
    pub native: Vec<ForeignCompilerAsset>,
}

fn valid_member(member: &str) -> bool {
    !member.is_empty()
        && member.len() <= 4096
        && member
            .split('/')
            .all(|part| token(part) && !part.ends_with('.'))
}

fn valid_artifact_identity(artifact: &ForeignArtifact) -> bool {
    artifact.size > 0
        && artifact.sha256.len() == 64
        && artifact
            .sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl ForeignCompilerPlan {
    /// Stable bytes for a separately trusted lock to pin, including asset order.
    pub fn canonical_bytes(
        &self,
        graph: &ForeignGraph,
        expected_target: &str,
        expected_toolchain: &str,
    ) -> Result<Vec<u8>, &'static str> {
        self.validate(graph, expected_target, expected_toolchain)?;
        serde_json::to_vec(self).map_err(|_| "compiler plan serialization failed")
    }

    /// Bind this plan to a previously verified graph and the requested compiler
    /// target/toolchain. This is structural validation, not archive extraction,
    /// resolver attestation, AOT certification, or authorization to execute code.
    pub fn validate(
        &self,
        graph: &ForeignGraph,
        expected_target: &str,
        expected_toolchain: &str,
    ) -> Result<(), &'static str> {
        let graph_bytes = graph.canonical_bytes()?;
        if self.schema != FOREIGN_COMPILER_PLAN_SCHEMA_V1
            || self.graph_sha256 != hex::encode(Sha256::digest(graph_bytes))
            || self.ecosystem != graph.ecosystem
            || self.target != graph.target
            || self.target != expected_target
            || !exact_version(&self.toolchain_version)
            || self.toolchain_version != expected_toolchain
        {
            return Err("compiler plan identity mismatch");
        }
        if self.compile.is_empty() {
            return Err("missing compile assets");
        }
        let mut count = 0usize;
        let mut identities = BTreeMap::new();
        for assets in [&self.compile, &self.runtime, &self.native] {
            count = count.saturating_add(assets.len());
            if count > 100_000 {
                return Err("too many compiler assets");
            }
            let mut seen = BTreeSet::new();
            for asset in assets {
                let node = graph
                    .nodes
                    .get(&asset.package)
                    .ok_or("unknown asset package")?;
                let key = (&asset.package, &asset.member);
                if !seen.insert(key) || !valid_artifact_identity(&asset.artifact) {
                    return Err("duplicate or invalid compiler asset");
                }
                match self.ecosystem {
                    ForeignEcosystem::Maven => {
                        if asset.member.is_some() || asset.artifact != node.artifact {
                            return Err("Maven artifact mismatch");
                        }
                    }
                    ForeignEcosystem::Nuget => {
                        if !asset.member.as_deref().is_some_and(valid_member) {
                            return Err("invalid NuGet archive member");
                        }
                    }
                }
                if identities
                    .insert(key, &asset.artifact)
                    .is_some_and(|prior| prior != &asset.artifact)
                {
                    return Err("compiler asset identity drift");
                }
            }
        }
        if self.ecosystem == ForeignEcosystem::Maven && !self.native.is_empty() {
            return Err("Maven native assets outside initial subset");
        }
        Ok(())
    }
}

/// Candidate trusted lock pin for one foreign target. Not yet a deployed
/// Lockfile field; old readers must not silently ignore foreign pins.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForeignLockPin {
    pub ecosystem: ForeignEcosystem,
    pub target: String,
    pub toolchain_version: String,
    pub graph_sha256: String,
    pub compiler_plan_sha256: String,
}

impl ForeignLockPin {
    /// Resolve/update only: derive the pin from a validated selection.
    pub fn from_resolution(
        graph: &ForeignGraph,
        plan: &ForeignCompilerPlan,
        expected_target: &str,
        expected_toolchain: &str,
    ) -> Result<Self, &'static str> {
        let graph_sha256 = hex::encode(Sha256::digest(graph.canonical_bytes()?));
        let plan_bytes = plan.canonical_bytes(graph, expected_target, expected_toolchain)?;
        Ok(Self {
            ecosystem: graph.ecosystem,
            target: expected_target.into(),
            toolchain_version: expected_toolchain.into(),
            graph_sha256,
            compiler_plan_sha256: hex::encode(Sha256::digest(plan_bytes)),
        })
    }

    /// Frozen admission: self must originate from a trusted committed lock,
    /// not the incoming plan. Does not verify materialized bytes.
    pub fn verify(
        &self,
        graph: &ForeignGraph,
        plan: &ForeignCompilerPlan,
        expected_target: &str,
        expected_toolchain: &str,
    ) -> Result<(), &'static str> {
        let observed = Self::from_resolution(graph, plan, expected_target, expected_toolchain)?;
        if &observed != self {
            return Err("foreign lock pin mismatch");
        }
        Ok(())
    }
}

#[cfg(test)]
mod compiler_plan_tests {
    use super::*;

    fn fixture(ecosystem: ForeignEcosystem) -> (ForeignGraph, ForeignCompilerPlan) {
        let package = match ecosystem {
            ForeignEcosystem::Maven => "org.example:demo:jar",
            ForeignEcosystem::Nuget => "example.demo",
        }
        .to_string();
        let artifact = ForeignArtifact {
            sha256: hex::encode(Sha256::digest(b"archive")),
            size: 7,
        };
        let graph = ForeignGraph {
            schema: FOREIGN_GRAPH_SCHEMA_V1.into(),
            ecosystem,
            target: "linux-x64".into(),
            resolver_version: "3.9.9".into(),
            roots: BTreeSet::from([package.clone()]),
            nodes: BTreeMap::from([(
                package.clone(),
                ForeignNode {
                    coordinate: package.clone(),
                    version: "1.2.3".into(),
                    registry_id: "fixture".into(),
                    artifact: artifact.clone(),
                    dependencies: BTreeSet::new(),
                },
            )]),
        };
        let asset = ForeignCompilerAsset {
            package,
            member: match ecosystem {
                ForeignEcosystem::Maven => None,
                ForeignEcosystem::Nuget => Some("lib/net10.0/Demo.dll".into()),
            },
            artifact,
        };
        let plan = ForeignCompilerPlan {
            schema: FOREIGN_COMPILER_PLAN_SCHEMA_V1.into(),
            graph_sha256: hex::encode(Sha256::digest(graph.canonical_bytes().unwrap())),
            ecosystem,
            target: graph.target.clone(),
            toolchain_version: "25.0.1".into(),
            compile: vec![asset.clone()],
            runtime: vec![asset],
            native: vec![],
        };
        (graph, plan)
    }

    #[test]
    fn accepts_bound_plan_and_preserves_role_order() {
        for ecosystem in [ForeignEcosystem::Maven, ForeignEcosystem::Nuget] {
            let (graph, plan) = fixture(ecosystem);
            assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_ok());
            let bytes = serde_json::to_vec(&plan).unwrap();
            let parsed: ForeignCompilerPlan = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(parsed, plan);
        }
        let (graph, mut plan) = fixture(ForeignEcosystem::Nuget);
        let mut second = plan.compile[0].clone();
        second.member = Some("lib/net10.0/Second.dll".into());
        plan.compile.push(second);
        assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_ok());
        let original = serde_json::to_vec(&plan).unwrap();
        plan.compile.reverse();
        assert_ne!(original, serde_json::to_vec(&plan).unwrap());
    }

    #[test]
    fn lock_pin_binds_ordered_assets_and_graph() {
        let (mut graph, mut plan) = fixture(ForeignEcosystem::Nuget);
        let mut second = plan.compile[0].clone();
        second.member = Some("lib/net10.0/Second.dll".into());
        plan.compile.push(second);
        let pin = ForeignLockPin::from_resolution(&graph, &plan, "linux-x64", "25.0.1").unwrap();
        let saved = pin.clone();
        assert!(pin.verify(&graph, &plan, "linux-x64", "25.0.1").is_ok());
        plan.compile.reverse();
        assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_ok());
        assert!(pin.verify(&graph, &plan, "linux-x64", "25.0.1").is_err());
        plan.compile.reverse();
        assert!(pin.verify(&graph, &plan, "win-x64", "25.0.1").is_err());
        assert!(pin.verify(&graph, &plan, "linux-x64", "25.0.2").is_err());
        graph.nodes.values_mut().next().unwrap().version = "1.2.4".into();
        plan.graph_sha256 = hex::encode(Sha256::digest(graph.canonical_bytes().unwrap()));
        assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_ok());
        assert!(pin.verify(&graph, &plan, "linux-x64", "25.0.1").is_err());
        assert_eq!(pin, saved);
    }

    #[test]
    fn rejects_target_toolchain_and_graph_drift() {
        let (mut graph, plan) = fixture(ForeignEcosystem::Maven);
        assert!(plan.validate(&graph, "win-x64", "25.0.1").is_err());
        assert!(plan.validate(&graph, "linux-x64", "25.0.2").is_err());
        graph.nodes.values_mut().next().unwrap().version = "1.2.4".into();
        assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_err());
    }

    #[test]
    fn rejects_mismatched_maven_bytes_and_duplicate_assets() {
        let (graph, mut plan) = fixture(ForeignEcosystem::Maven);
        plan.compile[0].artifact.size += 1;
        assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_err());
        let (graph, mut plan) = fixture(ForeignEcosystem::Maven);
        plan.compile.push(plan.runtime[0].clone());
        assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_err());
    }

    #[test]
    fn rejects_invalid_members_and_cross_role_identity_drift() {
        let (graph, original) = fixture(ForeignEcosystem::Nuget);
        for member in ["", "/absolute.dll", "lib/../Demo.dll", "lib//Demo.dll"] {
            let mut plan = original.clone();
            plan.compile[0].member = Some(member.into());
            assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_err());
        }
        let mut plan = original;
        plan.runtime[0].artifact.size += 1;
        assert!(plan.validate(&graph, "linux-x64", "25.0.1").is_err());
    }
}

#[cfg(test)]
mod target_key_tests {
    use super::*;

    #[test]
    fn accepts_exact_nuget_tfm_rid_but_not_ambiguous_keys() {
        assert!(target_valid(ForeignEcosystem::Nuget, "net10.0/linux-x64"));
        assert!(target_valid(ForeignEcosystem::Nuget, "net10.0"));
        for target in ["net10.0/", "/linux-x64", "net10.0/../linux-x64"] {
            assert!(!target_valid(ForeignEcosystem::Nuget, target));
        }
        assert!(!target_valid(ForeignEcosystem::Maven, "net10.0/linux-x64"));
    }
}
