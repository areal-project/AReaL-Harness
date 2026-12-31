//! Per-generation entry for the Host-owned Engine. The supervisor owns the
//! service lease until the Engine store and any inherited Runtime have closed.
use crate::{LaunchSpec, OwnerLifetime, storage};
use anyhow::{Context, Result, ensure};
use areal_protocol::service::{
    Identity, Service, State, StopOperation, StopOperationState, VERSION,
};
use areal_server::port::EnginePort;
use fs2::FileExt;
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, LazyLock, Mutex, Weak},
};
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

struct Instance {
    service: Service,
    port: Weak<dyn EnginePort>,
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
pub fn engine(service: &Service) -> Result<Arc<dyn EnginePort>> {
    instance(service)
        .filter(|p| !p.stop.is_cancelled())
        .and_then(|p| p.port.upgrade())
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
    let mut args = crate::deployment::project(spec, &lease)?;
    let stop = CancellationToken::new();
    let guard = stop.clone().drop_guard();
    let (ready, receive) = oneshot::channel();
    let context = spec.context.as_ref();
    let environment = context
        .map(|c| c.environment.clone())
        .unwrap_or_else(|| std::env::vars_os().collect());
    let ephemeral = spec.ephemeral;
    args.embedded = Some(areal_server::Embedded {
        identity: identity.clone(),
        ephemeral,
        cwd: spec.launch_cwd.clone(),
        homedir: context.map_or_else(std::env::home_dir, |c| c.homedir.clone()),
        environment,
        stop: stop.clone(),
        ready,
    });
    let lifetime = lifetime.map(OwnerLifetime::duplicate).transpose()?;
    let (done, completion) = watch::channel(None);
    let (published, publication) = oneshot::channel::<Arc<dyn EnginePort>>();
    let mut task = tokio::spawn({
        let stop = stop.clone();
        let generation = generation.clone();
        async move {
            let _lease = lease;
            let run = areal_server::run(args);
            tokio::pin!(run);
            let owner = async {
                if let Some(lifetime) = lifetime {
                    let _ = lifetime.closed().await;
                } else {
                    std::future::pending::<()>().await;
                }
            };
            let lifetime = async {
                let Ok(_port) = publication.await else {
                    return;
                };
                tokio::select! {_=owner=>{},_=stop.cancelled()=>{}}
            };
            let result = tokio::select! {
                result=&mut run=>result,
                _=lifetime=>{stop.cancel();run.await}
            };
            PROJECTS.lock().unwrap().remove(&generation);
            done.send_replace(Some(result.is_ok()));
            result
        }
    });
    let port = tokio::select! {
        result=&mut task=>{result??;anyhow::bail!("Engine stopped during launch")},
        result=receive=>match result{Ok(port)=>port,Err(_)=>{task.await??;anyhow::bail!("Engine failed to open")}}
    };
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
    storage::write(&directory.join("components.json"), &spec.components)?;
    storage::write(&directory.join("service.json"), &service)?;
    PROJECTS.lock().unwrap().insert(
        generation,
        Arc::new(Instance {
            service: service.clone(),
            port: Arc::downgrade(&port),
            stop,
            done: completion,
        }),
    );
    published
        .send(port)
        .map_err(|_| anyhow::anyhow!("Engine closed before publication"))?;
    guard.disarm();
    Ok(service)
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
            } else {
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
                receipt.cleanup_confirmed = clean;
                if clean {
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
