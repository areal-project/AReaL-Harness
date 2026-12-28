//! 独立只读历史导出；不发现 Host、不建立项目服务、不恢复或结算原操作。
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use areal_protocol::service::Service;
use fs2::FileExt;
use std::{
    fs::{File, OpenOptions},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

pub struct HistorySnapshot {
    pub conversation: areal_engine::PersistedConversation,
    pub service_generation: String,
    pub data_dir: std::path::PathBuf,
    pub workspace: std::path::PathBuf,
}

fn lock(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o022 == 0,
        "untrusted history lock"
    );
    file.try_lock_exclusive().map_err(|_| {
        crate::wire::error(
            "RESOURCE_BUSY",
            "project history is currently owned; no snapshot was read",
        )
    })?;
    Ok(file)
}

pub fn read_history_snapshot(descriptor: &Path, thread: &str) -> Result<HistorySnapshot> {
    ensure!(
        descriptor
            .file_name()
            .is_some_and(|name| name == "service.json"),
        "expected original service.json"
    );
    let directory = descriptor.parent().context("service directory missing")?;
    ensure!(
        directory.canonicalize()? == directory,
        "service directory must be canonical and not symlinked"
    );
    let startup = lock(&directory.join("start.lock"))?;
    let service: Service = storage::read(descriptor)?;
    let root = &service.identity.data_dir;
    let workspace = &service.identity.workspace;
    ensure!(
        root.canonicalize()? == *root && workspace.canonicalize()? == *workspace,
        "history identity paths must be canonical"
    );
    ensure!(
        service.identity.protocol_version == 1
            && service.identity.service_id
                == storage::digest(root.as_os_str().as_encoded_bytes())[..24]
            && directory
                .file_name()
                .is_some_and(|name| name == service.identity.service_id.as_str()),
        "service identity mismatch"
    );
    let service_lock = lock(&root.join("service.lock"))?;
    let owner = lock(&root.join("owner.lock"))?;
    ensure!(
        storage::read::<std::path::PathBuf>(&root.join("service-workspace"))? == *workspace,
        "workspace binding mismatch"
    );
    let conversation = areal_engine::PersistedConversation::read(root, workspace, thread)?;
    ensure!(
        serde_json::to_value(storage::read::<Service>(descriptor)?)?
            == serde_json::to_value(&service)?,
        "service changed during snapshot"
    );
    for (path, file) in [
        (directory.join("start.lock"), &startup),
        (root.join("service.lock"), &service_lock),
        (root.join("owner.lock"), &owner),
    ] {
        let held = file.metadata()?;
        let named = std::fs::symlink_metadata(path)?;
        ensure!(
            named.is_file() && held.dev() == named.dev() && held.ino() == named.ino(),
            "history lock changed during snapshot"
        );
    }
    Ok(HistorySnapshot {
        conversation,
        service_generation: service.identity.generation,
        data_dir: root.clone(),
        workspace: workspace.clone(),
    })
}
