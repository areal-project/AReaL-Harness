//! Runtime-owned Unix process execution. No external agent or RPC executor.
#[cfg(target_os = "linux")]
mod linux_reaper;
#[cfg(target_os = "macos")]
mod macos_children;
mod pty;
mod sandbox;
mod worktree;
pub use sandbox::Profile as SandboxProfile;
pub use worktree::run_worktree_script;

use areal_runtime_protocol::{Error, ErrorCode, OutputStream, Result};
use areal_runtime_supervisor::backend::{Backend, Event, Execution, ScopeAccess};
use async_trait::async_trait;
use std::{
    collections::HashMap,
    io,
    os::unix::process::ExitStatusExt,
    path::PathBuf,
    process::{ExitStatus, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
#[cfg(not(target_os = "linux"))]
use tokio::process::Command;
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt},
    process::Child,
    sync::{mpsc, watch},
    task::JoinSet,
};
use tokio_util::sync::CancellationToken;

// macOS 的系统 python3 是开发工具 shim；在进入沙箱前解析到已有解释器。
// 这里只解析系统 shim；部署工具链的搜索顺序与只读范围由独立环境契约提供。
fn prepare_system_python(execution: &mut Execution) {
    #[cfg(target_os = "macos")]
    if let Ok(python) = areal_runtime_host_tools::system_python() {
        if execution
            .argv
            .first()
            .is_some_and(|arg| arg == "/usr/bin/python3")
        {
            execution.argv[0] = python.to_string_lossy().into_owned();
        }
        if let (Some(parent), Some(path)) = (python.parent(), execution.env.get_mut("PATH")) {
            *path = path
                .split(':')
                .map(|entry| {
                    if entry == "/usr/bin" {
                        format!("{}:/usr/bin", parent.display())
                    } else {
                        entry.to_owned()
                    }
                })
                .collect::<Vec<_>>()
                .join(":");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = execution;
}

#[cfg(target_os = "macos")]
static XCRUN_DB_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

#[cfg(target_os = "macos")]
extern "C" fn cleanup_trusted_xcrun_db() {
    if let Some(dir) = XCRUN_DB_DIR.get() {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// 在可信宿主侧预生成只读 `xcrun_db`，避免 Xcode 活动工具链下的 `/usr/bin/git` 在沙箱内尝试调用 `xcodebuild` 或读取宿主临时目录。
#[cfg(target_os = "macos")]
pub(crate) fn trusted_xcrun_db() -> Option<&'static std::path::Path> {
    static DB: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    DB.get_or_init(|| {
        use std::os::unix::fs::PermissionsExt;
        let git = areal_runtime_host_tools::system_git().ok()?;
        if !git.starts_with("/Applications/") {
            return None;
        }
        let dir = tempfile::Builder::new()
            .prefix(".ar-xcrun-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")
            .ok()?;
        let canonical_dir = dir.path().canonicalize().ok()?;
        let db_path = canonical_dir.join("xcrun_db");
        let output = std::process::Command::new("/usr/bin/xcrun")
            .args(["--find", "git"])
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("xcrun_db", &db_path)
            .stdin(Stdio::null())
            .output()
            .ok()?;
        if !output.status.success() || !db_path.is_file() {
            return None;
        }
        let _ = std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o444));
        let canonical_db = db_path.canonicalize().ok()?;
        // 保持目录在进程生命周期内有效，退出时由 atexit 清理，避免残留临时目录。
        let kept = dir.keep();
        if XCRUN_DB_DIR.set(kept).is_ok() {
            unsafe {
                libc::atexit(cleanup_trusted_xcrun_db);
            }
        }
        Some(canonical_db)
    })
    .as_deref()
}

#[cfg(target_os = "macos")]
fn prepare_system_git(execution: &mut Execution) {
    if let Ok(git) = areal_runtime_host_tools::system_git() {
        // 受限任务不隐式导入宿主 Git 配置或属性；仓库内配置仍由原权限校验。
        // 这些变量不是安全边界，任务显式覆盖后仍受同一 OS 沙箱限制。
        for (name, value) in [
            ("GIT_CONFIG_NOSYSTEM", "1"),
            ("GIT_CONFIG_GLOBAL", "/dev/null"),
            ("GIT_ATTR_NOSYSTEM", "1"),
            // libgit2 的默认配置搜索忽略上述 Git 环境变量，Cargo 取依赖时改用同一受限 Git。
            ("CARGO_NET_GIT_FETCH_WITH_CLI", "true"),
        ] {
            execution
                .env
                .entry(name.into())
                .or_insert_with(|| value.into());
        }
        // 浏览器由固定解释器直接执行已验证脚本，没有工具搜索路径。
        // 给每个短命进程生成 Git 专用数据库会同步启动 xcodebuild，阻塞页面就绪。
        let pinned_script = !execution.env.contains_key("PATH")
            && execution.trusted_executable.is_some()
            && execution.argv.first().is_some_and(|program| {
                execution.builtin_executables.iter().any(|path| {
                    path.is_absolute()
                        && path.as_os_str() == std::ffi::OsStr::new(program)
                        && Some(path) != execution.trusted_executable.as_ref()
                })
            });
        if !pinned_script && let Some(db) = trusted_xcrun_db() {
            execution
                .env
                .entry("xcrun_db".into())
                .or_insert_with(|| db.to_string_lossy().into_owned());
        }
        if execution
            .argv
            .first()
            .is_some_and(|arg| arg == "/usr/bin/git")
        {
            execution.argv[0] = git.to_string_lossy().into_owned();
        }
        if let (Some(parent), Some(path)) = (git.parent(), execution.env.get_mut("PATH")) {
            // 保留调用方 PATH 顺序；只替换系统入口所在位置，不继承宿主 PATH。
            *path = path
                .split(':')
                .map(|entry| {
                    if entry == "/usr/bin" {
                        format!("{}:/usr/bin", parent.display())
                    } else {
                        entry.to_owned()
                    }
                })
                .collect::<Vec<_>>()
                .join(":");
        }
    }
}

#[cfg(target_os = "macos")]
fn prepare_system_compiler(execution: &mut Execution) {
    let Ok(compiler) = areal_runtime_host_tools::system_compiler() else {
        return;
    };
    // cc/clang 在系统目录中只是 xcrun shim；链接时所需的 SDK 也由可信宿主解析。
    if let Some(program) = execution.argv.first_mut() {
        match program.as_str() {
            "/usr/bin/cc" | "/usr/bin/clang" => {
                *program = compiler.executable.to_string_lossy().into_owned()
            }
            "/usr/bin/c++" | "/usr/bin/clang++" => {
                *program = compiler
                    .executable
                    .with_file_name("clang++")
                    .to_string_lossy()
                    .into_owned()
            }
            _ => {}
        }
    }
    execution
        .env
        .entry("SDKROOT".into())
        .or_insert_with(|| compiler.sdk.to_string_lossy().into_owned());
    if let (Some(parent), Some(path)) =
        (compiler.executable.parent(), execution.env.get_mut("PATH"))
    {
        *path = path
            .split(':')
            .map(|entry| {
                if entry == "/usr/bin" {
                    format!("{}:/usr/bin", parent.display())
                } else {
                    entry.to_owned()
                }
            })
            .collect::<Vec<_>>()
            .join(":");
    }
}

#[cfg(target_os = "macos")]
fn prepare_runtime_shell(execution: &mut Execution) -> Result<()> {
    let requested = execution.argv.first().and_then(|arg| match arg.as_str() {
        "/bin/bash" | "bash" => Some("bash"),
        "/bin/sh" | "sh" => Some("sh"),
        _ => None,
    });
    let directory = match areal_runtime_host_tools::runtime_shell_directory() {
        Ok(directory) => directory,
        Err(_) if requested.is_none() => return Ok(()),
        Err(error) => {
            return Err(Error::new(
                ErrorCode::Unsupported,
                format!(
                    "private Runtime shell unavailable: {error}; build with make build or install the complete Runtime bundle; the system Bash 3.2 cannot use private scratch for here-documents"
                ),
            ));
        }
    };
    if let Some(name) = requested {
        execution.argv[0] = directory.join(name).to_string_lossy().into_owned();
    }
    // 同一沙箱和权限继续生效；只增加固定程序读取，不授予共享 /tmp 或源码写权限。
    execution
        .builtin_executables
        .extend([directory.join("bash"), directory.join("sh")]);
    if let Some(path) = execution.env.get_mut("PATH") {
        *path = format!("{}:{path}", directory.display());
    }
    Ok(())
}

const IO_TIMEOUT: Duration = Duration::from_secs(1);
#[derive(Clone)]
struct MonitorFailure {
    error: Error,
    cleanup_confirmed: bool,
}
impl From<Error> for MonitorFailure {
    fn from(error: Error) -> Self {
        Self {
            error,
            cleanup_confirmed: false,
        }
    }
}
impl MonitorFailure {
    fn cleaned(error: Error) -> Self {
        Self {
            error,
            cleanup_confirmed: true,
        }
    }
}
type MonitorResult = std::result::Result<(), MonitorFailure>;
type Input = Box<dyn AsyncWrite + Unpin + Send>;
struct Process {
    stop: CancellationToken,
    input: tokio::sync::Mutex<Option<Input>>,
    terminal: Option<pty::Master>,
    done: watch::Sender<Option<MonitorResult>>,
}
#[derive(Default)]
struct State {
    closed: bool,
    processes: HashMap<String, Arc<Process>>,
    failure: Option<Error>,
    // 别名跨命令保留，已有临时文件的绝对路径在 Runtime 关闭前仍可使用。
    temporary_aliases: HashMap<PathBuf, tempfile::TempDir>,
}

fn prepare_temporary_alias(
    execution: &mut Execution,
    profile: SandboxProfile,
    aliases: &mut HashMap<PathBuf, tempfile::TempDir>,
) -> Result<()> {
    // 仅处理已有完整宿主授权且不创建 OS 沙箱的执行；不为受限 Scope 增加路径。
    if profile != SandboxProfile::FullAccess
        || execution.network != areal_runtime_protocol::NetworkRequest::Inherit
    {
        return Ok(());
    }
    let Some(original) = execution
        .env
        .get("TMPDIR")
        .filter(|path| path.len() > 48 && std::path::Path::new(path).is_absolute())
    else {
        return Ok(());
    };
    let Ok(target) = std::fs::canonicalize(original) else {
        return Ok(());
    };
    if !target.is_dir() {
        return Ok(());
    }
    if !aliases.contains_key(&target) {
        // 使用短的私有目录，为 AF_UNIX 客户端自行追加的 socket 名保留空间。
        use std::os::unix::fs::PermissionsExt;
        let directory = tempfile::Builder::new()
            .prefix(".ar-tmp-")
            .permissions(std::fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")
            .map_err(spawn_error)?;
        std::os::unix::fs::symlink(&target, directory.path().join("t")).map_err(spawn_error)?;
        aliases.insert(target.clone(), directory);
    }
    let alias = aliases[&target].path().join("t");
    if std::fs::read_link(&alias).ok().as_ref() != Some(&target) {
        return Err(Error::new(
            ErrorCode::Conflict,
            "Runtime temporary directory alias was removed or redirected",
        ));
    }
    execution
        .env
        .insert("TMPDIR".into(), alias.to_string_lossy().into_owned());
    Ok(())
}
pub struct NativeBackend {
    profile: SandboxProfile,
    state: Arc<Mutex<State>>,
    stop: CancellationToken,
}
impl NativeBackend {
    pub async fn launch_with_profile(profile: SandboxProfile) -> Result<Self> {
        #[cfg(target_os = "linux")]
        if !linux_reaper::helper_path().map_err(spawn_error)?.is_file() {
            return Err(Error::new(
                ErrorCode::Unsupported,
                "areal-runtime-reaper missing beside host executable; build/install the complete Runtime bundle",
            ));
        }
        sandbox::supported(profile)?;
        sandbox::preflight(profile)?;
        let program = match profile {
            SandboxProfile::Native => {
                #[cfg(target_os = "linux")]
                {
                    "/usr/bin/bwrap"
                }
                #[cfg(not(target_os = "linux"))]
                {
                    "/usr/bin/sandbox-exec"
                }
            }
            SandboxProfile::FullAccess => "/bin/sh",
            SandboxProfile::OuterContainerPerf => "/usr/bin/bwrap",
        };
        if !std::path::Path::new(program).is_file() {
            return Err(Error::new(
                ErrorCode::Unsupported,
                format!("sandbox executable missing: {program}"),
            ));
        }
        Ok(Self {
            profile,
            state: Arc::new(Mutex::new(State::default())),
            stop: CancellationToken::new(),
        })
    }
}
impl Drop for NativeBackend {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

#[cfg(target_os = "macos")]
fn macos_command(execution: &Execution, sandbox_program: &str) -> Command {
    // 内置搜索通过 process.start 进入，也必须复用部署助手的启动桥接。
    // 只匹配部署给出的绝对路径；不解析调用方别名、不信任同目录的其他程序。
    let builtin = execution.argv.first().is_some_and(|program| {
        execution.builtin_executables.iter().any(|helper| {
            helper.is_absolute() && helper.as_os_str() == std::ffi::OsStr::new(program)
        })
    });
    if execution.trusted_executable.is_some() || builtin {
        let mut command = Command::new("/usr/bin/python3");
        command.args(["-I", "-S", "-c", "import os,signal,subprocess,sys; r=subprocess.run(sys.argv[1:]).returncode; signal.signal(-r,signal.SIG_DFL) if r<0 and -r not in (signal.SIGKILL,signal.SIGSTOP) else None; os.kill(os.getpid(),-r) if r<0 else None; sys.exit(r)"]);
        command.arg(sandbox_program);
        command
    } else {
        Command::new(sandbox_program)
    }
}

#[async_trait]
impl Backend for NativeBackend {
    fn sandbox_profile(&self) -> &'static str {
        self.profile.name()
    }
    fn restricted_scope_isolation(&self) -> bool {
        // Both Linux sandbox profiles use linux_command and seccomp. The
        // supervisor also requires check_scope's native preflight to pass.
        let restricted = sandbox::effective_profile(self.profile, ScopeAccess::Restricted, false);
        matches!(
            restricted,
            SandboxProfile::Native | SandboxProfile::OuterContainerPerf
        ) && sandbox::supported(SandboxProfile::Native).is_ok()
    }
    fn check_scope(&self, access: ScopeAccess, has_read_only_paths: bool) -> Result<()> {
        let effective = sandbox::effective_profile(self.profile, access, has_read_only_paths);
        sandbox::supported(effective)?;
        sandbox::preflight(if effective == SandboxProfile::OuterContainerPerf {
            SandboxProfile::Native
        } else {
            effective
        })
    }
    fn supports_input(&self) -> bool {
        true
    }
    async fn start(&self, mut execution: Execution) -> Result<mpsc::Receiver<Event>> {
        self.check_scope(
            execution.scope_access,
            !execution.read_only_paths.is_empty() || !execution.control_mask.denied.is_empty(),
        )?;
        prepare_system_python(&mut execution);
        // 准入、路径沙箱与 syscall 策略必须使用同一个有效 Scope，不能只看父部署模式。
        let effective = sandbox::effective_profile(
            self.profile,
            execution.scope_access,
            !execution.read_only_paths.is_empty() || !execution.control_mask.denied.is_empty(),
        );
        {
            let mut state = self.state.lock().unwrap();
            if state.closed || self.stop.is_cancelled() {
                return Err(Error::new(ErrorCode::ScopeClosed, "backend is closed"));
            }
            prepare_temporary_alias(&mut execution, effective, &mut state.temporary_aliases)?;
        }
        #[cfg(target_os = "macos")]
        if effective != SandboxProfile::FullAccess {
            prepare_system_git(&mut execution);
            prepare_system_compiler(&mut execution);
            prepare_runtime_shell(&mut execution)?;
        }
        let mut argv = sandbox::command(&execution, effective)?;
        let filter = sandbox::seccomp(&mut argv, effective, execution.network)?;
        // Locally linked Mach-O helpers can be killed by AMFI when their
        // spawning parent is a Rust development binary. A signed system parent
        // launches the unchanged sandbox command. It shares our process group
        // and pipes, waits for its child, and preserves signal exit facts.
        // Isolated Python cannot import code from the writable working directory.
        let detach = execution.detach
            && effective == SandboxProfile::FullAccess
            && execution.scope_access == ScopeAccess::Unrestricted
            && execution.network == areal_runtime_protocol::NetworkRequest::Inherit
            && !execution.tty;
        #[cfg(target_os = "macos")]
        let mut command = macos_command(&execution, &argv[0]);
        #[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
        let mut command = Command::new(&argv[0]);
        #[cfg(target_os = "linux")]
        let (mut command, mut reaper) =
            linux_reaper::prepare(&argv, &execution, detach, filter.as_ref())
                .map_err(spawn_error)?;
        #[cfg(not(target_os = "linux"))]
        {
            let _ = filter;
            command.args(&argv[1..]);
        }
        command
            .current_dir(&execution.cwd)
            .env_clear()
            // Linux 关闭生命周期管道会触发回收；不能先杀掉负责 wait 的 helper。
            .kill_on_drop(!cfg!(target_os = "linux"));
        #[cfg(not(target_os = "linux"))]
        command.envs(&execution.env);
        // No await between admission, spawn and ownership handoff. Shutdown
        // cannot miss a child even if the caller drops its start future.
        let (child, process, outputs) = {
            let mut state = self.state.lock().unwrap();
            if state.closed || self.stop.is_cancelled() {
                return Err(Error::new(ErrorCode::ScopeClosed, "backend is closed"));
            }
            if state.processes.contains_key(&execution.process_id) {
                return Err(Error::new(ErrorCode::Conflict, "process already exists"));
            }
            let mut input: Option<Input> = None;
            let mut terminal = None;
            let mut outputs: Vec<(OutputStream, Box<dyn AsyncRead + Unpin + Send>)> = Vec::new();
            if execution.tty {
                let (master, slave) = pty::open().map_err(spawn_error)?;
                command
                    .stdin(slave.try_clone().map_err(spawn_error)?)
                    .stdout(slave.try_clone().map_err(spawn_error)?)
                    .stderr(slave);
                // Linux 的控制终端归实际命令所有，不让回收器接收终端组信号。
                #[cfg(not(target_os = "linux"))]
                unsafe {
                    command.pre_exec(|| {
                        if libc::setsid() < 0 || libc::ioctl(0, libc::TIOCSCTTY as _, 0) < 0 {
                            return Err(io::Error::last_os_error());
                        }
                        Ok(())
                    });
                }
                terminal = Some(master.clone());
                input = Some(Box::new(master.clone()));
                outputs.push((OutputStream::Pty, Box::new(master)));
            } else {
                #[cfg(not(target_os = "linux"))]
                command.process_group(0);
                command
                    .stdin(if execution.pipe_stdin {
                        Stdio::piped()
                    } else {
                        Stdio::null()
                    })
                    .stdout(Stdio::piped())
                    .stderr(Stdio::piped());
            }
            let mut child = command
                .spawn()
                .map_err(|error| spawn_execution_error(error, &execution, effective))?;
            #[cfg(target_os = "linux")]
            reaper.spawned();
            // Command retains configured PTY slave descriptors until dropped.
            drop(command);
            #[cfg(target_os = "linux")]
            drop(filter);
            if !execution.tty {
                input = child.stdin.take().map(|stdin| Box::new(stdin) as Input);
                outputs.push((OutputStream::Stdout, Box::new(child.stdout.take().unwrap())));
                outputs.push((OutputStream::Stderr, Box::new(child.stderr.take().unwrap())));
            }
            let process = Arc::new(Process {
                stop: self.stop.child_token(),
                input: tokio::sync::Mutex::new(input),
                terminal,
                done: watch::channel(None).0,
            });
            state
                .processes
                .insert(execution.process_id.clone(), process.clone());
            (child, process, outputs)
        };
        let state = self.state.clone();
        let stop = self.stop.clone();
        let (tx, rx) = mpsc::channel(128);
        #[cfg(target_os = "linux")]
        let enoent_context = (effective == SandboxProfile::FullAccess)
            .then(|| FullAccessEnoentContext::from_execution(&execution));
        #[cfg(target_os = "linux")]
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        #[cfg(target_os = "linux")]
        let mut startup_done = process.done.subscribe();
        tokio::spawn(async move {
            let result = monitor(
                child,
                &process,
                outputs,
                tx.clone(),
                detach,
                #[cfg(target_os = "linux")]
                reaper,
                #[cfg(target_os = "linux")]
                started_tx,
            )
            .await;
            {
                let mut state = state.lock().unwrap();
                if let Err(failure) = &result
                    && !failure.cleanup_confirmed
                {
                    state.closed = true;
                    stop.cancel();
                    state.failure.get_or_insert_with(|| failure.error.clone());
                }
                process.done.send_replace(Some(result.clone()));
                state.processes.remove(&execution.process_id);
            }
            if let Err(failure) = result {
                // 失败原因先于 EOF 交给 Supervisor，避免只剩下笼统的流丢失错误。
                let _ = send(
                    &tx,
                    Event::Failed {
                        error: failure.error,
                        cleanup_confirmed: failure.cleanup_confirmed,
                    },
                )
                .await;
            }
        });
        // 先登记并移交 monitor 所有权，再等待真实命令的启动回执。
        // 调用方丢弃 start future 时，rx 关闭仍会触发已登记执行的回收。
        #[cfg(target_os = "linux")]
        if let Err(mut error) = started_rx
            .await
            .map_err(|_| cleanup_error("execution startup monitor was lost"))?
        {
            // 拒绝回执必须晚于登记清除，避免多线程调用方立即重试同一 ID 时撞上旧项。
            while startup_done.borrow_and_update().is_none() {
                startup_done
                    .changed()
                    .await
                    .map_err(|_| cleanup_error("execution startup cleanup was lost"))?;
            }
            if let Some(context) = &enoent_context {
                annotate_reaper_enoent(&mut error, context);
            }
            return Err(error);
        }
        Ok(rx)
    }
    async fn write(&self, process_id: &str, _write_id: &str, bytes: &[u8]) -> Result<()> {
        let process = self
            .state
            .lock()
            .unwrap()
            .processes
            .get(process_id)
            .cloned()
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "process has exited"))?;
        tokio::select! {
            _ = process.stop.cancelled() => Err(unavailable("process input was closed")),
            result = async {
                let mut input = process.input.lock().await;
                let input = input.as_mut().ok_or_else(|| Error::new(ErrorCode::Unsupported, "process has no input pipe"))?;
                input.write_all(bytes).await.map_err(|e| unavailable(&format!("process input failed: {e}")))
            } => result,
        }
    }
    fn supports_terminal_control(&self) -> bool {
        true
    }
    async fn resize(&self, process_id: &str, cols: u16, rows: u16) -> Result<()> {
        let process = self
            .state
            .lock()
            .unwrap()
            .processes
            .get(process_id)
            .cloned()
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "process has exited"))?;
        let _input = process.input.lock().await;
        process
            .terminal
            .as_ref()
            .ok_or_else(|| Error::new(ErrorCode::Unsupported, "process is not a PTY"))?
            .resize(cols, rows)
            .map_err(spawn_error)
    }
    async fn close_stdin(&self, process_id: &str) -> Result<()> {
        let process = self
            .state
            .lock()
            .unwrap()
            .processes
            .get(process_id)
            .cloned()
            .ok_or_else(|| Error::new(ErrorCode::NotFound, "process has exited"))?;
        let mut input = process.input.lock().await;
        if let Some(terminal) = &process.terminal {
            let eof = terminal
                .eof_character()
                .map_err(|e| Error::new(ErrorCode::Unsupported, e.to_string()))?;
            if let Some(input) = input.as_mut() {
                input
                    .write_all(&[eof])
                    .await
                    .map_err(|e| unavailable(&e.to_string()))?;
            }
        }
        // 丢弃 ChildStdin 才会向 pipe 发送真实 EOF；PTY 使用终端配置的 VEOF。
        input.take();
        Ok(())
    }
    async fn terminate(&self, process_id: &str) -> Result<()> {
        if let Some(process) = self.state.lock().unwrap().processes.get(process_id) {
            process.stop.cancel();
        }
        Ok(())
    }
    async fn shutdown(&self) -> Result<()> {
        let processes: Vec<_> = {
            let mut state = self.state.lock().unwrap();
            state.closed = true;
            self.stop.cancel();
            state.processes.values().cloned().collect()
        };
        let result = tokio::time::timeout(Duration::from_secs(3), async {
            let mut failure = None;
            for process in processes {
                let mut done = process.done.subscribe();
                loop {
                    if let Some(result) = done.borrow_and_update().clone() {
                        if let Err(error) = result
                            && !error.cleanup_confirmed
                        {
                            failure.get_or_insert(error.error);
                        }
                        break;
                    }
                    if done.changed().await.is_err() {
                        failure.get_or_insert_with(|| cleanup_error("process cleanup lost"));
                        break;
                    }
                }
            }
            // One failed process must not skip waiting for the other owned
            // children. Preserve the failure after every cleanup has settled.
            failure.map_or(Ok(()), Err)
        })
        .await
        .map_err(|_| cleanup_error("process cleanup deadline exceeded"))?;
        result?;
        let mut state = self.state.lock().unwrap();
        if let Some(error) = &state.failure {
            return Err(error.clone());
        }
        // 已确认全部子进程清理后，仅移除私有别名；原 scratch 与文件不受影响。
        state.temporary_aliases.clear();
        Ok(())
    }
}

// Killing a process group covers ordinary descendants. Detached sessions are
// not claimed as verified process-tree cleanup by the public capabilities.
#[cfg(not(target_os = "linux"))]
struct Group {
    pid: i32,
    signalled: bool,
}
#[cfg(not(target_os = "linux"))]
impl Group {
    fn kill(&mut self) -> io::Result<bool> {
        if self.signalled {
            return Ok(false);
        }
        let delivered = unsafe { libc::kill(-self.pid, libc::SIGKILL) } == 0;
        if !delivered {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ESRCH) {
                return Err(error);
            }
        }
        self.signalled = true;
        Ok(delivered)
    }
}
#[cfg(not(target_os = "linux"))]
impl Drop for Group {
    fn drop(&mut self) {
        let _ = self.kill();
    }
}

async fn monitor(
    mut child: Child,
    process: &Process,
    outputs: Vec<(OutputStream, Box<dyn AsyncRead + Unpin + Send>)>,
    tx: mpsc::Sender<Event>,
    detach: bool,
    #[cfg(target_os = "linux")] mut reaper: linux_reaper::Reaper,
    #[cfg(target_os = "linux")] started: tokio::sync::oneshot::Sender<Result<()>>,
) -> MonitorResult {
    #[cfg(target_os = "linux")]
    {
        let result = tokio::select! {
            result = reaper.started(&mut child) => Some(result),
            _ = process.stop.cancelled() => None,
            _ = tx.closed() => None,
        };
        let result = match result {
            Some(result) => result,
            None => {
                reaper.terminate();
                reaper.started(&mut child).await
            }
        };
        let failure = result.as_ref().err().cloned();
        let _ = started.send(result);
        if let Some(error) = failure {
            if error.code == ErrorCode::InvalidArgument {
                // START_FAILED 已确认没有工作负载，并 wait helper；只拒绝这次执行。
                return Ok(());
            }
            reaper.terminate();
            // 异常 helper 可能继续收养 D 态后代；保留明确 waiter，不先杀回收者。
            tokio::spawn(async move { child.wait().await });
            return Err(error.into());
        }
    }
    #[cfg(not(target_os = "linux"))]
    let mut group = Group {
        pid: child.id().expect("spawned child has pid") as i32,
        signalled: false,
    };
    #[cfg(target_os = "macos")]
    let mut descendants = macos_children::Descendants::new(group.pid)
        .map_err(|error| cleanup_error(&error.to_string()))?;
    let mut readers = JoinSet::new();
    for (stream, mut reader) in outputs {
        let tx = tx.clone();
        let stop = process.stop.clone();
        readers.spawn(async move {
            let result = async {
                let mut bytes = vec![0; 8192];
                loop {
                    let count = reader
                        .read(&mut bytes)
                        .await
                        .map_err(|e| cleanup_error(&format!("output read failed: {e}")))?;
                    if count == 0 {
                        return Ok(());
                    }
                    send(&tx, Event::Output(stream, bytes[..count].to_vec())).await?;
                }
            }
            .await;
            if result.is_err() {
                stop.cancel();
            }
            result
        });
    }
    let mut cancelled = false;
    #[cfg(target_os = "linux")]
    let (status, background_descendants_signalled): (ExitStatus, bool) = {
        let result = tokio::select! {
            result = reaper.finish(&mut child) => Some(result),
            _ = process.stop.cancelled() => None,
            _ = tx.closed() => None,
        };
        let result = match result {
            Some(result) => result,
            None => {
                cancelled = true;
                reaper.terminate();
                reaper.finish(&mut child).await
            }
        };
        match result {
            Ok(status) => status,
            Err(message) => {
                reaper.terminate();
                tokio::spawn(async move { child.wait().await });
                return Err(cleanup_error(&message).into());
            }
        }
    };
    #[cfg(not(target_os = "linux"))]
    let (status, background_descendants_signalled): (ExitStatus, bool) = {
        let status = loop {
            #[cfg(target_os = "macos")]
            if !detach {
                descendants
                    .observe()
                    .map_err(|error| cleanup_error(&error.to_string()))?;
            }
            let tree_changed = async {
                #[cfg(target_os = "macos")]
                descendants.changed(Duration::from_millis(10)).await;
                #[cfg(not(target_os = "macos"))]
                std::future::pending::<()>().await;
            };
            tokio::select! {
                status = child.wait() => break Some(status),
                _ = process.stop.cancelled() => break None,
                _ = tx.closed() => break None,
                _ = tree_changed, if !detach => {},
            }
        };
        if status.is_none() {
            cancelled = true;
        }
        let status = match status {
            Some(status) => status,
            None => match group.kill() {
                Ok(_) => child.wait().await,
                // macOS can reject a signal to an already-exiting group. Accept
                // this only if wait confirms that our leader has actually exited;
                // output EOF is still required below before reporting Closed.
                Err(error) if exited_group_error(&error) => {
                    // Signal permission and waitability can change in separate
                    // kernel steps. Wait for actual exit, with a bounded deadline.
                    let status = tokio::time::timeout(IO_TIMEOUT, child.wait())
                        .await
                        .map_err(|_| {
                            cleanup_error(&format!("group termination failed: {error}"))
                        })?;
                    group.signalled = true;
                    status
                }
                Err(error) => {
                    return Err(cleanup_error(&format!("group termination failed: {error}")).into());
                }
            },
        }
        .map_err(|e| cleanup_error(&format!("wait failed: {e}")))?;
        if detach && !cancelled {
            group.signalled = true;
            (status, false)
        } else {
            // Close descendants' inherited pipes before reporting completion. A reaped
            // leader plus stream EOF is the managed-process guarantee, not a claim of
            // complete descendant-tree cleanup.
            let group_signalled = match group.kill() {
                Ok(delivered) => delivered,
                Err(error) if exited_group_error(&error) => {
                    group.signalled = true;
                    false
                }
                Err(error) => {
                    return Err(cleanup_error(&format!("group cleanup failed: {error}")).into());
                }
            };
            #[cfg(target_os = "macos")]
            let group_signalled = descendants
                .finish()
                .await
                .map_err(|error| cleanup_error(&error.to_string()))?
                || group_signalled;
            (status, group_signalled)
        }
    };
    process.stop.cancel();
    process.input.lock().await.take();
    if detach && !cancelled {
        let _ = tokio::time::timeout(Duration::from_millis(200), async {
            while let Some(result) = readers.join_next().await {
                let _ = result;
            }
        })
        .await;
        readers.abort_all();
        while readers.join_next().await.is_some() {}
    } else {
        tokio::time::timeout(IO_TIMEOUT, async {
            while let Some(result) = readers.join_next().await {
                result.map_err(|e| cleanup_error(&format!("output task failed: {e}")))??;
            }
            Ok::<_, Error>(())
        })
        .await
        .map_err(|_| {
            MonitorFailure::cleaned(cleanup_error("output did not close after process exit"))
        })?
        .map_err(MonitorFailure::cleaned)?;
    }
    send(
        &tx,
        Event::Exited {
            background_descendants_signalled,
            exit_code: status.code(),
            signal: status.signal(),
            sandbox_denied: false,
        },
    )
    .await
    .map_err(MonitorFailure::cleaned)?;
    send(&tx, Event::Closed)
        .await
        .map_err(MonitorFailure::cleaned)
}
#[cfg(not(target_os = "linux"))]
fn exited_group_error(error: &io::Error) -> bool {
    cfg!(target_os = "macos") && error.raw_os_error() == Some(libc::EPERM)
}

async fn send(tx: &mpsc::Sender<Event>, event: Event) -> Result<()> {
    tokio::time::timeout(IO_TIMEOUT, tx.send(event))
        .await
        .map_err(|_| cleanup_error("process output consumer stalled"))?
        .map_err(|_| cleanup_error("process output consumer closed"))
}
fn spawn_error(error: io::Error) -> Error {
    Error::new(
        ErrorCode::InvalidArgument,
        format!("cannot start sandboxed process: {error}"),
    )
}

struct FullAccessEnoentContext {
    cwd: PathBuf,
    program: Option<String>,
    path_env: Option<String>,
}

impl FullAccessEnoentContext {
    fn from_execution(execution: &Execution) -> Self {
        Self {
            cwd: execution.cwd.clone(),
            program: execution.argv.first().cloned(),
            path_env: execution.env.get("PATH").cloned(),
        }
    }

    fn describe(&self) -> Option<String> {
        // 仅在 full-access 未收窄执行下细化 ENOENT 原因，不为受限沙箱构造宿主路径探测 oracle。
        if !self.cwd.exists() {
            return Some(format!(
                "working directory {:?} does not exist",
                self.cwd.display()
            ));
        }
        if !self.cwd.is_dir() {
            return Some(format!(
                "working directory {:?} is not a directory",
                self.cwd.display()
            ));
        }
        let program = self.program.as_deref()?;
        if !program.contains('/') {
            let found_in_path = self.path_env.as_deref().is_some_and(|raw_path| {
                std::env::split_paths(raw_path).any(|dir| {
                    let candidate = if dir.as_os_str().is_empty() {
                        self.cwd.join(program)
                    } else if dir.is_absolute() {
                        dir.join(program)
                    } else {
                        self.cwd.join(dir).join(program)
                    };
                    candidate.is_file()
                })
            });
            return Some(if found_in_path {
                format!(
                    "executable {program:?} was found in PATH, but its #! interpreter or dynamic linker was not found"
                )
            } else {
                format!("executable {program:?} not found in PATH")
            });
        }
        let candidate = if std::path::Path::new(program).is_absolute() {
            PathBuf::from(program)
        } else {
            self.cwd.join(program)
        };
        Some(if candidate.exists() {
            format!(
                "executable {program:?} exists, but its #! interpreter or dynamic linker was not found"
            )
        } else {
            format!("executable {program:?} does not exist")
        })
    }
}

fn spawn_execution_error(
    error: io::Error,
    execution: &Execution,
    effective: SandboxProfile,
) -> Error {
    if effective == SandboxProfile::FullAccess
        && error.kind() == io::ErrorKind::NotFound
        && let Some(detail) = FullAccessEnoentContext::from_execution(execution).describe()
    {
        return Error::new(
            ErrorCode::InvalidArgument,
            format!("cannot start sandboxed process: {detail} ({error})"),
        );
    }
    spawn_error(error)
}

#[cfg(any(target_os = "linux", test))]
fn annotate_reaper_enoent(error: &mut Error, context: &FullAccessEnoentContext) {
    const PREFIX: &str = "cannot start sandboxed process: ";
    if error.code == ErrorCode::InvalidArgument
        && let Some(raw) = error.message.strip_prefix(PREFIX)
        && (raw.contains("No such file or directory") || raw.contains("(os error 2)"))
        && let Some(detail) = context.describe()
    {
        error.message = format!("{PREFIX}{detail} ({raw})");
    }
}
fn unavailable(message: &str) -> Error {
    Error::new(ErrorCode::Unavailable, message)
}
fn cleanup_error(message: &str) -> Error {
    Error::new(ErrorCode::CleanupFailed, message)
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
mod tests;
