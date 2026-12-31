//! 统一产品命令；子命令只装配已有入口，历史、工具循环和队列仍属于 Core。
mod acp;
mod browser;
mod cloud;
mod doctor;
mod history_snapshot;
mod host;
mod local;
mod models;
mod plugins;
mod rpc;
mod run;
mod schedules;
mod service;
mod swarm;
mod tasks;
mod trajectory;
mod upgrade;
mod worktree;
use anyhow::{Result, ensure};
use clap::{CommandFactory, Parser, Subcommand};
use std::path::PathBuf;
#[derive(Parser)]
#[command(
    name = "areal",
    version,
    about = "AReaL-Harness — interactive agent and Core service",
    subcommand_negates_reqs = true,
    args_conflicts_with_subcommands = true,
    after_help = "Run without a subcommand to open the TUI. Use areal-harness exec for scripts.
The existing areal-harness -p / --print interface remains supported."
)]
struct MultitoolCli {
    #[command(subcommand)]
    command: Option<Command>,
    #[command(flatten)]
    interactive: areal_tui::Args,
}

#[derive(Subcommand)]
enum Command {
    /// 启动 ACP v1（Agent Client Protocol）stdio JSON-RPC 2.0 服务端。
    Acp(acp::Options),
    /// 在终端配置模型，供替换启动参数的 ACP 客户端使用。
    #[command(long_flag = "setup")]
    Setup(acp::setup::Options),
    /// 只读列出已配置的模型目录，不启动服务或修改配置。
    Models(models::Options),
    /// 按需安装或检查本机浏览器。
    Browser(browser::Options),
    /// 管理当前 Host 的定时任务。
    Schedule(schedules::Options),
    /// 经 Host 读取任务和收件箱。
    Tasks(tasks::Options),
    /// 经 Host 管理任务级 Swarm 和共享黑板。
    Swarm(swarm::Options),
    /// 经 Host 管理 Git 工作树，无需 GUI。
    Worktree(worktree::WorktreeArgs),
    /// 在通用 Cloud 后端提交和读取无状态任务。
    Cloud(cloud::Options),
    /// 显示当前版本；等价于 --version。
    Version,
    /// 查询可信 Core 二进制内嵌构建身份，不启动服务。
    BuildInfo,
    /// 检查或安装最新已发布版本；按 Homebrew/独立安装来源升级。
    Upgrade {
        #[arg(long)]
        check: bool,
    },
    /// 非交互执行任务；支持 text、json 与 Claude stream-json 协议。
    Exec(Box<Cli>),
    /// 管理可被 TUI、Web 与 Desktop 复用的本地服务。
    Service {
        #[command(subcommand)]
        command: service::ServiceCommand,
    },
    /// 管理每用户共享 Host 与项目生命周期。
    Host {
        #[command(subcommand)]
        command: host::HostCommand,
    },
    /// 管理共享 Core 的 Codex 插件包。
    Plugin(plugins::Options),
    /// 打开 Host 发布的网页；--json 只返回连接描述。
    Web {
        #[arg(long)]
        json: bool,
    },
    /// 前台启动 Core + Runtime；参数遵循嵌入式可信 launcher。
    #[command(trailing_var_arg = true, disable_help_flag = true)]
    Serve {
        #[arg(allow_hyphen_values = true)]
        args: Vec<std::ffi::OsString>,
    },
    /// 启动 Core app-server；可显式连接可信 Runtime。
    AppServer(Box<areal_server::Args>),
    /// 校验或查看脱敏后的有效配置。
    Config(Box<areal_server::ConfigCli>),
    /// 离线或在线自检本机环境并导出白名单脱敏诊断包。
    Doctor(doctor::Options),
    /// 查看轨迹导出状态或重新排队失败记录。
    Trajectory(trajectory::Options),
    /// 轨迹导出内部 worker；共享持久队列，不拥有 Agent 会话。
    #[command(hide = true)]
    TrajectoryWorker {
        #[arg(long)]
        spool_dir: PathBuf,
    },
    /// 运行或检查隔离的 Workgroup。
    Workgroup {
        #[command(subcommand)]
        command: areal_server::workgroup::Command,
    },
    /// 本地服务内部宿主，由服务发现模块启动。
    #[command(hide = true)]
    ServiceHost,
    /// 仅供可信本地入口使用的 Core/Runtime 进程宿主。
    #[command(hide = true, trailing_var_arg = true, disable_help_flag = true)]
    Launcher {
        #[arg(allow_hyphen_values = true)]
        args: Vec<std::ffi::OsString>,
    },
}

#[derive(Parser)]
#[command(name = "areal", version)]
struct LegacyArgs {
    #[arg(short = 'p', long = "print", required = true)]
    print: bool,
    #[command(flatten)]
    cli: Cli,
}
#[derive(clap::Args)]
struct Cli {
    prompt: Option<String>,
    #[arg(long,default_value="text",value_parser=["text","json","stream-json"])]
    output_format: String,
    #[arg(long,default_value="text",value_parser=["text","stream-json"])]
    input_format: String,
    #[arg(long)]
    verbose: bool,
    #[arg(long)]
    include_partial_messages: bool,
    /// 同时输出原生 Core 通知，保留工具媒体及结构化终态供原生消费者使用。
    #[arg(long)]
    include_native_events: bool,
    /// 关闭此会话的自动命名请求；保留历史、恢复与任务推理。
    #[arg(long)]
    no_session_name: bool,

    /// Use a temporary local Host and discard the session after execution.
    #[arg(long, conflicts_with_all = ["resume", "endpoint"])]
    ephemeral: bool,
    #[arg(short = 'r', long)]
    resume: Option<String>,
    #[arg(long)]
    model: Option<String>,
    #[arg(long)]
    effort: Option<String>,
    #[arg(long)]
    max_turns: Option<usize>,
    #[arg(long,default_value="inherit",value_parser=["inherit","default","bypassPermissions","dontAsk","plan","acceptEdits"])]
    permission_mode: String,
    #[arg(long)]
    dangerously_skip_permissions: bool,
    #[arg(long="allowedTools", alias="allowed-tools", action=clap::ArgAction::Append)]
    allowed_tools: Vec<String>,
    #[arg(long="disallowedTools", alias="disallowed-tools", action=clap::ArgAction::Append)]
    disallowed_tools: Vec<String>,
    #[arg(long)]
    tools: Option<String>,
    #[arg(long, conflicts_with = "system_prompt_file")]
    system_prompt: Option<String>,
    #[arg(long)]
    system_prompt_file: Option<PathBuf>,
    #[arg(long, conflicts_with = "append_system_prompt_file")]
    append_system_prompt: Option<String>,
    #[arg(long)]
    append_system_prompt_file: Option<PathBuf>,
    #[arg(long,action=clap::ArgAction::Append)]
    mcp_config: Vec<String>,
    #[arg(long)]
    strict_mcp_config: bool,
    #[arg(long)]
    endpoint: Option<String>,
    #[arg(long, requires = "endpoint")]
    auth_file: Option<PathBuf>,
    #[arg(long, conflicts_with = "endpoint")]
    config: Option<PathBuf>,
    #[arg(long, conflicts_with = "endpoint")]
    workspace: Option<PathBuf>,
    #[arg(long, conflicts_with = "endpoint")]
    permissions: Option<String>,
    #[arg(long, conflicts_with = "endpoint")]
    scratch: Option<PathBuf>,
    /// 可信宿主声明的只读公开输入，不扩大工作区或 scratch 的写权限。
    #[arg(long, conflicts_with = "endpoint")]
    read_only_path: Vec<PathBuf>,
    #[arg(long, conflicts_with = "endpoint")]
    allow_write: bool,
    #[arg(long, conflicts_with = "endpoint")]
    task_credential_command: Vec<PathBuf>,
    #[arg(long, conflicts_with = "endpoint")]
    allow_network: bool,
    #[arg(long, conflicts_with = "endpoint")]
    allow_concurrent_writes: bool,
    /// 独立设置本次部署及后代 Scope 的累计输出预算（至少覆盖单命令上限，最多 16 GiB）。
    #[arg(long, conflicts_with = "endpoint", value_parser = clap::value_parser!(u64).range(1..=16 * 1024 * 1024 * 1024))]
    runtime_output_bytes: Option<u64>,
    #[arg(long, conflicts_with = "endpoint")]
    desktop_config: Option<PathBuf>,
    #[arg(long, conflicts_with = "endpoint")]
    workgroup_policy: Option<PathBuf>,
    #[arg(long, requires = "workgroup_policy", conflicts_with = "endpoint")]
    workgroup_toolchain: Option<PathBuf>,
    /// 选择已部署的 Agent Profile，格式为 id@revision。
    #[arg(long)]
    agent: Option<String>,
}
fn key() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn read_text(path: &std::path::Path) -> Result<String> {
    ensure!(
        std::fs::metadata(path)?.len() <= 32768,
        "instruction file exceeds 32 KiB"
    );
    Ok(std::fs::read_to_string(path)?)
}
// 与桌面更新器共用卷和目录身份；占用核查本身只读且必须能在围栏内运行。
#[cfg(target_os = "macos")]
fn check_bundle_install() -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let exe = std::env::current_exe()?.canonicalize()?;
    if let Some(bundle) = exe
        .ancestors()
        .find(|p| p.extension().is_some_and(|e| e == "app"))
    {
        let m = bundle.metadata()?;
        let marker = format!("/var/tmp/areal-install-{}-{}.fence", m.dev(), m.ino());
        ensure!(
            !trusted_install_fence(std::path::Path::new(&marker), m.uid())?,
            "desktop installation pending"
        );
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn trusted_install_fence(path: &std::path::Path, bundle_uid: u32) -> Result<bool> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let trusted = |entry: &std::fs::Metadata| {
        entry.is_file() && [unsafe { libc::geteuid() }, 0, bundle_uid].contains(&entry.uid())
    };
    let named = match path.symlink_metadata() {
        Ok(entry) => entry,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.into()),
    };
    if !trusted(&named) {
        return Ok(false);
    }
    match std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => Ok(trusted(&file.metadata()?)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        // 另一位受信任用户创建的 0600 围栏同样阻止启动。
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => Ok(true),
        Err(e) => Err(e.into()),
    }
}

fn main() {
    // 必须先于 Tokio 工作线程清除继承环境。
    unsafe { areal_host::capture_upgrade_handoff() };
    // 私有 ACP 的配置解析和 Host 目录检查均将空路径视为未设置。此时仍为单线程。
    if std::env::var_os("AREAL_HARNESS_HOME").is_some_and(|v| v.is_empty())
        && let Ok(MultitoolCli {
            command: Some(Command::Acp(options)),
            ..
        }) = MultitoolCli::try_parse()
        && options.data_dir.is_some()
        && !options.setup
    {
        unsafe { std::env::remove_var("AREAL_HARNESS_HOME") };
    }
    run_cli();
}

#[tokio::main]
async fn run_cli() {
    let raw: Vec<_> = std::env::args_os().collect();
    #[cfg(target_os = "macos")]
    if !(raw.get(1).is_some_and(|a| a == "host")
        && raw.get(2).is_some_and(|a| a == "executable-paths"))
        && let Err(e) = check_bundle_install()
    {
        eprintln!("{e}");
        std::process::exit(75);
    }
    let subcommand = raw.get(1).is_some_and(|arg| is_subcommand(arg));
    // 先完整验证旧协议，避免把提示词中的 -p 误当成路由标记。
    if !subcommand && let Ok(legacy) = LegacyArgs::try_parse_from(&raw) {
        execute(legacy.cli).await;
        return;
    }
    // 旧入口的帮助和错误沿用原解析器，正式子命令不做文本重写。
    if !subcommand
        && raw
            .get(1)
            .is_some_and(|arg| arg == "-p" || arg == "--print")
    {
        execute(LegacyArgs::parse_from(raw).cli).await;
        return;
    }
    let args = MultitoolCli::parse_from(raw);
    let result = match args.command {
        Some(Command::Version) => {
            println!("areal {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Some(Command::BuildInfo) => {
            println!("{}", areal_server::build_info());
            return;
        }
        Some(Command::Setup(options)) => acp::setup::run(options, None).await,
        Some(Command::Acp(options)) => acp::run(options).await,
        Some(Command::Models(options)) => models::run(options),
        Some(Command::Cloud(options)) => cloud::run(options).await,
        Some(Command::Upgrade { check }) => upgrade::run(check).await,
        Some(Command::Plugin(options)) => plugins::run(options).await,
        None => {
            let mut monitor = args
                .interactive
                .trajectory_monitor_config()
                .and_then(trajectory::Monitor::start);
            let notice = monitor.as_mut().and_then(trajectory::Monitor::take_notice);
            if args.interactive.is_headless() {
                trajectory::with_stderr_notice(notice, areal_tui::run(args.interactive)).await
            } else {
                let (sender, release) = tokio::sync::oneshot::channel();
                tokio::spawn(async move {
                    if let Some(notice) = upgrade::release_notice().await {
                        let _ = sender.send(notice);
                    }
                });
                areal_tui::run_with_notices(args.interactive, notice, Some(release)).await
            }
        }
        Some(Command::Exec(cli)) => {
            execute(*cli).await;
            return;
        }
        Some(Command::Browser(options)) => browser::execute(options).await,
        Some(Command::Swarm(options)) => swarm::run(options).await,
        Some(Command::Tasks(options)) => tasks::execute(options).await,
        Some(Command::Schedule(options)) => schedules::execute(options).await,
        Some(Command::Worktree(options)) => worktree::run(options).await,
        Some(Command::Host { command }) => host::execute(command).await,
        Some(Command::Service { command }) => {
            service_result(service::execute(command).await);
            return;
        }
        Some(Command::Web { json }) => {
            service_result(service::web(json).await);
            return;
        }
        Some(Command::Serve { args }) => {
            if let Err(error) = areal_service_host::launcher::run(args).await {
                areal_service_host::launcher::write_stderr_line(&format!("AReaL: {error:#}"));
                std::process::exit(1);
            }
            return;
        }
        Some(Command::AppServer(args)) => areal_server::run(*args).await,
        Some(Command::Config(args)) => {
            areal_server::diagnose_with_binding(*args, models::validate_binding).await
        }
        Some(Command::Doctor(options)) => doctor::run(options).await,
        Some(Command::Trajectory(options)) => trajectory::run(options),
        Some(Command::TrajectoryWorker { spool_dir }) => {
            areal_trajectory::run_worker(spool_dir).await
        }
        Some(Command::Workgroup { command }) => {
            let executable = std::env::current_exe()
                .expect("executable path")
                .canonicalize()
                .expect("resolve executable path");
            let runtime_bin = areal_local_service::runtime_bin_dir(executable.parent().unwrap());
            areal_server::workgroup::run(command, runtime_bin).await
        }
        Some(Command::ServiceHost) => areal_service_host::run().await,
        Some(Command::Launcher { args }) => {
            if let Err(error) = areal_service_host::launcher::run(args).await {
                areal_service_host::launcher::write_stderr_line(&format!("AReaL: {error:#}"));
                std::process::exit(1);
            }
            return;
        }
    };
    if let Err(error) = result {
        eprintln!("AReaL: {error:#}");
        std::process::exit(1);
    }
}

fn is_subcommand(arg: &std::ffi::OsStr) -> bool {
    arg == "help"
        || MultitoolCli::command()
            .get_subcommands()
            .any(|command| arg == command.get_name())
}

async fn execute(args: Cli) {
    let mut monitor = args
        .endpoint
        .is_none()
        .then(|| args.config.clone())
        .and_then(trajectory::Monitor::start);
    let notice = monitor.as_mut().and_then(trajectory::Monitor::take_notice);
    let started = std::time::Instant::now();
    let result = trajectory::with_stderr_notice(notice, run::execute(&args)).await;
    drop(monitor);
    let code = match result {
        Ok(code) => code,
        Err(error) => {
            eprintln!("AReaL: {error:#}");
            if args.output_format != "text" {
                let err_ms = run::now_unix_ms();
                let value = run::stamp_event_at(
                    serde_json::json!({"type":"result","subtype":"error_during_execution","is_error":true,"session_id":args.resume.as_deref().unwrap_or(""),"errors":[error.to_string()],"duration_ms":started.elapsed().as_millis(),"num_turns":0,"stop_reason":null,"completed_at_ms":err_ms,"uuid":key()}),
                    err_ms,
                );
                let _ = run::emit(&value);
            }
            1
        }
    };
    std::process::exit(code);
}

fn service_result(result: Result<()>) {
    if let Err(error) = result {
        eprintln!(
            "{}",
            serde_json::json!({"error":{"code":"localServiceError","message":format!("{error:#}")}})
        );
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn only_regular_install_fences_block_bundled_cli() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("fence");
        assert!(!trusted_install_fence(&path, 0)?);
        std::os::unix::fs::symlink(std::env::current_exe()?, &path)?;
        assert!(!trusted_install_fence(&path, 0)?);
        std::fs::remove_file(&path)?;
        std::fs::write(&path, [])?;
        assert!(trusted_install_fence(&path, 0)?);
        assert!(!trusted_install_fence(root.path(), 0)?);
        Ok(())
    }

    #[test]
    fn automatic_naming_opt_out_is_explicit_for_both_script_entries() {
        let Some(Command::Exec(default)) = MultitoolCli::try_parse_from(["areal", "exec", "hello"])
            .unwrap()
            .command
        else {
            panic!("expected exec");
        };
        assert!(!default.no_session_name);
        let Some(Command::Exec(disabled)) =
            MultitoolCli::try_parse_from(["areal", "exec", "--no-session-name", "hello"])
                .unwrap()
                .command
        else {
            panic!("expected exec");
        };
        assert!(disabled.no_session_name);
        assert!(
            LegacyArgs::try_parse_from(["areal", "-p", "hello", "--no-session-name"])
                .unwrap()
                .cli
                .no_session_name
        );
    }

    #[test]
    fn native_consumers_can_bind_readonly_inputs_without_remote_escalation() {
        let parsed = MultitoolCli::try_parse_from([
            "areal",
            "exec",
            "--output-format",
            "stream-json",
            "--include-native-events",
            "--read-only-path",
            "/inputs/task",
            "--read-only-path",
            "/inputs/assets",
        ])
        .unwrap();
        let Some(Command::Exec(cli)) = parsed.command else {
            panic!("expected exec");
        };
        assert!(cli.include_native_events);
        assert_eq!(
            cli.read_only_path,
            vec![
                PathBuf::from("/inputs/task"),
                PathBuf::from("/inputs/assets")
            ]
        );
        assert!(
            MultitoolCli::try_parse_from([
                "areal",
                "exec",
                "--endpoint",
                "ws://localhost",
                "--read-only-path",
                "/inputs"
            ])
            .is_err()
        );
    }

    #[test]
    fn unified_routes_have_valid_help_without_starting_services() {
        MultitoolCli::command().debug_assert();
        for command in [
            vec![],
            vec!["exec"],
            vec!["version"],
            vec!["upgrade"],
            vec!["config"],
            vec!["config", "show"],
            vec!["trajectory"],
            vec!["trajectory", "status"],
            vec!["trajectory", "retry"],
            vec!["app-server"],
            vec!["service"],
            vec!["web"],
            vec!["workgroup"],
            vec!["workgroup", "run"],
        ] {
            let mut raw = vec!["areal"];
            raw.extend(command);
            raw.push("--help");
            assert_eq!(
                MultitoolCli::try_parse_from(raw).err().unwrap().kind(),
                clap::error::ErrorKind::DisplayHelp
            );
        }
    }

    #[test]
    fn scripts_and_default_interactive_mode_are_distinct() {
        assert!(
            MultitoolCli::try_parse_from(["areal"])
                .unwrap()
                .command
                .is_none()
        );
        assert!(
            MultitoolCli::try_parse_from(["areal", "inspect the code"])
                .unwrap()
                .command
                .is_none()
        );
        assert!(matches!(
            MultitoolCli::try_parse_from(["areal", "exec", "hello"])
                .unwrap()
                .command,
            Some(Command::Exec(_))
        ));
        assert!(
            MultitoolCli::try_parse_from([
                "areal",
                "--endpoint",
                "ws://localhost:1",
                "--workspace",
                "/tmp"
            ])
            .is_err()
        );
        assert!(
            MultitoolCli::try_parse_from(["areal", "--goal", "objective", "initial message"])
                .is_err()
        );
        assert!(
            MultitoolCli::try_parse_from(["areal", "--model", "ignored", "exec", "hello"]).is_err()
        );
        let args = MultitoolCli::try_parse_from(["areal", "serve", "--help"]).unwrap();
        assert!(matches!(args.command, Some(Command::Serve { args }) if args == ["--help"]));
    }

    #[test]
    fn legacy_print_requires_an_actual_flag_and_preserves_options() {
        for command in [
            "version",
            "upgrade",
            "exec",
            "serve",
            "app-server",
            "config",
            "workgroup",
            "service",
            "web",
            "service-host",
            "help",
        ] {
            assert!(is_subcommand(command.as_ref()));
            if command != "serve" {
                assert!(MultitoolCli::try_parse_from(["areal", command, "-p"]).is_err());
            }
        }
        assert!(!is_subcommand("-p".as_ref()));
        for raw in [
            vec!["areal", "-p", "hello", "--output-format", "stream-json"],
            vec![
                "areal",
                "--output-format",
                "stream-json",
                "--print",
                "hello",
            ],
        ] {
            let legacy = LegacyArgs::try_parse_from(raw).unwrap();
            assert_eq!(legacy.cli.prompt.as_deref(), Some("hello"));
            assert_eq!(legacy.cli.output_format, "stream-json");
        }
        assert!(LegacyArgs::try_parse_from(["areal", "--", "-p"]).is_err());
        assert!(LegacyArgs::try_parse_from(["areal", "exec", "--", "-p"]).is_err());
        assert!(
            MultitoolCli::try_parse_from(["areal", "--", "-p"])
                .unwrap()
                .command
                .is_none()
        );
        let exec = MultitoolCli::try_parse_from([
            "areal",
            "exec",
            "long multimodal task",
            "--runtime-output-bytes",
            "1073741824",
        ])
        .unwrap();
        assert!(
            matches!(exec.command, Some(Command::Exec(cli)) if cli.runtime_output_bytes == Some(1_073_741_824))
        );
        assert!(
            MultitoolCli::try_parse_from([
                "areal",
                "exec",
                "remote",
                "--endpoint",
                "ws://127.0.0.1:9000",
                "--runtime-output-bytes",
                "1073741824",
            ])
            .is_err()
        );
    }
}
