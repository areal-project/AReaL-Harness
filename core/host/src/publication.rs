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
pub(crate) struct Publication {
    home: PathBuf,
    root: File,
    lock: File,
    directory: File,
    socket: PathBuf,
    parent: File,
    bound: Option<(u64, u64)>,
    descriptor: Option<(u64, u64)>,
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
            home: home.into(),
            root: directory(home)?,
            lock: lock.try_clone()?,
            directory: directory(&dir)?,
            parent: directory(parent)?,
            socket,
            bound: None,
            descriptor: None,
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
        if let Some(id) = self.descriptor {
            ensure!(
                socket_identity(&self.home.join("host/host.json"))? == id,
                "Host discovery displaced"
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

    pub(crate) async fn prepare_cutover(&self) -> Result<()> {
        // 旧代异常退出可能留下绑定。持锁且确认旧端点不再监听后，才可撤下旧代发现信息。
        self.check()?;
        if metadata(&self.home.join("host/auth-binding.json"))?.is_some() {
            self.dead().await?;
            self.check()?;
            self.clear_previous_binding()?;
        }
        Ok(())
    }

    fn clear_previous_binding(&self) -> Result<()> {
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
                meta.is_file()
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
            self.clear_previous_binding()?;
            let descriptor = self.home.join("host/host.json");
            if let Some(meta) = metadata(&descriptor)? {
                ensure!(
                    meta.is_file() && meta.uid() == unsafe { libc::geteuid() },
                    "invalid previous host discovery file"
                );
                fs::unlinkat(&self.directory, "host.json", AtFlags::empty())?;
            }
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
    pub fn publish(&mut self, identity: &crate::HostIdentity) -> Result<()> {
        self.descriptor = Some(self.write("host.json", identity)?);
        self.check()
    }
    pub fn disarm(&mut self) {
        self.armed = false;
    }
    pub fn cleanup(&mut self) -> Result<()> {
        self.check_owner()?;
        let descriptor = self.home.join("host/host.json");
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
        matches(&descriptor, self.descriptor)?;
        if matches(&binding, self.binding)? {
            fs::unlinkat(&self.directory, "auth-binding.json", AtFlags::empty())?;
        }
        self.binding = None;
        if matches(&descriptor, self.descriptor)? {
            fs::unlinkat(&self.directory, "host.json", AtFlags::empty())?;
        }
        self.descriptor = None;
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
            storage::write(&path, &"stale").unwrap();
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
        let p = owner(dir.path()).await;
        let path = dir.path().join("host/auth-binding.json");
        storage::write(&path, &"previous")?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644))?;
        assert!(p.prepare_cutover().await.is_err());
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
        let _listener = UnixListener::bind(&p.socket)?;
        std::fs::set_permissions(&p.socket, std::fs::Permissions::from_mode(0o600))?;
        assert!(p.prepare_cutover().await.is_err());
        assert_eq!(storage::read::<String>(&path)?, "previous");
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
        let p = owner(root.path()).await;
        assert!(p.prepare_cutover().await.is_err());
        assert!(auth.exists() && old.exists());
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
        p.publish(&identity).unwrap();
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
