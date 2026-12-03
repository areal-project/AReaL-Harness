//! 校验 Rust `uuid::Uuid::parse_str` 与跨语言共享向量 `schemas/host-uuid-contract-vectors.json` 完全一致。

use serde::Deserialize;
use std::path::PathBuf;

#[derive(Deserialize)]
struct VectorFile {
    vectors: Vec<UuidVector>,
}

#[derive(Deserialize)]
struct UuidVector {
    name: String,
    input: String,
    valid: bool,
}

#[test]
fn host_uuid_parse_matches_shared_contract_vectors() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let vectors_path = manifest_dir
        .join("../../schemas/host-uuid-contract-vectors.json")
        .canonicalize()
        .expect("schemas/host-uuid-contract-vectors.json must exist");
    let raw = std::fs::read_to_string(&vectors_path).expect("read uuid contract vectors");
    let parsed: VectorFile = serde_json::from_str(&raw).expect("parse uuid contract vectors");
    assert!(!parsed.vectors.is_empty(), "vectors must not be empty");

    for case in parsed.vectors {
        let actual = uuid::Uuid::parse_str(&case.input).is_ok();
        assert_eq!(
            actual, case.valid,
            "uuid contract mismatch for case `{}` (input: {:?})",
            case.name, case.input
        );
    }
}
