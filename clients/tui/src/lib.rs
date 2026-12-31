mod input_file;
use anyhow::{Context, Result};
use areal_protocol::Input;
use clap::Parser;
use crossterm::{
    event::{
        DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture,
        Event, EventStream, KeyEventKind,
    },
    execute,
};
use futures_util::StreamExt;
use std::{
    io::IsTerminal,
    time::{Duration, Instant},
};

use app::{App, View};
use client::Client;
use theme::{Preferences, UiArgs};

mod app;
mod client;
mod commands;
mod headless;
mod history;
mod local;
mod theme;
mod transport;
mod ui;

type ReconnectTask = tokio::task::JoinHandle<Result<(Client, Option<local::InstanceIdentity>)>>;

#[derive(Parser)]
#[command(version, about = "AReaL-Harness terminal workspace")]
pub struct Args {
    /// 启动交互界面后提交的首条消息。
    #[arg(value_name = "PROMPT", conflicts_with_all = ["prompt", "goal", "input_file"])]
    initial_prompt: Option<String>,
    /// Connect to an existing Core instead of starting a local Harness.
    #[arg(long, visible_alias = "remote", conflicts_with = "LocalArgs")]
    endpoint: Option<String>,
    /// 通过共享 Host 运行临时会话，断开时丢弃。
    #[arg(long, conflicts_with_all = ["resume", "endpoint"])]
    ephemeral: bool,
    /// 本地连接使用共享 Host；owned 保留为 shared 的兼容参数。
    #[arg(long, value_parser = ["shared", "owned"], conflicts_with = "endpoint")]
    local_mode: Option<String>,
    /// 可信启动器提供的认证文件，不把 token 放入 URL。
    #[arg(long, requires = "endpoint")]
    auth_file: Option<std::path::PathBuf>,
    /// 仅由显式 launcher 为其本地子 TUI 传递；普通远端连接不检查本地轨迹。
    #[arg(long, hide = true, requires = "endpoint")]
    local_trajectory_monitor: bool,
    #[arg(long, hide = true, requires = "local_trajectory_monitor")]
    local_trajectory_config: Option<std::path::PathBuf>,
    #[arg(skip)]
    host_project: Option<local::HostProject>,
    #[command(flatten)]
    local: local::LocalArgs,
    /// 选择已部署的 Agent Profile，格式为 id@revision。
    #[arg(long)]
    agent: Option<String>,
    #[command(flatten)]
    ui: UiArgs,
    #[arg(long)]
    resume: Option<String>,
    /// 使用同一协议客户端运行一次任务，不启动全屏界面。
    #[arg(long)]
    prompt: Option<String>,
    /// 持续推进目标直到完成或需要用户操作。
    #[arg(long, conflicts_with_all = ["prompt", "input_file"])]
    goal: Option<String>,
    #[arg(long, requires = "goal")]
    goal_token_budget: Option<u64>,
    /// Read a turn input array (text, images, or other supported media) from JSON.
    #[arg(long, conflicts_with = "prompt")]
    input_file: Option<std::path::PathBuf>,
    /// 非交互输入拒绝的结构化诊断；不写提示词或媒体内容。
    #[arg(long, requires = "input_file")]
    input_error_file: Option<std::path::PathBuf>,
    /// 脚本入口显式关闭自动命名；会话历史与恢复仍保留。
    #[arg(long)]
    no_session_name: bool,
}

impl Args {
    pub fn is_headless(&self) -> bool {
        self.prompt.is_some() || self.goal.is_some() || self.input_file.is_some()
    }

    fn selects_default_profile(&self) -> bool {
        self.endpoint.is_some()
            || self
                .local_mode
                .as_deref()
                .map_or(self.is_headless(), |mode| mode == "owned")
    }

    pub fn trajectory_monitor_config(&self) -> Option<Option<std::path::PathBuf>> {
        if self.endpoint.is_some() {
            return self
                .local_trajectory_monitor
                .then(|| self.local_trajectory_config.clone());
        }
        Some(self.local.config.clone())
    }
}

pub fn safe_text(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}

struct TerminalGuard;
impl Drop for TerminalGuard {
    fn drop(&mut self) {
        let _ = execute!(
            std::io::stdout(),
            DisableBracketedPaste,
            DisableMouseCapture
        );
        ratatui::restore();
    }
}

pub async fn run(args: Args) -> Result<()> {
    run_with_trajectory_notice(args, None).await
}

pub async fn run_with_trajectory_notice(
    args: Args,
    trajectory_notice: Option<tokio::sync::oneshot::Receiver<String>>,
) -> Result<()> {
    run_with_notices(args, trajectory_notice, None).await
}

/// `release_notice` 来自后台的版本检查；只显示提示，升级仍由用户运行 `areal-harness upgrade`。
pub async fn run_with_notices(
    mut args: Args,
    mut trajectory_notice: Option<tokio::sync::oneshot::Receiver<String>>,
    mut release_notice: Option<tokio::sync::oneshot::Receiver<String>>,
) -> Result<()> {
    anyhow::ensure!(
        !args.no_session_name || args.prompt.is_some() || args.input_file.is_some(),
        "--no-session-name requires --prompt or --input-file; use areal-harness exec for other scripts"
    );
    let agent_profile = args
        .agent
        .as_deref()
        .map(areal_local_service::parse_agent_profile)
        .transpose()?;
    anyhow::ensure!(
        args.resume.is_none() || agent_profile.is_none(),
        "--agent cannot be used when resuming a thread"
    );
    anyhow::ensure!(
        args.prompt.is_some()
            || args.goal.is_some()
            || args.input_file.is_some()
            || std::io::stdin().is_terminal(),
        "interactive TUI requires a terminal; use areal-harness exec, --prompt or --input-file for scripts"
    );
    let prefs = if args.prompt.is_none() && args.goal.is_none() && args.input_file.is_none() {
        Some(Preferences::load(&args.ui)?)
    } else {
        None
    };
    let selects_default_profile = args.selects_default_profile();
    let opt_out = if args.is_headless() {
        headless::OPT_OUT_NOTIFICATIONS
    } else {
        &[]
    };
    let mut client = if let Some(endpoint) = &args.endpoint {
        Client::connect_with_opt_out(endpoint, args.auth_file.as_deref(), opt_out).await
    } else {
        let input = areal_host::ResolveProject::from_local_args(&args.local)?;
        let host = areal_host::Client::connect_or_start().await?;
        if args.ephemeral {
            Client::connect_ephemeral(&host, input, opt_out).await
        } else {
            let opened = if !args.local.task_credential_command.is_empty() {
                host.restart(input, areal_host::StopStrategy::IfIdle)
                    .await?
            } else {
                host.open(input).await?
            };
            let service = opened.service()?;
            eprintln!(
                "Shared Harness: {} · instance {}",
                service.identity.workspace.display(),
                service.identity.service_id
            );
            let project = local::HostProject {
                identity: service.identity.clone(),
                client: host,
                project_id: opened.project.registration.project_id,
            };
            let client = Client::connect_project(&project, opt_out).await;
            args.host_project = Some(project);
            client
        }
    }
        .context(
            "Cannot connect to Core. Start the server first, or omit --endpoint to start a local Harness.",
        )?;
    let result = run_connected(
        &mut client,
        args,
        prefs,
        agent_profile,
        selects_default_profile,
        &mut trajectory_notice,
        &mut release_notice,
    )
    .await;
    client.close().await;
    result
}

async fn run_connected(
    client: &mut Client,
    args: Args,
    prefs: Option<Preferences>,
    mut agent_profile: Option<areal_protocol::desktop::VersionRef>,
    selects_default_profile: bool,
    trajectory_notice: &mut Option<tokio::sync::oneshot::Receiver<String>>,
    release_notice: &mut Option<tokio::sync::oneshot::Receiver<String>>,
) -> Result<()> {
    if agent_profile.is_none() && args.resume.is_none() && selects_default_profile {
        agent_profile = client.default_profile().await?;
    }
    let ephemeral = args.ephemeral;
    let reconnect_endpoint = args.endpoint.clone();
    let reconnect_auth = args.auth_file.clone();
    let reconnect_project = args.host_project.clone();
    let mut headless_reconnect = move || -> headless::ReconnectFuture<'static> {
        let endpoint = reconnect_endpoint.clone();
        let auth_file = reconnect_auth.clone();
        let host_project = reconnect_project.clone();
        Box::pin(async move {
            anyhow::ensure!(
                !ephemeral,
                "Ephemeral stream disconnected; original result is UNKNOWN"
            );
            if let Some(project) = host_project {
                Client::connect_project(
                    &project.observe_service().await?,
                    headless::OPT_OUT_NOTIFICATIONS,
                )
                .await
            } else {
                Client::connect_with_opt_out(
                    endpoint.as_deref().context("missing endpoint")?,
                    auth_file.as_deref(),
                    headless::OPT_OUT_NOTIFICATIONS,
                )
                .await
            }
        })
    };
    if let Some(goal) = args.goal {
        return headless::goal_with_profile_and_reconnect(
            client,
            args.resume,
            goal,
            args.goal_token_budget,
            agent_profile,
            Some(&mut headless_reconnect),
        )
        .await;
    }
    if let Some(prompt) = args.prompt {
        return headless::run_with_profile_and_reconnect(
            client,
            args.resume,
            vec![Input::text(prompt)],
            agent_profile,
            args.no_session_name,
            Some(&mut headless_reconnect),
        )
        .await;
    }
    if let Some(path) = args.input_file {
        let bytes = input_file::read(&path, args.input_error_file.as_deref())?;
        let input: Vec<Input> = serde_json::from_slice(&bytes).context("parse turn input array")?;
        anyhow::ensure!(!input.is_empty(), "turn input must not be empty");
        return headless::run_with_profile_and_reconnect(
            client,
            args.resume,
            input,
            agent_profile,
            args.no_session_name,
            Some(&mut headless_reconnect),
        )
        .await;
    }
    let mut app = App::new(prefs.unwrap());
    app.agent_profile = agent_profile;
    app.monitor_configuration = args.host_project.is_some();
    if let Some(project) = args.host_project.as_ref() {
        app.set_connection_identity(Some(project.instance()), false);
    }
    app.bootstrap(args.resume.clone(), true)?;
    let mut terminal = ratatui::init();
    let _guard = TerminalGuard;
    execute!(std::io::stdout(), EnableBracketedPaste)?;
    if app.prefs.mouse {
        execute!(std::io::stdout(), EnableMouseCapture)?;
    } else {
        execute!(std::io::stdout(), DisableMouseCapture)?;
    }
    interactive(
        client,
        &mut app,
        &mut terminal,
        &args,
        trajectory_notice,
        release_notice,
    )
    .await
}

async fn interactive(
    client: &mut Client,
    app: &mut App,
    terminal: &mut ratatui::DefaultTerminal,
    args: &Args,
    trajectory_notice: &mut Option<tokio::sync::oneshot::Receiver<String>>,
    release_notice: &mut Option<tokio::sync::oneshot::Receiver<String>>,
) -> Result<()> {
    let mut initial_prompt = args.initial_prompt.clone();
    let mut events = EventStream::new();
    let mut redraw = tokio::time::interval(Duration::from_millis(50));
    redraw.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut refresh = tokio::time::interval(Duration::from_secs(3));
    refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut clock = tokio::time::interval(Duration::from_secs(1));
    let mut reconnect: Option<ReconnectTask> = None;
    let mut updating: Option<tokio::task::JoinHandle<Result<()>>> = None;
    let mut host_updates: Option<tokio::task::JoinHandle<Result<Option<String>>>> = None;
    let mut next_retry = Instant::now();
    let mut retry_seconds = 1;
    loop {
        // 只在首个会话快照就绪后提交一次；断线恢复不重放已经发送的消息。
        if app.connected
            && app.current().is_some()
            && let Some(prompt) = initial_prompt.take()
        {
            app.input = prompt;
            if app.submit()? {
                return Ok(());
            }
        }
        if app.connected
            && app.restart_ready
            && updating.is_none()
            && let Some(project) = args.host_project.clone()
        {
            app.restart_ready = false;
            updating = Some(tokio::spawn(async move {
                project.observe_service().await?;
                Ok(())
            }));
        }
        if app.reconnect_requested {
            app.reconnect_requested = false;
            app.disconnect("manual reconnect");
            next_retry = Instant::now();
        }
        if !app.connected && args.ephemeral {
            anyhow::bail!("Ephemeral stream disconnected; original result is UNKNOWN");
        }
        if !app.connected
            && updating.is_none()
            && reconnect.is_none()
            && Instant::now() >= next_retry
        {
            let endpoint = args.endpoint.clone();
            let auth_file = args.auth_file.clone();
            let host_project = args.host_project.clone();
            reconnect = Some(tokio::spawn(async move {
                if let Some(project) = host_project {
                    let project = project.observe_service().await?;
                    let client = Client::connect_project(&project, &[]).await?;
                    Ok((client, Some(project.instance())))
                } else {
                    Ok((
                        Client::connect(
                            endpoint.as_deref().context("missing endpoint")?,
                            auth_file.as_deref(),
                        )
                        .await?,
                        None,
                    ))
                }
            }));
        }
        if app.connected {
            app.flush(client);
        }
        tokio::select! {
            result = async { host_updates.as_mut().unwrap().await }, if host_updates.is_some() => {
                host_updates = None;
                if let Ok(Ok(notice)) = result { app.host_update_notice = notice; app.dirty = true; }
            }
            notice = async { trajectory_notice.as_mut().unwrap().await }, if trajectory_notice.is_some() => {
                *trajectory_notice = None;
                if let Ok(notice) = notice { app.set_trajectory_notice(notice); }
            }
            notice = async { release_notice.as_mut().unwrap().await }, if release_notice.is_some() => {
                *release_notice = None;
                if let Ok(notice) = notice { app.release_notice = Some(safe_text(&notice)); app.dirty = true; }
            }
            result = async { updating.as_mut().unwrap().await }, if updating.is_some() => {
                updating = None;
                match result {
                    Ok(Ok(())) => { app.configuration_notice = Some("Configuration update pending · explicitly reopen the project to apply".into()); app.dirty = true; }
                    Ok(Err(error)) => { app.configuration_notice = Some(format!("Configuration update pending · explicitly reopen the project to apply: {error:#}")); app.dirty = true; }
                    Err(error) => { app.status = error.to_string(); app.dirty = true; }
                }
            }
            value = client.recv(), if app.connected => {
                match value {
                    Ok(value) => if let Err(e) = app.receive(value) { app.disconnect(&format!("projection error: {e}")); },
                    Err(e) => app.disconnect(&format!("{e}; cached data may be stale")),
                }
            }
            result = async { reconnect.as_mut().unwrap().await }, if reconnect.is_some() => {
                reconnect = None;
                match result {
                    Ok(Ok((new_client, identity))) => {
                        std::mem::replace(client, new_client).close().await;
                        app.set_connection_identity(identity, true);
                        app.restart_notice = None;
                        app.status = "Reconnected · rebuilding snapshots".into();
                        app.bootstrap(app.selected.clone(), false)?;
                        retry_seconds = 1;
                    }
                    _ => { next_retry = Instant::now() + Duration::from_secs(retry_seconds); retry_seconds = (retry_seconds * 2).min(15); },
                }
                app.dirty = true;
            }
            _ = redraw.tick() => {
                if app.dirty { terminal.draw(|frame| ui::draw(frame, app))?; app.dirty = false; }
            }
            _ = refresh.tick() => {
                if let Err(e) = app.refresh() { app.status = e.to_string(); app.dirty = true; }
                if host_updates.is_none() && let Some(project) = args.host_project.clone() {
                    host_updates = Some(tokio::spawn(async move { project.update_notice().await }));
                }
            }
            _ = clock.tick() => { if app.active().is_some() || app.view == View::Agents { app.dirty = true; } }
            event = events.next() => {
                let Some(Ok(event)) = event else { break; };
                match event {
                    Event::Key(key) if key.kind == KeyEventKind::Press => match app.key(key) {
                        Ok(true) => break,
                        Ok(false) => {},
                        Err(e) => { app.status = e.to_string(); app.dirty = true; },
                    },
                    Event::Paste(text) => app.paste(&text),
                    Event::Mouse(event) => app.mouse(event),
                    Event::Resize(_, _) => { app.history_area = None; app.dirty = true; },
                    _ => {},
                }
            }
        }
    }
    if let Some(reconnect) = reconnect {
        reconnect.abort();
    }
    Ok(())
}

fn goal_request_id() -> String {
    format!(
        "goal-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    )
}
