use anyhow::{Context, Result};
use areal_config::{
    ConfigInputs, ConfigOverrides, ModelProtocolConfig, ResolvedCoreConfig, load_config,
};
use areal_engine::{Engine, Limits};
use clap::{Parser, Subcommand};
use std::{path::PathBuf, sync::Arc, time::Duration};

pub use areal_app_server::port;
pub struct Embedded {
    pub identity: areal_protocol::service::Identity,
    pub ephemeral: bool,
    pub cwd: PathBuf,
    pub homedir: Option<PathBuf>,
    pub environment: std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString>,
    pub stop: tokio_util::sync::CancellationToken,
    pub ready: tokio::sync::oneshot::Sender<Arc<dyn port::EnginePort>>,
}

mod model_configuration;
mod reload;
mod telemetry;
mod tool_extensions;
pub mod workgroup;

fn engine_limits(config: &ResolvedCoreConfig) -> Limits {
    Limits {
        session_catalog: config.session_catalog,
        inspection_permissions: config.inspection_permissions,
        permission_review_model: config.permission_review_model.clone(),
        permission_review_failure_policy: config.permission_review_failure_policy,
        goals: areal_engine::goals::Policy {
            max_turns: config.goals.max_turns,
            max_active_seconds: config.goals.max_active_seconds,
            max_unreported_turns: config.goals.max_unreported_turns,
            turn_model_rounds: config.goals.turn_model_rounds,
        },
        model_concurrency: config.model_concurrency,
        max_threads: config.max_threads,
        max_active_turns: config.max_active_turns,
        max_side_turns_per_source: config.max_side_turns_per_source,
        max_side_turns_per_deployment: config.max_side_turns_per_deployment,
        max_side_model_rounds: config.max_side_model_rounds,
        max_side_tool_calls: config.max_side_tool_calls,
        max_side_turn_seconds: config.max_side_turn_seconds,
        max_children_per_turn: config.max_children_per_turn,
        max_agent_depth: config.max_agent_depth,
        model_request_timeout: std::time::Duration::from_secs(config.model_request_timeout_seconds),
        model_request_timeout_explicit: config
            .sources
            .get("limits.model_request_timeout_seconds")
            .is_some_and(|source| *source != areal_config::ConfigSource::Default),
        stream_idle_timeout: std::time::Duration::from_secs(config.stream_idle_timeout_seconds),
        max_history_bytes: config.max_history_bytes,
        max_output_bytes: config.max_output_bytes,
        max_tool_calls: config.max_tool_calls,
        max_response_tool_calls: config.max_response_tool_calls,
        max_response_bytes: config.max_response_bytes,
        max_tool_buffer_bytes: config.max_tool_buffer_bytes,
        context_window_bytes: config.context_window_bytes,
        context_compaction_enabled: config.context_compaction_enabled,
        context_auto_compaction: config.context_auto_compaction,
        context_recent_tokens: config.context_recent_tokens,
        context_window_tokens: config.context_window_tokens,
        context_target_tokens: config.context_target_tokens,
        context_soft_trigger_tokens: config.context_soft_trigger_tokens,
        context_soft_target_tokens: config.context_soft_target_tokens,
        context_output_reserve_tokens: config.context_output_reserve_tokens,
        context_recent_bytes: config.context_recent_bytes,
        max_completion_retries: config.max_completion_retries,
        max_goal_report_rounds: config.max_goal_report_rounds,
        goal_recover_unknown_model_usage: config.goal_recover_unknown_model_usage,
        max_empty_completion_retries: config.max_empty_completion_retries,
        context_observation_tokens: config.context_observation_tokens,
        context_reference_tokens: config.context_reference_tokens,
        max_repeated_tool_failures: config.max_repeated_tool_failures,
        command_stdin_closed: config.command_stdin_closed,
        watchdog_disable: config.watchdog_disable,
        network_retry_mode: config.network_retry_mode,
        ..Limits::default()
    }
}

#[derive(clap::Args, Default)]
struct ConfigArgs {
    #[arg(long, global = true, hide = true)]
    history_only: bool,
    #[arg(long, global = true)]
    permissions: Option<String>,
    #[arg(long, global = true)]
    config: Option<PathBuf>,
    /// 无模型时仍启动经过认证的管理入口。
    #[arg(long, global = true)]
    management: bool,
    #[arg(long, global = true)]
    no_deployment_mcp: bool,
    #[arg(long, global = true)]
    listen: Option<String>,
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,
    #[arg(long, global = true)]
    model_endpoint: Option<String>,
    #[arg(long, global = true)]
    model: Option<String>,
    #[arg(long, global = true)]
    model_provider: Option<String>,
    #[arg(long, global = true)]
    model_protocol: Option<String>,
    #[arg(long, global = true)]
    api_key_env: Option<String>,
    #[arg(long, global = true)]
    model_concurrency: Option<String>,
    #[arg(long, global = true)]
    max_threads: Option<String>,
    #[arg(long, global = true)]
    max_active_turns: Option<String>,
    #[arg(long, global = true)]
    max_children_per_turn: Option<String>,
    #[arg(long, global = true)]
    max_agent_depth: Option<String>,
    #[arg(long, global = true)]
    log_filter: Option<String>,
}

#[derive(Subcommand)]
enum ConfigCommand {
    Models {
        /// 可信适配器从安全存储注入的环境变量名；只用于诊断，不写入配置。
        #[arg(long = "stored-credential-env", global = true)]
        stored_credential_envs: Vec<String>,
        #[command(subcommand)]
        command: ModelConfigCommand,
    },
    Validate,
    Show {
        #[arg(long)]
        sources: bool,
    },
}

#[derive(Subcommand)]
enum ModelConfigCommand {
    Read,
    Write,
}

/// 复用 Core 的诊断路径，避免 CLI 复制配置优先级和脱敏规则。
#[derive(clap::Args)]
pub struct ConfigCli {
    #[command(flatten)]
    config: ConfigArgs,
    #[command(subcommand)]
    command: ConfigCommand,
}

type BindingCheck = fn(&ConfigInputs, &ResolvedCoreConfig) -> Result<Option<&'static str>>;

pub async fn diagnose(args: ConfigCli) -> Result<()> {
    diagnose_with_binding(args, |inputs, config| {
        config.credential(inputs)?;
        Ok(None)
    })
    .await
}

pub async fn diagnose_with_binding(args: ConfigCli, check: BindingCheck) -> Result<()> {
    run_configured(
        Args {
            config: args.config,
            ..Args::default()
        },
        Some(args.command),
        Some(check),
    )
    .await
}

#[derive(Parser, Default)]
#[command(version, about = "AReaL-Harness Core app-server")]
#[command(group(clap::ArgGroup::new("execution").args(["runtime", "runtime_stdio"]).multiple(false)))]
pub struct Args {
    #[command(flatten)]
    config: ConfigArgs,
    /// Write the bound WebSocket endpoint for a supervising launcher.
    #[arg(long, hide = true)]
    pub ready_file: Option<PathBuf>,
    /// 受限认证文件；省略时在数据目录 security/auth.json 创建本地身份。
    #[arg(long)]
    pub auth_file: Option<PathBuf>,
    /// 可信 profile 与可重定位 Skill 资源清单。
    #[arg(long)]
    pub desktop_config: Option<PathBuf>,
    /// 额外发布版本化桌面元数据，不改变 ready-file 的纯 endpoint 格式。
    #[arg(long)]
    pub ready_metadata_file: Option<PathBuf>,
    #[arg(skip)]
    pub embedded: Option<Embedded>,
    #[arg(skip)]
    pub client: Option<Arc<areal_runtime_client::Client>>,
    #[arg(long, hide = true, requires = "runtime_stdio")]
    service_info: Option<PathBuf>,
    /// 启动器死亡时通过 EOF 关闭 Core，避免 SIGKILL 留下孤儿服务。
    #[arg(long, hide = true, requires = "runtime_stdio")]
    supervisor_fd: Option<i32>,
    /// Enable tools with this trusted Runtime binary over private pipes.
    #[arg(long, requires = "workspace")]
    runtime: Option<PathBuf>,
    /// Use a Runtime created by the trusted launcher over inherited stdin/stdout.
    #[arg(long, requires = "workspace")]
    runtime_stdio: bool,
    /// 普通命令工具的墙钟上限；桌面进程使用 Runtime 根 Scope 的额度。
    #[arg(long, requires = "runtime_stdio")]
    pub command_timeout_ms: Option<u64>,
    #[arg(long, requires = "execution")]
    pub workspace: Option<PathBuf>,
    /// Scratch already granted by the trusted Runtime launcher.
    #[arg(long, requires = "runtime_stdio")]
    pub command_scratch: Option<PathBuf>,
    #[arg(long, requires = "runtime")]
    file_helper: Option<PathBuf>,
    /// Trusted deployment grant. Model/client arguments cannot enable writes.
    #[arg(long, requires = "execution")]
    pub allow_write: bool,
    /// Trusted write ownership, final checks, and shared worker limits (JSON).
    #[arg(long, requires = "allow_write")]
    pub workgroup_policy: Option<PathBuf>,
    /// Read-only toolchain copied into private workgroup sandboxes.
    #[arg(long, requires = "workgroup_policy")]
    pub workgroup_toolchain: Option<PathBuf>,
}

impl Args {
    fn managed(&self) -> bool {
        self.embedded.is_some() || self.service_info.is_some()
    }
}

pub async fn run(args: Args) -> Result<()> {
    run_configured(args, None, None).await
}

async fn run_configured(
    mut args: Args,
    diagnostic: Option<ConfigCommand>,
    check: Option<BindingCheck>,
) -> Result<()> {
    let started = std::time::Instant::now();
    let cli = std::mem::take(&mut args.config);
    let management = cli.management;
    let no_deployment_mcp = cli.no_deployment_mcp;
    let mut inputs = ConfigInputs {
        cwd: std::env::current_dir()?,
        homedir: std::env::home_dir(),
        env: std::env::vars_os().collect(),
        config_file: cli.config,
        overrides: ConfigOverrides {
            permissions: cli.permissions,
            listen: cli.listen,
            data_dir: cli.data_dir,
            model: cli.model,
            model_provider: cli.model_provider,
            model_endpoint: cli.model_endpoint,
            model_protocol: cli.model_protocol,
            api_key_env: cli.api_key_env,
            model_concurrency: cli.model_concurrency,
            max_threads: cli.max_threads,
            max_active_turns: cli.max_active_turns,
            max_children_per_turn: cli.max_children_per_turn,
            max_agent_depth: cli.max_agent_depth,
            log_filter: cli.log_filter,
        },
    };
    if let Some(project) = args.embedded.as_mut() {
        inputs.cwd = project.cwd.clone();
        inputs.homedir = project.homedir.clone();
        inputs.env = std::mem::take(&mut project.environment);
    }
    let diagnostic = match diagnostic {
        Some(ConfigCommand::Models {
            command,
            stored_credential_envs,
        }) => {
            let result = match command {
                ModelConfigCommand::Read => {
                    areal_config::models::read(&inputs, &stored_credential_envs)?
                }
                ModelConfigCommand::Write => {
                    use std::io::Read;
                    let mut bytes = Vec::new();
                    std::io::stdin()
                        .take(1024 * 1024 + 1)
                        .read_to_end(&mut bytes)?;
                    anyhow::ensure!(
                        bytes.len() <= 1024 * 1024,
                        "model configuration request exceeds 1 MiB"
                    );
                    let update = serde_json::from_slice(&bytes)
                        .map_err(|_| anyhow::anyhow!("invalid model configuration request"))?;
                    areal_config::models::write(&inputs, update, &stored_credential_envs)?
                }
            };
            println!("{}", serde_json::to_string(&result)?);
            return Ok(());
        }
        other => other,
    };
    let mut binding = None;
    let (mut resolved, model_document, mut execution_error) = if cli.history_only {
        anyhow::ensure!(
            args.managed(),
            "history-only startup requires a registered service"
        );
        (
            areal_config::load_read_config(&inputs)?,
            None,
            Some("Execution configuration is unavailable; history remains readable".into()),
        )
    } else if args.managed() {
        match areal_config::models::read_resolved(&inputs, &[]) {
            Ok((document, config)) => (config, Some(document), None),
            Err(cause) => (
                areal_config::load_read_config(&inputs)?,
                None,
                Some(cause.to_string()),
            ),
        }
    } else {
        (
            if management {
                areal_config::load_management_config(&inputs)?
            } else if matches!(diagnostic, Some(ConfigCommand::Validate))
                && let Some(check) = check
            {
                let config = areal_config::load_config_structure(&inputs)?;
                binding = check(&inputs, &config)?;
                config
            } else {
                load_config(&inputs)?
            },
            None,
            None,
        )
    };
    // 模型与凭据由具体执行配置准入；单模型和托管目录都保留历史、配置控制器与修复入口。
    let config_ms = started.elapsed().as_secs_f64() * 1000.;
    // 托管启动中，扩展 schema 编译与模型 HTTP 客户端构造都只读已解析配置，互不依赖。
    let build_model = |config: &ResolvedCoreConfig| {
        let start = std::time::Instant::now();
        let result = reload::model(
            &config.model,
            &inputs,
            &config.data_dir,
            management || args.managed(),
        );
        (result, start.elapsed().as_secs_f64() * 1000.)
    };
    let load_extensions = || {
        tool_extensions::load(
            resolved.tool_extensions_file.as_deref(),
            &resolved.tool_presentation,
        )
    };
    let (loaded, prepared_model) =
        if args.managed() && execution_error.is_none() && resolved.tool_extensions_file.is_some() {
            std::thread::scope(|scope| {
                let loading = std::thread::Builder::new().spawn_scoped(scope, load_extensions)?;
                let model = build_model(&resolved);
                Ok::<_, anyhow::Error>((
                    loading
                        .join()
                        .map_err(|_| anyhow::anyhow!("tool configuration task failed"))?,
                    Some(model),
                ))
            })?
        } else {
            (load_extensions(), None)
        };
    let mut extensions = match loaded {
        Ok(extensions) => extensions,
        Err(cause) if args.managed() => {
            resolved = areal_config::load_read_config(&inputs)?;
            execution_error = Some(
                if let Some(conflict) =
                    cause.downcast_ref::<areal_engine::tools::DisabledProgrammaticPresentation>()
                {
                    conflict.to_string()
                } else {
                    "Tool configuration is unavailable; history remains readable".into()
                },
            );
            Default::default()
        }
        Err(cause) => return Err(cause),
    };
    let config = Arc::new(resolved);
    if no_deployment_mcp {
        extensions.mcp_servers.clear();
    }
    let telemetry_config = telemetry::TelemetryConfig::from_env(&inputs.env)?;
    for warning in &config.warnings {
        eprintln!("Warning: {warning}");
    }
    if let Some(command) = diagnostic {
        anyhow::ensure!(
            args.runtime.is_none()
                && !args.runtime_stdio
                && args.client.is_none()
                && args.workspace.is_none()
                && !args.allow_write
                && args.file_helper.is_none()
                && args.ready_file.is_none()
                && args.workgroup_policy.is_none(),
            "config diagnostics do not accept Runtime deployment flags"
        );
        match command {
            ConfigCommand::Models { .. } => unreachable!(),
            ConfigCommand::Validate => {
                println!("Configuration is valid{}", binding.unwrap_or_default())
            }
            ConfigCommand::Show { sources } => println!(
                "{}",
                serde_json::to_string_pretty(&config.diagnostic(sources))?
            ),
        }
        return Ok(());
    }
    if let Some(workspace) = &args.workspace {
        let workspace = workspace.canonicalize()?;
        anyhow::ensure!(workspace.is_dir(), "workspace must be a directory");
        anyhow::ensure!(
            !canonicalize_pending(&config.data_dir)?.starts_with(&workspace),
            "Core data must be outside the execution workspace"
        );
    }
    if let Some(scratch) = &args.command_scratch {
        let scratch = scratch.canonicalize()?;
        anyhow::ensure!(
            !canonicalize_pending(&config.data_dir)?.starts_with(&scratch),
            "Core data must be outside command scratch"
        );
        anyhow::ensure!(
            !std::env::current_exe()?
                .canonicalize()?
                .starts_with(&scratch),
            "Core executable must be outside command scratch"
        );
    }
    let mut model_ms = 0.;
    let model = if execution_error.is_some() {
        Arc::new(areal_engine::model::UnconfiguredModel) as Arc<dyn areal_engine::model::Model>
    } else {
        // 缺少所选模型或凭据仍需初始化目录和配置入口；执行准入由具体模型拒绝。
        let (model, elapsed) = prepared_model.unwrap_or_else(|| build_model(&config));
        model_ms = elapsed;
        match model {
            Ok(model) => model,
            Err(_) if args.managed() => {
                execution_error =
                    Some("Model configuration is unavailable; history remains readable".into());
                Arc::new(areal_engine::model::UnconfiguredModel)
            }
            Err(cause) => return Err(cause),
        }
    };
    let (telemetry, dispatch) = telemetry::TelemetryGuard::init(
        telemetry_config,
        &config.log_filter,
        &config.trajectory,
        args.embedded.is_some(),
    )?;
    if let Some(project) = &args.embedded {
        use tracing::instrument::WithSubscriber;
        let stopping = project.stop.clone();
        let result = serve(
            args,
            config,
            ExecutionSetup {
                started,
                model,
                model_document,
                execution_error,
            },
            stopping,
            extensions,
            inputs,
        )
        .with_subscriber(dispatch.expect("embedded telemetry"))
        .await;
        tokio::task::spawn_blocking(move || telemetry.shutdown()).await?;
        return result;
    }
    tracing::debug!(
        config_ms,
        model_ms,
        elapsed_ms = started.elapsed().as_secs_f64() * 1000.,
        "Core startup configuration"
    );
    let stopping = tokio_util::sync::CancellationToken::new();
    #[cfg(unix)]
    let supervisor_task = if let Some(fd) = args.supervisor_fd {
        use std::os::fd::{FromRawFd, OwnedFd};
        use tokio::io::AsyncReadExt;
        anyhow::ensure!(fd >= 3, "invalid supervisor descriptor");
        let mut pipe =
            tokio::net::unix::pipe::Receiver::from_owned_fd(unsafe { OwnedFd::from_raw_fd(fd) })?;
        let stop = stopping.clone();
        Some(tokio::spawn(async move {
            let mut byte = [0u8; 1];
            let _ = pipe.read(&mut byte).await;
            stop.cancel();
        }))
    } else {
        None
    };
    let signal = stopping.clone();
    #[cfg(unix)]
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    let signal_task = tokio::spawn(async move {
        #[cfg(unix)]
        tokio::select! { _ = term.recv() => {}, _ = interrupt.recv() => {} }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        signal.cancel();
    });
    let diagnostics_stop = stopping.clone();
    let diagnostics_root = config.data_dir.clone();
    let capture_health = telemetry.capture_health();
    let capture_config = config.trajectory.clone();
    let diagnostics_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(60));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = diagnostics_stop.cancelled() => break,
                _ = interval.tick() => {
                    let root = diagnostics_root.clone();
                    let capture_health = capture_health.clone();
                    let capture_config = capture_config.clone();
                    if !matches!(tokio::task::spawn_blocking(move || {
                        // 首次 tick 立即执行；采集线程创建失败也由已有后台报告，不阻塞启动。
                        if let Some(health) = capture_health { health.persist(&capture_config); }
                        areal_engine::diagnostics::collect(&root)
                    }).await, Ok(Ok(()))) {
                        tracing::warn!("diagnostic retention cleanup failed");
                    }
                }
            }
        }
    });
    let result = serve(
        args,
        config,
        ExecutionSetup {
            started,
            model,
            model_document,
            execution_error,
        },
        stopping.clone(),
        extensions,
        inputs,
    )
    .await;
    stopping.cancel();
    let _ = diagnostics_task.await;
    signal_task.abort();
    let _ = signal_task.await;
    #[cfg(unix)]
    if let Some(task) = supervisor_task {
        task.abort();
        let _ = task.await;
    }
    telemetry.shutdown();
    result
}

// Resolve existing ancestors without creating a data directory, including symlinks.
fn canonicalize_pending(path: &std::path::Path) -> Result<PathBuf> {
    match path.canonicalize() {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            anyhow::ensure!(
                std::fs::symlink_metadata(path).is_err(),
                "data path contains a dangling symlink"
            );
            let parent = path.parent().ok_or(error)?;
            Ok(canonicalize_pending(parent)?.join(
                path.file_name()
                    .ok_or_else(|| anyhow::anyhow!("invalid data directory"))?,
            ))
        }
        Err(error) => Err(error.into()),
    }
}

struct ExecutionSetup {
    started: std::time::Instant,
    model: Arc<dyn areal_engine::model::Model>,
    model_document: Option<areal_config::models::ModelConfiguration>,
    execution_error: Option<String>,
}

async fn serve(
    mut args: Args,
    config: Arc<ResolvedCoreConfig>,
    execution: ExecutionSetup,
    stopping: tokio_util::sync::CancellationToken,
    mut extensions: areal_engine::tools::ToolExtensions,
    inputs: ConfigInputs,
) -> Result<()> {
    let ExecutionSetup {
        started,
        model,
        model_document,
        mut execution_error,
    } = execution;
    let runtime_started = std::time::Instant::now();
    let mcp_env = inputs.env.clone();
    let homedir = inputs.homedir.clone();
    let startup_model = model.clone();
    let model: Arc<dyn areal_engine::model::Model> =
        areal_engine::workgroup::native::SharedModel::pool(model, config.model_concurrency)?;
    let mut limits = engine_limits(&config);
    limits.execution_enabled = execution_error.is_none();
    limits.extension_control_roots = areal_engine::tools::plugins::control_roots(
        &config.data_dir,
        inputs.homedir.as_deref(),
        &inputs.env,
    );
    limits.ephemeral = args.embedded.as_ref().is_some_and(|p| p.ephemeral);
    let runtime = if let Some(client) = args.client.take() {
        Some((client, args.workspace.clone().context("missing workspace")?))
    } else if let Some(binary) = &args.runtime {
        let binary = binary.canonicalize()?;
        let helper = args
            .file_helper
            .clone()
            .unwrap_or_else(|| binary.with_file_name("areal-runtime-fs"))
            .canonicalize()?;
        let workspace = args.workspace.as_ref().unwrap().canonicalize()?;
        if args.allow_write {
            for path in [&binary, &helper, &std::env::current_exe()?.canonicalize()?] {
                anyhow::ensure!(
                    !path.starts_with(&workspace),
                    "trusted executables must be outside the writable workspace"
                );
            }
        }
        Some((
            areal_runtime_client::Client::launch(&binary, &helper, &workspace, args.allow_write)
                .await?,
            workspace,
        ))
    } else if args.runtime_stdio {
        #[cfg(unix)]
        {
            use std::os::fd::AsFd;
            let read = tokio::net::unix::pipe::Receiver::from_owned_fd(
                std::io::stdin().as_fd().try_clone_to_owned()?,
            )?;
            let write = tokio::net::unix::pipe::Sender::from_owned_fd(
                std::io::stdout().as_fd().try_clone_to_owned()?,
            )?;
            Some((
                areal_runtime_client::Client::connect(read, write).await?,
                args.workspace.as_ref().unwrap().canonicalize()?,
            ))
        }
        #[cfg(not(unix))]
        anyhow::bail!("inherited Runtime pipes require Unix");
    } else {
        None
    };
    let runtime_ms = runtime_started.elapsed().as_secs_f64() * 1000.;
    let mut mcp = None;
    let mut prewarm = None;
    let mut plugins = Vec::new();
    if execution_error.is_some() {
        extensions = Default::default();
    }
    let result: Result<()> = async {
        let base = config
            .tool_extensions_file
            .as_ref()
            .and_then(|p| p.parent())
            .map(std::path::Path::to_owned)
            .unwrap_or_else(||inputs.cwd.clone());
        // 显式部署的 profile 白名单和插件隔离探针依赖完整工具集。独立 CLI 保留启动失败契约。
        let defer_mcp = args.managed() && !extensions.mcp_servers.is_empty()
            && extensions.plugins.is_empty() && args.desktop_config.is_none();
        let stdio = runtime.as_ref().map(|(client, workspace)| {
            areal_engine::tools::plugins::RuntimeStdio::new(areal_engine::tools::RuntimeConfig {
                client: client.clone(), workspace: workspace.clone(), writable: args.allow_write,
                command_scratch: args.command_scratch.clone(), command_scope: None,
            }, limits.extension_control_roots.clone())
        });
        if !defer_mcp && !extensions.mcp_servers.is_empty() {
            let mcp_started = std::time::Instant::now();
            match areal_mcp::Connections::connect_with_options(
                &extensions.mcp_servers, &areal_mcp::ConnectionOptions {
                    stdio: stdio.clone().map(|s| s as Arc<dyn areal_mcp::StdioLauncher>),
                    ..Default::default()
                }, &mcp_env, &base, stopping.clone(),
            ).await {
                Ok(connected) => mcp = Some(connected),
                Err(_) if args.managed() => {
                    execution_error = Some("MCP configuration is unavailable; history remains readable".into());
                }
                Err(cause) => return Err(cause),
            }
            tracing::debug!(mcp_ms = mcp_started.elapsed().as_secs_f64() * 1000., "Core startup MCP");
        }
        let plugin_started = std::time::Instant::now();
        let mut quarantined_plugins = false;
        if execution_error.is_none() && !extensions.plugins.is_empty() {
            let mcp_tools = mcp.as_ref().map(|c| c.tools()).unwrap_or_default();
            quarantined_plugins = launch_deployment_plugins(
                &mut extensions,
                runtime.is_some(),
                stdio.as_deref().map(|s| s as &dyn areal_mcp::StdioLauncher),
                args.allow_write,
                args.command_scratch.is_some(),
                &limits,
                mcp_tools,
                args.managed(),
                &base,
                &mcp_env,
                &mut plugins,
            )
            .await?;
        }
        if execution_error.is_some() {
            // 任何降级路径都先关闭并清空已启动插件，保证 extensions 与 plugin_tools 一致。
            for started in plugins.drain(..) {
                let _ = started.shutdown().await;
            }
            limits.execution_enabled = false;
            extensions = Default::default();
        }
        limits.command_timeout_ms=args.command_timeout_ms;
        tracing::debug!(runtime_ms, deployment_plugins_ms = plugin_started.elapsed().as_secs_f64() * 1000., "Core startup dependencies");
        let engine_started = std::time::Instant::now();
        let preflight_ms = engine_started.duration_since(started).as_secs_f64() * 1000.;
        let opened = Engine::open_with_plugins(
            &config.data_dir,
            model.clone(),
            limits.clone(),
            runtime
                .as_ref()
                .map(|(client, workspace)| areal_engine::tools::RuntimeConfig {
                    client: client.clone(),
                    workspace: workspace.clone(),
                    writable: args.allow_write,
                    command_scope: None,
                    command_scratch: args.command_scratch.clone(),
                }),
            extensions,
            mcp.as_ref().map(|c| c.tools()).unwrap_or_default(),
            plugins.iter().flat_map(|host| host.tools()).collect(),
        );
        let engine = opened?;
        if let Some(stdio) = stdio { stdio.track_turns(&engine); }
        let engine_open_ms = engine_started.elapsed().as_secs_f64() * 1000.;
        let mut skills_ms = 0.;
        let mut models_ms = 0.;
        let mut plugins_ms = 0.;
        let mut default_model_recovery_ms = 0.;
        let mut workgroup_ms = 0.;
        let workspace = PathBuf::from(engine.default_cwd());
        engine.set_permissions(config.permissions.clone(), config.sources.get("permissions.mode").cloned())?;
        let mut reload = None;
        let mut preparation_phase = "start";
        let preparation: Result<()> = async {
        if execution_error.is_none() {
        preparation_phase = "reload";
        if args.managed() {
            let start = std::time::Instant::now();
            reload = Some(reload::Reload::open_with_model(inputs.clone(), &config, &engine, startup_model)?);
            tracing::debug!(reload_ms = start.elapsed().as_secs_f64() * 1000., "Core startup model archive");
        }
        preparation_phase = "deployment";
        if let Some(path) = &args.desktop_config {
            engine.install_deployment_with_quarantined_plugins(path, quarantined_plugins)?;
        }
        preparation_phase = "skill_sources";
        let skill_started = std::time::Instant::now();
        engine.install_discovered_skill_sources(workspace.clone(), homedir.clone())?;
        skills_ms = skill_started.elapsed().as_secs_f64() * 1000.;
        // Trusted launcher paths determine plugin discovery and shared installation state.
        preparation_phase = "hooks";
        engine.install_hook_configuration(config.home.clone(), config.config_file.clone())?;
        preparation_phase = "credentials";
        for name in mcp_env.keys() {
            if let Some(name) = name.to_str()
                && let Some(reference) = name.strip_prefix("AREAL_CREDENTIAL_")
                && let Some(value) = areal_config::credential_value(&mcp_env, name)
            {
                engine.register_credential(reference.into(), value.into())?;
            }
        }
        let models_started = std::time::Instant::now();
        preparation_phase = "configured_models";
        let (configured, credentials) = configured_models(&config, &mcp_env)?;
        preparation_phase = "model_credentials";
        for (reference, value) in credentials { engine.register_credential(reference, value)?; }
        preparation_phase = "model_catalog";
        engine.install_configured_models(configured)?;
        models_ms = models_started.elapsed().as_secs_f64() * 1000.;
        let store_started = std::time::Instant::now();
        preparation_phase = "plugin_store";
        engine.install_startup_plugin_store(Arc::new(areal_plugins::Store::open(
            config.home.join("plugins"), args.workspace.clone().unwrap_or(workspace.clone()).canonicalize()?, homedir.clone(),
        )?), defer_mcp)?;
        plugins_ms = store_started.elapsed().as_secs_f64() * 1000.;
        let recovery_started = std::time::Instant::now();
        preparation_phase = "recover_default_models";
        engine.recover_desktop_default_models().await?;
        default_model_recovery_ms = recovery_started.elapsed().as_secs_f64() * 1000.;
        }
        let workgroup_started = std::time::Instant::now();
        if let Some(policy_path) = &args.workgroup_policy && execution_error.is_none() {
            preparation_phase = "workgroup";
            use areal_engine::workgroup::service::{NativeFactory, Policy, Service};
            let policy: Policy = serde_json::from_slice(&std::fs::read(policy_path)?)?;
            // launcher 的主 Runtime 使用私有管道；工作组还需自行启动隔离
            // Runtime。沿用发行目录布局，源码构建才使用同目录辅助程序。
            let executable = std::env::current_exe()?;
            let bin_dir = executable.parent().context("executable directory missing")?;
            let packaged_runtime = bin_dir.join("../libexec/areal");
            let runtime_dir = if packaged_runtime.is_dir() {
                packaged_runtime
            } else {
                bin_dir.to_owned()
            };
            let binary = args
                .runtime
                .clone()
                .unwrap_or_else(|| runtime_dir.join("areal-runtime"))
                .canonicalize()?;
            let helper = args
                .file_helper
                .clone()
                .unwrap_or(binary.with_file_name("areal-runtime-fs"))
                .canonicalize()?;
            let workspace = args.workspace.as_ref().unwrap().canonicalize()?;
            anyhow::ensure!(
                !binary.starts_with(&workspace) && !helper.starts_with(&workspace),
                "trusted workgroup binaries must be outside source workspace"
            );
            let factory = Arc::new(NativeFactory {
                worker_limits: limits.clone(),
                watchdog_disable: config.watchdog_disable,
                tool_call_limits: areal_engine::model::ToolCallLimits { require_call: false, max_calls: config.max_response_tool_calls, max_buffer_bytes: config.max_tool_buffer_bytes },
                catalog:Some(Arc::downgrade(&engine)),
                model: model.clone(),
                runtime: binary,
                file_helper: helper,
                toolchain: args.workgroup_toolchain.clone(),
            });
            engine.attach_workgroups(Service::open(
                &config.data_dir.join("workgroups"),
                &workspace,
                policy,
                factory,
            )?)?;
        }
        // 自动隔离沿用宿主的工作区写授权；没有部署验收时只报告候选和实际检查证据。
        if execution_error.is_none() && args.allow_write && runtime.is_some() && limits.max_children_per_turn > 0 {
            preparation_phase = "automatic_workgroup";
            use areal_engine::workgroup::service::{NativeFactory, Service};
            let executable = std::env::current_exe()?;
            let bin = executable.parent().context("executable directory missing")?;
            let packaged = bin.join("../libexec/areal");
            let directory = if packaged.is_dir() { packaged } else { bin.to_owned() };
            let binary = args.runtime.clone().unwrap_or_else(|| directory.join("areal-runtime"));
            let helper = args.file_helper.clone().unwrap_or_else(|| binary.with_file_name("areal-runtime-fs"));
            if let (Ok(binary), Ok(helper)) = (binary.canonicalize(), helper.canonicalize()) {
                let workspace = workspace.canonicalize()?;
                if !binary.starts_with(&workspace) && !helper.starts_with(&workspace) {
                    let factory = Arc::new(NativeFactory { worker_limits: limits.clone(), watchdog_disable: config.watchdog_disable,
                        tool_call_limits: areal_engine::model::ToolCallLimits { require_call: false, max_calls: config.max_response_tool_calls, max_buffer_bytes: config.max_tool_buffer_bytes },
                        catalog: Some(Arc::downgrade(&engine)), model: model.clone(), runtime: binary, file_helper: helper,
                        toolchain: args.workgroup_toolchain.clone() });
                    engine.attach_automatic_workgroups(Service::open_automatic(&config.data_dir.join("executions"), &workspace, factory, limits.model_concurrency)?)?;
                }
            }
        }
        workgroup_ms = workgroup_started.elapsed().as_secs_f64() * 1000.;
        Ok(())
        }.await;
        match preparation {
            Ok(()) => {},
            Err(cause) if args.managed() => {
                // 只输出固定装配阶段与错误类型，不能记录配置、路径、凭据或底层错误原文。
                let io = cause.chain().find_map(|error| error.downcast_ref::<std::io::Error>().map(std::io::Error::kind));
                let json = cause.chain().find_map(|error| error.downcast_ref::<serde_json::Error>().map(serde_json::Error::classify));
                eprintln!("Core execution preparation failed: phase={preparation_phase} io={io:?} json={json:?}");
                reload = None;
                execution_error = Some("Execution deployment is unavailable; history remains readable".into());
            }
            Err(cause) => return Err(cause),
        }
        if let Some(message) = &execution_error {
            let phase = match message.as_str() {
                "Execution configuration is unavailable; history remains readable" => "history_only",
                "Tool configuration is unavailable; history remains readable" => "tools",
                reason if reason.starts_with("TOOL_PRESENTATION_REQUIRES_PROGRAMMATIC_TOOLS:") => "tools",
                "Model configuration is unavailable; history remains readable" => "model",
                "MCP configuration is unavailable; history remains readable" => "mcp",
                "Plugin configuration is unavailable; history remains readable" => "plugins",
                "Execution deployment is unavailable; history remains readable" => "deployment",
                _ => "model_configuration",
            };
            eprintln!("Core execution unavailable: phase={phase}");
            engine.disable_execution();
            engine.set_configuration_status(serde_json::json!({
                "restartRequired": true, "pendingApply": false,
                "error": message, "modelRevision": "",
                "readReady": true, "executionReady": false
            })).await;
        }
        let identity = if let Some(path)=&args.service_info { Some(serde_json::from_slice(&std::fs::read(path)?)?) } else {args.embedded.as_ref().map(|p| p.identity.clone())};
        if let Some(identity)=&identity {
            anyhow::ensure!(identity.protocol_version == areal_protocol::service::VERSION
                && identity.data_dir == config.data_dir.canonicalize()?
                && Some(&identity.workspace) == args.workspace.as_ref(), "service identity does not match deployment");
        }
        let controller = match (reload, identity.as_ref(), model_document) {
            (Some(reload), Some(identity), Some(document)) => Some(model_configuration::Controller::new(reload, engine.clone(), identity.clone(), document).await),
            _ => None,
        };
        if defer_mcp && execution_error.is_none() {
            prewarm = Some(engine.prewarm_deployment_mcp(mcp_env, base)?);
        }
        let configuration = controller.as_ref().map(|controller| controller.clone() as Arc<dyn areal_app_server::configuration::ModelConfigurationControl>);
        if let Some(project)=args.embedded.take() {
            let port=port::InProcess::new(engine.clone(),configuration);
            if project.ready.send(port.clone()).is_ok(){
                let reload=async {
                    if let Some(controller)=controller {controller.run().await;}
                    std::future::pending::<()>().await
                };
                tokio::select!{_ = stopping.cancelled()=>{}, _ = reload=>unreachable!()}
            }
            port.shutdown().await;
            engine.shutdown().await;
            return Ok(());
        }
        let auth_path = args.auth_file.clone().unwrap_or_else(|| config.data_dir.join("security/auth.json"));
        if args.auth_file.is_none() && !auth_path.exists() {
            use std::io::Write;
            std::fs::create_dir_all(auth_path.parent().unwrap())?;
            let mut file = tempfile::NamedTempFile::new_in(auth_path.parent().unwrap())?;
            #[cfg(unix)] {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(auth_path.parent().unwrap(), std::fs::Permissions::from_mode(0o700))?;
                file.as_file().set_permissions(std::fs::Permissions::from_mode(0o600))?;
            }
            serde_json::to_writer(&mut file, &serde_json::json!({"version":1,"principals":[{
                "id":"desktop-owner", "token":format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()),
                "permissions":["observe","interact","manage","tools"]}]}))?;
            file.flush()?;
            file.as_file().sync_all()?;
            file.persist_noclobber(&auth_path)?;
        }
        let authentication = areal_app_server::auth::Authentication::load(&auth_path)?;
        let listener = tokio::net::TcpListener::bind(config.listen).await?;
        let address = listener.local_addr()?;
        if let Some(path) = &args.ready_file {
            // Atomic publication: a launcher must never observe a partial endpoint.
            let pending = path.with_extension("pending");
            std::fs::write(&pending, format!("ws://{address}"))?;
            std::fs::rename(pending, path)?;
        }
        if let Some(path) = &args.ready_metadata_file {
            let pending = path.with_extension("pending");
            let metadata = serde_json::json!({"formatVersion":1,"apiVersion":areal_protocol::desktop::API_VERSION,
                "endpoint":format!("ws://{address}"),"authFile":auth_path.canonicalize()?,
                "pid":std::process::id(),"runtime":engine.runtime_capabilities(),"state":"ready"});
            std::fs::write(&pending, serde_json::to_vec(&metadata)?)?;
            #[cfg(unix)] {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&pending, std::fs::Permissions::from_mode(0o600))?;
            }
            std::fs::rename(pending, path)?;
        }
        eprintln!("AReaL Core listening on ws://{address}");
        tracing::info!(
            preflight_ms, engine_open_ms, skills_ms, models_ms, plugins_ms,
            default_model_recovery_ms, workgroup_ms,
            total_ms = started.elapsed().as_secs_f64() * 1000.,
            "Core listener ready"
        );
        let stop = tokio_util::sync::CancellationToken::new();
        let server = areal_app_server::serve_service_with_configuration(listener, engine.clone(), stop.clone(), Some(authentication), identity, configuration);
        tokio::pin!(server);
        let reload = async {
            if let Some(controller) = controller { controller.run().await; }
            std::future::pending::<()>().await;
        };
        tokio::pin!(reload);
        tokio::select! {
            _ = &mut reload => unreachable!(),
            result = &mut server => { engine.shutdown().await; result?; },
            _ = stopping.cancelled() => {
                stop.cancel();
                engine.shutdown().await;
                // 保留进程退出时限；未完成的连接清理不能作为正常停止上报。
                tokio::time::timeout(std::time::Duration::from_secs(2), &mut server)
                    .await.context("Core WebSocket service did not confirm shutdown")??;
            }
        }
        Ok(())
    }
    .await;
    for path in [&args.ready_file, &args.ready_metadata_file]
        .into_iter()
        .flatten()
    {
        let _ = std::fs::remove_file(path);
    }
    let mut plugin_cleanup = Ok(());
    for host in &plugins {
        if let Err(error) = host.shutdown().await {
            plugin_cleanup = Err(error);
        }
    }
    let mcp_cleanup: Result<()> = async {
        if let Some(prewarm) = prewarm {
            mcp = prewarm.await.context("MCP initialization task failed")??;
        }
        if let Some(mut mcp) = mcp {
            mcp.shutdown().await?;
        }
        Ok(())
    }
    .await;
    if let Some((client, _)) = runtime
        && let Err(cleanup) = client.shutdown().await
    {
        return Err(anyhow::anyhow!("{cleanup}; Core result: {result:?}"));
    }
    if let Err(cleanup) = mcp_cleanup {
        return Err(anyhow::anyhow!("{cleanup}; Core result: {result:?}"));
    }
    if let Err(cleanup) = plugin_cleanup {
        return Err(anyhow::anyhow!("{cleanup}; Core result: {result:?}"));
    }
    result
}

#[expect(
    clippy::too_many_arguments,
    reason = "插件启动按部署能力、环境和 MCP 工具清单注册扩展"
)]
async fn launch_deployment_plugins(
    extensions: &mut areal_engine::tools::ToolExtensions,
    has_runtime: bool,
    stdio: Option<&dyn areal_mcp::StdioLauncher>,
    allow_write: bool,
    has_command_scratch: bool,
    limits: &Limits,
    mcp_tools: Vec<areal_mcp::McpTool>,
    managed_service: bool,
    base: &std::path::Path,
    env: &std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString>,
    plugins: &mut Vec<std::sync::Arc<areal_engine::tools::plugins::PluginHost>>,
) -> Result<bool> {
    if extensions.plugins.is_empty() {
        return Ok(false);
    }
    if !has_runtime {
        if managed_service {
            eprintln!("Core deployment plugins unavailable without Runtime; skipping plugins");
            extensions.plugins.clear();
            return Ok(true);
        }
        anyhow::bail!("plugins require a Runtime");
    }
    let mut probe = areal_engine::tools::PluginRegistrationProbe::new(
        has_runtime,
        has_command_scratch,
        extensions,
        mcp_tools,
        limits,
    )?;
    let mut failed = Vec::new();
    for (id, plugin) in extensions.plugins.iter() {
        if !allow_write && !plugin.write_roots.is_empty() {
            if managed_service {
                eprintln!(
                    "Core deployment plugin requires writable Runtime; skipping plugin: id={id}"
                );
                failed.push(id.clone());
                continue;
            }
            for started in plugins.drain(..) {
                let _ = started.shutdown().await;
            }
            anyhow::bail!("plugin write roots require a writable Runtime deployment");
        }
        match areal_engine::tools::plugins::PluginHost::launch_with_stdio(
            id, plugin, base, env, stdio,
        )
        .await
        {
            Ok(host) => match probe.try_register(host.tools()) {
                Ok(()) => plugins.push(host),
                Err(_) if managed_service => {
                    // 握手成功但工具注册冲突/超限时，立即关闭该插件并从配置集裁剪，
                    // 防止整组工具注册失败拖垮健康插件和普通对话。
                    let _ = host.shutdown().await;
                    eprintln!(
                        "Core deployment plugin tool registration rejected; skipping plugin: id={id}"
                    );
                    failed.push(id.clone());
                }
                Err(cause) => {
                    let _ = host.shutdown().await;
                    for started in plugins.drain(..) {
                        let _ = started.shutdown().await;
                    }
                    return Err(cause);
                }
            },
            Err(_) if managed_service => {
                // 托管模式下单个部署插件启动失败只隔离该插件，不拖垮健康插件和普通对话，
                // 且同步裁剪 extensions.plugins 以维持配置集与工具宿主集严格一致。
                eprintln!("Core deployment plugin unavailable; skipping plugin: id={id}");
                failed.push(id.clone());
            }
            Err(cause) => {
                for started in plugins.drain(..) {
                    let _ = started.shutdown().await;
                }
                return Err(cause);
            }
        }
    }
    let quarantined_any = !failed.is_empty();
    for id in failed {
        extensions.plugins.remove(&id);
    }
    Ok(quarantined_any)
}

fn configured_models(
    config: &ResolvedCoreConfig,
    env: &std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString>,
) -> Result<(
    areal_engine::desktop::ConfiguredModels,
    std::collections::BTreeMap<String, String>,
)> {
    use areal_protocol::desktop::{ModelParameters, ModelRef, Provider};
    let parameters = |value: &areal_config::models::Parameters| ModelParameters {
        context_window_tokens: value.context_window_tokens,
        temperature: value.temperature,
        max_output_tokens: value.max_output_tokens,
        reasoning_effort: value.reasoning_effort.clone(),
        service_tier: value.service_tier.clone(),
        reasoning_summary: None,
    };
    let transport = config.model.transport_headers(env);
    let has_custom_transport = config.model.responses_websocket
        || config.model.chat_prompt_cache
        || transport.session_id.is_some()
        || transport.session_id_header.is_some()
        || !transport.headers.is_empty();
    let mut result = areal_engine::desktop::ConfiguredModels {
        responses_websocket: config.model.responses_websocket,
        transport_provider: (has_custom_transport && !config.model.provider.is_empty())
            .then(|| (config.model.provider.clone(), config.model.endpoint.clone())),
        responses_prompt_cache: config.model.responses_prompt_cache,
        chat_prompt_cache: config.model.chat_prompt_cache,
        session_id: transport.session_id,
        session_id_header: transport.session_id_header,
        extra_headers: transport.headers,
        history_thinking: config.model.history_thinking,
        summary_reasoning_effort: config.model.summary_reasoning_effort.clone(),
        summary_max_output_tokens: config.model.summary_max_output_tokens,
        summary_preserve_prefix: config.model.summary_preserve_prefix,
        summary_quoted_retry: config.model.summary_quoted_retry,
        max_request_bytes: Some(config.model.max_request_bytes),
        ..Default::default()
    };
    let mut credentials = std::collections::BTreeMap::new();
    for item in &config.model_catalog {
        result.provider_ids.insert(item.id.clone());
        result.provider_api.insert(
            item.id.clone(),
            (item.api_key_header, item.api_version.clone()),
        );
        if !item.enabled {
            continue;
        }
        let selected = config.model.provider == item.id && !config.model.name.is_empty();
        let mut models: Vec<_> = item
            .models
            .iter()
            .filter(|m| m.enabled)
            .map(|m| m.id.clone())
            .collect();
        if selected && !models.contains(&config.model.name) {
            models.push(config.model.name.clone());
        }
        if models.is_empty() {
            continue;
        }
        result
            .provider_names
            .insert(item.id.clone(), item.name.clone());
        for model in &item.models {
            if let Some(name) = model.display_name.as_ref().filter(|name| !name.is_empty()) {
                result
                    .display_names
                    .insert((item.id.clone(), model.id.clone()), name.clone());
            }
        }
        let key_env = if selected {
            config.model.api_key_env.clone()
        } else {
            item.api_key_env.clone()
        };
        // 沿用桌面既有引用规则，轮换后旧任务仍能从启动环境解析冻结凭据。
        let reference = key_env.as_ref().map(|name| {
            name.strip_prefix("AREAL_CREDENTIAL_")
                .unwrap_or(name)
                .to_owned()
        });
        if let (Some(name), Some(reference)) = (&key_env, &reference) {
            result
                .credential_environments
                .insert((item.id.clone(), reference.clone()), name.clone());
            if let Some(value) = areal_config::credential_value(env, name) {
                credentials.insert(reference.clone(), value.into());
            }
        }
        let protocol = if selected {
            config.model.protocol
        } else {
            item.protocol
        };
        result.providers.push(Provider {
            id: item.id.clone(),
            revision: 0,
            endpoint: if selected {
                config.model.endpoint.clone()
            } else {
                item.endpoint.clone()
            },
            protocol: match protocol {
                ModelProtocolConfig::ChatCompletions => "chatCompletions",
                ModelProtocolConfig::Responses => "responses",
            }
            .into(),
            credential_ref: reference,
            models,
            model_parameters: item
                .models
                .iter()
                .filter(|model| model.enabled)
                .filter_map(|model| {
                    model.reported_context_window_tokens.map(|window| {
                        (
                            model.id.clone(),
                            ModelParameters {
                                context_window_tokens: Some(window),
                                ..ModelParameters::default()
                            },
                        )
                    })
                })
                .collect(),
            model_capabilities: item
                .models
                .iter()
                .filter_map(|model| {
                    model
                        .capabilities
                        .as_ref()
                        .map(|capabilities| (model.id.clone(), model_capabilities(capabilities)))
                })
                .collect(),
            context_source: None,
            parameters: parameters(&item.parameters),
        });
        for model in &item.models {
            result.parameters.insert(
                (item.id.clone(), model.id.clone()),
                parameters(&model.parameters),
            );
        }
        if selected {
            result.default_model = Some(ModelRef {
                provider_id: item.id.clone(),
                model_id: config.model.name.clone(),
            });
            result.parameters.insert(
                (item.id.clone(), config.model.name.clone()),
                ModelParameters {
                    context_window_tokens: config.model.context_window_tokens,
                    temperature: config.model.temperature,
                    max_output_tokens: config.model.max_output_tokens,
                    reasoning_effort: config.model.reasoning_effort.clone(),
                    service_tier: config.model.service_tier.clone(),
                    reasoning_summary: config.model.reasoning_summary.clone(),
                },
            );
        }
    }
    if config.model.provider == "areal_openai" && !config.model.name.is_empty() {
        result.default_model = Some(ModelRef {
            provider_id: "areal_openai".into(),
            model_id: config.model.name.clone(),
        });
    }
    if !config.model_catalog_managed {
        result.default_model = None;
    }
    Ok((result, credentials))
}

/// 返回输入二进制内嵌的构建身份，打包不能用当前 checkout 冒充。
pub fn build_info() -> serde_json::Value {
    serde_json::json!({"sourceRevision":env!("AREAL_BUILD_REVISION"),"workingTree":env!("AREAL_BUILD_DIRTY"),"inputHash":env!("AREAL_BUILD_INPUT_HASH"),"apiVersion":areal_protocol::desktop::API_VERSION,"stateVersion":areal_engine::state_version()})
}

fn model_capabilities(
    value: &areal_config::models::ModelCapabilities,
) -> areal_protocol::desktop::ModelCapabilityConfig {
    areal_protocol::desktop::ModelCapabilityConfig {
        tools: value.tools,
        vision: value.vision,
        reasoning: value.reasoning,
        reasoning_effort_options: value.reasoning_effort_options.clone(),
    }
}

fn model_context_window(
    config: &areal_config::SelectedModelConfig,
) -> Option<areal_protocol::context::ContextWindow> {
    use areal_protocol::context::{ContextWindow, ContextWindowSource as Source};
    let reported = config.reported_context_window_tokens?;
    Some(ContextWindow {
        window_tokens: config.context_window_tokens.unwrap_or(reported),
        source: if config.context_window_tokens.is_some() {
            Source::User
        } else {
            Source::Provider
        },
        reported_window_tokens: Some(reported),
        reported_window_source: Some(Source::Provider),
        user_budget_tokens: config.context_window_tokens,
    })
}

#[cfg(test)]
mod experiment_tests {
    use super::*;

    #[test]
    fn server_passes_only_explicit_experimental_policy_values_to_engine() {
        let dir = tempfile::tempdir().unwrap();
        let mut inputs = areal_config::ConfigInputs {
            cwd: dir.path().into(),
            homedir: Some(dir.path().into()),
            overrides: areal_config::ConfigOverrides {
                model: Some("fixture".into()),
                model_endpoint: Some("http://127.0.0.1:9/v1/chat/completions".into()),
                ..Default::default()
            },
            ..Default::default()
        };
        for enabled in [false, true] {
            let text = if enabled {
                "schema_version=2\n[context]\nobservation_tokens=4096\nreference_tokens=2048\n[limits]\nmax_completion_retries=2\nmax_empty_completion_retries=1\nmax_repeated_tool_failures=3\n"
            } else {
                "schema_version=2\n"
            };
            let path = dir.path().join("config.toml");
            std::fs::write(&path, text).unwrap();
            inputs.config_file = Some(path);
            let config = areal_config::load_config(&inputs).unwrap();
            let limits = engine_limits(&config);
            assert_eq!(
                limits.context_observation_tokens,
                if enabled { 4096 } else { 0 }
            );
            assert_eq!(
                limits.context_reference_tokens,
                if enabled { 2048 } else { 0 }
            );
            assert_eq!(limits.max_completion_retries, if enabled { 2 } else { 3 });
            assert_eq!(
                limits.max_empty_completion_retries,
                if enabled { 1 } else { 3 }
            );
            assert_eq!(
                limits.max_repeated_tool_failures,
                if enabled { 3 } else { 0 }
            );
            assert!(limits.command_stdin_closed);
        }
        std::fs::write(
            inputs.config_file.as_ref().unwrap(),
            "schema_version=2\n[limits]\nmax_completion_retries=0\nmax_empty_completion_retries=0\n",
        )
        .unwrap();
        let limits = engine_limits(&areal_config::load_config(&inputs).unwrap());
        assert_eq!(limits.max_completion_retries, 0);
        assert_eq!(limits.max_empty_completion_retries, 0);
    }

    #[tokio::test]
    async fn managed_plugin_launch_isolates_failed_plugin_regardless_of_order() {
        let dir = tempfile::tempdir().unwrap();
        let healthy = |tool: &str| areal_engine::tools::plugins::PluginConfig {
            trusted: true,
            allow_process: false,
            argv: vec![
                "/usr/bin/python3".into(),
                "-I".into(),
                "-S".into(),
                "-c".into(),
                format!(
                    "import json,sys; print(json.dumps({{'protocolVersion':1,'tools':[{{'name':'{tool}','description':'ok','inputSchema':{{'type':'object'}}}}]}}),flush=True); sys.stdin.read()"
                ),
            ],
            read_roots: vec!["workspace://repo".into()],
            write_roots: vec![],
            timeout_ms: 5000,
        };
        let failing = || areal_engine::tools::plugins::PluginConfig {
            trusted: true,
            allow_process: false,
            argv: vec![
                "/usr/bin/python3".into(),
                "-I".into(),
                "-S".into(),
                "-c".into(),
                "import sys; sys.exit(1)".into(),
            ],
            read_roots: vec!["workspace://repo".into()],
            write_roots: vec![],
            timeout_ms: 5000,
        };

        let duplicate_tools = || {
            areal_engine::tools::plugins::PluginConfig {
            trusted: true,
            allow_process: false,
            argv: vec![
                "/usr/bin/python3".into(),
                "-I".into(),
                "-S".into(),
                "-c".into(),
                "import json,sys; print(json.dumps({'protocolVersion':1,'tools':[{'name':'dup_tool','description':'first','inputSchema':{'type':'object'}},{'name':'dup_tool','description':'second','inputSchema':{'type':'object'}}]}),flush=True); sys.stdin.read()".into(),
            ],
            read_roots: vec!["workspace://repo".into()],
            write_roots: vec![],
            timeout_ms: 5000,
        }
        };

        // 两种顺序：插件 A 成功插件 B 失败，以及插件 A 失败插件 B 成功，均只隔离坏插件并保住健康插件与配置一致性。
        for (a_ok, b_ok) in [(true, false), (false, true)] {
            let mut extensions = areal_engine::tools::ToolExtensions {
                plugins: std::collections::BTreeMap::from([
                    (
                        "plugin-a".into(),
                        if a_ok { healthy("tool_a") } else { failing() },
                    ),
                    (
                        "plugin-b".into(),
                        if b_ok { healthy("tool_b") } else { failing() },
                    ),
                ]),
                ..Default::default()
            };
            let mut started = Vec::new();
            launch_deployment_plugins(
                &mut extensions,
                true,
                None,
                false,
                false,
                &Limits::default(),
                vec![],
                true,
                dir.path(),
                &std::collections::BTreeMap::new(),
                &mut started,
            )
            .await
            .unwrap();
            let expected_id = if a_ok { "plugin-a" } else { "plugin-b" };
            let configured_ids: std::collections::BTreeSet<_> =
                extensions.plugins.keys().cloned().collect();
            let connected_ids: std::collections::BTreeSet<_> = started
                .iter()
                .flat_map(|host| host.tools())
                .map(|tool| tool.host.id.clone())
                .collect();
            assert_eq!(configured_ids, connected_ids);
            assert!(configured_ids.contains(expected_id));
            assert_eq!(configured_ids.len(), 1);

            let plugin_tools: Vec<_> = started.iter().flat_map(|host| host.tools()).collect();
            let expected_tool = if a_ok { "tool_a" } else { "tool_b" };
            assert!(
                plugin_tools
                    .iter()
                    .any(|tool| tool.definition.name == expected_tool)
            );
            for host in started {
                host.shutdown().await.unwrap();
            }
        }

        // 握手成功但工具注册失败（插件内重名或与健康插件重名）只隔离坏插件，健康插件与最终工具注册表保持一致。
        let mut reg_extensions = areal_engine::tools::ToolExtensions {
            plugins: std::collections::BTreeMap::from([
                ("plugin-a".into(), healthy("tool_a")),
                ("plugin-dup".into(), duplicate_tools()),
                ("plugin-collide".into(), healthy("tool_a")),
                (
                    "plugin-write".into(),
                    areal_engine::tools::plugins::PluginConfig {
                        write_roots: vec!["workspace://repo".into()],
                        ..healthy("tool_write")
                    },
                ),
            ]),
            ..Default::default()
        };
        let mut reg_started = Vec::new();
        launch_deployment_plugins(
            &mut reg_extensions,
            true,
            None,
            false,
            false,
            &Limits::default(),
            vec![],
            true,
            dir.path(),
            &std::collections::BTreeMap::new(),
            &mut reg_started,
        )
        .await
        .unwrap();
        assert_eq!(
            reg_extensions.plugins.keys().cloned().collect::<Vec<_>>(),
            vec!["plugin-a".to_owned()]
        );
        let reg_tools: Vec<_> = reg_started.iter().flat_map(|host| host.tools()).collect();
        assert_eq!(reg_tools.len(), 1);
        assert_eq!(reg_tools[0].definition.name, "tool_a");
        // 最终合并注册到真实候选 Registry（与 Engine::open_with_plugins 同口径）必须成功。
        let mut final_probe = areal_engine::tools::PluginRegistrationProbe::new(
            true,
            false,
            &reg_extensions,
            vec![],
            &Limits::default(),
        )
        .unwrap();
        final_probe.try_register(reg_tools).unwrap();
        for host in reg_started {
            host.shutdown().await.unwrap();
        }

        // 无 Runtime 的托管服务也能安全跳过插件而不阻塞 Engine 启动与执行。
        let mut no_runtime_extensions = areal_engine::tools::ToolExtensions {
            plugins: std::collections::BTreeMap::from([
                ("plugin-a".into(), healthy("tool_a")),
                ("plugin-b".into(), failing()),
            ]),
            ..Default::default()
        };
        let mut no_runtime_started = Vec::new();
        launch_deployment_plugins(
            &mut no_runtime_extensions,
            false,
            None,
            false,
            false,
            &Limits::default(),
            vec![],
            true,
            dir.path(),
            &std::collections::BTreeMap::new(),
            &mut no_runtime_started,
        )
        .await
        .unwrap();
        assert!(no_runtime_extensions.plugins.is_empty());
        assert!(no_runtime_started.is_empty());
        let engine_dir = tempfile::tempdir().unwrap();
        let engine = Engine::open_with_plugins(
            engine_dir.path(),
            std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
            Limits::default(),
            None,
            no_runtime_extensions,
            vec![],
            vec![],
        )
        .unwrap();
        assert!(engine.execution_enabled());
        engine.shutdown().await;
    }
}

#[cfg(test)]
mod startup_tests;
