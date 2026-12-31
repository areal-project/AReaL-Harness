//! 可信本地启动器；只管理独立 Core/Runtime 进程，不拥有其业务状态。
#[cfg(target_os = "macos")]
mod events;
mod lifecycle;

use anyhow::{Context, Result, bail, ensure};
use areal_local_service::native_process::{TrustedChild as Child, TrustedCommand};
use clap::Parser;
use lifecycle::{Lifecycle, Settlement};
use std::{
    ffi::OsString,
    fs::{self, File},
    io::Read,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::time::Instant;

#[derive(Parser)]
#[command(name = "areal launcher", disable_help_flag = false)]
struct Args {
    #[arg(long)]
    bin_dir: Option<PathBuf>,
    #[arg(long)]
    parent_pid: Option<u32>,
    #[arg(long)]
    lease_fd: Option<i32>,
    #[arg(long)]
    workspace: Option<PathBuf>,
    #[arg(long)]
    scratch: Option<PathBuf>,
    #[arg(long)]
    read_only_path: Vec<PathBuf>,
    #[arg(long)]
    allow_write: bool,
    #[arg(long)]
    task_credential_command: Vec<PathBuf>,
    #[arg(long, default_value_t = 16, value_parser = clap::value_parser!(u32).range(1..))]
    runtime_max_processes: u32,
    #[arg(long, default_value_t = 256)]
    runtime_max_scopes: u32,
    #[arg(long, default_value_t = 4096, value_parser = clap::value_parser!(u32).range(1..))]
    runtime_max_operations: u32,
    #[arg(long)]
    workgroup_policy: Option<PathBuf>,
    #[arg(long)]
    workgroup_toolchain: Option<PathBuf>,
    #[arg(long)]
    allow_network: bool,
    #[arg(long)]
    allow_concurrent_writes: bool,
    #[arg(long, default_value_t = areal_local_service::DEFAULT_COMMAND_TIMEOUT_MS)]
    command_timeout_ms: u64,
    #[arg(long)]
    desktop_process_timeout_ms: Option<u64>,
    #[arg(long, default_value_t = 8 * 1024 * 1024)]
    command_output_bytes: u64,
    #[arg(long)]
    runtime_output_bytes: Option<u64>,
    #[arg(long, default_value = "full-access", value_parser = ["native", "outer-container-perf", "full-access"])]
    sandbox_profile: String,
    #[arg(long)]
    permissions: Option<String>,
    #[arg(long)]
    config: Option<PathBuf>,
    // 从同一次 Core preflight 的有效配置中取得，不重新猜测配置文件身份。
    #[arg(skip)]
    trajectory_config: Option<PathBuf>,
    #[arg(long)]
    data_dir: Option<PathBuf>,
    #[arg(long)]
    listen: Option<String>,
    #[arg(long)]
    model_endpoint: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    model_provider: Option<String>,
    #[arg(long)]
    model_protocol: Option<String>,
    #[arg(long)]
    api_key_env: Option<String>,
    #[arg(long)]
    model_concurrency: Option<String>,
    #[arg(long)]
    max_threads: Option<String>,
    #[arg(long)]
    log_filter: Option<String>,
    #[arg(long)]
    max_active_turns: Option<String>,
    #[arg(long)]
    max_children_per_turn: Option<String>,
    #[arg(long)]
    max_agent_depth: Option<String>,
    #[arg(long)]
    management: bool,
    #[arg(long)]
    no_deployment_mcp: bool,
    #[arg(long)]
    history_only: bool,
    #[arg(long)]
    tui: bool,
    #[arg(long)]
    desktop: bool,
    #[arg(long)]
    ready_file: Option<PathBuf>,
    #[arg(long)]
    ready_metadata_file: Option<PathBuf>,
    #[arg(long)]
    auth_file: Option<PathBuf>,
    #[arg(long)]
    desktop_config: Option<PathBuf>,
    #[arg(long)]
    agent: Option<String>,
    #[arg(long)]
    service_info: Option<PathBuf>,
    #[arg(long)]
    launch_request_id: Option<String>,
    #[arg(long, default_value_t = 30.0)]
    startup_timeout: f64,
    #[arg(long)]
    resume: Option<String>,
    #[arg(long)]
    initial_prompt: Option<String>,
    #[arg(long)]
    prompt: Option<String>,
    #[arg(long)]
    goal: Option<String>,
    #[arg(long)]
    goal_token_budget: Option<u64>,
    #[arg(long)]
    input_file: Option<PathBuf>,
    #[arg(long, requires = "input_file")]
    input_error_file: Option<PathBuf>,
    #[arg(long, requires = "tui")]
    no_session_name: bool,
    #[arg(long)]
    theme: Option<String>,
    #[arg(long)]
    color: Option<String>,
    #[arg(long)]
    tui_config: Option<PathBuf>,
    #[arg(long, num_args = 0..=1, default_missing_value = "true")]
    no_logo: Option<bool>,
    #[arg(long, num_args = 0..=1, default_missing_value = "true")]
    ascii: Option<bool>,
    #[arg(long, num_args = 0..=1, default_missing_value = "true")]
    mouse: Option<bool>,
}

impl Args {
    fn validate(&mut self) -> Result<()> {
        ensure!(
            !self.no_session_name || self.prompt.is_some() || self.input_file.is_some(),
            "--no-session-name requires --prompt or --input-file"
        );
        ensure!(
            !(self.desktop && self.tui),
            "--desktop and --tui are mutually exclusive"
        );
        ensure!(
            self.desktop_process_timeout_ms
                .is_none_or(|ms| self.desktop && (1..=86_400_000).contains(&ms)),
            "desktop process timeout requires --desktop and must be 1..86400000 ms"
        );
        ensure!(
            self.startup_timeout > 0.0 && self.startup_timeout <= 300.0,
            "startup timeout must be 0..300 seconds"
        );
        ensure!(
            (1..=86_400_000).contains(&self.command_timeout_ms)
                && (1..=64 * 1024 * 1024).contains(&self.command_output_bytes),
            "command timeout or output budget out of range"
        );
        ensure!(
            self.runtime_output_bytes.is_none_or(
                |value| value >= self.command_output_bytes && value <= 16 * 1024 * 1024 * 1024
            ),
            "runtime output budget must cover one command and be at most 16 GiB"
        );
        ensure!(
            self.tui || self.workspace.is_some(),
            "--workspace is required without --tui"
        );
        ensure!(
            self.tui
                || [
                    self.resume.is_some(),
                    self.prompt.is_some(),
                    self.initial_prompt.is_some(),
                    self.goal.is_some(),
                    self.input_file.is_some()
                ]
                .iter()
                .all(|v| !v),
            "client arguments require --tui"
        );
        ensure!(
            self.goal_token_budget
                .is_none_or(|v| self.goal.is_some() && v > 0),
            "--goal-token-budget requires --goal and a positive integer"
        );
        ensure!(
            self.tui
                || (self.theme.is_none()
                    && self.color.is_none()
                    && self.tui_config.is_none()
                    && self.no_logo.is_none()
                    && self.ascii.is_none()
                    && self.mouse.is_none()),
            "client appearance options require --tui"
        );
        ensure!(
            self.workgroup_toolchain.is_none() || self.workgroup_policy.is_some(),
            "--workgroup-toolchain requires --workgroup-policy"
        );
        ensure!(
            [&self.ready_file, &self.ready_metadata_file]
                .into_iter()
                .flatten()
                .all(|p| !p.exists()),
            "ready output already exists"
        );
        if self.sandbox_profile == "full-access" {
            self.allow_write = true;
            self.allow_network = true;
        }
        if (self.tui || self.desktop) && self.listen.is_none() {
            self.listen = Some("127.0.0.1:0".into());
        }
        ensure!(
            self.workgroup_policy.is_none() || self.allow_write,
            "--workgroup-policy requires --allow-write"
        );
        Ok(())
    }

    fn core_overrides(&self) -> Vec<OsString> {
        let mut out = Vec::new();
        for (name, value) in [
            ("permissions", self.permissions.as_ref().map(OsString::from)),
            (
                "config",
                self.config.as_ref().map(|p| p.as_os_str().to_owned()),
            ),
            (
                "data-dir",
                self.data_dir.as_ref().map(|p| p.as_os_str().to_owned()),
            ),
            ("listen", self.listen.as_ref().map(OsString::from)),
        ] {
            if let Some(value) = value {
                out.extend([format!("--{name}").into(), value]);
            }
        }
        for (name, value) in [
            ("model-endpoint", self.model_endpoint.as_deref()),
            ("model", self.model.as_deref()),
            ("model-provider", self.model_provider.as_deref()),
            ("model-protocol", self.model_protocol.as_deref()),
            ("api-key-env", self.api_key_env.as_deref()),
            ("model-concurrency", self.model_concurrency.as_deref()),
            ("max-threads", self.max_threads.as_deref()),
            ("log-filter", self.log_filter.as_deref()),
            ("max-active-turns", self.max_active_turns.as_deref()),
            (
                "max-children-per-turn",
                self.max_children_per_turn.as_deref(),
            ),
            ("max-agent-depth", self.max_agent_depth.as_deref()),
        ] {
            if let Some(value) = value {
                out.extend([format!("--{name}").into(), value.into()]);
            }
        }
        if self.management || self.desktop {
            out.push("--management".into());
        }
        if self.no_deployment_mcp {
            out.push("--no-deployment-mcp".into());
        }
        if self.history_only {
            out.push("--history-only".into());
        }
        out
    }

    fn runtime_args(&self, workspace: &Path, scratch: &Path, helper: &Path) -> Vec<OsString> {
        let mut out = vec![
            "--workspace".into(),
            workspace.as_os_str().to_owned(),
            "--scratch".into(),
            scratch.as_os_str().to_owned(),
            "--file-helper".into(),
            helper.as_os_str().to_owned(),
            "--wall-time-ms".into(),
            self.command_timeout_ms
                .max(self.desktop_process_timeout_ms.unwrap_or(0))
                .to_string()
                .into(),
            "--output-bytes".into(),
            self.command_output_bytes.to_string().into(),
            "--cumulative-output-bytes".into(),
            areal_local_service::effective_runtime_output_bytes(
                self.command_output_bytes,
                self.runtime_output_bytes,
            )
            .to_string()
            .into(),
            "--max-processes".into(),
            self.runtime_max_processes.to_string().into(),
            "--max-scopes".into(),
            self.runtime_max_scopes.to_string().into(),
            "--max-operations".into(),
            self.runtime_max_operations.to_string().into(),
            "--output-window-bytes".into(),
            self.command_output_bytes
                .min(8 * 1024 * 1024)
                .to_string()
                .into(),
            "--sandbox-profile".into(),
            self.sandbox_profile.clone().into(),
            "--signal-grace-ms".into(),
            RUNTIME_SIGNAL_GRACE_MS.into(),
        ];
        for path in &self.task_credential_command {
            out.extend([
                "--task-credential-command".into(),
                path.as_os_str().to_owned(),
            ]);
        }
        for path in &self.read_only_path {
            out.extend(["--read-only-path".into(), path.as_os_str().to_owned()]);
        }
        for (flag, enabled) in [
            ("--allow-network", self.allow_network),
            ("--allow-concurrent-writes", self.allow_concurrent_writes),
            ("--allow-write", self.allow_write),
        ] {
            if enabled {
                out.push(flag.into());
            }
        }
        out
    }
}

// 广播 SIGTERM 下覆盖 Core 完整 15s 退出预算（含 MCP 逐项关闭），并保持低于 launcher 对 Runtime 的 20s 回收时限。
const RUNTIME_SIGNAL_GRACE_MS: &str = "16000";

fn push_option(
    command: &mut tokio::process::Command,
    flag: &str,
    value: Option<impl AsRef<std::ffi::OsStr>>,
) {
    if let Some(value) = value {
        command.arg(flag).arg(value);
    }
}

fn core_command(binary: &Path, supervisor_fd: i32, args: &Args) -> Result<TrustedCommand> {
    let mut command = TrustedCommand::supervised(binary, &[supervisor_fd])?;
    // 只读降级时受信命令列表已清空，Core 和其子进程仍需隔离任务凭据。
    if args.history_only || !args.task_credential_command.is_empty() {
        for name in areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT {
            command.env_remove(name);
        }
    }
    Ok(command)
}

fn runtime_env(
    command: &mut tokio::process::Command,
    credentials: bool,
    network: bool,
    full_access: bool,
) {
    command.env_clear();
    command.envs(areal_runtime_host_tools::deployment_environment());
    if network {
        command.envs(areal_runtime_host_tools::network_environment());
    }
    for name in ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TERM"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    // Supervisor consumes these as deny roots, never as extension environment.
    for name in [
        "AREAL_HARNESS_HOME",
        "AREAL_HARNESS_SERVICE_HOME",
        "AREAL_CORE_HOME",
    ] {
        if let Some(value) = std::env::var_os(name).filter(|v| !v.is_empty()) {
            command.env(name, value);
        }
    }
    // SSH agent 是宿主认证能力；只交给完整授权部署，Runtime 再按有效 Scope 收窄。
    // 不透传 token、私钥或 askpass 程序，也不把该能力放入普通工具链发现环境。
    if full_access {
        command.envs(areal_runtime_host_tools::unrestricted_runtime_environment());
        if let Some(socket) = std::env::var_os("SSH_AUTH_SOCK") {
            command.env("SSH_AUTH_SOCK", socket);
        }
    }
    if credentials {
        for name in areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT {
            if let Some(value) = std::env::var_os(name) {
                command.env(name, value);
            }
        }
    }
}

fn pipe() -> Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0; 2];
    ensure!(
        unsafe { libc::pipe(fds.as_mut_ptr()) } == 0,
        "create launcher pipe: {}",
        std::io::Error::last_os_error()
    );
    let read = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let write = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    for fd in [&read, &write] {
        ensure!(
            unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } >= 0,
            "set launcher pipe close-on-exec: {}",
            std::io::Error::last_os_error()
        );
    }
    Ok((read, write))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RuntimeSettlement {
    CleanExit,
    OutputFailureAfterCleanup,
    Unconfirmed,
}

impl RuntimeSettlement {
    fn classify(status: &std::process::ExitStatus, receipt: &Path) -> Self {
        let cleanup_confirmed = areal_local_service::storage::read::<serde_json::Value>(receipt)
            .is_ok_and(|value| value == serde_json::json!({"cleanupConfirmed":true}));
        match (cleanup_confirmed, status.success(), status.code()) {
            (true, true, _) => Self::CleanExit,
            (true, false, Some(1)) => Self::OutputFailureAfterCleanup,
            _ => Self::Unconfirmed,
        }
    }

    fn cleanup_confirmed(&self) -> bool {
        matches!(self, Self::CleanExit | Self::OutputFailureAfterCleanup)
    }
}

const STDERR_WRITE_TIMEOUT: Duration = Duration::from_millis(100);

struct StderrWriterState {
    busy: bool,
    pending: Option<Vec<u8>>,
    closed: bool,
}

struct BoundedFdWriter {
    state: std::sync::Arc<(std::sync::Mutex<StderrWriterState>, std::sync::Condvar)>,
}

impl BoundedFdWriter {
    fn new(fd: std::os::fd::RawFd) -> Self {
        let state = std::sync::Arc::new((
            std::sync::Mutex::new(StderrWriterState {
                busy: false,
                pending: None,
                closed: false,
            }),
            std::sync::Condvar::new(),
        ));
        let worker_state = state.clone();
        // 使用独立后台线程承担阻塞 write，既不篡改共享 stderr 描述符的 O_NONBLOCK 标志，
        // 也能在管道背压写满时有界返回，确保 Core/Runtime 回收与清理回执不被阻塞。
        let _ = std::thread::Builder::new()
            .name("launcher-stderr".into())
            .spawn(move || {
                let (lock, condvar) = &*worker_state;
                loop {
                    let bytes = {
                        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                        while guard.pending.is_none() && !guard.closed {
                            guard = condvar.wait(guard).unwrap_or_else(|e| e.into_inner());
                        }
                        if guard.pending.is_none() && guard.closed {
                            break;
                        }
                        guard.pending.take().unwrap()
                    };
                    let mut offset = 0usize;
                    while offset < bytes.len() {
                        let rc = unsafe {
                            libc::write(fd, bytes[offset..].as_ptr().cast(), bytes.len() - offset)
                        };
                        if rc > 0 {
                            offset += rc as usize;
                        } else if rc < 0
                            && std::io::Error::last_os_error().kind()
                                == std::io::ErrorKind::Interrupted
                        {
                            continue;
                        } else {
                            break;
                        }
                    }
                    let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    guard.busy = false;
                    condvar.notify_all();
                }
            });
        Self { state }
    }

    fn write_bounded(&self, bytes: Vec<u8>, timeout: Duration) -> bool {
        if bytes.is_empty() {
            return true;
        }
        let (lock, condvar) = &*self.state;
        let deadline = std::time::Instant::now() + timeout;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        while guard.busy {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next, _) = condvar
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
        }
        guard.busy = true;
        guard.pending = Some(bytes);
        condvar.notify_all();
        while guard.busy {
            let remaining = deadline.saturating_duration_since(std::time::Instant::now());
            if remaining.is_zero() {
                return false;
            }
            let (next, _) = condvar
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next;
        }
        true
    }

    #[cfg(test)]
    fn close(&self) {
        let (lock, condvar) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|e| e.into_inner());
        guard.closed = true;
        condvar.notify_all();
    }
}

pub(super) fn write_stderr_bytes(bytes: Vec<u8>) {
    static WRITER: std::sync::OnceLock<BoundedFdWriter> = std::sync::OnceLock::new();
    let _ = WRITER
        .get_or_init(|| BoundedFdWriter::new(libc::STDERR_FILENO))
        .write_bounded(bytes, STDERR_WRITE_TIMEOUT);
}

pub fn write_stderr_line(text: &str) {
    write_stderr_bytes(format!("{text}\n").into_bytes());
}

fn write_stderr(args: std::fmt::Arguments<'_>) {
    write_stderr_bytes(format!("{args}\n").into_bytes());
}

async fn finish(child: &mut Child, seconds: u64, terminate: bool) -> Settlement {
    let mut requested_signals = Vec::new();
    if terminate
        && matches!(child.try_wait(), Ok(None))
        && let Some(pid) = child.id()
        && unsafe { libc::kill(pid as i32, libc::SIGTERM) } == 0
    {
        requested_signals.push(libc::SIGTERM);
    }
    let status = match tokio::time::timeout(Duration::from_secs(seconds), child.wait()).await {
        Ok(result) => result.ok(),
        Err(_) => {
            if child.start_kill_owned_group().is_ok() {
                requested_signals.push(libc::SIGKILL);
            }
            // 桥被强制终止时可能没有真实子进程回执，仍要继续回收其他子进程。
            tokio::time::timeout(Duration::from_secs(5), child.wait())
                .await
                .ok()
                .and_then(Result::ok)
        }
    };
    Settlement {
        status,
        requested_signals,
    }
}

async fn finish_runtime(child: &mut Child, leased: bool) -> Settlement {
    if !leased {
        return finish(child, 20, false).await;
    }
    let mut requested_signals = Vec::new();
    let status = match tokio::time::timeout(Duration::from_secs(20), child.wait()).await {
        Ok(status) => status,
        Err(_) => {
            // 超时不能用强杀释放执行租约，先恢复可能暂停的 Runtime，让它完成工具清理。
            if let Some(pid) = child.id() {
                for signal in [libc::SIGCONT, libc::SIGTERM] {
                    if unsafe { libc::kill(pid as i32, signal) } == 0 {
                        requested_signals.push(signal);
                    }
                }
            }
            child.wait().await
        }
    };
    Settlement {
        status: status.ok(),
        requested_signals,
    }
}

struct Terminal(Option<libc::termios>, bool, Option<libc::pid_t>);

impl Terminal {
    fn capture(args: &Args) -> Self {
        if !args.tui || unsafe { libc::isatty(libc::STDIN_FILENO) } != 1 {
            return Self(None, false, None);
        }
        let mut saved = std::mem::MaybeUninit::uninit();
        let state = if unsafe { libc::tcgetattr(libc::STDIN_FILENO, saved.as_mut_ptr()) } == 0 {
            Some(unsafe { saved.assume_init() })
        } else {
            None
        };
        Self(
            state,
            args.prompt.is_none() && args.goal.is_none() && args.input_file.is_none(),
            if cfg!(target_os = "macos") {
                let foreground = unsafe { libc::tcgetpgrp(libc::STDIN_FILENO) };
                (foreground > 0 && foreground == unsafe { libc::getpgrp() }).then_some(foreground)
            } else {
                None
            },
        )
    }

    fn configure(&self, command: &mut TrustedCommand) {
        if self.2.is_some() {
            // 可信桥使用独立进程组；在实际 TUI 读取前交出终端，避免 SIGTTIN 启动竞态。
            unsafe {
                command.pre_exec(|| foreground_group(libc::getpgrp()));
            }
        }
    }

    fn restore_foreground(&mut self) -> std::io::Result<()> {
        if let Some(group) = self.2 {
            foreground_group(group)?;
            self.2 = None;
        }
        Ok(())
    }
}

fn foreground_group(group: libc::pid_t) -> std::io::Result<()> {
    // 当前进程交接期间可能位于后台；仅屏蔽本线程 SIGTTOU，不能改动全局信号策略。
    unsafe {
        let mut blocked = std::mem::zeroed();
        let mut previous = std::mem::zeroed();
        libc::sigemptyset(&mut blocked);
        libc::sigaddset(&mut blocked, libc::SIGTTOU);
        let error = libc::pthread_sigmask(libc::SIG_BLOCK, &blocked, &mut previous);
        if error != 0 {
            return Err(std::io::Error::from_raw_os_error(error));
        }
        let result = if libc::tcsetpgrp(libc::STDIN_FILENO, group) == 0 {
            Ok(())
        } else {
            Err(std::io::Error::last_os_error())
        };
        let error = libc::pthread_sigmask(libc::SIG_SETMASK, &previous, std::ptr::null_mut());
        result?;
        if error != 0 {
            return Err(std::io::Error::from_raw_os_error(error));
        }
        Ok(())
    }
}

impl Drop for Terminal {
    fn drop(&mut self) {
        if let Err(error) = self.restore_foreground() {
            write_stderr(format_args!(
                "Could not restore terminal foreground ownership: {error}"
            ));
        }
        if let Some(state) = &self.0 {
            unsafe {
                libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, state);
            }
            if self.1 {
                eprint!("\x1b[?1049l\x1b[?25h");
            }
        }
    }
}

// 普通 --endpoint 不走这个本地 launcher 接线；只有最终 owned 子 TUI 读状态。
fn tui_trajectory_args(args: &Args) -> Vec<OsString> {
    if !args.tui {
        return Vec::new();
    }
    let mut out = vec![OsString::from("--local-trajectory-monitor")];
    if let Some(path) = &args.trajectory_config {
        out.push(OsString::from("--local-trajectory-config"));
        out.push(path.as_os_str().to_owned());
    }
    out
}

async fn preflight(args: &mut Args) -> Result<(PathBuf, PathBuf, PathBuf)> {
    let binary = binary(args)?;
    let workspace = args
        .workspace
        .as_ref()
        .map_or_else(std::env::current_dir, |p| Ok(p.clone()))?
        .canonicalize()?;
    ensure!(workspace.is_dir(), "workspace must be a directory");
    if args.service_info.is_some() {
        // Host 已固定存储身份；执行配置预检不能拦住同一 Core 的历史读取入口。
        let registered = args
            .data_dir
            .as_ref()
            .context("service requires registered data directory")?;
        let data = areal_local_service::storage::canonical_pending(registered)?;
        ensure!(
            !data.starts_with(&workspace),
            "Core data must be outside the execution workspace"
        );
        return Ok((binary, workspace, data));
    }
    let mut check = TrustedCommand::supervised(&binary, &[])?;
    check.args(["config", "show"]).args(args.core_overrides());
    let output = check
        .output(Duration::from_secs(15))
        .await
        .context("preflight Core configuration")?;
    ensure!(
        output.status.success(),
        "Core configuration failed ({}): {}",
        output.status,
        if output.stderr.is_empty() {
            "<no stderr>".into()
        } else {
            String::from_utf8_lossy(&output.stderr)
        }
    );
    let config: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    if args.tui {
        args.trajectory_config = config["config_file"].as_str().map(PathBuf::from);
    }
    let data = config["server"]["data_dir"]
        .as_str()
        .context("missing Core data directory")?;
    let data = areal_local_service::storage::canonical_pending(Path::new(data))?;
    ensure!(
        !data.starts_with(&workspace),
        "Core data must be outside the execution workspace"
    );
    Ok((binary, workspace, data))
}

pub async fn run(args: Vec<OsString>) -> Result<()> {
    let mut args =
        Args::try_parse_from(std::iter::once(OsString::from("areal launcher")).chain(args))?;
    args.validate()?;
    if let Some(fd) = args.lease_fd {
        // 仅显式传给受管 Runtime，其他子进程不继承实例锁。
        ensure!(
            unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } >= 0,
            "invalid service lease fd"
        );
    }
    let (binary, workspace, data) = preflight(&mut args).await?;
    let mut log_lease = None;
    let log = if args.tui || args.desktop {
        fs::create_dir_all(&data)?;
        let (log, lease) = super::retention::create_log_async(data.clone()).await?;
        log_lease = Some(lease);
        if super::retention::logs_async(data.clone()).await.is_err() {
            write_stderr(format_args!("Could not clean retained launcher logs"));
        }
        write_stderr(format_args!(
            "Local Harness: {}\nService log: {}",
            workspace.display(),
            log.display()
        ));
        Some(log)
    } else {
        None
    };
    let mut lifecycle = Lifecycle::new(log.as_deref())?;
    let result = launch(&args, &binary, &workspace, &data, &mut lifecycle).await;
    if let Err(error) = &result {
        let mut report = lifecycle.report("failed");
        report["reason"] = format!("{error:#}").into();
        report["logFile"] = serde_json::json!(log);
        write_stderr(format_args!("{report}"));
        if let Some(path) = &log {
            let mut file = File::open(path)?;
            let length = file.metadata()?.len();
            use std::io::{Seek, SeekFrom};
            file.seek(SeekFrom::Start(length.saturating_sub(32_768)))?;
            let mut tail = Vec::new();
            file.read_to_end(&mut tail)?;
            write_stderr(format_args!("{}", String::from_utf8_lossy(&tail)));
        }
    }
    drop(log_lease);
    if log.is_some() && super::retention::logs_async(data.clone()).await.is_err() {
        write_stderr(format_args!("Could not clean retained launcher logs"));
    }
    result
}

fn binary(args: &Args) -> Result<PathBuf> {
    Ok(args
        .bin_dir
        .as_ref()
        .map_or_else(std::env::current_exe, |p| Ok(p.join("areal")))?
        .canonicalize()?)
}

async fn launch(
    args: &Args,
    binary: &Path,
    workspace: &Path,
    data: &Path,
    lifecycle: &mut Lifecycle<'_>,
) -> Result<()> {
    #[cfg(target_os = "macos")]
    check_system_python().await?;
    let bin_dir = binary.parent().context("missing executable directory")?;
    let runtime_bin = areal_local_service::runtime_bin_dir(bin_dir);
    let runtime = runtime_bin.join("areal-runtime");
    let helper = runtime_bin.join("areal-runtime-fs");
    for path in [binary, runtime.as_path(), helper.as_path()] {
        ensure!(
            path.is_file(),
            "executable missing: {}; run make build",
            path.display()
        );
    }
    if cfg!(target_os = "linux") {
        ensure!(
            runtime_bin.join("areal-runtime-reaper").is_file(),
            "missing runtime reaper; run make build"
        );
    }
    let overrides = args.core_overrides();
    let scratch = if let Some(scratch) = &args.scratch {
        scratch.canonicalize()?
    } else {
        let scratch = data
            .parent()
            .context("missing data parent")?
            .join("scratch");
        fs::create_dir_all(&scratch)?;
        scratch.canonicalize()?
    };
    ensure!(
        scratch.is_dir()
            && !scratch.starts_with(workspace)
            && !workspace.starts_with(&scratch)
            && !scratch.starts_with(data)
            && !data.starts_with(&scratch),
        "scratch must be an existing directory disjoint from workspace and Core data"
    );
    if args.sandbox_profile != "full-access" {
        for path in [binary, &runtime, &helper] {
            let path = path.canonicalize()?;
            ensure!(
                !(path.starts_with(&scratch) || args.allow_write && path.starts_with(workspace)),
                "trusted binaries must exist outside the writable workspace and scratch"
            );
        }
    }
    let (temporary, _state_lease) = super::retention::launcher_state_async(data.to_path_buf())
        .await
        .context("create launcher state")?;
    let ready = args
        .ready_file
        .clone()
        .unwrap_or_else(|| temporary.path().join("ready"));
    let metadata = args
        .ready_metadata_file
        .clone()
        .unwrap_or_else(|| temporary.path().join("ready.json"));
    let runtime_cleanup_path = temporary.path().join("runtime-cleanup.json");
    let runtime_cleanup = areal_local_service::storage::open_private(&runtime_cleanup_path, true)?;
    let cleanup_fd = runtime_cleanup.as_raw_fd();
    let (request_read, request_write) = pipe()?;
    let (response_read, response_write) = pipe()?;
    let (supervisor, keepalive) = pipe()?;
    let supervisor_fd = supervisor.as_raw_fd();
    let diagnostic = &lifecycle.output;
    let stderr = |file: &Option<File>| -> Result<Stdio> {
        match file {
            Some(file) => Ok(Stdio::from(file.try_clone()?)),
            None => Ok(Stdio::inherit()),
        }
    };
    // macOS 与 Core/TUI 使用相同受信中转和真实 wait 回执；桥自身终止不能归到 Runtime。
    let mut inherited = vec![cleanup_fd];
    inherited.extend(args.lease_fd);
    let mut runtime_command = if args.lease_fd.is_some() {
        TrustedCommand::supervised_runtime(&runtime, &inherited)?
    } else {
        TrustedCommand::supervised(&runtime, &inherited)?
    };
    runtime_command.args(args.runtime_args(workspace, &scratch, &helper));
    runtime_env(
        &mut runtime_command,
        !args.task_credential_command.is_empty(),
        args.allow_network,
        args.sandbox_profile == "full-access",
    );
    if let Some(fd) = args.lease_fd {
        runtime_command
            .arg("--service-lease-fd")
            .arg(fd.to_string());
    }
    runtime_command.env("AREAL_RUNTIME_CLEANUP_FD", cleanup_fd.to_string());
    runtime_command
        .stdin(Stdio::from(request_read))
        .stdout(Stdio::from(response_write))
        .stderr(stderr(diagnostic)?);
    // 在启动受管子进程前注册终止信号，确保启动期任意时刻（含写 PID 背压等待窗口）收到 SIGTERM/SIGINT
    // 都进入统一回收与清理回执路径，而不按默认信号行为直接退出。
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    let mut core_command = core_command(binary, supervisor_fd, args)?;
    let started = Instant::now();
    let mut runtime_child = runtime_command.spawn().await.context("start Runtime")?;
    drop(runtime_command);
    drop(runtime_cleanup);
    write_stderr(format_args!(
        "AReaL launcher Runtime PID: {}",
        runtime_child.id().unwrap_or_default()
    ));
    core_command
        .arg("app-server")
        .arg("--runtime-stdio")
        .arg("--supervisor-fd")
        .arg(supervisor_fd.to_string())
        .arg("--workspace")
        .arg(workspace)
        .arg("--command-scratch")
        .arg(&scratch)
        .args(&overrides)
        .arg("--ready-file")
        .arg(&ready)
        .arg("--ready-metadata-file")
        .arg(&metadata);
    if args.desktop_process_timeout_ms.is_some() {
        core_command
            .arg("--command-timeout-ms")
            .arg(args.command_timeout_ms.to_string());
    }
    push_option(
        &mut core_command,
        "--service-info",
        args.service_info.as_ref(),
    );
    push_option(
        &mut core_command,
        "--workgroup-policy",
        args.workgroup_policy.as_ref(),
    );
    push_option(
        &mut core_command,
        "--workgroup-toolchain",
        args.workgroup_toolchain.as_ref(),
    );
    push_option(&mut core_command, "--auth-file", args.auth_file.as_ref());
    push_option(
        &mut core_command,
        "--desktop-config",
        args.desktop_config.as_ref(),
    );
    if args.allow_write {
        core_command.arg("--allow-write");
    }
    core_command
        .stdin(Stdio::from(response_read))
        .stdout(Stdio::from(request_write))
        .stderr(stderr(diagnostic)?);
    // TrustedCommand 只转交专用生命周期描述符；父端仍由 launcher 持有至退出。
    let started_core = core_command.spawn().await;
    drop(core_command);
    match started_core {
        Ok(mut core_child) => {
            if args.service_info.is_some() {
                write_stderr(format_args!(
                    "[startup] {}",
                    areal_local_service::startup_timing("launcher.children", started.elapsed())
                ));
            }
            drop(supervisor);
            write_stderr(format_args!(
                "AReaL launcher Core PID: {}",
                core_child.id().unwrap_or_default()
            ));
            let result = supervise(
                args,
                binary,
                &ready,
                &metadata,
                lifecycle,
                &mut core_child,
                &mut runtime_child,
                &mut terminate,
                &mut interrupt,
            )
            .await;
            let core_status = finish(&mut core_child, 15, true).await;
            let runtime_status = finish_runtime(&mut runtime_child, args.lease_fd.is_some()).await;
            drop(keepalive);
            if let Some(path) = &args.ready_file {
                let _ = fs::remove_file(path);
            }
            if let Some(path) = &args.ready_metadata_file {
                let _ = fs::remove_file(path);
            }
            let runtime_settlement = runtime_status
                .status
                .map_or(RuntimeSettlement::Unconfirmed, |status| {
                    RuntimeSettlement::classify(&status, &runtime_cleanup_path)
                });
            lifecycle.settled("core", core_status);
            lifecycle.settled("runtime", runtime_status);
            lifecycle.finish_observation(runtime_settlement);
            if lifecycle.permits_startup_cleanup_receipt()
                && let (Some(info), Some(request_id)) =
                    (&args.service_info, args.launch_request_id.as_deref())
            {
                let identity = areal_local_service::storage::read(info)?;
                areal_local_service::storage::write(
                    &info
                        .parent()
                        .context("missing service generation")?
                        .join("startup-cleanup.json"),
                    &areal_local_service::storage::LauncherStartupCleanup {
                        request_id: request_id.to_owned(),
                        identity,
                        child_exit_confirmed: true,
                        runtime_cleanup_confirmed: true,
                    },
                )?;
            }
            result?;
            if lifecycle.permits_cleanup_receipt()
                && runtime_settlement.cleanup_confirmed()
                && let Some(info) = &args.service_info
            {
                let identity = areal_local_service::storage::read(info)?;
                areal_local_service::storage::write(
                    &info
                        .parent()
                        .context("missing service generation")?
                        .join("cleanup.json"),
                    &areal_local_service::storage::LauncherCleanup {
                        identity,
                        unexpected_core_exit: lifecycle.unexpected_core_exit(),
                        runtime_cleanup_confirmed: true,
                    },
                )?;
            }
            if let Some(reason) = lifecycle.error(args.tui) {
                if lifecycle.log.is_some() {
                    lifecycle.record("settled");
                }
                bail!(reason);
            }
            lifecycle.record("stopped");
            Ok(())
        }
        Err(error) => {
            let _ = finish_runtime(&mut runtime_child, args.lease_fd.is_some()).await;
            Err(error).context("start Core")
        }
    }
}

#[cfg(target_os = "macos")]
async fn check_system_python() -> Result<()> {
    const REQUIRED: &str = "macOS Runtime requires a working /usr/bin/python3; install Xcode Command Line Tools (xcode-select --install) and retry";
    let mut child = tokio::process::Command::new("/usr/bin/python3")
        .args(["-I", "-S", "-c", "import select,subprocess,sys"])
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .context(REQUIRED)?;
    match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
        Ok(status) => ensure!(status.context(REQUIRED)?.success(), REQUIRED),
        Err(_) => {
            child
                .kill()
                .await
                .context("reap timed-out Python preflight")?;
            bail!("{REQUIRED}; availability check timed out");
        }
    }
    Ok(())
}

async fn poll_launcher_signal(
    terminate: &mut tokio::signal::unix::Signal,
    interrupt: &mut tokio::signal::unix::Signal,
    current: &mut Option<i32>,
) {
    if current.is_some() {
        return;
    }
    tokio::select! {
        biased;
        _ = terminate.recv() => *current = Some(libc::SIGTERM),
        _ = interrupt.recv() => *current = Some(libc::SIGINT),
        _ = std::future::ready(()) => {}
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "监督循环同时借用两个子进程和两路退出信号"
)]
async fn supervise(
    args: &Args,
    binary: &Path,
    ready: &Path,
    metadata: &Path,
    lifecycle: &mut Lifecycle<'_>,
    core: &mut Child,
    runtime: &mut Child,
    terminate: &mut tokio::signal::unix::Signal,
    interrupt: &mut tokio::signal::unix::Signal,
) -> Result<()> {
    let mut launcher_signal = None;
    let started = Instant::now();
    let deadline = started + Duration::from_secs_f64(args.startup_timeout);
    let mut last_log_cleanup = Instant::now();
    let log = lifecycle.log;
    loop {
        // 先非阻塞收割已在启动阶段缓冲的终止信号，避免在 ready 已出现时误判为正常进入 running。
        poll_launcher_signal(terminate, interrupt, &mut launcher_signal).await;
        let ready = ready.exists() && metadata.exists();
        let owner_lost = !owner_alive(args.parent_pid);
        if ready && launcher_signal.is_none() && !owner_lost {
            break;
        }
        if lifecycle.observe(
            "startup",
            [
                ("core", core.try_wait()),
                ("runtime", runtime.try_wait()),
                ("tui", Ok(None)),
            ],
            launcher_signal,
            owner_lost,
            !ready && Instant::now() >= deadline,
        ) {
            return Ok(());
        }
        tokio::select! {
            _ = terminate.recv() => launcher_signal = Some(libc::SIGTERM),
            _ = interrupt.recv() => launcher_signal = Some(libc::SIGINT),
            _ = tokio::time::sleep(areal_local_service::startup_poll_delay(started.elapsed())) => {}
        }
        bound_log_async(log).await;
        if last_log_cleanup.elapsed() >= Duration::from_secs(60) {
            if let Some(path) = log {
                let _ = super::retention::logs_async(path.parent().unwrap().to_path_buf()).await;
            }
            last_log_cleanup = Instant::now();
        }
    }
    let mut terminal = Terminal::capture(args);
    let mut tui = if args.tui {
        let meta: serde_json::Value = serde_json::from_slice(&fs::read(metadata)?)?;
        // owned TUI 与 Core 使用同一可信父进程、真实 PID 和退出回执路径。
        let mut command = TrustedCommand::supervised(binary, &[])?;
        terminal.configure(&mut command);
        command.args(tui_trajectory_args(args));
        command
            .arg("--endpoint")
            .arg(fs::read_to_string(ready)?)
            .arg("--auth-file")
            .arg(meta["authFile"].as_str().context("missing authFile")?);
        for (flag, value) in [
            ("--resume", args.resume.as_deref()),
            ("--agent", args.agent.as_deref()),
            ("--prompt", args.prompt.as_deref()),
            ("--goal", args.goal.as_deref()),
            ("--theme", args.theme.as_deref()),
            ("--color", args.color.as_deref()),
        ] {
            if let Some(value) = value {
                command.arg(format!("{flag}={value}"));
            }
        }
        push_option(
            &mut command,
            "--goal-token-budget",
            args.goal_token_budget.map(|v| v.to_string()),
        );
        push_option(&mut command, "--tui-config", args.tui_config.as_ref());
        push_option(&mut command, "--input-file", args.input_file.as_ref());
        if args.no_session_name {
            command.arg("--no-session-name");
        }
        push_option(
            &mut command,
            "--input-error-file",
            args.input_error_file.as_ref(),
        );
        for (flag, value) in [
            ("--no-logo", args.no_logo),
            ("--ascii", args.ascii),
            ("--mouse", args.mouse),
        ] {
            if let Some(value) = value {
                command.arg(format!("{flag}={value}"));
            }
        }
        if let Some(value) = &args.initial_prompt {
            command.arg("--").arg(value);
        }
        Some(command.spawn().await.context("start TUI")?)
    } else {
        None
    };
    // 在首次检查之前订阅，覆盖从就绪到进入等待之间的退出。注册或读取失败时保留原轮询。
    #[cfg(target_os = "macos")]
    let mut events = events::Events::new(args.parent_pid, lifecycle.output.as_ref()).ok();
    loop {
        poll_launcher_signal(terminate, interrupt, &mut launcher_signal).await;
        let tui_status = match tui.as_mut() {
            Some(child) => child.try_wait(),
            None => Ok(None),
        };
        if lifecycle.observe(
            "running",
            [
                ("core", core.try_wait()),
                ("runtime", runtime.try_wait()),
                ("tui", tui_status),
            ],
            launcher_signal,
            !owner_alive(args.parent_pid),
            false,
        ) {
            break;
        }
        tokio::select! {
            _ = terminate.recv() => launcher_signal = Some(libc::SIGTERM),
            _ = interrupt.recv() => launcher_signal = Some(libc::SIGINT),
            _ = async {
                #[cfg(target_os = "macos")]
                if let Some(watcher) = events.as_mut() {
                    tokio::select! {
                        result = watcher.changed() => if result.is_err() { events = None; },
                        _ = tokio::time::sleep_until(last_log_cleanup + Duration::from_secs(60)) => {},
                    }
                    return;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            } => {}
        }
        bound_log_async(log).await;
        if last_log_cleanup.elapsed() >= Duration::from_secs(60) {
            if let Some(path) = log {
                let _ = super::retention::logs_async(path.parent().unwrap().to_path_buf()).await;
            }
            last_log_cleanup = Instant::now();
        }
    }
    if let Some(mut child) = tui {
        let status = finish(&mut child, 10, true).await;
        lifecycle.settled("tui", status);
    }
    terminal
        .restore_foreground()
        .context("restore terminal foreground ownership")?;
    Ok(())
}

async fn bound_log_async(path: Option<&Path>) {
    if let Some(path) = path {
        super::retention::bound_log_async(path.to_path_buf()).await;
    }
}

fn owner_alive(pid: Option<u32>) -> bool {
    pid.is_none_or(|pid| unsafe { libc::getppid() } as u32 == pid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::process::ExitStatusExt;

    #[test]
    fn core_command_excludes_task_credentials_even_in_history_only_mode() {
        for mode in ["--history-only", "--task-credential-command=/opt/bin/task"] {
            let args = Args::try_parse_from(["launcher", mode]).unwrap();
            let command = core_command(Path::new("/opt/bin/areal"), 3, &args).unwrap();
            for name in areal_runtime_host_tools::TASK_CREDENTIAL_ENVIRONMENT {
                assert!(
                    command
                        .as_std()
                        .get_envs()
                        .any(|(key, value)| key == name && value.is_none()),
                    "{name} in {mode}"
                );
            }
        }
    }

    #[test]
    fn runtime_cleanup_requires_receipt_and_supported_exit() {
        let directory = tempfile::tempdir().unwrap();
        let receipt = directory.path().join("runtime-cleanup.json");
        let success = std::process::ExitStatus::from_raw(0);
        assert!(!RuntimeSettlement::classify(&success, &receipt).cleanup_confirmed());
        for value in [
            serde_json::json!({"cleanupConfirmed":false}),
            serde_json::json!({"cleanupConfirmed":true,"incomplete":true}),
        ] {
            areal_local_service::storage::write(&receipt, &value).unwrap();
            assert!(!RuntimeSettlement::classify(&success, &receipt).cleanup_confirmed());
        }
        areal_local_service::storage::write(
            &receipt,
            &serde_json::json!({"cleanupConfirmed":true}),
        )
        .unwrap();
        for status in [success, std::process::ExitStatus::from_raw(1 << 8)] {
            assert!(RuntimeSettlement::classify(&status, &receipt).cleanup_confirmed());
        }
        for status in [
            std::process::ExitStatus::from_raw(2 << 8),
            std::process::ExitStatus::from_raw(libc::SIGKILL),
        ] {
            assert!(!RuntimeSettlement::classify(&status, &receipt).cleanup_confirmed());
        }
    }

    #[test]
    fn naming_opt_out_is_scoped_to_script_clients() {
        for extra in [vec![], vec!["--goal", "fixture"]] {
            let mut args = Args::try_parse_from(
                ["launcher", "--tui", "--no-session-name"]
                    .into_iter()
                    .chain(extra),
            )
            .unwrap();
            assert!(args.validate().is_err());
        }
        for input in ["--prompt", "--input-file"] {
            let mut args =
                Args::try_parse_from(["launcher", "--tui", "--no-session-name", input, "fixture"])
                    .unwrap();
            args.validate().unwrap();
            assert!(
                !args
                    .core_overrides()
                    .iter()
                    .any(|v| v == "--no-session-name")
            );
        }
    }

    #[test]
    fn owned_tui_uses_resolved_local_trajectory_identity_only() {
        let mut args =
            Args::try_parse_from(["launcher", "--tui", "--config", "relative.toml"]).unwrap();
        args.trajectory_config = Some(PathBuf::from("/resolved/chosen.toml"));
        assert_eq!(
            tui_trajectory_args(&args),
            [
                "--local-trajectory-monitor",
                "--local-trajectory-config",
                "/resolved/chosen.toml"
            ]
            .map(OsString::from)
        );
        args.trajectory_config = None;
        assert_eq!(
            tui_trajectory_args(&args),
            [OsString::from("--local-trajectory-monitor")]
        );
        args.tui = false;
        assert!(tui_trajectory_args(&args).is_empty());
    }

    #[test]
    fn explicit_overrides_are_forwarded_without_promoting_defaults() {
        let mut args = Args::try_parse_from([
            "areal launcher",
            "--tui",
            "--config",
            "chosen.toml",
            "--model",
            "explicit",
            "--theme",
            "light",
            "--mouse=false",
        ])
        .unwrap();
        args.validate().unwrap();
        let forwarded: Vec<_> = args
            .core_overrides()
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            forwarded,
            [
                "--config",
                "chosen.toml",
                "--listen",
                "127.0.0.1:0",
                "--model",
                "explicit"
            ]
        );
    }

    #[test]
    fn invalid_runtime_budgets_fail_before_startup() {
        let mut defaults = Args::try_parse_from(["areal launcher", "--workspace", "/tmp"]).unwrap();
        defaults.validate().unwrap();
        assert_eq!(defaults.command_timeout_ms, 1_800_000);
        assert_eq!(
            defaults.command_timeout_ms,
            areal_local_service::DEFAULT_COMMAND_TIMEOUT_MS
        );

        for extra in [
            ["--runtime-output-bytes", "1"],
            ["--runtime-output-bytes", "17179869185"],
            ["--command-timeout-ms", "0"],
        ] {
            let mut args = Args::try_parse_from(
                ["areal launcher", "--workspace", "/tmp"]
                    .into_iter()
                    .chain(extra),
            )
            .unwrap();
            assert!(args.validate().is_err());
        }
    }

    #[test]
    fn bounded_stderr_writer_yields_on_full_pipe_without_blocking_cleanup() {
        let mut fds = [-1; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
        let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };

        // 将管道写满后再还原阻塞模式，模拟调用方保持 stderr 打开但停止读取的背压场景。
        let orig_flags = unsafe { libc::fcntl(write_fd.as_raw_fd(), libc::F_GETFL) };
        assert!(orig_flags >= 0);
        assert_eq!(
            unsafe {
                libc::fcntl(
                    write_fd.as_raw_fd(),
                    libc::F_SETFL,
                    orig_flags | libc::O_NONBLOCK,
                )
            },
            0
        );
        let filler = vec![b'x'; 4096];
        let mut filled = 0usize;
        loop {
            let rc =
                unsafe { libc::write(write_fd.as_raw_fd(), filler.as_ptr().cast(), filler.len()) };
            if rc > 0 {
                filled += rc as usize;
            } else {
                assert_eq!(
                    std::io::Error::last_os_error().kind(),
                    std::io::ErrorKind::WouldBlock
                );
                break;
            }
        }
        assert!(filled > 0);
        assert_eq!(
            unsafe { libc::fcntl(write_fd.as_raw_fd(), libc::F_SETFL, orig_flags) },
            0
        );

        let writer = BoundedFdWriter::new(write_fd.as_raw_fd());
        let start = std::time::Instant::now();
        let completed = writer.write_bounded(b"stopping\n".to_vec(), Duration::from_millis(50));
        assert!(
            !completed,
            "full stderr pipe must time out instead of hanging"
        );
        assert!(
            start.elapsed() < Duration::from_secs(1),
            "bounded stderr write took too long: {:?}",
            start.elapsed()
        );

        // 排空读端后，挂起的诊断写入解除阻塞并恢复可写，不篡改原阻塞模式。
        let mut drained = Vec::new();
        let mut buf = [0u8; 4096];
        let mut remaining = filled + b"stopping\n".len();
        while remaining > 0 {
            let want = remaining.min(buf.len());
            let rc = unsafe { libc::read(read_fd.as_raw_fd(), buf.as_mut_ptr().cast(), want) };
            assert!(rc > 0);
            drained.extend_from_slice(&buf[..rc as usize]);
            remaining -= rc as usize;
        }
        assert!(drained.ends_with(b"stopping\n"));
        assert!(
            writer.write_bounded(b"stopped\n".to_vec(), Duration::from_millis(500)),
            "writer should recover once stderr drains"
        );
        let mut tail = [0u8; 8];
        assert_eq!(
            unsafe { libc::read(read_fd.as_raw_fd(), tail.as_mut_ptr().cast(), tail.len()) },
            8
        );
        assert_eq!(&tail, b"stopped\n");
        writer.close();
    }

    #[test]
    fn runtime_args_separate_process_and_cumulative_output() {
        let mut args = Args::try_parse_from(["areal launcher", "--workspace", "/tmp"]).unwrap();
        for (explicit, expected) in [(None, "536870912"), (Some(8388608), "8388608")] {
            args.runtime_output_bytes = explicit;
            args.validate().unwrap();
            let argv = args.runtime_args(
                Path::new("/workspace"),
                Path::new("/scratch"),
                Path::new("/helper"),
            );
            for (flag, value) in [
                ("--cumulative-output-bytes", expected),
                ("--output-bytes", "8388608"),
                ("--output-window-bytes", "8388608"),
                ("--max-processes", "16"),
            ] {
                assert!(
                    argv.windows(2)
                        .any(|pair| pair[0] == flag && pair[1] == value)
                );
            }
        }
    }

    #[test]
    fn runtime_args_configure_signal_grace_within_core_shutdown_budget() {
        let mut args = Args::try_parse_from(["areal launcher", "--workspace", "/tmp"]).unwrap();
        args.validate().unwrap();
        let runtime_args: Vec<_> = args
            .runtime_args(
                Path::new("/workspace"),
                Path::new("/scratch"),
                Path::new("/bin/areal-runtime-fs"),
            )
            .into_iter()
            .map(|value| value.to_string_lossy().into_owned())
            .collect();
        let flag_index = runtime_args
            .iter()
            .position(|arg| arg == "--signal-grace-ms")
            .expect("launcher must pass --signal-grace-ms to areal-runtime");
        let grace_ms: u64 = runtime_args
            .get(flag_index + 1)
            .expect("missing --signal-grace-ms value")
            .parse()
            .unwrap();
        assert_eq!(grace_ms, 16_000);
        assert!(grace_ms > 15_000 && grace_ms < 20_000);
    }
}
