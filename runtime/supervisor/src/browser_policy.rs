//! 仅部署方持有的浏览器入口。没有公开 StartProcess 参数，也不复用任务环境。
use super::{Backend, Event, Execution, ScopeAccess, denied, invalid};
use areal_runtime_protocol::{Error, ErrorCode, NetworkRequest, OutputStream, Result};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{mpsc, oneshot},
    time::{sleep, timeout},
};
use uuid::Uuid;

pub struct PinnedBinary {
    pub path: PathBuf,
    pub sha256: [u8; 32],
}

pub struct BrowserDeployment {
    pub provider: PinnedBinary,
    pub chromium: PinnedBinary,
    pub scratch: PathBuf,
    pub network: NetworkRequest,
    /// None 表示部署尚未确认当前登录图形会话；空映射可表示已确认的 Aqua 会话。
    pub display_session: Option<BTreeMap<String, String>>,
}

pub struct BrowserOwner {
    pub user: String,
    pub host: String,
    pub workspace: PathBuf,
    pub auth_domain: String,
}

pub struct BrowserSession {
    pub generation: String,
    stop: oneshot::Sender<()>,
    completion: oneshot::Receiver<bool>,
}

#[derive(Debug)]
pub struct Cleanup {
    pub cleanup_confirmed: bool,
}

impl BrowserSession {
    pub async fn wait_finished(&mut self) {
        self.stop.closed().await;
    }

    // 丢弃句柄同样关闭 stop 通道，后台任务继续回收，不依赖请求 future 存活。
    pub async fn stop(self) -> Cleanup {
        let _ = self.stop.send(());
        Cleanup {
            cleanup_confirmed: self.completion.await.unwrap_or(false),
        }
    }
}

fn canonical(path: &Path) -> bool {
    path.is_absolute()
        && path
            .canonicalize()
            .is_ok_and(|p| p.as_os_str() == path.as_os_str())
}

fn utf8(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| invalid("invalid browser path"))
}

impl PinnedBinary {
    pub fn verify(&self, scratch: &Path, workspace: &Path) -> Result<()> {
        let failure = || denied("untrusted browser executable");
        if !canonical(&self.path)
            || self.path.starts_with(scratch)
            || self.path.starts_with(workspace)
        {
            return Err(failure());
        }
        if !self
            .path
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.nlink() == 1)
        {
            return Err(failure());
        }
        let mut file = File::open(&self.path).map_err(|_| failure())?;
        let meta = file.metadata().map_err(|_| failure())?;
        if !meta.is_file()
            || meta.nlink() != 1
            || meta.mode() & 0o111 == 0
            || meta.mode() & 0o6022 != 0
        {
            return Err(failure());
        }
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash).map_err(|_| failure())?;
        if <[u8; 32]>::from(hash.finalize()) != self.sha256 || !same(&self.path, &file) {
            return Err(failure());
        }
        Ok(())
    }
}

struct Lease {
    directory: PathBuf,
    lock: File,
    profile: PathBuf,
    profile_handle: File,
}

fn same(path: &Path, file: &File) -> bool {
    canonical(path)
        && path.symlink_metadata().is_ok_and(|a| {
            file.metadata()
                .is_ok_and(|b| (a.dev(), a.ino()) == (b.dev(), b.ino()))
        })
}

impl Lease {
    fn create(scratch: &Path, owner: &BrowserOwner, generation: &str) -> io::Result<Self> {
        let identity = serde_json::to_vec(&(
            &owner.user,
            &owner.host,
            &owner.workspace,
            &owner.auth_domain,
        ))?;
        let key = format!("{:x}", Sha256::digest(identity));
        let directory = tempfile::Builder::new()
            .prefix("browser-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(scratch)?;
        if directory.path().metadata()?.uid() != scratch.metadata()?.uid() {
            return Err(io::Error::other("scratch owner mismatch"));
        }
        let mut lock = File::create_new(directory.path().join("owner.lock"))?;
        lock.try_lock().map_err(io::Error::other)?;
        writeln!(lock, "{key} {generation}")?;
        let profile = directory.path().join("profile");
        fs::DirBuilder::new().mode(0o700).create(&profile)?;
        let profile_handle = File::open(&profile)?;
        Ok(Self {
            directory: directory.keep(),
            lock,
            profile,
            profile_handle,
        })
    }

    fn cleanup(self) -> io::Result<()> {
        let lock = self.directory.join("owner.lock");
        if !same(&lock, &self.lock) || !same(&self.profile, &self.profile_handle) {
            return Err(io::Error::other("browser generation changed"));
        }
        self.lock.unlock()?;
        drop(self.lock);
        fs::remove_dir_all(self.profile)?;
        fs::remove_file(lock)?;
        fs::remove_dir(self.directory)
    }
}

impl BrowserDeployment {
    fn display(&self, headed: bool, roots: &mut Vec<PathBuf>) -> Result<BTreeMap<String, String>> {
        let mut env = BTreeMap::new();
        if !headed {
            return Ok(env);
        }
        let unavailable = || Error::new(ErrorCode::Unavailable, "headedUnavailable");
        let session = self.display_session.as_ref().ok_or_else(unavailable)?;
        if cfg!(target_os = "macos") {
            if let Some(value) = session.get("__CF_USER_TEXT_ENCODING") {
                env.insert("__CF_USER_TEXT_ENCODING".into(), value.clone());
            }
        } else if let (Some(runtime), Some(display)) = (
            session.get("XDG_RUNTIME_DIR"),
            session.get("WAYLAND_DISPLAY"),
        ) {
            let socket = Path::new(runtime).join(display);
            if !display.starts_with("wayland-")
                || display.contains('/')
                || !canonical(&socket)
                || !socket.metadata().is_ok_and(|m| m.file_type().is_socket())
            {
                return Err(unavailable());
            }
            roots.push(socket);
            env.insert("XDG_RUNTIME_DIR".into(), runtime.clone());
            env.insert("WAYLAND_DISPLAY".into(), display.clone());
        } else {
            let display = session.get("DISPLAY").ok_or_else(unavailable)?;
            let number = display
                .strip_prefix(':')
                .and_then(|v| v.parse::<u16>().ok())
                .ok_or_else(unavailable)?;
            let socket = PathBuf::from(format!("/tmp/.X11-unix/X{number}"));
            if !canonical(&socket) || !socket.metadata().is_ok_and(|m| m.file_type().is_socket()) {
                return Err(unavailable());
            }
            roots.push(socket);
            env.insert("DISPLAY".into(), display.clone());
            if let Some(auth) = session.get("XAUTHORITY") {
                let path = Path::new(auth);
                if !canonical(path) || !path.is_file() {
                    return Err(unavailable());
                }
                roots.push(path.to_owned());
                env.insert("XAUTHORITY".into(), auth.clone());
            }
        }
        Ok(env)
    }

    fn prepare(
        &self,
        owner: &BrowserOwner,
        headed: bool,
        generation: &str,
    ) -> Result<(Execution, Lease)> {
        if !canonical(&owner.workspace)
            || !owner.workspace.is_dir()
            || owner.user.is_empty()
            || owner.host.is_empty()
            || owner.auth_domain.is_empty()
            || !canonical(&self.scratch)
            || self.scratch.starts_with(&owner.workspace)
            || owner.workspace.starts_with(&self.scratch)
            || !self
                .scratch
                .metadata()
                .is_ok_and(|m| m.is_dir() && m.mode() & 0o7777 == 0o700)
        {
            return Err(denied(
                "private browser scratch and canonical workspace required",
            ));
        }
        let mut roots = Vec::new();
        let mut env = self.display(headed, &mut roots)?;
        let provider = utf8(&self.provider.path)?;
        let chromium = utf8(&self.chromium.path)?;
        utf8(&self.scratch)?;
        self.provider.verify(&self.scratch, &owner.workspace)?;
        self.chromium.verify(&self.scratch, &owner.workspace)?;
        let lease = Lease::create(&self.scratch, owner, generation)
            .map_err(|_| denied("cannot reserve private browser profile"))?;
        let profile = utf8(&lease.profile)?;
        roots.push(lease.profile.clone());
        for key in ["HOME", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"] {
            env.insert(key.into(), profile.clone());
        }
        Ok((
            Execution {
                process_id: generation.into(),
                argv: vec![
                    provider,
                    "--chromium".into(),
                    chromium,
                    "--profile".into(),
                    profile,
                    if headed { "--headed" } else { "--headless" }.into(),
                ],
                cwd: lease.profile.clone(),
                env,
                read_roots: roots,
                write_roots: vec![lease.profile.clone()],
                read_only_paths: vec![],
                control_mask: Default::default(),
                scope_access: ScopeAccess::Restricted,
                trusted_executable: Some(self.provider.path.clone()),
                builtin_executables: vec![self.chromium.path.clone()],
                toolchain_roots: vec![],
                tty: false,
                pipe_stdin: true,
                detach: false,
                network: self.network,
            },
            lease,
        ))
    }

    pub async fn launch(
        self,
        backend: Arc<dyn Backend>,
        owner: BrowserOwner,
        headed: bool,
    ) -> Result<BrowserSession> {
        if !backend.restricted_scope_isolation() || !backend.supports_input() {
            return Err(denied("isolated browser backend required"));
        }
        backend.check_scope(ScopeAccess::Restricted, false)?;
        let generation = Uuid::new_v4().to_string();
        let id = generation.clone();
        let (stop, stopped) = oneshot::channel();
        let (complete, completion) = oneshot::channel();
        let (ready, admitted) = oneshot::channel();
        tokio::spawn(async move {
            let prepared = tokio::task::spawn_blocking(move || self.prepare(&owner, headed, &id))
                .await
                .map_err(|_| unknown())
                .and_then(|result| result);
            let (request, lease) = match prepared {
                Ok(pair) => pair,
                Err(error) => {
                    let _ = ready.send(Err(error));
                    return;
                }
            };
            if ready.is_closed() {
                let _ = lease.cleanup();
                return;
            }
            let id = request.process_id.clone();
            let mut events = match backend.start(request).await {
                Ok(events) => events,
                Err(error) => {
                    let confirmed = !matches!(
                        error.code,
                        ErrorCode::Unavailable | ErrorCode::CleanupFailed
                    ) && lease.cleanup().is_ok();
                    let _ = ready.send(Err(if confirmed { error } else { unknown() }));
                    return;
                }
            };
            let mut ready = Some(ready);
            let exited = supervise(&*backend, &id, &mut events, stopped, &mut ready, headed).await;
            let confirmed = exited && lease.cleanup().is_ok();
            if let Some(sender) = ready {
                let _ = sender.send(Err(if confirmed {
                    Error::new(
                        ErrorCode::Unavailable,
                        if headed {
                            "headedUnavailable"
                        } else {
                            "browser startup failed"
                        },
                    )
                } else {
                    unknown()
                }));
            }
            let _ = complete.send(confirmed);
        });
        admitted.await.map_err(|_| unknown())??;
        Ok(BrowserSession {
            generation,
            stop,
            completion,
        })
    }
}

fn unknown() -> Error {
    Error::new(ErrorCode::CleanupFailed, "browser cleanup UNKNOWN")
}

async fn supervise(
    backend: &dyn Backend,
    id: &str,
    events: &mut mpsc::Receiver<Event>,
    mut stop: oneshot::Receiver<()>,
    ready: &mut Option<oneshot::Sender<Result<()>>>,
    headed: bool,
) -> bool {
    let startup = sleep(Duration::from_secs(if headed { 22 } else { 15 }));
    tokio::pin!(startup);
    let mut line = Vec::new();
    let mut exited = false;
    let expected: &[u8] = if headed {
        b"READY WINDOW\n"
    } else {
        b"READY\n"
    };
    loop {
        tokio::select! {
            _ = &mut stop => break,
            _ = &mut startup, if ready.is_some() => break,
            event = events.recv() => match event {
                Some(Event::Output(OutputStream::Stdout, bytes)) if ready.is_some() => {
                    line.extend(bytes);
                    if !expected.starts_with(&line) { break; }
                    if line == expected && let Some(sender) = ready.take() {
                        let _ = sender.send(Ok(()));
                    }
                }
                Some(Event::Output(..)) => {},
                Some(Event::Exited { .. }) => exited = true,
                Some(Event::Closed) => return exited,
                _ => return false,
            }
        }
    }
    let _ = timeout(Duration::from_millis(500), backend.close_stdin(id)).await;
    let wait = async {
        while let Some(event) = events.recv().await {
            match event {
                Event::Exited { .. } => exited = true,
                Event::Closed => return exited,
                Event::Failed { .. } => return false,
                Event::Output(..) => {}
            }
        }
        false
    };
    tokio::pin!(wait);
    if let Ok(done) = timeout(Duration::from_secs(1), &mut wait).await {
        return done;
    }
    let _ = timeout(Duration::from_secs(2), backend.terminate(id)).await;
    timeout(Duration::from_secs(3), wait).await.unwrap_or(false)
}

// 持久区只交给 Chromium，工作进程的 HOME、管道与临时文件仍随 Lease 回收。
// 锁在数据目录外，清空数据时不更换锁的 inode。
pub struct WorkspaceProfile {
    directory: PathBuf,
    guard: File,
    generation: u64,
}

fn private_directory(path: &Path, uid: u32) -> io::Result<()> {
    if let Err(e) = fs::DirBuilder::new().mode(0o700).create(path)
        && e.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(e);
    }
    let m = path.symlink_metadata()?;
    if !canonical(path) || !m.is_dir() || m.uid() != uid || m.mode() & 0o7777 != 0o700 {
        return Err(io::Error::other("unsafe browser directory"));
    }
    Ok(())
}

impl WorkspaceProfile {
    fn partition(scratch: &Path, owner: &BrowserOwner) -> io::Result<(PathBuf, u32)> {
        let uid = owner.user.parse::<u32>().map_err(io::Error::other)?;
        if !canonical(scratch)
            || !canonical(&owner.workspace)
            || !owner.workspace.is_dir()
            || scratch.starts_with(&owner.workspace)
            || owner.workspace.starts_with(scratch)
            || owner.host.is_empty()
            || owner.auth_domain.is_empty()
        {
            return Err(io::Error::other("invalid browser owner"));
        }
        private_directory(scratch, uid)?;
        let key = Sha256::digest(serde_json::to_vec(&(
            uid,
            &owner.host,
            &owner.workspace,
            &owner.auth_domain,
        ))?);
        Ok((scratch.join(format!("workspace-{key:x}")), uid))
    }

    // status 不能创建分区、修改缓存或取得写租约。
    pub fn status(scratch: &Path, owner: &BrowserOwner) -> io::Result<(u64, bool)> {
        let (directory, uid) = Self::partition(scratch, owner)?;
        match directory.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok((1, false)),
            Ok(m)
                if m.is_dir()
                    && canonical(&directory)
                    && m.uid() == uid
                    && m.mode() & 0o7777 == 0o700 =>
            {
                let guard = File::open(&directory)?;
                let busy = match guard.try_lock_shared() {
                    Ok(()) => false,
                    Err(fs::TryLockError::WouldBlock) => true,
                    Err(fs::TryLockError::Error(e)) => return Err(e),
                };
                if !same(&directory, &guard) {
                    return Err(io::Error::other("browser generation changed"));
                }
                Ok((Self::read_generation(&directory, uid)?, busy))
            }
            _ => Err(io::Error::other("unsafe browser directory")),
        }
    }

    fn read_generation(directory: &Path, uid: u32) -> io::Result<u64> {
        let counter = directory.join("generation");
        let generation = match counter.symlink_metadata() {
            Ok(m) if m.is_file() && m.nlink() == 1 && m.uid() == uid && m.len() <= 16 => {
                fs::read_to_string(counter)?
                    .parse::<u64>()
                    .map_err(io::Error::other)?
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => 1,
            _ => return Err(io::Error::other("invalid profile generation")),
        };
        if !(1..=9007199254740991).contains(&generation) {
            return Err(io::Error::other("invalid profile generation"));
        }
        Ok(generation)
    }

    pub fn acquire(scratch: &Path, owner: &BrowserOwner) -> io::Result<Self> {
        let (directory, uid) = Self::partition(scratch, owner)?;
        private_directory(&directory, uid)?;
        let guard = File::open(&directory)?;
        guard.try_lock().map_err(io::Error::other)?;
        let generation = Self::read_generation(&directory, uid)?;
        let profile = Self {
            directory,
            guard,
            generation,
        };
        profile.check()?;
        Ok(profile)
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn data(&self) -> PathBuf {
        self.directory.join("data")
    }
    pub fn cache(&self) -> PathBuf {
        self.directory.join("cache")
    }
    fn check(&self) -> io::Result<()> {
        if !same(&self.directory, &self.guard)
            || self.generation == 0
            || self.generation > 9007199254740991
        {
            return Err(io::Error::other("browser generation changed"));
        }
        let uid = self.guard.metadata()?.uid();
        for path in [self.data(), self.cache()] {
            private_directory(&path, uid)?;
        }
        let default = self.data().join("Default");
        match default.symlink_metadata() {
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Ok(m) if m.is_dir() && canonical(&default) && m.uid() == uid => {}
            _ => return Err(io::Error::other("unsafe browser profile")),
        }
        Ok(())
    }
    pub fn clear(&mut self, expected: u64, all: bool) -> io::Result<u64> {
        self.check()?;
        if expected != self.generation || expected >= 9007199254740991 {
            return Err(io::Error::other("stale browser generation"));
        }
        // Chromium 的单例锁是符号链接，不能用 exists() 跟随它。
        if !matches!(self.data().join("SingletonLock").symlink_metadata(),Err(e) if e.kind()==io::ErrorKind::NotFound)
        {
            return Err(io::Error::other("browser still owns profile"));
        }
        let mut counter = tempfile::NamedTempFile::new_in(&self.directory)?;
        write!(counter, "{}", expected + 1)?;
        counter.as_file().sync_all()?;
        fs::remove_dir_all(self.cache())?;
        if all {
            fs::remove_dir_all(self.data())?;
        } else {
            for name in ["Cache", "Code Cache", "GPUCache"] {
                let path = self.data().join("Default").join(name);
                if let Err(e) = fs::remove_dir_all(path)
                    && e.kind() != io::ErrorKind::NotFound
                {
                    return Err(e);
                }
            }
        }
        self.check()?;
        counter.persist(self.directory.join("generation"))?;
        self.guard.sync_all()?;
        self.generation += 1;
        Ok(self.generation)
    }
}
