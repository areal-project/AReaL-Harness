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
    pub fn finished(&self) -> bool {
        self.stop.is_closed()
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
        let mut file = File::open(&self.path).map_err(|_| failure())?;
        let meta = file.metadata().map_err(|_| failure())?;
        if !meta.is_file() || meta.mode() & 0o111 == 0 || meta.mode() & 0o6022 != 0 {
            return Err(failure());
        }
        let mut hash = Sha256::new();
        io::copy(&mut file, &mut hash).map_err(|_| failure())?;
        if <[u8; 32]>::from(hash.finalize()) != self.sha256 {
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
    let startup = sleep(Duration::from_secs(15));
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
