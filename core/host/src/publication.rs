//! 持锁世代的发布目录。目录句柄固定写入位置；长路径回退共用父目录，清理还须核对本代 socket 身份。
use crate::service_run::socket_identity;
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use rustix::fs::{self, AtFlags, Mode, OFlags, RenameFlags};
use std::{
    fs::File,
    io::{ErrorKind, Write},
    os::unix::fs::{FileTypeExt, MetadataExt},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::net::{UnixListener, UnixStream};

fn same(file: &File, path: &Path) -> Result<()> {
    let m = file.metadata()?;
    ensure!(
        socket_identity(path)? == (m.dev(), m.ino()),
        "Host publication displaced"
    );
    Ok(())
}
#[derive(PartialEq)]
struct Previous {
    socket: Option<(u64, u64)>,
    descriptor: Option<(u64, u64, String)>,
}

pub(crate) struct Publication {
    previous: Option<Previous>,
    home: PathBuf,
    root: File,
    lock: File,
    directory: File,
    socket: PathBuf,
    parent: File,
    bound: Option<(u64, u64)>,
    binding: Option<(u64, u64)>,
    armed: bool,
}

fn directory(path: &Path) -> Result<File> {
    Ok(fs::open(
        path,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?
    .into())
}
impl Publication {
    pub fn new(home: &Path, lock: &File) -> Result<Self> {
        let dir = home.join("host");
        let socket = storage::control_socket(&dir)?;
        let parent = socket.parent().context("socket parent")?;
        storage::private_dir(parent)?;
        let this = Self {
            previous: None,
            home: home.into(),
            root: directory(home)?,
            lock: lock.try_clone()?,
            directory: directory(&dir)?,
            parent: directory(parent)?,
            socket,
            bound: None,
            binding: None,
            armed: true,
        };
        this.check()?;
        Ok(this)
    }
    fn check_owner(&self) -> Result<()> {
        same(&self.root, &self.home)?;
        same(&self.lock, &self.home.join("host.lock"))?;
        same(&self.directory, &self.home.join("host"))?;
        same(&self.parent, self.socket.parent().unwrap())?;
        Ok(())
    }
    pub fn check(&self) -> Result<()> {
        self.check_owner()?;
        if let Some(bound) = self.bound {
            ensure!(
                socket_identity(&self.socket)? == bound,
                "Host socket displaced"
            );
        }
        if let Some(id) = self.binding {
            ensure!(
                socket_identity(&self.home.join("host/auth-binding.json"))? == id,
                "Host authentication displaced"
            );
        }
        Ok(())
    }
    pub fn write(&self, name: &str, value: &impl serde::Serialize) -> Result<(u64, u64)> {
        self.check()?;
        let tmp = format!(".{}", uuid::Uuid::new_v4().simple());
        let mut file = File::from(fs::openat(
            &self.directory,
            &tmp,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )?);
        let result = (|| {
            file.write_all(&serde_json::to_vec(value)?)?;
            file.sync_all()?;
            let meta = file.metadata()?;
            self.check()?;
            fs::renameat(&self.directory, &tmp, &self.directory, name)?;
            self.directory.sync_all()?;
            Ok((meta.dev(), meta.ino()))
        })();
        if result.is_err() {
            let _ = fs::unlinkat(&self.directory, &tmp, AtFlags::empty());
        }
        result
    }

    async fn dead(&self) -> Result<Option<(u64, u64)>> {
        let m = match self.socket.symlink_metadata() {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            other => other?,
        };
        ensure!(
            m.file_type().is_socket()
                && m.uid() == unsafe { libc::geteuid() }
                && m.mode() & 0o777 == 0o600,
            "invalid previous host socket"
        );
        let id = (m.dev(), m.ino());
        let probe = tokio::time::timeout(
            Duration::from_millis(500),
            UnixStream::connect(&self.socket),
        )
        .await?;
        ensure!(
            matches!(probe,Err(ref e) if e.kind()==ErrorKind::ConnectionRefused),
            "Host socket live or unknown"
        );
        ensure!(socket_identity(&self.socket)? == id, "Host socket changed");
        Ok(Some(id))
    }

    fn descriptor(&self) -> Result<Option<(u64, u64, String)>> {
        let path = self.home.join("host/host.json");
        let Some(m) = metadata(&path)? else {
            return Ok(None);
        };
        let id: crate::HostIdentity = storage::read(&path)?;
        ensure!(
            id.socket_path == self.socket && id.auth_file == self.home.join("host/auth.json"),
            "foreign Host descriptor"
        );
        Ok(Some((
            m.dev(),
            m.ino(),
            storage::digest(&serde_json::to_vec(&id)?),
        )))
    }

    pub(crate) async fn prepare_cutover(&mut self) -> Result<()> {
        self.check()?;
        let path = self.home.join("host/auth-binding.json");
        let binding = metadata(&path)?.map(|m| (m.dev(), m.ino()));
        let descriptor = self.descriptor()?;
        if descriptor.is_some() || binding.is_some() {
            crate::convergence::check_installed_home_for(&self.home)?;
        }
        if binding.is_some() {
            let prior: crate::auth_binding::Binding = storage::read(&path)?;
            prior.check_owner(&self.lock)?;
            if let Some((_, _, digest)) = &descriptor {
                ensure!(
                    *digest == storage::digest(&serde_json::to_vec(&prior.identity)?),
                    "conflicting Host generations"
                );
            }
        }
        let socket = self.dead().await?;
        self.check()?;
        ensure!(
            descriptor == self.descriptor()?
                && binding == metadata(&path)?.map(|m| (m.dev(), m.ino())),
            "Host discovery changed"
        );
        // 工作台迁移前撤下旧认证。V1 原件要等迁移完成并再次核实原端点后才能删除。
        self.clear_previous_binding(binding)?;
        self.previous = Some(Previous { socket, descriptor });
        Ok(())
    }

    fn clear_previous_binding(&self, binding: Option<(u64, u64)>) -> Result<()> {
        if let Some(auth) = metadata(&self.home.join("host/auth.json"))? {
            ensure!(
                auth.is_file()
                    && auth.uid() == unsafe { libc::geteuid() }
                    && auth.mode() & 0o077 == 0,
                "invalid previous Host auth file"
            );
        }
        if let Some(meta) = metadata(&self.home.join("host/auth-binding.json"))? {
            ensure!(
                Some((meta.dev(), meta.ino())) == binding
                    && meta.is_file()
                    && meta.uid() == unsafe { libc::geteuid() }
                    && meta.mode() & 0o077 == 0,
                "invalid previous Host authentication binding"
            );
            fs::unlinkat(&self.directory, "auth-binding.json", AtFlags::empty())?;
        }
        Ok(())
    }

    pub async fn bind(&mut self) -> Result<(UnixListener, PathBuf)> {
        self.check()?;
        if self.previous.is_none() {
            self.prepare_cutover().await?;
        }
        let dead = self.dead().await?;
        let path = storage::private_socket_name(&self.socket)?;
        self.check_owner()?;
        let listener = UnixListener::bind(&path)?;
        let bound = socket_identity(&path)?;
        let result = async {
            self.check_owner()?;
            fs::chmodat(
                &self.parent,
                path.file_name().unwrap(),
                Mode::RUSR | Mode::WUSR,
                AtFlags::empty(),
            )?;
            ensure!(
                dead == self.dead().await? && socket_identity(&path)? == bound,
                "Host socket changed"
            );
            self.check()?;
            let descriptor = self.descriptor()?;
            ensure!(
                self.previous
                    == Some(Previous {
                        socket: dead,
                        descriptor: descriptor.clone()
                    })
                    && metadata(&self.home.join("host/auth-binding.json"))?.is_none(),
                "Host discovery changed during cutover"
            );
            self.check_owner()?;
            let name = self.socket.file_name().unwrap();
            if let Some(id) = dead {
                ensure!(
                    socket_identity(&self.socket)? == id,
                    "Host socket displaced"
                );
                fs::unlinkat(&self.parent, name, AtFlags::empty())?;
            }
            fs::renameat_with(
                &self.parent,
                path.file_name().unwrap(),
                &self.parent,
                name,
                RenameFlags::NOREPLACE,
            )?;
            self.bound = Some(bound);
            self.check()?;
            ensure!(
                self.socket.symlink_metadata()?.mode() & 0o777 == 0o600,
                "invalid published socket mode"
            );
            if descriptor.is_some() {
                ensure!(
                    descriptor == self.descriptor()?,
                    "Host descriptor displaced"
                );
                self.check()?;
                fs::unlinkat(&self.directory, "host.json", AtFlags::empty())?;
            }
            Ok((listener, self.socket.clone()))
        }
        .await;
        if result.is_err() && socket_identity(&path).ok() == Some(bound) {
            let _ = fs::unlinkat(&self.parent, path.file_name().unwrap(), AtFlags::empty());
        }
        result
    }
    pub fn authenticate(&mut self, binding: &crate::auth_binding::Binding) -> Result<()> {
        self.binding = Some(self.write("auth-binding.json", binding)?);
        self.check()
    }
    pub fn disarm(&mut self) {
        self.armed = false;
    }
    pub fn cleanup(&mut self) -> Result<()> {
        self.check_owner()?;
        let matches = |path: &Path, expected: Option<(u64, u64)>| -> Result<bool> {
            let Some(id) = expected else { return Ok(false) };
            let Some(m) = metadata(path)? else {
                return Ok(false);
            };
            ensure!((m.dev(), m.ino()) == id, "Host artifact displaced");
            Ok(true)
        };
        matches(&self.socket, self.bound)?;
        let binding = self.home.join("host/auth-binding.json");
        if matches(&binding, self.binding)? {
            fs::unlinkat(&self.directory, "auth-binding.json", AtFlags::empty())?;
        }
        self.binding = None;
        self.check_owner()?;
        if matches(&self.socket, self.bound)? {
            fs::unlinkat(
                &self.parent,
                self.socket.file_name().unwrap(),
                AtFlags::empty(),
            )?;
        }
        self.bound = None;
        Ok(())
    }
}
fn metadata(path: &Path) -> Result<Option<std::fs::Metadata>> {
    match path.symlink_metadata() {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        other => Ok(Some(other?)),
    }
}
impl Drop for Publication {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.cleanup();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service_run::{ServiceRun, acquire_host_lock};
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn missing_binding_allows_clean_exit_only_for_original_socket() {
        for replace in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path();
            let mut p = owner(home).await;
            let (_listener, path) = p.bind().await.unwrap();
            publish(&mut p, "original");
            std::fs::remove_file(home.join("host/auth-binding.json")).unwrap();
            if replace {
                std::fs::rename(&path, home.join("old.sock")).unwrap();
                let _other = UnixListener::bind(&path).unwrap();
                assert!(p.cleanup().is_err());
                assert!(ServiceRun::finish(&p, home, "id", "original").is_err());
                assert!(UnixStream::connect(path).await.is_ok());
            } else {
                p.cleanup().unwrap();
                assert!(!path.exists());
                ServiceRun::finish(&p, home, "id", "original").unwrap();
                assert_eq!(
                    storage::read::<serde_json::Value>(&home.join("host/service-run.json"))
                        .unwrap()["active"],
                    false
                );
            }
        }
    }

    #[tokio::test]
    async fn native_binding_is_cleared_before_publication() {
        for tampered in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let mut p = owner(dir.path()).await;
            let path = dir.path().join("host/auth-binding.json");
            publish(&mut p, "stale");
            p.binding = None;
            if tampered {
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
                assert!(p.bind().await.is_err());
                assert!(!p.socket.exists());
                assert!(path.exists());
            } else {
                let (_listener, _) = p.bind().await.unwrap();
                assert!(!path.exists());
            }
        }
    }

    #[tokio::test]
    async fn cutover_keeps_unsafe_binding_and_live_socket() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = owner(dir.path()).await;
        let path = dir.path().join("host/auth-binding.json");
        publish(&mut p, "previous");
        p.binding = None;
        let bytes = std::fs::read(&path)?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644))?;
        assert!(p.prepare_cutover().await.is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        let _listener = UnixListener::bind(&p.socket)?;
        std::fs::set_permissions(&p.socket, std::fs::Permissions::from_mode(0o600))?;
        assert!(p.prepare_cutover().await.is_err());
        assert_eq!(std::fs::read(&path)?, bytes);
        Ok(())
    }

    #[tokio::test]
    async fn pending_spaces_preserve_both_discovery_files() -> Result<()> {
        // 单独进程隔离 HOME，避免其他并发用例绕开或误触安装版检查。
        let Some(root) = std::env::var_os("AREAL_TEST_CUTOVER_ROOT") else {
            let root = tempfile::tempdir_in("/tmp")?;
            let status = std::process::Command::new(std::env::current_exe()?)
                .args([
                    "--exact",
                    std::thread::current().name().unwrap(),
                    "--nocapture",
                ])
                .env("AREAL_TEST_CUTOVER_ROOT", root.path())
                .env("HOME", root.path())
                .env_remove("AREAL_CORE_USER_HOME")
                .status()?;
            assert!(status.success());
            assert!(root.path().join(".areal/host/auth.json").is_file());
            return Ok(());
        };
        let home = PathBuf::from(root).canonicalize()?.join(".areal");
        let mut p = owner(&home).await;
        publish(&mut p, "previous");
        p.binding = None;
        let auth = home.join("host/auth-binding.json");
        let old = home.join("host/host.json");
        storage::write(
            &old,
            &storage::read::<crate::auth_binding::Binding>(&auth)?.identity,
        )?;
        let bytes = (std::fs::read(&auth)?, std::fs::read(&old)?);
        let space = home.join("spaces/old");
        storage::private_dir(&space)?;
        let error = p.prepare_cutover().await.unwrap_err();
        assert!(error.to_string().contains("converge-spaces"));
        assert_eq!((std::fs::read(&auth)?, std::fs::read(&old)?), bytes);
        std::fs::remove_dir(space)?;
        p.prepare_cutover().await?;
        assert!(!auth.exists() && old.exists());
        let (_listener, _) = p.bind().await?;
        assert!(!old.exists());
        Ok(())
    }

    #[tokio::test]
    async fn conflicting_generations_preserve_both_discovery_files() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut p = owner(root.path()).await;
        publish(&mut p, "old");
        p.disarm();
        drop(p);
        let auth = root.path().join("host/auth-binding.json");
        let old = root.path().join("host/host.json");
        let mut id = storage::read::<crate::auth_binding::Binding>(&auth)?.identity;
        id.generation = "other".into();
        storage::write(&old, &id)?;
        let mut p = owner(root.path()).await;
        assert!(p.prepare_cutover().await.is_err());
        assert!(auth.exists() && old.exists());
        Ok(())
    }

    #[tokio::test]
    async fn cutover_preserves_v1_if_socket_or_lock_changes() -> Result<()> {
        for replace_lock in [false, true] {
            let root = tempfile::tempdir()?;
            let mut p = owner(root.path()).await;
            publish(&mut p, "before");
            p.binding = None;
            let path = p.home.join("host/host.json");
            let binding = p.home.join("host/auth-binding.json");
            storage::write(
                &path,
                &storage::read::<crate::auth_binding::Binding>(&binding)?.identity,
            )?;
            let bytes = std::fs::read(&path)?;
            let live = UnixListener::bind(&p.socket)?;
            std::fs::set_permissions(&p.socket, std::fs::Permissions::from_mode(0o600))?;
            assert!(p.prepare_cutover().await.is_err());
            assert!(binding.exists() && path.exists());
            drop(live);
            p.prepare_cutover().await?;
            assert_eq!(std::fs::read(&path)?, bytes);
            let replaced = if replace_lock {
                p.home.join("host.lock")
            } else {
                p.socket.clone()
            };
            std::fs::rename(&replaced, root.path().join("original"))?;
            if replace_lock {
                storage::open_private(&replaced, true)?;
            } else {
                drop(UnixListener::bind(&replaced)?);
                std::fs::set_permissions(&replaced, std::fs::Permissions::from_mode(0o600))?;
            }
            let id = socket_identity(&replaced)?;
            assert!(p.bind().await.is_err());
            assert_eq!(socket_identity(&replaced)?, id);
            assert_eq!(std::fs::read(path)?, bytes);
        }
        Ok(())
    }

    async fn owner(home: &Path) -> Publication {
        storage::private_dir(&home.join("host")).unwrap();
        let lock = acquire_host_lock(home, false).await.unwrap().unwrap();
        let p = Publication::new(home, &lock).unwrap();
        ServiceRun::prepare(home, false, &p, false, None).unwrap();
        p
    }
    fn publish(p: &mut Publication, generation: &str) {
        p.write("auth.json", &generation).unwrap();
        let identity = crate::HostIdentity {
            version: 1,
            host_id: "id".into(),
            generation: generation.into(),
            pid: std::process::id(),
            socket_path: p.socket.clone(),
            auth_file: p.home.join("host/auth.json"),
            executable_version: "0.1.35".into(),
            executable_digest: None,
        };
        let binding = crate::auth_binding::Binding::new(&identity, &p.lock, generation).unwrap();
        p.authenticate(&binding).unwrap();
        assert!(!p.home.join("host/host.json").exists());
    }

    #[tokio::test]
    async fn displaced_owner_cannot_finish_or_unpublish_even_with_same_pid() {
        for replace_home in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let home = root.path().join("h");
            let mut old = owner(&home).await;
            let (listener, _) = old.bind().await.unwrap();
            publish(&mut old, "old");
            if replace_home {
                std::fs::rename(&home, root.path().join("old")).unwrap();
            } else {
                std::fs::remove_file(home.join("host.lock")).unwrap();
                std::fs::remove_file(&old.socket).unwrap();
            }
            let mut new = owner(&home).await;
            if !replace_home {
                assert!(new.bind().await.is_err());
                std::fs::rename(
                    home.join("host/auth-binding.json"),
                    home.join("displaced.json"),
                )
                .unwrap();
            }
            let (_listener, socket) = new.bind().await.unwrap();
            publish(&mut new, "new");
            assert!(old.cleanup().is_err());
            assert!(old.write("auth.json", &"stale").is_err());
            assert!(ServiceRun::finish(&old, &home, "id", "old").is_err());
            drop(old);
            drop(listener);
            new.check().unwrap();
            assert!(UnixStream::connect(socket).await.is_ok());
            assert_eq!(
                storage::read::<String>(&home.join("host/auth.json")).unwrap(),
                "new"
            );
            assert_eq!(
                storage::read::<serde_json::Value>(&home.join("host/service-run.json")).unwrap()["active"],
                true
            );
        }
    }

    #[tokio::test]
    async fn interrupted_publish_is_recoverable_only_after_lock_release() {
        for phase in 0..5 {
            let root = tempfile::tempdir().unwrap();
            let home = root.path();
            let mut p = owner(home).await;
            if phase == 1 {
                let tmp = storage::private_socket_name(&p.socket).unwrap();
                drop(UnixListener::bind(tmp).unwrap());
            }
            if phase >= 2 {
                drop(p.bind().await.unwrap());
                assert_eq!(p.socket.symlink_metadata().unwrap().mode() & 0o777, 0o600);
            }
            if phase >= 3 {
                p.write("auth.json", &"before").unwrap();
            }
            assert!(!home.join("host/auth-binding.json").exists());
            if phase == 4 {
                publish(&mut p, "before");
            }
            assert!(acquire_host_lock(home, false).await.unwrap().is_none());
            p.disarm();
            drop(p);
            let mut next = owner(home).await;
            let (_listener, _) = next.bind().await.unwrap();
            assert!(!home.join("host/auth-binding.json").exists());
            publish(&mut next, "after");
            next.cleanup().unwrap();
            assert!(!next.socket.exists());
        }
    }

    #[tokio::test]
    async fn live_unknown_and_wrong_mode_are_never_reclaimed() {
        let root = tempfile::tempdir().unwrap();
        let mut p = owner(root.path()).await;
        let s = p.socket.clone();
        std::fs::write(&s, b"file").unwrap();
        assert!(p.bind().await.is_err());
        assert_eq!(std::fs::read(&s).unwrap(), b"file");
        std::fs::remove_file(&s).unwrap();
        let live = UnixListener::bind(&s).unwrap();
        std::fs::set_permissions(&s, std::fs::Permissions::from_mode(0o600)).unwrap();
        let id = socket_identity(&s).unwrap();
        assert!(p.bind().await.is_err());
        drop(live);
        std::fs::set_permissions(&s, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(p.bind().await.is_err());
        assert_eq!(socket_identity(&s).unwrap(), id);
    }
}
