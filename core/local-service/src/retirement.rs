//! 仅观察已有的生命周期锁。不能调用会创建锁或重新取得启动门的状态接口。
pub use crate::project::engine_generation_present;
use crate::storage;
use anyhow::{Result, ensure};
use fs2::FileExt;
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};
use std::{io::ErrorKind, os::unix::fs::FileTypeExt};

fn pin(path: &Path, dir: bool) -> Result<Value> {
    pin_for_owner(path, dir, unsafe { libc::geteuid() })
}

fn pin_for_owner(path: &Path, dir: bool, uid: u32) -> Result<Value> {
    let mut prefix = PathBuf::new();
    for component in path.components() {
        prefix.push(component);
        ensure!(
            !fs::symlink_metadata(&prefix)?.is_symlink(),
            "linked launch path"
        );
    }
    let meta = fs::symlink_metadata(path)?;
    ensure!(
        meta.uid() == uid
            && if dir {
                meta.is_dir()
            } else {
                meta.is_file() && meta.nlink() == 1
            },
        "untrusted launch path"
    );
    ensure!(
        path.is_absolute() && path.canonicalize()? == path,
        "noncanonical launch path"
    );
    Ok(json!([meta.dev(), meta.ino()]))
}

fn paths(registry: &Path, data: &Path) -> [PathBuf; 3] {
    [
        registry.join("start.lock"),
        data.join("service.lock"),
        data.join("owner.lock"),
    ]
}

pub fn snapshot(registry: &Path, data: &Path, workspace: &Path) -> Result<Value> {
    let locks = paths(registry, data);
    Ok(
        json!({"registry":pin(registry,true)?,"data":pin(data,true)?,"workspace":pin(workspace,true)?,
        "start":pin(&locks[0],false)?,"service":pin(&locks[1],false)?,"owner":pin(&locks[2],false)?}),
    )
}

pub struct RetirementLocks {
    files: Vec<(File, PathBuf)>,
    registry: PathBuf,
    data: PathBuf,
    workspace: PathBuf,
    pub pins: Value,
    stopped_service: Option<String>,
    check_data: fn(&Path) -> Result<()>,
}

// 旧桌面的数据目录受 umask 影响。只读核验原路径，不收窄权限，也不改变新目录的要求。
fn check_remapped_data(data: &Path) -> Result<()> {
    let meta = fs::symlink_metadata(data)?;
    ensure!(
        meta.is_dir() && meta.uid() == unsafe { libc::geteuid() } && meta.mode() & 0o7002 == 0,
        "untrusted former data directory"
    );
    Ok(())
}

fn absent(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
        Ok(_) => anyhow::bail!("launch evidence still present"),
    }
}

impl RetirementLocks {
    pub fn acquire(registry: &Path, data: &Path, workspace: &Path) -> Result<Self> {
        Self::acquire_inner(registry, data, workspace, None, storage::check_private_dir)
    }
    /// 调度切换允许服务在完全清理后保留同一绑定的停止证明。普通退役仍要求登记消失。
    pub fn acquire_for_schedule(
        registry: &Path,
        data: &Path,
        workspace: &Path,
        service_id: &str,
    ) -> Result<Self> {
        Self::acquire_inner(
            registry,
            data,
            workspace,
            Some(service_id.to_owned()),
            storage::check_private_dir,
        )
    }
    pub fn acquire_for_remapped_stop(
        registry: &Path,
        data: &Path,
        workspace: &Path,
        service_id: &str,
    ) -> Result<Self> {
        Self::acquire_inner(
            registry,
            data,
            workspace,
            Some(service_id.to_owned()),
            check_remapped_data,
        )
    }
    fn acquire_inner(
        registry: &Path,
        data: &Path,
        workspace: &Path,
        stopped_service: Option<String>,
        check_data: fn(&Path) -> Result<()>,
    ) -> Result<Self> {
        let pins = snapshot(registry, data, workspace)?;
        storage::check_private_dir(registry)?;
        check_data(data)?;
        let mut files = Vec::new();
        for path in paths(registry, data) {
            let file = if path == data.join("owner.lock") {
                storage::open_store_lock(data, false)?
            } else {
                storage::open_private(&path, false)?
            };
            file.try_lock_exclusive()?;
            storage::check_lock_identity(&file, &path)?;
            files.push((file, path));
        }
        let held = Self {
            files,
            registry: registry.into(),
            data: data.into(),
            workspace: workspace.into(),
            pins,
            stopped_service,
            check_data,
        };
        held.verify()?;
        Ok(held)
    }
    pub fn verify(&self) -> Result<()> {
        let dir = &self.registry;
        storage::check_private_dir(dir)?;
        (self.check_data)(&self.data)?;
        for (file, path) in &self.files {
            storage::check_lock_identity(file, path)?;
        }
        ensure!(
            self.pins == snapshot(dir, &self.data, &self.workspace)?,
            "launch identity changed"
        );
        if let Some(bound) =
            storage::read_optional::<PathBuf>(&self.data.join("service-workspace"))?
        {
            ensure!(bound == self.workspace, "workspace changed");
        }
        verify_registry(
            dir,
            self.stopped_service
                .as_deref()
                .map(|id| (id, self.data.as_path(), self.workspace.as_path())),
        )
    }
}
pub fn verify_dead_socket(path: &Path, meta: &fs::Metadata) -> Result<()> {
    // 非阻塞探测。监听队列已满、权限错误、连接尚在建立等都不能证明监听者已经退出。
    ensure!(
        meta.file_type().is_socket()
            && meta.uid() == unsafe { libc::geteuid() }
            && tokio::runtime::Handle::try_current().is_ok()
            && matches!(tokio::net::UnixStream::connect(path).now_or_never(),
                Some(Err(e)) if e.kind() == ErrorKind::ConnectionRefused)
            && fs::symlink_metadata(path)
                .is_ok_and(|after| after.dev() == meta.dev() && after.ino() == meta.ino()),
        "live or unverifiable socket"
    );
    Ok(())
}

fn absent_or_dead(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) => verify_dead_socket(path, &meta),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// 调用方须持有启动、服务和 Store 三把锁，且在提交前再次校验。
pub fn verify_registry(dir: &Path, stopped: Option<(&str, &Path, &Path)>) -> Result<()> {
    verify_registry_inner(dir, stopped, false)
}

/// 切换只需要证明原代不能再写入。崩溃描述按已停止观察，不改原件或补造清理回执。
pub fn verify_cutover_registry(dir: &Path, id: &str, data: &Path, workspace: &Path) -> Result<()> {
    verify_registry_inner(dir, Some((id, data, workspace)), true)
}

pub fn process_gone(pid: u32) -> bool {
    pid > 1
        && pid <= i32::MAX as u32
        && unsafe { libc::kill(pid as i32, 0) } == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

fn verify_registry_inner(
    dir: &Path,
    stopped: Option<(&str, &Path, &Path)>,
    cutover: bool,
) -> Result<()> {
    let mut retired = None;
    let path = dir.join("service.json");
    if let Some((id, data, workspace)) = stopped {
        if let Some(service) = storage::read_optional::<areal_protocol::service::Service>(&path)? {
            if cutover
                && service.state == areal_protocol::service::State::Ready
                && process_gone(service.host_pid)
                && process_gone(service.core_pid)
                && matches!(workspace.symlink_metadata(), Err(e) if e.kind() == ErrorKind::NotFound)
                && (data.symlink_metadata().is_ok_and(|m| m.is_dir())
                    || matches!(data.symlink_metadata(), Err(e) if e.kind() == ErrorKind::NotFound))
            {
                retired = Some(service.identity.generation.clone());
            }
            ensure!(
                (service.state == areal_protocol::service::State::Stopped || retired.is_some())
                    && service.identity.service_id == id
                    && service.identity.workspace == workspace
                    && service.identity.data_dir == data
                    && !service.identity.generation.is_empty(),
                "unconfirmed schedule shutdown"
            );
        } else {
            absent(&path)?;
        }
    } else {
        absent(&path)?;
    }
    for name in ["replacement.json", "recovery.json"] {
        absent(&dir.join(name))?;
    }
    absent_or_dead(&dir.join("control.sock"))?;
    let socket = storage::control_socket(dir)?;
    if !socket.starts_with(dir) {
        let parent = socket.parent().unwrap();
        match fs::symlink_metadata(parent) {
            Ok(_) => storage::check_private_dir(parent)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
        absent_or_dead(&socket)?;
    }
    for item in fs::read_dir(dir)? {
        let entry = item?;
        let name = entry.file_name();
        let name = name
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("invalid registry entry"))?;
        ensure!(
            !entry.file_type()?.is_symlink()
                && !name.starts_with(".tmp")
                && (name == "startup-cleanup.json"
                    || uuid::Uuid::parse_str(name).is_err()
                    || retired.as_deref() == Some(name)),
            "unresolved launch remnant"
        );
    }
    Ok(())
}

#[test]
fn inode_pin_rejects_foreign_uid() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap();
    let owner = fs::symlink_metadata(&path).unwrap().uid();
    pin_for_owner(&path, true, owner).unwrap();
    assert!(pin_for_owner(&path, true, owner.wrapping_add(1)).is_err());
}

#[test]
fn startup_cleanup_descriptor_is_accepted_as_missing_launch_evidence() {
    let root = tempfile::tempdir().unwrap();
    let base = root.path().canonicalize().unwrap();
    let registry = base.join("registry");
    let data = base.join("data");
    let workspace = base.join("workspace");
    storage::private_dir(&registry).unwrap();
    storage::private_dir(&data).unwrap();
    storage::private_dir(&workspace).unwrap();
    storage::open_private(&registry.join("start.lock"), true)
        .unwrap()
        .sync_all()
        .unwrap();
    storage::open_private(&data.join("service.lock"), true)
        .unwrap()
        .sync_all()
        .unwrap();
    storage::open_private(&data.join("owner.lock"), true)
        .unwrap()
        .sync_all()
        .unwrap();
    storage::write(
        &registry.join("startup-cleanup.json"),
        &serde_json::json!({
            "cleanupConfirmed": true
        }),
    )
    .unwrap();

    let locks = RetirementLocks::acquire(&registry, &data, &workspace).unwrap();
    locks.verify().unwrap();
}

#[tokio::test]
async fn owner_lock_mode_0644_and_only_refused_sockets_allow_retirement() -> Result<()> {
    use std::os::unix::{
        fs::{PermissionsExt, symlink},
        net::UnixListener,
    };
    let root = tempfile::tempdir_in("/tmp")?;
    let base = root.path().canonicalize()?;
    let dir = base.join("registry");
    let data = base.join("data");
    let workspace = base.join("workspace");
    for path in [&dir, &data, &workspace] {
        storage::private_dir(path)?;
    }
    for path in paths(&dir, &data) {
        storage::open_private(&path, true)?;
    }
    let acquire = || RetirementLocks::acquire_for_schedule(&dir, &data, &workspace, "id");
    let owner = data.join("owner.lock");
    fs::set_permissions(&owner, fs::Permissions::from_mode(0o644))?;
    acquire()?.verify()?;
    assert_eq!(owner.metadata()?.mode() & 0o777, 0o644);
    for (path, mode) in [
        (dir.join("start.lock"), 0o644),
        (data.join("service.lock"), 0o644),
        (owner, 0o664),
    ] {
        fs::set_permissions(&path, fs::Permissions::from_mode(mode))?;
        assert!(acquire().is_err());
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    let socket = dir.join("control.sock");
    let listener = UnixListener::bind(&socket)?;
    assert!(acquire().is_err());
    drop(listener);
    let held = acquire()?;
    held.verify()?;
    fs::rename(&socket, base.join("dead"))?;
    symlink(base.join("dead"), &socket)?;
    assert!(held.verify().is_err());
    Ok(())
}

#[test]
fn only_remapped_stop_accepts_readable_data_and_rechecks_mode() -> Result<()> {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let root = tempfile::tempdir()?;
    let base = root.path().canonicalize()?;
    let dir = base.join("registry");
    let data = base.join("data");
    let workspace = base.join("workspace");
    for path in [&dir, &data, &workspace] {
        storage::private_dir(path)?;
    }
    for path in paths(&dir, &data) {
        storage::open_private(&path, true)?;
    }
    let acquire = || RetirementLocks::acquire_for_remapped_stop(&dir, &data, &workspace, "id");
    for mode in [0o750, 0o755] {
        fs::set_permissions(&data, fs::Permissions::from_mode(mode))?;
        assert!(RetirementLocks::acquire_for_schedule(&dir, &data, &workspace, "id").is_err());
        assert!(RetirementLocks::acquire(&dir, &data, &workspace).is_err());
        let held = acquire()?;
        held.verify()?;
        assert_eq!(data.metadata()?.mode() & 0o7777, mode);
        fs::set_permissions(&data, fs::Permissions::from_mode(0o757))?;
        assert!(held.verify().is_err());
    }
    for mode in [0o757, 0o777, 0o1755] {
        fs::set_permissions(&data, fs::Permissions::from_mode(mode))?;
        assert!(acquire().is_err());
    }
    fs::set_permissions(&data, fs::Permissions::from_mode(0o755))?;
    let moved = base.join("moved");
    fs::rename(&data, &moved)?;
    symlink(&moved, &data)?;
    assert!(acquire().is_err());
    Ok(())
}
