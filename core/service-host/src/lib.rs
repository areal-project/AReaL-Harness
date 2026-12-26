//! 每个部署实例一个宿主；GUI 宿主受应用生命期约束，公开停止须先完成 Core 结算。
use anyhow::{Context, Result, bail, ensure};
use areal_local_service::native_process::{TrustedChild as Child, TrustedCommand};
use areal_local_service::{
    LaunchSpec,
    gui_owner::{self, OwnerLifetime},
    probe, rpc, storage,
};
use areal_protocol::service::{
    Capabilities, Identity, Request, Response, Service, State, StopOperation, StopOperationState,
    VERSION,
};
use fs2::FileExt;
use serde_json::{Value, json};
use std::{os::fd::AsRawFd, path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::Mutex,
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;
mod retention;
mod rotation;

#[derive(Clone, Copy)]
struct LaunchContext<'a> {
    ready: &'a std::path::Path,
    info: &'a std::path::Path,
    lease_fd: i32,
}

#[derive(Default)]
struct StopState {
    stopping: bool,
    operation: Option<storage::StopReceipt>,
}

fn remove_startup_cleanup(directory: &std::path::Path) -> Result<()> {
    match std::fs::remove_file(directory.join("startup-cleanup.json")) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

/// 仅在当前代尚未发布描述符时接受启动清理证明。旧代描述符可保留，
/// 但必须是已停止状态，避免把 Ready 或损坏的描述符误判为可恢复。
fn startup_cleanup_generation_unpublished(
    directory: &std::path::Path,
    identity: &Identity,
) -> bool {
    match storage::read_optional::<Service>(&directory.join("service.json")) {
        Ok(None) => true,
        Ok(Some(previous)) => {
            previous.identity.generation != identity.generation && previous.state == State::Stopped
        }
        Err(_) => false,
    }
}

pub async fn run() -> Result<()> {
    let lifetime = OwnerLifetime::from_env()?;
    if let Some(lifetime) = &lifetime {
        lifetime.check_open()?;
    }
    let owner = gui_owner::from_env()?;
    ensure!(
        owner.is_some() == lifetime.is_some(),
        "owned service host requires matching owner and lifetime descriptor"
    );
    let shutdown = CancellationToken::new();
    let owner_task = lifetime.map(|lifetime| {
        let shutdown = shutdown.clone();
        tokio::spawn(async move {
            if let Err(error) = lifetime.closed().await {
                eprintln!("service owner lifetime stream failed: {error}");
            }
            shutdown.cancel();
        })
    });
    let result = run_host(owner, shutdown).await;
    if let Some(task) = owner_task {
        task.abort();
        let _ = task.await;
    }
    result
}

async fn run_host(
    owner: Option<areal_protocol::service::Owner>,
    shutdown: CancellationToken,
) -> Result<()> {
    let started = Instant::now();
    let mut bytes = Vec::new();
    let mut input = tokio::io::stdin().take(256 * 1024);
    tokio::select! {
        _ = shutdown.cancelled() => bail!("GUI application ended before host startup"),
        result = timeout(Duration::from_secs(10), input.read_to_end(&mut bytes)) => { result??; },
    }
    let spec: LaunchSpec = serde_json::from_slice(&bytes)?;
    gui_owner::check(owner.as_ref(), spec.owner.as_ref())?;
    ensure!(
        !shutdown.is_cancelled(),
        "GUI application ended before host startup"
    );
    let directory = spec.directory()?;
    storage::private_dir(&directory)?;
    let data = spec
        .args
        .data_dir
        .as_ref()
        .context("missing data directory")?;
    let workspace = spec.args.workspace.as_ref().context("missing workspace")?;
    use std::os::fd::FromRawFd;
    let fd = std::env::var(areal_local_service::SERVICE_LEASE_ENV)
        .context("missing inherited service lease")?
        .parse::<i32>()?;
    // 先恢复 CLOEXEC。后续只有受监督的 Runtime 显式继承租约。
    ensure!(
        fd >= 3
            && unsafe { libc::fcntl(fd, libc::F_GETFD) } == 0
            && unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == 0,
        "invalid service lease"
    );
    let ownership = unsafe { std::fs::File::from_raw_fd(fd) };
    storage::check_lock_identity(&ownership, &data.join("service.lock"))?;
    ownership
        .try_lock_exclusive()
        .context("another service host owns the data directory")?;
    storage::check_lock_identity(&ownership, &data.join("service.lock"))?;
    ensure!(
        storage::store_available(data)?,
        "previous Core still owns the store"
    );
    ensure!(
        data.canonicalize()? == *data
            && storage::digest(data.as_os_str().as_encoded_bytes())[..24] == spec.service_id,
        "service data directory changed during launch"
    );
    let socket = storage::control_socket(&directory)?;
    storage::private_dir(socket.parent().context("missing socket parent")?)?;
    retention::generations(&directory)?;
    storage::bind_workspace(data, workspace)?;
    let identity = Identity {
        protocol_version: VERSION,
        service_id: spec.service_id.clone(),
        // Host 在独占启动门内持久授权后才通过 stdin 交付本次启动身份。
        generation: match &spec.launch_grant {
            Some((request, generation)) => {
                ensure!(
                    matches!(owner, Some(areal_protocol::service::Owner::Host { .. }))
                        && spec.recovery_origin.is_none(),
                    "invalid launch grant"
                );
                uuid::Uuid::parse_str(request)?;
                uuid::Uuid::parse_str(generation)?.to_string()
            }
            None => uuid::Uuid::new_v4().to_string(),
        },
        workspace: workspace.clone(),
        data_dir: data.clone(),
        config_fingerprint: spec.fingerprint.clone(),
    };
    if let Some(original) = &spec.recovery_origin {
        let previous: Service = storage::read(&directory.join("service.json"))?;
        let proof: storage::CrashReceipt = storage::read(&directory.join("crash.json"))?;
        let mut replacement: storage::ReplacementReceipt =
            storage::read(&directory.join("replacement.json"))?;
        ensure!(
            previous.identity == *original
                && previous.owner == owner
                && proof.identity == *original
                && proof.version == VERSION
                && proof.unexpected_core_exit
                && proof.owner == owner
                && proof.cleanup_confirmed
                && proof.components == spec.components
                && replacement.original == *original
                && replacement.owner == owner
                && replacement.components == spec.components
                && matches!(
                    replacement.successor,
                    storage::ReplacementPublication::Unconfirmed
                )
                && original.service_id == identity.service_id
                && original.workspace == identity.workspace
                && original.data_dir == identity.data_dir
                && original.config_fingerprint == identity.config_fingerprint
                && !storage::has_admitted_stop_receipt(&directory, original)?,
            "crash recovery authorization changed"
        );
        let fresh = LaunchSpec::in_bin(&spec.args, spec.bin_dir.clone())?;
        ensure!(
            fresh.fingerprint == spec.fingerprint
                && fresh.components == spec.components
                && fresh.service_id == spec.service_id,
            "crash recovery configuration changed at Host startup"
        );
        ensure!(
            !shutdown.is_cancelled(),
            "GUI application ended before replacement startup"
        );
        replacement.successor = storage::ReplacementPublication::Published(identity.clone());
        storage::write(&directory.join("replacement.json"), &replacement)?;
    }
    let run = tempfile_dir(&directory, &identity.generation)?;
    let info = run.join("identity.json");
    storage::write(&info, &identity)?;
    let ready = run.join("ready.json");
    let lease_fd = ownership.as_raw_fd();
    let launch = LaunchContext {
        ready: &ready,
        info: &info,
        lease_fd,
    };
    ensure!(
        !shutdown.is_cancelled(),
        "GUI application ended before launcher startup"
    );
    // launcher 共同持有实例锁：宿主被强杀后，在旧 Core/Runtime 清理完之前仍禁止替代启动。
    // Rust launcher 保留此锁并在启动 Core/Runtime 前恢复 close-on-exec。
    let mut child = start_launcher(&spec, launch).await?;
    eprintln!(
        "[startup] {}",
        areal_local_service::startup_timing("service.spawn", started.elapsed())
    );
    let signal_stop = shutdown.clone();
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    let signal_task = tokio::spawn(async move {
        tokio::select! { _=terminate.recv()=>{}, _=interrupt.recv()=>{} }
        signal_stop.cancel();
    });
    let generation = identity.generation.clone();
    let stopping = Arc::new(Mutex::new(StopState::default()));
    let result = serve(
        &spec,
        identity.clone(),
        launch,
        &socket,
        &mut child,
        shutdown.clone(),
        stopping.clone(),
    )
    .await;
    let exit_expectation = if result.is_ok() {
        ExitExpectation::RequireSuccess
    } else {
        ExitExpectation::ReapOnly
    };
    let process_cleanup = finish(&mut child, exit_expectation).await;
    let launcher_exited = child
        .try_wait()
        .is_ok_and(|status| status.is_some_and(|status| status.code().is_some()));
    let launcher_proof = storage::read::<storage::LauncherCleanup>(&run.join("cleanup.json"));
    let cleanup_proof = launcher_proof.ok().filter(|proof| {
        launcher_exited
            && process_cleanup.is_ok()
            && proof.identity == identity
            && proof.runtime_cleanup_confirmed
    });
    if cleanup_proof.is_some() {
        remove_startup_cleanup(&directory)?;
        storage::write(
            &directory.join("cleanup.json"),
            &storage::CleanupReceipt {
                version: VERSION,
                identity: identity.clone(),
                owner: spec.owner.clone(),
                components: spec.components.clone(),
                cleanup_confirmed: true,
            },
        )?;
    }
    let startup_cleanup = if result.is_err() && launcher_exited && process_cleanup.is_ok() {
        storage::read::<storage::LauncherStartupCleanup>(&run.join("startup-cleanup.json"))
            .ok()
            .filter(|proof| {
                spec.launch_grant
                    .as_ref()
                    .is_some_and(|(request, _)| !request.is_empty() && proof.request_id == *request)
                    && proof.identity == identity
                    && proof.child_exit_confirmed
                    && proof.runtime_cleanup_confirmed
                    && startup_cleanup_generation_unpublished(&directory, &identity)
            })
    } else {
        None
    };
    if let Some(proof) = startup_cleanup {
        storage::write(
            &directory.join("startup-cleanup.json"),
            &storage::StartupCleanup {
                version: VERSION,
                request_id: proof.request_id,
                identity: proof.identity,
                owner: spec.owner.clone(),
                components: spec.components.clone(),
                child_exit_confirmed: true,
                cleanup_confirmed: true,
            },
        )?;
    } else if result.is_ok() {
        remove_startup_cleanup(&directory)?;
    }
    if result.is_err()
        && !shutdown.is_cancelled()
        && let Some(proof) = cleanup_proof
        && proof.unexpected_core_exit
        && !storage::has_admitted_stop_receipt(&directory, &identity)?
        && let Ok(record) = storage::read::<Service>(&directory.join("service.json"))
        && record.identity == identity
        && record.state == State::Ready
    {
        remove_startup_cleanup(&directory)?;
        storage::write(
            &directory.join("crash.json"),
            &storage::CrashReceipt {
                version: VERSION,
                unexpected_core_exit: true,
                identity: identity.clone(),
                owner: spec.owner.clone(),
                components: spec.components.clone(),
                cleanup_confirmed: true,
            },
        )?;
    }
    let socket_cleanup = match std::fs::remove_file(&socket) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    };
    let run_cleanup = std::fs::remove_dir_all(run).map_err(anyhow::Error::from);
    let cleanup = process_cleanup.and(socket_cleanup).and(run_cleanup);
    if let Ok(mut record) = storage::read::<Service>(&directory.join("service.json"))
        && record.identity.generation == generation
        && (result.is_ok() || cleanup.is_err())
    {
        record.state = if cleanup.is_ok() {
            State::Stopped
        } else {
            State::Unavailable
        };
        storage::write(&directory.join("service.json"), &record)?;
    }

    if let Some(receipt) = &mut stopping.lock().await.operation {
        if cleanup.is_ok() && result.is_ok() {
            receipt.cleanup_confirmed = true;
        } else {
            receipt.operation.state = StopOperationState::SettlementIncomplete;
            receipt.operation.message =
                Some("host cleanup is not confirmed; inspect the service log".into());
        }
        storage::write_stop_receipt(&directory, receipt)?;
    }

    signal_task.abort();
    let _ = signal_task.await;
    cleanup?;
    result
}

pub mod launcher;

fn tempfile_dir(parent: &std::path::Path, generation: &str) -> Result<PathBuf> {
    let path = parent.join(generation);
    storage::private_dir(&path)?;
    Ok(path)
}

async fn serve(
    spec: &LaunchSpec,
    identity: Identity,
    launch: LaunchContext<'_>,
    socket: &std::path::Path,
    child: &mut Child,
    shutdown: CancellationToken,
    stopping: Arc<Mutex<StopState>>,
) -> Result<()> {
    let directory = spec.directory()?;
    let log_file = directory.join("host.log");
    let service = wait_ready(spec, &identity, launch.ready, child, &shutdown).await?;
    if socket.exists() {
        std::fs::remove_file(socket)?;
    }
    let listener = UnixListener::bind(socket)?;
    // 新代发布前清理旧代的 pre-publish 证明，避免后续退役读取到过期身份。
    remove_startup_cleanup(&directory)?;
    storage::write(&directory.join("components.json"), &spec.components)?;
    storage::write(&directory.join("service.json"), &service)?;
    let service = Arc::new(Mutex::new(service));
    let mut requests = tokio::task::JoinSet::new();
    let mut log_tick = tokio::time::interval(Duration::from_secs(1));
    log_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut rotation_tick = tokio::time::interval_at(
        tokio::time::Instant::now() + rotation::CHECK_INTERVAL,
        rotation::CHECK_INTERVAL,
    );
    rotation_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let (drains, mut pending_drains) = tokio::sync::mpsc::channel(16);
    let mut rotation = rotation::Rotation::default();
    let mut rotation_probe: Option<tokio::task::JoinHandle<Option<(Service, Value)>>> = None;
    let mut last_accept_error: Option<std::time::Instant> = None;
    let outcome = loop {
        tokio::select! {
            _ = log_tick.tick() => {
                retention::bound_log_async(log_file.clone()).await;
            },
            Some(request) = pending_drains.recv() => {
                if let Err(error)=rotation.execute(spec,launch,&service,&stopping,child,&shutdown,rotation::Trigger::Explicit(request)).await {
                    break Err(error);
                }
            },
            _ = rotation_tick.tick() => {
                // 只读探测放到独立任务并发执行，最多保留一个在途探测，避免慢 RPC 阻塞 listener.accept()。
                if rotation.should_probe() && rotation_probe.is_none() && !shutdown.is_cancelled() {
                    rotation_probe = Some(tokio::spawn(rotation::probe_status(
                        service.clone(),
                        stopping.clone(),
                        shutdown.clone(),
                    )));
                }
            },
            probe_result = async { rotation_probe.as_mut().unwrap().await }, if rotation_probe.is_some() => {
                rotation_probe = None;
                if let Ok(Some((snapshot, status))) = probe_result
                    && let Err(error) = rotation.execute(
                        spec,
                        launch,
                        &service,
                        &stopping,
                        child,
                        &shutdown,
                        rotation::Trigger::Automatic(snapshot,status),
                    ).await
                {
                    break Err(error);
                }
                if shutdown.is_cancelled() { break Ok(()); }
            },
            _ = shutdown.cancelled() => break Ok(()),
            result = child.wait() => break Err(anyhow::anyhow!("Core/Runtime launcher exited: {:?}", result?)),
            incoming = listener.accept() => match incoming {
                Ok((socket, _)) => {
                    while requests.try_join_next().is_some() {}
                    if requests.len() >= 128 { drop(socket); continue; }
                    let service = service.clone();
                    let stopping = stopping.clone();
                    let shutdown = shutdown.clone();
                    let drains=drains.clone();
                    requests.spawn(async move { let _ = control(socket, &service, stopping, shutdown,drains).await; });
                }
                Err(cause) => {
                    if last_accept_error.is_none_or(|t| t.elapsed() >= Duration::from_secs(5)) {
                        last_accept_error = Some(std::time::Instant::now());
                        eprintln!("areal-service-host: transient control accept error: {cause}");
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            },
            _ = requests.join_next(), if !requests.is_empty() => {}
        }
    };
    if let Some(task) = rotation_probe.take() {
        task.abort();
        let _ = task.await;
    }
    requests.abort_all();
    while requests.join_next().await.is_some() {}
    outcome
}

async fn start_launcher(spec: &LaunchSpec, launch: LaunchContext<'_>) -> Result<Child> {
    let mut command = TrustedCommand::supervised(&spec.bin_dir.join("areal"), &[launch.lease_fd])?;
    command
        .env_remove(areal_local_service::SERVICE_LEASE_ENV)
        .env_remove(gui_owner::OWNER_ENV)
        .env_remove(gui_owner::LIFETIME_FD_ENV)
        .env_remove(gui_owner::SERVICE_OWNER_ENV)
        .env_remove(gui_owner::SERVICE_LIFETIME_FD_ENV)
        .arg("launcher")
        .arg("--lease-fd")
        .arg(launch.lease_fd.to_string())
        .arg("--bin-dir")
        .arg(&spec.bin_dir)
        .args(spec.args.launcher_args())
        .arg("--desktop")
        .arg("--ready-metadata-file")
        .arg(launch.ready)
        .arg("--service-info")
        .arg(launch.info)
        .current_dir(&spec.launch_cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit())
        .kill_on_drop(false);
    command.parent_pid_arg();
    if let Some((request, _)) = &spec.launch_grant {
        command.arg("--launch-request-id").arg(request);
    }
    command
        .spawn()
        .await
        .context("start trusted Core/Runtime launcher")
}

async fn wait_ready(
    spec: &LaunchSpec,
    identity: &Identity,
    ready: &std::path::Path,
    child: &mut Child,
    shutdown: &CancellationToken,
) -> Result<Service> {
    let log_file = spec.directory()?.join("host.log");
    let started = Instant::now();
    let deadline = started + Duration::from_secs(40);
    loop {
        ensure!(!shutdown.is_cancelled(), "service startup cancelled");
        ensure!(
            child.try_wait()?.is_none(),
            "Core/Runtime launcher stopped during startup"
        );
        ensure!(Instant::now() < deadline, "Core/Runtime startup timed out");
        if let Ok(meta) = storage::read::<Value>(ready) {
            let endpoint = meta["endpoint"]
                .as_str()
                .context("missing endpoint")?
                .to_owned();
            let service = Service {
                owner: spec.owner.clone(),
                identity: identity.clone(),
                web_url: format!("{}/ui", endpoint.replacen("ws://", "http://", 1)),
                endpoint,
                auth_file: meta["authFile"]
                    .as_str()
                    .context("missing authFile")?
                    .into(),
                core_pid: meta["pid"].as_u64().context("missing Core pid")? as u32,
                host_pid: std::process::id(),
                log_file: log_file.clone(),
                state: State::Ready,
            };
            if probe(&service).await.is_ok() {
                eprintln!(
                    "[startup] {}",
                    areal_local_service::startup_timing("service.probe", started.elapsed())
                );
                return Ok(service);
            }
        }
        tokio::time::sleep(areal_local_service::startup_poll_delay(started.elapsed())).await;
        retention::bound_log(&log_file);
    }
}

async fn control(
    socket: UnixStream,
    service: &Mutex<Service>,
    stopping: Arc<Mutex<StopState>>,
    shutdown: CancellationToken,
    drains: tokio::sync::mpsc::Sender<rotation::Explicit>,
) -> Result<()> {
    let (mut read, mut write) = socket.into_split();
    let mut line = String::new();
    timeout(
        Duration::from_secs(2),
        BufReader::new((&mut read).take(8192)).read_line(&mut line),
    )
    .await??;
    let request: Request = serde_json::from_str(&line)?;
    if let Request::RuntimeDrain { version, command } = request {
        ensure!(version == VERSION, "unsupported service protocol");
        drains
            .try_send(rotation::Explicit {
                command,
                socket: read.reunite(write)?,
            })
            .map_err(|_| anyhow::anyhow!("rotation queue unavailable"))?;
        return Ok(());
    }
    // 容量轮换持有同一锁，控制查询不能拿到已退出 Core 的旧 endpoint。
    let service = service.lock().await;
    let service = &*service;
    let mut should_stop = false;
    let outcome: Result<Response> = async {
        match request {
            Request::RuntimeDrain{..}=>unreachable!(),
            Request::Status { version } => {
                ensure!(version == VERSION, "unsupported service protocol");
                let mut response = service.clone();
                if stopping.lock().await.stopping {
                    response.state = State::Stopping;
                }
                Ok(Response::Ok {
                    service: Box::new(response),
                })
            }
            Request::Capabilities {
                version,
                generation,
            } => {
                ensure!(
                    version == VERSION && generation == service.identity.generation,
                    "service generation/protocol mismatch"
                );
                Ok(Response::Capabilities {
                    capabilities: Capabilities {
                        version: VERSION,
                        stop_operations: 1,
                    },
                })
            }
            Request::Stop {
                version,
                generation,
                ..
            } => {
                ensure!(
                    version == VERSION && generation == service.identity.generation,
                    "service generation/protocol mismatch"
                );
                bail!(
                    "legacy stop requests are disabled; use the current areal CLI with `service stop --instance {} --expected-generation {} --request-id <unique-id>` and inspect that operation before retrying",
                    service.identity.service_id,
                    service.identity.generation
                );
            }
            Request::StopOperation {
                version,
                generation,
                request_id,
                cancel,
            } => {
                ensure!(version == VERSION, "unsupported service protocol");
                let mut guard = stopping.lock().await;
                if let Some(receipt) =
                    storage::read_stop_receipt(service.log_file.parent().unwrap(), &request_id)?
                {
                    ensure!(
                        receipt.operation.generation == generation
                            && receipt.operation.cancel == cancel,
                        "stop request conflict: generation or cancel strategy changed"
                    );
                    return Ok(Response::Operation {
                        operation: Box::new(receipt.operation),
                    });
                }
                ensure!(
                    generation == service.identity.generation,
                    "service generation/protocol mismatch"
                );
                let operation = begin_stop(service, &mut guard, request_id, cancel).await?;
                should_stop = guard.stopping;
                Ok(Response::Operation {
                    operation: Box::new(operation),
                })
            }
        }
    }
    .await;
    let response = match outcome {
        Ok(response) => response,
        Err(error) => Response::Error {
            message: error.to_string(),
        },
    };
    let mut bytes = serde_json::to_vec(&response)?;
    bytes.push(b'\n');
    let sent = timeout(Duration::from_secs(2), write.write_all(&bytes)).await;
    // stop 一旦受理，客户端丢失响应也不能撤销已开始的清理。
    if should_stop {
        shutdown.cancel();
    }
    sent??;
    Ok(())
}

async fn begin_stop(
    service: &Service,
    state: &mut StopState,
    request_id: String,
    cancel: bool,
) -> Result<StopOperation> {
    let directory = service.log_file.parent().unwrap();
    let mut receipt = storage::StopReceipt {
        operation: StopOperation {
            version: VERSION,
            request_id,
            service_id: service.identity.service_id.clone(),
            generation: service.identity.generation.clone(),
            cancel,
            state: StopOperationState::AcceptedPending,
            message: None,
            lifecycle: None,
        },
        service: service.clone(),
        cleanup_confirmed: false,
    };
    storage::write_stop_receipt(directory, &receipt)?;
    let admission = async {
        ensure!(!state.stopping, "service is already stopping");
        probe(service).await?;
        if !cancel {
            let status = rpc(service, "areal/server/status", json!({})).await?;
            receipt.operation.lifecycle = status.get("lifecycle").cloned();
            ensure!(
                if status.get("lifecycle").is_some() {
                    status["lifecycle"]["version"] == 1
                        && status["lifecycle"]["ifIdle"]["allowed"] == true
                } else {
                    status["restartSafe"] == true
                        && status["activeGoals"] == json!([])
                        && status["pendingQueueItems"] == 0
                        && status["activeTasks"].as_u64().unwrap_or(0) == 0
                },
                "service is busy; wait for work to settle or stop with --cancel"
            );
        }
        Ok::<_, anyhow::Error>(())
    }
    .await;
    if let Err(error) = admission {
        receipt.operation.state = StopOperationState::Blocked;
        receipt.operation.message = Some(error.to_string());
    } else {
        match rpc(
            service,
            "areal/server/drain",
            json!({
                "strategy":if cancel {"cancel"} else {"ifIdle"}, "timeoutMs":30000,
            }),
        )
        .await
        {
            Ok(status) => {
                receipt.operation.lifecycle = status.get("lifecycle").cloned();
                if status["restartSafe"] != true {
                    receipt.operation.state = StopOperationState::SettlementIncomplete;
                    receipt.operation.message = Some("service drain is incomplete; inspect resources/UNKNOWN outcomes before starting a new stop operation".into());
                }
            }
            Err(error) if !cancel && areal_local_service::is_drain_busy_rejection(&error) => {
                // Core 在关闭准入前因并发新任务拒绝了 ifIdle 排空；未产生副作用，直接结算为 blocked。
                if let Ok(status) = rpc(service, "areal/server/status", json!({})).await {
                    receipt.operation.lifecycle = status.get("lifecycle").cloned();
                }
                receipt.operation.state = StopOperationState::Blocked;
                receipt.operation.message =
                    Some("service is busy; wait for work to settle or stop with --cancel".into());
            }
            Err(error) => {
                receipt.operation.state = StopOperationState::AdmissionUnknown;
                receipt.operation.message = Some(error.to_string());
            }
        }
    }
    storage::write_stop_receipt(directory, &receipt)?;
    if receipt.operation.state == StopOperationState::AcceptedPending {
        let mut record = service.clone();
        record.state = State::Stopping;
        storage::write(&directory.join("service.json"), &record)?;
        state.stopping = true;
        state.operation = Some(receipt.clone());
    }
    Ok(receipt.operation)
}

enum ExitExpectation {
    RequireSuccess,
    ReapOnly,
}

async fn finish(child: &mut Child, expectation: ExitExpectation) -> Result<()> {
    if let Some(status) = child.try_wait()? {
        ensure!(
            matches!(expectation, ExitExpectation::ReapOnly) || status.success(),
            "launcher reported cleanup failure"
        );
        return Ok(());
    }
    if let Some(pid) = child.id() {
        // 只对本进程尚未 wait 的子进程发信号，不使用登记中的历史 PID。
        unsafe {
            libc::kill(pid as i32, libc::SIGTERM);
        }
    }
    match timeout(Duration::from_secs(40), child.wait()).await {
        Ok(result) => {
            ensure!(result?.success(), "launcher reported cleanup failure");
            Ok(())
        }
        Err(_) => {
            child.kill().await?;
            let _ = child.wait().await;
            bail!("launcher cleanup timed out; Core lifetime pipe will close")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message;

    async fn mock_core(drain_response: Value) -> (Service, Arc<AtomicUsize>, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let auth_file = dir.path().join("auth.json");
        let log_file = dir.path().join("host.log");
        storage::write(
            &auth_file,
            &json!({"principals":[{"token":"fixture-token"}]}),
        )
        .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let service = Service {
            identity: Identity {
                protocol_version: VERSION,
                service_id: "000000000000000000000001".into(),
                generation: uuid::Uuid::new_v4().to_string(),
                workspace: dir.path().to_path_buf(),
                data_dir: dir.path().to_path_buf(),
                config_fingerprint: "fixture".into(),
            },
            owner: None,
            endpoint: format!("ws://{addr}"),
            web_url: format!("http://{addr}"),
            auth_file,
            log_file,
            host_pid: std::process::id(),
            core_pid: std::process::id(),
            state: State::Ready,
        };
        let expected_identity = service.identity.clone();
        let drain_calls = Arc::new(AtomicUsize::new(0));
        let drain_counter = drain_calls.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let expected = expected_identity.clone();
                let drain_reply = drain_response.clone();
                let counter = drain_counter.clone();
                tokio::spawn(async move {
                    let mut peek = [0u8; 64];
                    let Ok(n) = stream.peek(&mut peek).await else {
                        return;
                    };
                    if peek[..n].starts_with(b"GET /areal/service ") {
                        let mut buf = [0u8; 1024];
                        let _ = stream.read(&mut buf).await;
                        let body = serde_json::to_string(&expected).unwrap();
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                        let _ = stream.shutdown().await;
                        return;
                    }
                    let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                        return;
                    };
                    while let Some(Ok(Message::Text(text))) = ws.next().await {
                        let Ok(req) = serde_json::from_str::<Value>(&text) else {
                            continue;
                        };
                        let id = req.get("id").cloned();
                        let method = req["method"].as_str().unwrap_or("");
                        let reply = match method {
                            "initialize" => json!({"id": id, "result": {}}),
                            "areal/server/status" => json!({
                                "id": id,
                                "result": {
                                    "identity": expected,
                                    "restartSafe": true,
                                    "lifecycle": {
                                        "version": 1,
                                        "ifIdle": { "allowed": true }
                                    }
                                }
                            }),
                            "areal/server/drain" => {
                                counter.fetch_add(1, Ordering::SeqCst);
                                if drain_reply.is_null() {
                                    // 模拟传输中断（无回复直接关闭）
                                    return;
                                }
                                let mut frame = drain_reply.clone();
                                frame["id"] = id.unwrap_or(Value::Null);
                                frame
                            }
                            _ => continue,
                        };
                        let _ = ws.send(Message::Text(reply.to_string().into())).await;
                    }
                });
            }
        });
        (service, drain_calls, dir)
    }

    #[tokio::test]
    async fn begin_stop_maps_typed_if_idle_drain_busy_to_blocked_and_keeps_other_errors_unknown() {
        let typed_busy = json!({
            "error": {
                "code": -32602,
                "message": "service is busy; wait for work to settle or stop with --cancel",
                "data": {
                    "reason": "SERVICE_BUSY",
                    "outcome": { "kind": "rejected" },
                    "recovery": { "kind": "none" }
                }
            }
        });
        let (service, calls, _dir) = mock_core(typed_busy.clone()).await;
        let mut state = StopState::default();
        let op = begin_stop(
            &service,
            &mut state,
            uuid::Uuid::new_v4().to_string(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(op.state, StopOperationState::Blocked);
        assert!(!state.stopping);

        // cancel=true 收到同样错误绝不能误标为 blocked。
        let mut cancel_state = StopState::default();
        let cancel_op = begin_stop(
            &service,
            &mut cancel_state,
            uuid::Uuid::new_v4().to_string(),
            true,
        )
        .await
        .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(cancel_op.state, StopOperationState::AdmissionUnknown);

        // 旧 Core 无结构化 data 时必须保持 admissionUnknown。
        let untyped_busy = json!({
            "error": {
                "code": -32602,
                "message": "service is busy; wait for work to settle or stop with --cancel"
            }
        });
        let (untyped_service, untyped_calls, _dir2) = mock_core(untyped_busy).await;
        let mut untyped_state = StopState::default();
        let untyped_op = begin_stop(
            &untyped_service,
            &mut untyped_state,
            uuid::Uuid::new_v4().to_string(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(untyped_calls.load(Ordering::SeqCst), 1);
        assert_eq!(untyped_op.state, StopOperationState::AdmissionUnknown);

        // 传输中断必须保持 admissionUnknown。
        let (drop_service, drop_calls, _dir3) = mock_core(Value::Null).await;
        let mut drop_state = StopState::default();
        let drop_op = begin_stop(
            &drop_service,
            &mut drop_state,
            uuid::Uuid::new_v4().to_string(),
            false,
        )
        .await
        .unwrap();
        assert_eq!(drop_calls.load(Ordering::SeqCst), 1);
        assert_eq!(drop_op.state, StopOperationState::AdmissionUnknown);
    }

    #[tokio::test]
    async fn startup_cleanup_accepts_only_absent_or_stopped_prior_generation_descriptor() {
        let (service, _, directory) = mock_core(Value::Null).await;
        assert!(startup_cleanup_generation_unpublished(
            directory.path(),
            &service.identity
        ));

        let mut previous = service.clone();
        previous.identity.generation = uuid::Uuid::new_v4().to_string();
        previous.state = State::Stopped;
        storage::write(&directory.path().join("service.json"), &previous).unwrap();
        assert!(startup_cleanup_generation_unpublished(
            directory.path(),
            &service.identity
        ));

        for state in [State::Ready, State::Stopping, State::Unavailable] {
            previous.state = state;
            storage::write(&directory.path().join("service.json"), &previous).unwrap();
            assert!(!startup_cleanup_generation_unpublished(
                directory.path(),
                &service.identity
            ));
        }

        previous.state = State::Stopped;
        previous.identity.generation = service.identity.generation.clone();
        storage::write(&directory.path().join("service.json"), &previous).unwrap();
        assert!(!startup_cleanup_generation_unpublished(
            directory.path(),
            &service.identity
        ));

        std::fs::write(directory.path().join("service.json"), b"{").unwrap();
        assert!(!startup_cleanup_generation_unpublished(
            directory.path(),
            &service.identity
        ));
    }
}
