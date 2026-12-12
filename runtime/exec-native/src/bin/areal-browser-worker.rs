//! 仅供隔离部署使用。两端分别使用 Native 限制和 Chromium 自身的沙箱。
//! macOS 不允许在已受 Seatbelt 限制的子树内再次初始化 Chromium 沙箱。
#[cfg(target_os = "macos")]
#[path = "../macos_children.rs"]
mod macos_children;

use areal_runtime_exec_native::{NativeBackend, SandboxProfile};
use areal_runtime_protocol::{Error, ErrorCode, NetworkRequest, OutputStream, Result};
use areal_runtime_supervisor::{
    backend::{Backend, Event, Execution, ScopeAccess},
    browser_policy::*,
};
use async_trait::async_trait;
use std::{os::fd::AsRawFd, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
    process::Command,
    sync::mpsc,
    time::{sleep, timeout},
};

struct Worker {
    native: NativeBackend,
    node: PathBuf,
    library: PathBuf,
}
fn lost() -> Error {
    Error::new(ErrorCode::Unavailable, "browser worker unavailable")
}

#[async_trait]
impl Backend for Worker {
    fn restricted_scope_isolation(&self) -> bool {
        self.native.restricted_scope_isolation()
    }
    fn supports_input(&self) -> bool {
        true
    }
    fn check_scope(&self, s: ScopeAccess, r: bool) -> Result<()> {
        self.native.check_scope(s, r)
    }
    async fn write(&self, id: &str, key: &str, bytes: &[u8]) -> Result<()> {
        self.native.write(id, key, bytes).await
    }
    async fn terminate(&self, id: &str) -> Result<()> {
        self.native.terminate(id).await
    }
    async fn close_stdin(&self, id: &str) -> Result<()> {
        self.native.close_stdin(id).await
    }
    async fn shutdown(&self) -> Result<()> {
        self.native.shutdown().await
    }
    async fn start(&self, mut e: Execution) -> Result<mpsc::Receiver<Event>> {
        let socket = e.cwd.join("pipe");
        let listener = UnixListener::bind(&socket).map_err(|_| lost())?;
        let mut chrome = Command::new(&e.builtin_executables[0]);
        chrome
            .env_clear()
            .envs(&e.env)
            .current_dir(&e.cwd)
            .args([
                "--headless",
                "--remote-debugging-pipe",
                "--disable-background-networking",
                "--no-first-run",
                "--disable-extensions",
                "--disable-breakpad",
            ])
            .arg(format!("--user-data-dir={}", e.cwd.join("data").display()))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .process_group(0);
        e.builtin_executables = vec![self.node.clone()];
        e.read_roots.push(self.library.clone());
        e.read_roots.push(
            e.trusted_executable
                .as_ref()
                .and_then(|p| p.ancestors().nth(2))
                .ok_or_else(lost)?
                .join("package.json"),
        );
        e.argv = vec![
            self.node.display().to_string(),
            e.argv[0].clone(),
            self.library.display().to_string(),
        ];
        let mut events = self.native.start(e).await?;
        let (tx, rx) = mpsc::channel(16);
        tokio::spawn(async move {
            let connected = timeout(Duration::from_secs(5), listener.accept()).await;
            drop(listener);
            let _ = std::fs::remove_file(socket);
            let child = if let Ok(Ok((pipe, _))) = connected {
                // Chromium 在 fd 3/4 上读写以 NUL 分隔的消息。管道不进入日志或 Host 协议。
                let fd = pipe.as_raw_fd();
                unsafe {
                    chrome.pre_exec(move || {
                        if libc::fcntl(fd, libc::F_SETFL, 0) < 0
                            || libc::dup2(fd, 3) < 0
                            || libc::dup2(fd, 4) < 0
                        {
                            return Err(std::io::Error::last_os_error());
                        }
                        Ok(())
                    });
                }
                chrome.spawn().ok()
            } else {
                None
            };
            drop(chrome);
            #[cfg(target_os = "macos")]
            let mut descendants = child
                .as_ref()
                .and_then(|c| c.id())
                .and_then(|pid| macos_children::Descendants::new(pid as i32).ok());
            let mut ready = false;
            let mut observed = tokio::time::interval(Duration::from_millis(50));
            let mut output = tokio::io::stdout();
            let mut exited = false;
            loop {
                tokio::select! {
                    _=observed.tick()=>{#[cfg(target_os="macos")] if let Some(d)=&mut descendants && d.observe().is_err(){descendants=None;}}
                    event=events.recv()=>match event {
                        Some(Event::Output(OutputStream::Stdout,b))=>{
                            if !ready {
                                ready=b.ends_with(b"\n");
                                if tx.send(Event::Output(OutputStream::Stdout,b)).await.is_err(){break}
                            } else if output.write_all(&b).await.is_err() || output.flush().await.is_err(){break}
                        }
                        Some(Event::Output(..))=>{},
                        Some(Event::Exited{..})=>exited=true,
                        Some(Event::Closed)=>break,
                        _=>{exited=false; break}
                    }
                }
            }
            if let Some(mut c) = child {
                if timeout(Duration::from_secs(2), c.wait()).await.is_err() {
                    let _ = c.kill().await;
                }
                exited &= c.wait().await.is_ok();
                #[cfg(target_os = "macos")]
                {
                    exited &= if let Some(mut d) = descendants {
                        d.finish().await.is_ok()
                    } else {
                        false
                    };
                }
            }
            if exited {
                let _ = tx
                    .send(Event::Exited {
                        exit_code: None,
                        signal: None,
                        sandbox_denied: false,
                        background_descendants_signalled: false,
                    })
                    .await;
                let _ = tx.send(Event::Closed).await;
            }
        });
        Ok(rx)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<()> {
    if !cfg!(target_os = "macos") {
        return Err(lost());
    }
    let mut args = std::env::args().skip(1);
    let mut pin = || -> Result<PinnedBinary> {
        let path = PathBuf::from(args.next().ok_or_else(lost)?);
        let hex = args.next().ok_or_else(lost)?;
        if !hex.is_ascii() || hex.len() != 64 {
            return Err(lost());
        }
        let mut sha256 = [0; 32];
        for (i, b) in sha256.iter_mut().enumerate() {
            *b = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).map_err(|_| lost())?;
        }
        Ok(PinnedBinary { path, sha256 })
    };
    let provider = pin()?;
    let chromium = pin()?;
    let node = pin()?;
    let library = PathBuf::from(args.next().ok_or_else(lost)?);
    let scratch = PathBuf::from(args.next().ok_or_else(lost)?);
    let workspace = PathBuf::from(args.next().ok_or_else(lost)?);
    node.verify(&scratch, &workspace)?;
    if !library.ends_with("playwright-core")
        || library.starts_with(&workspace)
        || library.starts_with(&scratch)
        || library.canonicalize().ok() != Some(library.clone())
    {
        return Err(lost());
    }
    let owner = BrowserOwner {
        user: unsafe { libc::geteuid() }.to_string(),
        host: args.next().ok_or_else(lost)?,
        workspace,
        auth_domain: args.next().ok_or_else(lost)?,
    };
    let backend = Arc::new(Worker {
        native: NativeBackend::launch_with_profile(SandboxProfile::Native).await?,
        node: node.path,
        library,
    });
    let deployment = BrowserDeployment {
        provider,
        chromium,
        scratch,
        network: NetworkRequest::Inherit,
        display_session: None,
    };
    let session = deployment.launch(backend.clone(), owner, false).await?;
    println!("READY");
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    loop {
        tokio::select! {
            _=sleep(Duration::from_millis(100))=>{if session.finished(){break}},
            line=lines.next_line()=>{
                let Ok(Some(mut line))=line else{break};
                if line.len()>1024*1024{break}
                line.push('\n');
                if backend.write(&session.generation,"request",line.as_bytes()).await.is_err(){break}
            }
        }
    }
    if session.stop().await.cleanup_confirmed {
        println!("CLEAN");
        Ok(())
    } else {
        Err(lost())
    }
}
