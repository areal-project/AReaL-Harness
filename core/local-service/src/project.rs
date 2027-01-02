//! Per-generation entry for the Host-owned Engine. The supervisor owns the
//! service lease until the Engine store and any inherited Runtime have closed.
use crate::{LaunchSpec, OwnerLifetime, storage};
use anyhow::{Context, Result, ensure};
use areal_protocol::service::{
    Identity, Service, State, StopOperation, StopOperationState, VERSION,
};
use areal_protocol::service::{Owner, RuntimeDrain};
use areal_server::port::EnginePort;
use fs2::FileExt;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, LazyLock, Mutex, Weak},
};
use tokio::sync::mpsc;
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

struct Instance {
    service: Service,
    port: Mutex<Option<Weak<dyn EnginePort>>>,
    rotate: mpsc::Sender<Rotation>,
    stop: CancellationToken,
    done: watch::Receiver<Option<bool>>,
}
static PROJECTS: LazyLock<Mutex<HashMap<String, Arc<Instance>>>> = LazyLock::new(Default::default);
fn instance(service: &Service) -> Option<Arc<Instance>> {
    PROJECTS
        .lock()
        .unwrap()
        .get(&service.identity.generation)
        .filter(|p| p.service.identity == service.identity && p.service.owner == service.owner)
        .cloned()
}

/// A cancelled or temporarily unavailable port can still have a running supervisor.
pub fn engine_generation_present(generation: &str) -> bool {
    PROJECTS.lock().unwrap().contains_key(generation)
}

pub fn engine(service: &Service) -> Result<Arc<dyn EnginePort>> {
    instance(service)
        .filter(|p| !p.stop.is_cancelled())
        .and_then(|p| p.port.lock().unwrap().as_ref()?.upgrade())
        .context("project Engine is no longer available")
}

pub(crate) async fn open(
    spec: &LaunchSpec,
    lifetime: Option<&OwnerLifetime>,
    directory: &Path,
) -> Result<Service> {
    let data = spec
        .args
        .data_dir
        .clone()
        .context("missing data directory")?;
    let workspace = spec.args.workspace.clone().context("missing workspace")?;
    let path = data.join("service.lock");
    let tracked = crate::inventory::tracked(&spec.home)?;
    if tracked {
        crate::inventory::load(&spec.home)?.verify_data(&path)?;
    }
    let lease = storage::open_private(&path, !tracked)?;
    lease
        .try_lock_exclusive()
        .context("another project owns the data directory")?;
    storage::check_lock_identity(&lease, &path)?;
    ensure!(
        storage::store_available(&data)?
            && data.canonicalize()? == data
            && storage::digest(data.as_os_str().as_encoded_bytes())[..24] == spec.service_id,
        "project data changed during launch"
    );
    storage::bind_workspace(&data, &workspace)?;
    let generation = match &spec.launch_grant {
        Some((request, generation)) => {
            uuid::Uuid::parse_str(request)?;
            uuid::Uuid::parse_str(generation)?.to_string()
        }
        None => uuid::Uuid::new_v4().to_string(),
    };
    let identity = Identity {
        protocol_version: VERSION,
        service_id: spec.service_id.clone(),
        generation: generation.clone(),
        workspace,
        data_dir: data,
        config_fingerprint: spec.fingerprint.clone(),
    };
    let stop = CancellationToken::new();
    let guard = stop.clone().drop_guard();
    let lifetime = lifetime.map(OwnerLifetime::duplicate).transpose()?;
    let (done, completion) = watch::channel(None);
    let (rotate, rotations) = mpsc::channel(1);
    let service = Service {
        identity,
        owner: spec.owner.clone(),
        endpoint: format!("in-process://{generation}"),
        web_url: String::new(),
        auth_file: Default::default(),
        log_file: directory.join("host.log"),
        host_pid: std::process::id(),
        core_pid: std::process::id(),
        state: State::Ready,
    };
    let project = Arc::new(Instance {
        service: service.clone(),
        port: Mutex::new(None),
        rotate,
        stop,
        done: completion,
    });
    let (ready, opened) = oneshot::channel();
    let task = tokio::spawn({
        let project = project.clone();
        let spec = spec.clone();
        let generation = generation.clone();
        async move {
            let owner = async {
                if let Some(lifetime) = lifetime {
                    let _ = lifetime.closed().await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            let run = project.run(spec, lease, ready, rotations);
            tokio::pin!(run);
            let result = tokio::select! {
                result=&mut run=>result,
                _=owner=>{project.stop.cancel();run.await}
            };
            PROJECTS.lock().unwrap().remove(&generation);
            done.send_replace(Some(result.is_ok()));
            result
        }
    });
    if opened.await.is_err() {
        project.stop.cancel();
        task.await??;
        anyhow::bail!("Engine stopped during launch");
    }
    guard.disarm();
    Ok(service)
}

impl Instance {
    // Keep the lease and generation while replacing a fully drained Engine.
    // A failed shutdown leaves the journal incomplete and never opens a successor.
    async fn run(
        self: &Arc<Self>,
        spec: LaunchSpec,
        lease: std::fs::File,
        ready: oneshot::Sender<()>,
        mut rotations: mpsc::Receiver<Rotation>,
    ) -> Result<()> {
        let mut ready = Some(ready);
        let mut previous: Option<Rotation> = None;
        loop {
            let mut args = crate::deployment::project(&spec, &lease)?;
            let stop = self.stop.child_token();
            let (publish, receive) = oneshot::channel();
            let context = spec.context.as_ref();
            args.embedded = Some(areal_server::Embedded {
                identity: self.service.identity.clone(),
                ephemeral: spec.ephemeral,
                cwd: spec.launch_cwd.clone(),
                homedir: context.map_or_else(std::env::home_dir, |c| c.homedir.clone()),
                environment: context
                    .map(|c| c.environment.clone())
                    .unwrap_or_else(|| std::env::vars_os().collect()),
                stop: stop.clone(),
                ready: publish,
            });
            let run = areal_server::run(args);
            tokio::pin!(run);
            let port = tokio::select! {
                result=&mut run=>return result,
                result=receive=>match result{Ok(port)=>port,Err(_)=>return run.await}
            };
            *self.port.lock().unwrap() = Some(Arc::downgrade(&port));
            if let Some(sender) = ready.take() {
                // Publish in the owning task so EOF cannot retire this generation
                // between the ready signal and registry insertion.
                let publish = || -> Result<()> {
                    ensure!(!self.stop.is_cancelled(), "Engine stopped during launch");
                    let directory = self.service.log_file.parent().context("missing registry")?;
                    storage::write(&directory.join("components.json"), &spec.components)?;
                    storage::write(&directory.join("service.json"), &self.service)?;
                    PROJECTS
                        .lock()
                        .unwrap()
                        .insert(self.service.identity.generation.clone(), self.clone());
                    Ok(())
                };
                if let Err(error) = publish() {
                    self.stop.cancel();
                    let _ = run.await;
                    return Err(error);
                }
                if sender.send(()).is_err() {
                    self.stop.cancel();
                    return run.await;
                }
            }
            if let Some(mut record) = previous.take() {
                let status = port.status().await;
                let runtime = &status["runtime"];
                ensure!(
                    runtime["admissionOpen"] == true
                        && runtime["runtimeEpoch"].as_str().is_some_and(
                            |s| !s.is_empty() && s != record.command.expected_runtime_epoch
                        ),
                    "replacement runtime is not ready"
                );
                record.receipt["newRuntimeEpoch"] = runtime["runtimeEpoch"].clone();
                record.receipt["cleanupConfirmed"] = json!(true);
                record.save("completed")?;
            }
            loop {
                let mut record = tokio::select! {
                    result=&mut run=>return result,
                    _=self.stop.cancelled()=>return run.await,
                    item=rotations.recv()=>item.context("rotation control closed")?,
                };
                match record.admit(&spec, &self.service, &port).await {
                    Ok(true) => {}
                    Ok(false) => continue,
                    Err(error) => {
                        if port.status().await["draining"] != true {
                            continue;
                        }
                        stop.cancel();
                        run.await?;
                        return Err(error);
                    }
                }
                previous = Some(record);
                *self.port.lock().unwrap() = None;
                drop(port);
                stop.cancel();
                run.await?;
                break;
            }
            if self.stop.is_cancelled() {
                return Ok(());
            }
        }
    }
}

struct Rotation {
    path: std::path::PathBuf,
    command: RuntimeDrain,
    receipt: Value,
}

impl Rotation {
    fn save(&mut self, state: &str) -> Result<()> {
        self.receipt["state"] = json!(state);
        storage::write(
            &self.path,
            &json!({"digest":self.command.digest,"receipt":self.receipt}),
        )
    }

    fn blocked(&mut self, status: &Value) -> Result<bool> {
        let count = |v: &Value| v.as_array().map_or(0, Vec::len);
        self.receipt["blockedCounts"] = json!({
            "activeTurns":count(&status["activeTurns"]).max(status["capacity"]["activeTurns"].as_u64().unwrap_or(0) as usize),
            "activeProcesses":status["runtime"]["activeProcesses"].as_u64().unwrap_or(0),
            "unresolvedTools":count(&status["unresolvedTools"]),
            "resources":count(&status["resources"]),
            "idleReasons":count(&status["lifecycle"]["ifIdle"]["reasons"])
        });
        self.save("blocked")?;
        Ok(false)
    }

    async fn admit(
        &mut self,
        spec: &LaunchSpec,
        service: &Service,
        port: &Arc<dyn EnginePort>,
    ) -> Result<bool> {
        let status = port.status().await;
        let directory = self.path.parent().context("missing rotation registry")?;
        let fresh = match &spec.context {
            Some(context) => LaunchSpec::in_context(&spec.args, spec.bin_dir.clone(), context),
            None => LaunchSpec::in_bin(&spec.args, spec.bin_dir.clone()),
        };
        if status["runtime"]["runtimeEpoch"] != self.command.expected_runtime_epoch
            || status["runtime"]["admissionOpen"] != true
            || !status["runtime"]["recovery"].is_null()
            || status["runtime"]["activeProcesses"] != 0
            || status["lifecycle"]["ifIdle"]["allowed"] != true
            || status["lifecycle"]["settled"]["allowed"] != true
            || !status["unresolvedTools"]
                .as_array()
                .is_some_and(Vec::is_empty)
            || status["configuration"]["error"].is_string()
            || !matches!(
                storage::has_admitted_stop_receipt(directory, &service.identity),
                Ok(false)
            )
            || !fresh.is_ok_and(|fresh| {
                fresh.service_id == spec.service_id
                    && fresh.fingerprint == spec.fingerprint
                    && status["configuration"]["modelRevision"].as_str()
                        == fresh.components.get("model").map(String::as_str)
            })
        {
            return self.blocked(&status);
        }
        self.save("admissionUnknown")?;
        let drained = port.drain("runtimeRotation".into(), 0, None).await?;
        if drained["draining"] == false && drained["lifecycle"]["admission"] == "open" {
            return self.blocked(&drained);
        }
        self.save("settlementIncomplete")?;
        ensure!(
            drained["draining"] == true
                && drained["lifecycle"]["admission"] == "draining"
                && drained["lifecycle"]["ifIdle"]["allowed"] == true
                && drained["lifecycle"]["settled"]["allowed"] == true
                && drained["restartSafe"] == true
                && drained["runtime"]["runtimeEpoch"] == self.command.expected_runtime_epoch,
            "incomplete rotation evidence"
        );
        Ok(true)
    }
}

pub(crate) async fn rotate(
    service: &Service,
    command: RuntimeDrain,
    deadline: tokio::time::Instant,
    persist: impl FnOnce() -> Result<()>,
) -> Result<Option<String>> {
    let project = instance(service).context("project generation changed")?;
    ensure!(
        uuid::Uuid::parse_str(&command.request_id).is_ok()
            && !command.project_id.is_empty()
            && (1..=60000).contains(&command.timeout_ms),
        "invalid maintenance request"
    );
    let Some(Owner::Host {
        host_id,
        generation,
    }) = &service.owner
    else {
        anyhow::bail!("Host ownership required")
    };
    ensure!(host_id == &command.host_id, "Host identity mismatch");
    if generation != &command.host_generation
        || service.identity.generation != command.expected_service_generation
    {
        return Ok(Some("generationMismatch".into()));
    }
    let directory = service
        .log_file
        .parent()
        .context("missing service registry")?;
    let path = storage::rotation_path(directory, &command.request_id);
    if let Some(old) = storage::read_optional::<Value>(&path)? {
        return Ok(Some(
            if old["digest"] == command.digest && old["receipt"]["hostId"] == *host_id {
                "alreadyRecorded"
            } else {
                "requestConflict"
            }
            .into(),
        ));
    }
    let port = engine(service)?;
    let status = tokio::time::timeout_at(deadline, port.status()).await?;
    if command.expected_runtime_epoch.is_empty()
        || status["runtime"]["runtimeEpoch"] != command.expected_runtime_epoch
    {
        return Ok(Some("generationMismatch".into()));
    }
    let permit = project.rotate.try_reserve().context("rotation busy")?;
    let receipt = json!({"version":VERSION,"method":"project.runtimeDrain","requestId":command.request_id,"projectId":command.project_id,
        "hostId":host_id,"generation":generation,"serviceId":service.identity.service_id,
        "serviceGeneration":service.identity.generation,"previousRuntimeEpoch":command.expected_runtime_epoch,
        "strategy":"ifIdle","cleanupConfirmed":false});
    persist()?;
    permit.send(Rotation {
        path,
        command,
        receipt,
    });
    Ok(None)
}

pub(crate) async fn stop(
    service: Service,
    request_id: String,
    cancel: bool,
) -> Result<StopOperation> {
    let project = instance(&service).context("project generation changed")?;
    let directory = service
        .log_file
        .parent()
        .context("missing service registry")?;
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
    let port = engine(&service)?;
    let result = port
        .drain(if cancel { "cancel" } else { "ifIdle" }.into(), 30000, None)
        .await;
    drop(port);
    match result {
        Ok(status) => {
            receipt.operation.lifecycle = status.get("lifecycle").cloned();
            if status["restartSafe"] != true {
                receipt.operation.state = StopOperationState::SettlementIncomplete;
                receipt.operation.message = Some("service drain is incomplete".into());
            }
            // Explicit cancellation must still reap an unresponsive Runtime.
            // Its missing acknowledgement cannot become a clean receipt.
            if status["restartSafe"] == true
                || (cancel && status["runtime"]["state"] == "unavailable")
            {
                let mut record = service.clone();
                record.state = State::Stopping;
                storage::write(&directory.join("service.json"), &record)?;
                project.stop.cancel();
                let mut done = project.done.clone();
                let clean = *done
                    .wait_for(Option::is_some)
                    .await
                    .context("Engine shutdown lost")?
                    == Some(true);
                receipt.cleanup_confirmed = clean && status["restartSafe"] == true;
                if !clean {
                    receipt.operation.state = StopOperationState::SettlementIncomplete;
                    receipt.operation.message = Some("Engine shutdown was not confirmed".into());
                } else {
                    record.state = State::Stopped;
                    storage::write(&directory.join("service.json"), &record)?;
                }
            }
        }
        Err(error) => {
            receipt.operation.state = if !cancel && areal_server::port::drain_rejected(&error) {
                StopOperationState::Blocked
            } else {
                StopOperationState::AdmissionUnknown
            };
            receipt.operation.message = Some(error.to_string());
        }
    }
    storage::write_stop_receipt(directory, &receipt)?;
    Ok(receipt.operation)
}
