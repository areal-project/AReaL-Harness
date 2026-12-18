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
use std::os::unix::fs::DirBuilderExt;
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
    profile: Option<WorkspaceProfile>,
    headed: bool,
}
fn presentation(headed: bool) -> &'static [&'static str] {
    if headed {
        &["--start-minimized", "--no-startup-window"]
    } else {
        &["--headless=new", "--force-device-scale-factor=2"]
    }
}
fn browser_command(executable: &std::path::Path, headed: bool) -> Command {
    let mut chrome = Command::new(executable);
    chrome.args(presentation(headed));
    // Chrome for Testing 固定使用 Chrome Safe Storage，重签后跨 Team ID 会触发钥匙串授权。
    // 工作区使用独立的 0700 用户数据目录，不依赖系统钥匙串保护。
    #[cfg(target_os = "macos")]
    chrome.arg("--use-mock-keychain");
    chrome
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
        let mut chrome = browser_command(&e.builtin_executables[0], self.headed);
        let data = if let Some(profile) = &self.profile {
            chrome.arg(format!("--disk-cache-dir={}", profile.cache().display()));
            profile.data()
        } else {
            e.cwd.join("data")
        };
        chrome
            .env_clear()
            .envs(&e.env)
            .current_dir(&e.cwd)
            .args([
                "--no-default-browser-check",
                "--disable-session-crashed-bubble",
                "--disable-sync",
                "--disable-infobars",
                "--disable-component-update",
                "--disable-background-timer-throttling",
                "--disable-backgrounding-occluded-windows",
                "--disable-renderer-backgrounding",
                "--remote-debugging-pipe",
                "--disable-background-networking",
                "--no-first-run",
                "--disable-extensions",
                "--disable-breakpad",
            ])
            .arg(format!("--user-data-dir={}", data.display()))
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
            "--no-global-search-paths".into(),
            e.argv[0].clone(),
            self.library.display().to_string(),
            if self.headed {
                "--headed"
            } else {
                "--headless"
            }
            .into(),
            if self.profile.is_some() {
                "--persistent"
            } else {
                "--ephemeral"
            }
            .into(),
        ];
        // 外置部署的脚本和 Playwright 必须来自同一个封印目录。禁止从祖先 node_modules 补依赖。
        if let Some(root) = self
            .library
            .parent()
            .filter(|p| p.ends_with("Contents/Resources/areal-browser"))
        {
            if e.trusted_executable.as_deref() != Some(&root.join("dist/modeBWorker.cjs"))
                || self.node != root.join("node")
            {
                return Err(lost());
            }
            // 只给 Node 开放本代 Lease 下的独占子目录，随 profile 一起核验并清理。
            // Node 会把权限路径中的星号解释为通配符。
            let artifacts = e.cwd.join("artifacts");
            let tmp = artifacts
                .to_str()
                .filter(|p| !p.contains('*'))
                .ok_or_else(lost)?;
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&artifacts)
                .map_err(|_| lost())?;
            e.env.insert("TMPDIR".into(), tmp.into());
            e.argv.splice(
                1..1,
                [
                    "--permission".into(),
                    format!("--allow-fs-read={}", root.display()),
                    format!("--allow-fs-write={tmp}"),
                ],
            );
        }
        let headed = self.headed;
        let mut events = self.native.start(e).await?;
        let (tx, rx) = mpsc::channel(16);
        tokio::spawn(async move {
            let connected = timeout(Duration::from_secs(10), listener.accept()).await;
            drop(listener);
            let _ = std::fs::remove_file(socket);
            let mut child = if let Ok(Ok((pipe, _))) = connected {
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
            #[cfg(target_os = "macos")]
            if let Some(d) = &mut descendants
                && d.observe().is_err()
            {
                descendants = None;
            }
            let mut output = tokio::io::stdout();
            let mut exited = false;
            // 启动阶段限定 READY 握手等待上限，若 Chrome 启动失败或提前退出则立即终止而非挂死。
            let startup_deadline = sleep(Duration::from_secs(if headed { 18 } else { 12 }));
            tokio::pin!(startup_deadline);
            if let Some(chrome) = child.as_mut() {
                loop {
                    tokio::select! {
                        _ = &mut startup_deadline, if !ready => {
                            exited = false;
                            break;
                        }
                        _ = chrome.wait(), if !ready => break,
                        _ = async {
                            #[cfg(target_os = "macos")]
                            if let Some(d) = &mut descendants {
                                return d.changed(Duration::from_millis(50)).await;
                            }
                            std::future::pending::<()>().await
                        } => {
                            #[cfg(target_os = "macos")]
                            if let Some(d) = &mut descendants && d.observe().is_err() { descendants = None; }
                        }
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
            }
            if let Some(mut c) = child {
                let stopped = if wait_proven(timeout(Duration::from_secs(2), c.wait()).await) {
                    true
                } else {
                    // start_kill() 非阻塞发 SIGKILL，随后只做一次有界 wait，避免 kill().await 内部无界等待。
                    let _ = c.start_kill();
                    wait_proven(timeout(Duration::from_secs(3), c.wait()).await)
                };
                exited &= stopped;
                #[cfg(target_os = "linux")]
                {
                    exited &= reap_orphans().await;
                }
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
    if !cfg!(any(target_os = "macos", target_os = "linux")) {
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
    if !library.is_dir()
        || !library.ends_with("playwright-core")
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
    let mode = args.next().unwrap_or_else(|| "--headless".into());
    let headed = mode == "--headed";
    let persistent = args.next().as_deref() == Some("--persistent");
    if persistent && mode == "status" {
        let (generation, busy) = WorkspaceProfile::status(&scratch, &owner).map_err(|_| lost())?;
        println!("{generation} {}", u8::from(busy));
        return Ok(());
    }
    let mut profile = if persistent {
        Some(WorkspaceProfile::acquire(&scratch, &owner).map_err(|_| lost())?)
    } else {
        None
    };
    if matches!(mode.as_str(), "clearCache" | "clearAll") {
        let profile = profile.as_mut().ok_or_else(lost)?;
        {
            let expected = args.next().and_then(|v| v.parse().ok()).ok_or_else(lost)?;
            profile
                .clear(expected, mode == "clearAll")
                .map_err(|_| lost())?;
        }
        println!("{}", profile.generation());
        return Ok(());
    }
    if !headed && mode != "--headless" {
        return Err(lost());
    }
    let display_session = headed.then(|| {
        std::env::vars()
            .filter(|(k, _)| {
                matches!(
                    k.as_str(),
                    "__CF_USER_TEXT_ENCODING"
                        | "XDG_RUNTIME_DIR"
                        | "WAYLAND_DISPLAY"
                        | "DISPLAY"
                        | "XAUTHORITY"
                )
            })
            .collect()
    });
    #[cfg(target_os = "linux")]
    if unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) } != 0 {
        return Err(lost());
    }
    let backend = Arc::new(Worker {
        profile,
        headed,
        native: NativeBackend::launch_with_profile(SandboxProfile::Native).await?,
        node: node.path,
        library,
    });
    let deployment = BrowserDeployment {
        provider,
        chromium,
        scratch,
        network: NetworkRequest::Inherit,
        display_session,
    };
    let mut session = deployment.launch(backend.clone(), owner, headed).await?;
    if let Some(profile) = &backend.profile {
        println!("PROFILE {}", profile.generation());
    }
    // 仅调试构建的临时会话可运行无窗口控制面契约。发布构建绝不能声明模拟交接。
    if cfg!(debug_assertions) && !persistent && !headed {
        println!("READY TEST");
    } else {
        println!("READY");
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    loop {
        tokio::select! {
            _ = session.wait_finished() => break,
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

// 独立 worker 是子收割器。只在 Native 与 Chromium 主进程均已退出后回收本代孤儿。
// 未 wait 的直属子进程在此之前不会复用 PID。
#[cfg(target_os = "linux")]
async fn reap_orphans() -> bool {
    for _ in 0..50 {
        let pid = unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) };
        if pid < 0 {
            return std::io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD);
        }
        if pid == 0 {
            let Ok(tasks) = std::fs::read_dir("/proc/self/task") else {
                return false;
            };
            for task in tasks.flatten() {
                let Ok(children) = std::fs::read_to_string(task.path().join("children")) else {
                    continue;
                };
                for child in children
                    .split_whitespace()
                    .filter_map(|s| s.parse::<i32>().ok())
                    .filter(|i| *i > 1)
                {
                    unsafe {
                        libc::kill(child, libc::SIGKILL);
                    }
                }
            }
            sleep(Duration::from_millis(20)).await;
        }
    }
    false
}

#[cfg(all(test, target_os = "linux"))]
#[tokio::test]
async fn browser_reaps_detached_linux_descendants_before_unlock() {
    // 此测试独占浏览器 worker 的测试进程，不能在共享的 Host 上设置 subreaper。
    assert_eq!(
        unsafe { libc::prctl(libc::PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) },
        0
    );
    let output = std::process::Command::new("/bin/sh")
        .args(["-c", "setsid sleep 15 </dev/null >/dev/null 2>&1 & echo $!"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let pid = std::str::from_utf8(&output.stdout)
        .unwrap()
        .trim()
        .parse::<i32>()
        .unwrap();
    assert!(pid > 1);
    assert_eq!(unsafe { libc::kill(pid, 0) }, 0);
    assert!(reap_orphans().await);
    assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
    assert_eq!(
        std::io::Error::last_os_error().raw_os_error(),
        Some(libc::ESRCH)
    );
}

/// 只有进程实际退出且无 OS wait 错误时才视为已证实退出；超时或 OS wait 错误均不得宣称清理完成。
fn wait_proven(
    result: std::result::Result<
        std::io::Result<std::process::ExitStatus>,
        tokio::time::error::Elapsed,
    >,
) -> bool {
    matches!(result, Ok(Ok(_)))
}

#[test]
fn wait_proven_requires_ok_exit_status_not_io_error_or_timeout() {
    let ok_status = std::process::Command::new("/bin/sh")
        .args(["-c", "exit 0"])
        .status()
        .unwrap();
    assert!(wait_proven(Ok(Ok(ok_status))));
    assert!(!wait_proven(Ok(Err(std::io::Error::other(
        "waitpid failed"
    )))));
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let elapsed = rt.block_on(async {
        timeout(
            Duration::from_millis(1),
            std::future::pending::<std::io::Result<std::process::ExitStatus>>(),
        )
        .await
        .unwrap_err()
    });
    assert!(!wait_proven(Err(elapsed)));
}

#[test]
fn desktop_worker_defaults_to_hidden_retina() {
    assert_eq!(
        presentation(false),
        &["--headless=new", "--force-device-scale-factor=2"]
    );
    assert!(presentation(true).contains(&"--no-startup-window"));
}

#[test]
fn browser_keychain_policy_is_platform_scoped() {
    for headed in [false, true] {
        let chrome = browser_command("chrome".as_ref(), headed);
        let count = chrome
            .as_std()
            .get_args()
            .filter(|arg| *arg == "--use-mock-keychain")
            .count();
        assert_eq!(count, usize::from(cfg!(target_os = "macos")));
    }
}
