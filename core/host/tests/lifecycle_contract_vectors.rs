//! 校验 Rust Host 生命周期结算与私有文件有界读取，与跨语言共享向量
//! `schemas/host-lifecycle-contract-vectors.json` 保持完全一致。

use serde::Deserialize;
use serde_json::Value;
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::PathBuf;
use std::sync::mpsc;
use std::time::Duration;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LifecycleContractVectors {
    completed_stop: Vec<SettledRefusalCase>,
    settled_refusal: Vec<SettledRefusalCase>,
}

#[derive(Deserialize)]
struct SettledRefusalCase {
    name: String,
    receipt: Value,
    expected: bool,
}

#[test]
fn settled_refusal_matches_shared_lifecycle_contract_vectors() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let vectors_path = manifest_dir
        .join("../../schemas/host-lifecycle-contract-vectors.json")
        .canonicalize()
        .expect("schemas/host-lifecycle-contract-vectors.json must exist");
    let raw = std::fs::read_to_string(&vectors_path).expect("read lifecycle contract vectors");
    let parsed: LifecycleContractVectors =
        serde_json::from_str(&raw).expect("parse lifecycle contract vectors");
    assert!(
        !parsed.settled_refusal.is_empty(),
        "settledRefusal vectors must not be empty"
    );

    assert!(!parsed.completed_stop.is_empty());
    for case in parsed.completed_stop {
        assert_eq!(
            areal_host::completed_stop(&case.receipt),
            case.expected,
            "{}",
            case.name
        );
    }
    for case in parsed.settled_refusal {
        let actual = areal_host::settled_refusal(&case.receipt);
        assert_eq!(
            actual, case.expected,
            "settled_refusal contract mismatch for case `{}`",
            case.name
        );
    }
}

#[test]
fn private_storage_read_enforces_nonblocking_bounded_regular_file_contract() {
    let dir = tempfile::tempdir().expect("create tempdir");

    // 1. 拒绝符号链接（O_NOFOLLOW）
    let target = dir.path().join("target.json");
    std::fs::write(&target, b"{}").expect("write target");
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).expect("chmod 600");
    let link = dir.path().join("symlink.json");
    symlink(&target, &link).expect("create symlink");
    assert!(
        areal_local_service::storage::read::<Value>(&link).is_err(),
        "symlink must be rejected"
    );

    // 2. 拒绝权限过宽（0644）
    let loose = dir.path().join("loose.json");
    std::fs::write(&loose, b"{}").expect("write loose");
    std::fs::set_permissions(&loose, std::fs::Permissions::from_mode(0o644)).expect("chmod 644");
    assert!(
        areal_local_service::storage::read::<Value>(&loose).is_err(),
        "group/world readable file must be rejected"
    );

    // 3. 拒绝超过 256 KiB 的超大文件
    let oversized = dir.path().join("oversized.json");
    std::fs::write(&oversized, vec![b' '; 256 * 1024 + 8]).expect("write oversized");
    std::fs::set_permissions(&oversized, std::fs::Permissions::from_mode(0o600))
        .expect("chmod 600");
    assert!(
        areal_local_service::storage::read::<Value>(&oversized).is_err(),
        "file > 256 KiB must be rejected"
    );

    // 4. 无写端 FIFO 必须通过 O_NONBLOCK 立即失败而不挂死（独立线程计时守卫）
    let fifo = dir.path().join("unwritten.fifo");
    let c_fifo = CString::new(fifo.as_os_str().as_bytes()).expect("fifo CString");
    let mk_rc = unsafe { libc::mkfifo(c_fifo.as_ptr(), 0o600) };
    assert_eq!(mk_rc, 0, "mkfifo failed");
    let fifo_for_thread = fifo.clone();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let res = areal_local_service::storage::read::<Value>(&fifo_for_thread);
        let _ = tx.send(res.is_err());
    });
    let rejected = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("reading unwritten FIFO must fail immediately via O_NONBLOCK instead of hanging");
    assert!(rejected, "FIFO must be rejected as non-regular file");
}
