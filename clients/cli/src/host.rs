mod paths;
use anyhow::Result;
use areal_host::lifecycle::{self, Command, Intent};
use areal_host::{Client, ResolveProject, StopStrategy};
use clap::{Subcommand, ValueEnum};

#[derive(clap::Args)]
pub struct LifecycleOptions {
    #[arg(long)]
    json: bool,
    #[arg(long, hide = true)]
    profile: Option<std::path::PathBuf>,
    #[arg(long)]
    timeout_ms: Option<u64>,
}

impl LifecycleOptions {
    async fn execute(
        self,
        command: Command,
        request_id: Option<uuid::Uuid>,
        expected: Option<(uuid::Uuid, uuid::Uuid)>,
        update: Option<(String, String)>,
    ) -> Result<serde_json::Value> {
        let timeout = self
            .timeout_ms
            .unwrap_or(if matches!(command, Command::Ensure { .. }) {
                140000
            } else {
                20000
            });
        anyhow::ensure!((1..=600000).contains(&timeout), "invalid timeout");
        Ok(lifecycle::execute(
            &areal_local_service::raw_home()?,
            lifecycle::Request {
                command,
                request_id,
                expected,
                profile: self.profile,
                update,
                timeout: std::time::Duration::from_millis(timeout),
            },
        )
        .await)
    }
}

#[derive(Clone, Copy, ValueEnum)]
pub enum Settlement {
    QuitInterface,
    StopHost,
    PrepareInstall,
}

#[derive(Clone, Copy, ValueEnum)]
pub enum SettlementStrategy {
    IfIdle,
    Cancel,
}

#[derive(Clone, Copy, ValueEnum)]
#[value(rename_all = "camelCase")]
pub enum UpdateStrategy {
    IfIdle,
    Cancel,
}
#[derive(Subcommand)]
pub enum UpdateCommand {
    Prepare {
        #[arg(long)]
        target_version: String,
        #[arg(long)]
        request_id: Option<String>,
        #[arg(long)]
        expected_generation: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Apply {
        #[arg(long)]
        target_version: String,
        #[arg(long)]
        strategy: UpdateStrategy,
        #[arg(long)]
        confirm_cancel: bool,
        #[arg(long)]
        request_id: Option<String>,
        #[arg(long)]
        expected_generation: Option<String>,
        #[arg(long)]
        json: bool,
    },
}
#[derive(Subcommand)]
pub enum WebCommand {
    Approve {
        request_id: String,
        #[arg(long = "scope", value_delimiter = ',', default_value = "observe", value_parser = ["observe", "submit", "approve", "manage"])]
        scopes: Vec<String>,
    },
    Devices,
    Revoke {
        device_id: String,
    },
}
#[derive(Subcommand)]
pub enum HostCommand {
    /// 离线列出工作台来源，或在停止后台后明确选择并迁移。
    CutoverWorkbench {
        #[arg(long, conflicts_with_all = ["source", "confirm"], required_unless_present = "source")]
        list: bool,
        #[arg(long, requires = "confirm")]
        source: Option<String>,
        #[arg(long, requires = "source")]
        confirm: bool,
        #[arg(long)]
        json: bool,
    },
    /// 只读检查旧空间。确认后停止空闲后台、冷备双根并封存原目录，不导入任务或凭据。
    ConvergeSpaces {
        #[arg(long)]
        confirm: bool,
    },
    /// 只读显示本地路径和来源，不启动 Host 或创建目录。
    Paths {
        #[arg(long)]
        json: bool,
    },
    /// 冻结原项目的只读历史并导出离线 HTML；不启动 Host、Core 或 Runtime。
    HistorySnapshot {
        #[arg(long)]
        service: std::path::PathBuf,
        #[arg(long)]
        thread: String,
        #[arg(long)]
        output: std::path::PathBuf,
    },
    #[cfg(target_os = "macos")]
    #[command(hide = true)]
    CredentialIo {
        #[arg(long)]
        channel_fd: i32,
        #[arg(long, allow_hyphen_values = true)]
        owner_fd: i32,
    },
    Web {
        #[command(subcommand)]
        action: WebCommand,
    },
    #[command(hide = true)]
    StageRuntime,
    #[cfg(target_os = "macos")]
    #[command(hide = true)]
    ExecutablePaths {
        #[arg(required=true, num_args=1..)]
        pids: Vec<i32>,
    },
    #[command(hide = true)]
    LaunchStatus,
    #[command(hide = true)]
    StageUpdate,
    #[command(hide = true)]
    VerifyRuntime,
    Run {
        #[arg(long)]
        managed: bool,
        #[arg(long, conflicts_with = "managed", requires = "desktop_generation")]
        desktop_owner: Option<uuid::Uuid>,
        #[arg(long, requires = "desktop_owner")]
        desktop_generation: Option<uuid::Uuid>,
    },
    #[command(hide = true)]
    WaitReleased {
        #[arg(long, requires = "host_id")]
        stop_request_id: Option<uuid::Uuid>,
        #[arg(long)]
        host_id: Option<uuid::Uuid>,
        #[arg(long)]
        generation: uuid::Uuid,
    },
    /// 离线核对损坏的停止或更新指针。提供核对过的摘要后才会归档。
    RecoverPointer {
        #[arg(value_parser=["stop","update"])]
        kind: String,
        #[arg(long)]
        confirm_sha256: Option<String>,
    },
    Install,
    Uninstall {
        #[arg(long)]
        stopped_only: bool,
    },
    ServiceStatus {
        #[arg(long)]
        json: bool,
    },
    UpdateStatus {
        #[arg(long)]
        json: bool,
    },
    Update {
        #[command(subcommand)]
        action: UpdateCommand,
    },
    /// 附着已认证的 Host，仅在确认缺席后启动。
    EnsureRunning {
        #[command(flatten)]
        options: LifecycleOptions,
        #[arg(long)]
        attach_only: bool,
        #[arg(long)]
        automatic: bool,
    },
    /// 核对离线摘要并备份原件。db 会重置调度数据库，原任务仅保留在备份内。
    Repair {
        #[arg(long)]
        scope: String,
        #[arg(long)]
        expect: String,
        #[arg(long)]
        confirm: bool,
        #[arg(long)]
        json: bool,
    },
    Status {
        #[arg(long)]
        offline: bool,
        #[command(flatten)]
        options: LifecycleOptions,
        #[arg(long)]
        request_id: Option<uuid::Uuid>,
    },
    /// 提交一次退出、停机或安装意图。相同编号只核查原回执。
    Settle {
        #[command(flatten)]
        options: LifecycleOptions,
        #[arg(long)]
        intent: Settlement,
        #[arg(long, default_value = "if-idle")]
        strategy: SettlementStrategy,
        #[arg(long)]
        request_id: Option<uuid::Uuid>,
        #[arg(long, requires = "expected_generation")]
        expected_host_id: Option<uuid::Uuid>,
        #[arg(long, requires = "expected_host_id")]
        expected_generation: Option<uuid::Uuid>,
        #[arg(long, requires = "target_digest")]
        target_version: Option<String>,
        #[arg(long, requires = "target_version")]
        target_digest: Option<String>,
        #[arg(long)]
        check_only: bool,
        /// 安装交接前完整校验暂存运行包及签名。
        #[arg(long, requires = "check_only")]
        verify_runtime: bool,
    },
    List {
        #[arg(long)]
        json: bool,
    },
    Ensure {
        #[command(flatten)]
        local: Box<areal_local_service::LocalArgs>,
        #[arg(long)]
        project_id: Option<String>,
        #[arg(long)]
        request_id: Option<String>,
        #[arg(long)]
        json: bool,
    },
    Stop {
        #[arg(long)]
        request_id: Option<String>,
        #[arg(long)]
        expected_generation: Option<String>,
        #[arg(long)]
        cancel: bool,
        #[arg(long)]
        json: bool,
    },
    Operation {
        request_id: String,
        #[arg(long)]
        json: bool,
    },
}
// macOS 的 ps comm 可能只有进程名。只返回内核报告的可执行路径，不读取命令行或环境。
#[cfg(target_os = "macos")]
fn executable_path(pid: i32) -> Option<String> {
    if pid <= 0 {
        return None;
    }
    let mut bytes = [0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe { libc::proc_pidpath(pid, bytes.as_mut_ptr().cast(), bytes.len() as u32) };
    if length <= 0 {
        return None;
    }
    let path = std::ffi::CStr::from_bytes_until_nul(&bytes)
        .ok()?
        .to_str()
        .ok()?;
    path.starts_with('/').then(|| path.to_owned())
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn process_path_is_kernel_executable_and_unknown_for_invalid_pid() {
    assert_eq!(
        std::path::Path::new(&executable_path(std::process::id() as i32).unwrap())
            .canonicalize()
            .unwrap(),
        std::env::current_exe().unwrap().canonicalize().unwrap()
    );
    assert_eq!(executable_path(-1), None);
}

pub async fn execute(command: HostCommand) -> Result<()> {
    if matches!(
        command,
        HostCommand::Run { .. }
            | HostCommand::EnsureRunning { .. }
            | HostCommand::Install
            | HostCommand::StageRuntime
            | HostCommand::StageUpdate
            | HostCommand::Ensure { .. }
            | HostCommand::Update { .. }
            | HostCommand::Settle {
                target_version: Some(_),
                ..
            }
    ) {
        areal_host::check_installed_home()?;
    }
    let value = match command {
        HostCommand::CutoverWorkbench {
            list,
            source,
            confirm,
            json,
        } => {
            anyhow::ensure!(
                list || confirm && source.is_some(),
                "explicit selection required"
            );
            let result = cutover(list, source)?;
            if json {
                println!("{}", serde_json::to_string(&result)?);
                return Ok(());
            }
            result
        }
        HostCommand::ConvergeSpaces { confirm } => areal_host::converge_spaces(confirm).await?,
        HostCommand::Paths { json } => return paths::print(json),
        #[cfg(target_os = "macos")]
        HostCommand::ExecutablePaths { pids } => serde_json::to_value(
            pids.into_iter()
                .map(|pid| (pid, executable_path(pid)))
                .collect::<std::collections::BTreeMap<_, _>>(),
        )?,
        HostCommand::HistorySnapshot {
            service,
            thread,
            output,
        } => crate::history_snapshot::export(&service, &thread, &output)?,
        #[cfg(target_os = "macos")]
        HostCommand::CredentialIo {
            channel_fd,
            owner_fd,
        } => return areal_host::run_credential_io(channel_fd, owner_fd),
        HostCommand::Web {
            action: WebCommand::Approve { request_id, scopes },
        } => serde_json::to_value(
            Client::connect()
                .await?
                .approve_browser_with_scopes(
                    &request_id,
                    &scopes.iter().map(String::as_str).collect::<Vec<_>>(),
                )
                .await?,
        )?,
        HostCommand::Web {
            action: WebCommand::Devices,
        } => serde_json::to_value(Client::connect().await?.browser_devices().await?)?,
        HostCommand::Web {
            action: WebCommand::Revoke { device_id },
        } => serde_json::to_value(Client::connect().await?.revoke_browser(&device_id).await?)?,
        HostCommand::StageUpdate => areal_host::stage_update(&areal_local_service::home()?).await?,
        HostCommand::VerifyRuntime => {
            areal_host::verify_runtime(&areal_local_service::home()?).await?
        }
        HostCommand::LaunchStatus => {
            serde_json::json!({"available":areal_host::launch_available(&areal_local_service::home()?).await?})
        }
        HostCommand::StageRuntime => {
            let options = areal_host::RunOptions::current()?;
            match areal_host::prepare_staged_runtime(&options).await? {
                areal_host::StageLaunch::Disabled => anyhow::bail!("staged runtime not configured"),
                areal_host::StageLaunch::AlreadyRunning => {
                    serde_json::json!({"alreadyRunning":true})
                }
                areal_host::StageLaunch::Selected(digest) => {
                    serde_json::json!({"bundleDigest":digest})
                }
            }
        }
        HostCommand::Run {
            managed,
            desktop_owner,
            desktop_generation,
        } => {
            let options = areal_host::RunOptions::current()?;
            if desktop_owner.is_none()
                && !managed
                && areal_host::ServiceInstallation::start_installed(&options.home).await?
            {
                return Ok(());
            }
            let staged_exit = if managed {
                None
            } else {
                areal_host::stage_host_launch(areal_host::prepare_staged_runtime(&options).await?)?
            };
            let exit = if let Some(exit) = staged_exit {
                exit
            } else if let Some((owner, generation)) = desktop_owner.zip(desktop_generation) {
                areal_host::run_desktop(options, owner, generation).await?
            } else if managed {
                areal_host::run_managed(options).await?
            } else {
                areal_host::run(options).await?
            };
            if exit.code() != 0 {
                std::process::exit(exit.code());
            }
            return Ok(());
        }
        HostCommand::RecoverPointer {
            kind,
            confirm_sha256,
        } => {
            areal_host::recover_pointer(
                &areal_local_service::home()?,
                &kind,
                confirm_sha256.as_deref(),
            )
            .await?
        }
        HostCommand::WaitReleased {
            stop_request_id,
            generation,
            host_id,
        } => {
            let home = areal_local_service::home()?;
            if let Some(id) = host_id {
                areal_host::wait_released_for_stop(
                    &home,
                    generation,
                    &id.to_string(),
                    stop_request_id.map(|id| id.to_string()).as_deref(),
                )
                .await?;
            } else {
                areal_host::wait_released(&home, generation).await?;
            }
            serde_json::json!({"generation":generation,"released":true})
        }
        HostCommand::Install => {
            let installation = areal_host::ServiceInstallation::current()?;
            installation.install()?;
            serde_json::to_value(installation)?
        }
        HostCommand::Uninstall { stopped_only } => {
            let home = areal_local_service::home()?;
            serde_json::to_value(if stopped_only {
                areal_host::ServiceInstallation::uninstall_stopped(&home).await?
            } else {
                areal_host::ServiceInstallation::uninstall(&home).await?
            })?
        }
        HostCommand::ServiceStatus { .. } => {
            areal_host::ServiceInstallation::status(&areal_local_service::home()?)?
        }
        HostCommand::UpdateStatus { .. } => Client::connect().await?.update_status().await?,
        HostCommand::Update { action } => {
            let client = Client::connect().await?;
            match action {
                UpdateCommand::Prepare {
                    target_version,
                    request_id,
                    expected_generation,
                    ..
                } => {
                    let request_id = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    eprintln!("Host update prepare requestId: {request_id}");
                    client
                        .prepare_update(
                            &request_id,
                            &expected_generation
                                .unwrap_or_else(|| client.identity().generation.clone()),
                            &target_version,
                        )
                        .await?
                }
                UpdateCommand::Apply {
                    target_version,
                    strategy,
                    confirm_cancel,
                    request_id,
                    expected_generation,
                    ..
                } => {
                    if matches!(strategy, UpdateStrategy::Cancel) {
                        anyhow::ensure!(
                            confirm_cancel,
                            "cancel requires --confirm-cancel and the exact prepared --target-version"
                        );
                        let prepared = client.update_status().await?;
                        let prepare_id = prepared["prepareRequestId"].as_str().ok_or_else(|| anyhow::anyhow!("no original prepared update; inspect update status before confirming cancellation"))?;
                        let original = client.operation(prepare_id).await?.ok_or_else(|| anyhow::anyhow!("original preparation is unavailable; cancellation was not submitted"))?;
                        anyhow::ensure!(
                            prepared["restartPending"] == true
                                && prepared["targetVersion"] == target_version
                                && original["state"] == "prepared"
                                && original["targetVersion"] == target_version
                                && original["generation"] == client.identity().generation,
                            "prepared target or Host generation changed; inspect the original update before confirming cancellation"
                        );
                    }
                    let request_id = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                    eprintln!("Host update apply requestId: {request_id}");
                    client
                        .apply_update(
                            &request_id,
                            &expected_generation
                                .unwrap_or_else(|| client.identity().generation.clone()),
                            &target_version,
                            match strategy {
                                UpdateStrategy::IfIdle => StopStrategy::IfIdle,
                                UpdateStrategy::Cancel => StopStrategy::Cancel,
                            },
                        )
                        .await?
                }
            }
        }
        HostCommand::EnsureRunning {
            options,
            attach_only,
            automatic,
        } => {
            options
                .execute(
                    Command::Ensure {
                        attach_only,
                        automatic,
                    },
                    None,
                    None,
                    None,
                )
                .await?
        }
        HostCommand::Repair {
            scope,
            expect,
            confirm,
            ..
        } => areal_host::repair(&areal_local_service::home()?, &scope, &expect, confirm)?,
        HostCommand::Status {
            offline: true,
            request_id,
            ..
        } => areal_host::offline_status(&areal_local_service::home()?, request_id)?,
        HostCommand::Status {
            offline: false,
            options,
            request_id,
        } => {
            options
                .execute(Command::Status, request_id, None, None)
                .await?
        }
        HostCommand::Settle {
            options,
            intent,
            strategy,
            request_id,
            expected_host_id,
            expected_generation,
            target_version,
            target_digest,
            check_only,
            verify_runtime,
        } => {
            let intent = match intent {
                Settlement::QuitInterface => Intent::QuitInterface,
                Settlement::StopHost => Intent::StopHost,
                Settlement::PrepareInstall => Intent::PrepareInstall,
            };
            let strategy = match strategy {
                SettlementStrategy::IfIdle => StopStrategy::IfIdle,
                SettlementStrategy::Cancel => StopStrategy::Cancel,
            };
            anyhow::ensure!(
                intent == Intent::StopHost
                    || (strategy == StopStrategy::IfIdle && target_version.is_none()),
                "only stop-host accepts cancellation or restart"
            );
            anyhow::ensure!(
                !check_only || intent == Intent::PrepareInstall,
                "check-only requires prepare-install"
            );
            options
                .execute(
                    Command::Settle {
                        intent,
                        strategy,
                        check_only,
                        verify_runtime,
                    },
                    request_id,
                    expected_host_id.zip(expected_generation),
                    target_version.zip(target_digest),
                )
                .await?
        }
        HostCommand::List { .. } => {
            serde_json::json!({"projects":Client::connect().await?.list().await?})
        }
        HostCommand::Ensure {
            local,
            project_id,
            request_id,
            ..
        } => {
            let client = Client::connect_or_start().await?;
            let mut input = ResolveProject::from_local_args(&local)?;
            input.requested_project_id = project_id;
            let opened = match request_id {
                Some(id) => client.open_with_request(&id, input).await?,
                None => client.open(input).await?,
            };
            serde_json::to_value(opened)?
        }
        HostCommand::Stop {
            request_id,
            expected_generation,
            cancel,
            ..
        } => {
            let client = Client::connect().await?;
            let request = request_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            let generation =
                expected_generation.unwrap_or_else(|| client.identity().generation.clone());
            stop_client(client)
                .stop(
                    &request,
                    &generation,
                    if cancel {
                        StopStrategy::Cancel
                    } else {
                        StopStrategy::IfIdle
                    },
                )
                .await?
        }
        HostCommand::Operation { request_id, .. } => {
            let operation = match Client::connect().await {
                Ok(client) => stop_client(client).operation(&request_id).await?,
                Err(_) => {
                    areal_host::operation_offline(&areal_local_service::home()?, &request_id)?
                }
            };
            serde_json::json!({"operation":operation})
        }
    };
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}

fn stop_client(client: Client) -> Client {
    let client = client.with_lifecycle_v2();
    if std::env::var_os("AREAL_HOST_STOP_DIAGNOSTICS").as_deref() == Some(std::ffi::OsStr::new("1"))
    {
        client.with_stop_diagnostics()
    } else {
        client.with_stop_blockers()
    }
}

fn cutover(list: bool, source: Option<String>) -> Result<serde_json::Value> {
    use std::path::PathBuf;
    let home = areal_local_service::home()?;
    let mut roots = vec![];
    let declared = std::env::var_os("AREAL_GUI_USER_DATA").map(PathBuf::from);
    let default =
        std::env::home_dir().map(|h| h.join("Library/Application Support/AReaL Harness GUI"));
    for profile in declared.iter().chain(default.iter()) {
        roots.push((profile.clone(), profile.join("areal-core")));
    }
    if let Some(core) = std::env::var_os("AREAL_CORE_HOME").map(PathBuf::from) {
        let profile = declared
            .or(default)
            .unwrap_or_else(|| core.join(".profile"));
        roots.push((profile, core));
    }
    let source = source.inspect(|s| {
        let path = PathBuf::from(s);
        if path.is_absolute()
            && path.file_name().is_some_and(|name| name == "areal-core")
            && let Some(profile) = path.parent()
        {
            roots.push((profile.to_owned(), path.clone()));
        }
    });
    areal_host::workbench_cutover::offline(&home, &roots, source.as_deref(), list)
}
