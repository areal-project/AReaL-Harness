//! 安装来自显式管理请求或本机桌面预取。普通解析、工具枚举和会话请求不会触发下载。
use super::*;
use runtime_store::{Install, Store, Trust};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::server) enum Phase {
    #[default]
    Missing,
    Installing,
    Verified,
    Starting,
    Ready,
    Draining,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::server) enum Reason {
    Cancelled,
    Incompatible,
    Revoked,
    Blocked,
    Failed,
}
impl Reason {
    fn from_error(error: &anyhow::Error) -> Self {
        match error.to_string().as_str() {
            "cancelled" => Self::Cancelled,
            "incompatible" => Self::Incompatible,
            "revoked" => Self::Revoked,
            "blocked" | "FORBIDDEN" => Self::Blocked,
            _ => Self::Failed,
        }
    }
}
#[derive(Clone, Default, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::server) struct Snapshot {
    pub phase: Phase,
    pub reason: Option<Reason>,
    pub digest: Option<String>,
    pub version: Option<String>,
    pub bytes: u64,
    pub expanded_bytes: u64,
    pub received: u64,
    pub restart_required: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependency: Option<Dependency>,
}
#[derive(Clone, Debug, serde::Serialize)]
pub(in crate::server) struct Dependency {
    pub code: &'static str,
    pub action: &'static str,
}
impl Snapshot {
    pub(super) fn installing(&mut self, pin: &str, version: &str, bytes: u64, expanded_bytes: u64) {
        *self = Self {
            phase: Phase::Installing,
            digest: Some(pin.into()),
            version: Some(version.into()),
            bytes,
            expanded_bytes,
            ..Default::default()
        };
    }
    pub(super) fn verified(&mut self, pin: &str, version: &str, bytes: u64, expanded_bytes: u64) {
        self.installing(pin, version, bytes, expanded_bytes);
        self.received = bytes;
        self.phase = Phase::Verified;
    }
}
pub(super) type Status = watch::Sender<Snapshot>;
type Completion = watch::Receiver<Option<Result<(), Reason>>>;
struct RuntimeOperation {
    id: String,
    cancel: CancellationToken,
    download: bool,
    silent: bool,
    joined: Vec<(String, String)>,
}
pub(super) struct Lifecycle {
    pub status: Status,
    #[cfg(test)]
    pub executable: RefCell<Option<std::path::PathBuf>>,
    operation: RefCell<Option<RuntimeOperation>>,
    flight: RefCell<Option<(Completion, CancellationToken)>>,
    #[cfg(test)]
    pub trust: RefCell<Option<Trust>>,
    #[cfg(test)]
    pub download: RefCell<Option<Value>>,
}
impl Default for Lifecycle {
    fn default() -> Self {
        Self {
            #[cfg(test)]
            executable: Default::default(),
            status: watch::channel(Snapshot::default()).0,
            flight: Default::default(),
            operation: Default::default(),
            #[cfg(test)]
            trust: Default::default(),
            #[cfg(test)]
            download: Default::default(),
        }
    }
}
fn bundled_sibling_for_recovery(
    executable: Result<std::path::PathBuf, std::io::Error>,
) -> Option<bool> {
    executable
        .ok()
        .map(|path| !matches!(bundled::sibling(&path), Ok(None)))
}

fn recovery_action(
    state: &Snapshot,
    overridden: bool,
    sibling: Option<bool>,
    can_manage: bool,
) -> Option<&'static str> {
    match state.phase {
        Phase::Draining if state.restart_required => Some("restartHost"),
        Phase::Missing if overridden || sibling.is_none() => Some("unavailable"),
        Phase::Missing if sibling == Some(true) => Some("repairBundle"),
        Phase::Missing if can_manage => Some("provisionStore"),
        Phase::Missing => Some("unavailable"),
        _ => None,
    }
}

impl BrowserService {
    pub(super) fn executable(&self) -> std::io::Result<std::path::PathBuf> {
        #[cfg(test)]
        if let Some(path) = self.lifecycle.executable.borrow().as_ref() {
            return path.canonicalize();
        }
        std::env::current_exe()?.canonicalize()
    }

    fn store(&self, host: &Host) -> Result<Option<Store>> {
        #[cfg(test)]
        if let Some(trust) = self.lifecycle.trust.borrow().clone() {
            return Ok(Some(Store::new(&host.home, trust)));
        }
        Ok(Trust::compiled()?.map(|t| Store::new(&host.home, t)))
    }
    pub fn runtime_status(&self) -> Snapshot {
        let mut status = self.lifecycle.status.borrow().clone();
        if status.phase == Phase::Missing {
            status.dependency = Some(Dependency {
                code: "BROWSER_DEPENDENCY_MISSING",
                action: "prefetch",
            });
        }
        status
    }
    fn failed(&self, reason: Reason) {
        self.lifecycle.status.send_modify(|s| {
            if s.phase != Phase::Draining {
                s.phase = Phase::Missing;
                s.reason = Some(reason);
            }
        });
    }
    pub fn init(&self, host: &Rc<Host>) {
        self.router
            .configure(&host.home.join("host/browser-provider.json"));
        if let Err(error) = self.activate(host) {
            self.failed(Reason::from_error(&error));
        }
    }
    fn activate(&self, host: &Rc<Host>) -> Result<()> {
        if self.deployment.get().is_some() {
            return self.deployment()?.current();
        }
        ensure!(self.runtime_status().phase != Phase::Draining, "blocked");
        let Some(deployment) = Deployment::load(host, || {
            self.store(host)?
                .map(|store| store.activate(&self.lifecycle.status))
                .transpose()
                .map(Option::flatten)
        })?
        else {
            return Ok(());
        };
        let generation = deployment.generation;
        let version = deployment
            .bundled
            .as_ref()
            .and_then(|bundled| bundled.version())
            .map(str::to_owned);
        self.deployment
            .set(deployment)
            .map_err(|_| anyhow::anyhow!("blocked"))?;
        self.lifecycle.status.send_modify(|s| {
            s.phase = Phase::Ready;
            s.reason = None;
            if let Some(version) = version {
                s.version = Some(version);
            }
        });
        let owner = host.identity.generation.clone();
        let weak = Rc::downgrade(host);
        tokio::task::spawn_local(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(200)).await;
                let Some(host) = weak.upgrade() else { break };
                let service = host.browsers();
                let Ok(deployment) = service.deployment() else {
                    break;
                };
                if host.identity.generation != owner || deployment.generation != generation {
                    break;
                }
                if deployment.alive().await.is_err() {
                    if service.runtime_status().phase == Phase::Ready {
                        service.lost(&host);
                    }
                    break;
                }
                host.retire_stale_standby();
            }
        });
        Ok(())
    }

    pub fn runtime_projection(&self, host: &Host, manage: bool, warning: bool) -> Result<Value> {
        let state = self.runtime_status();
        let mut value = json!(&state);
        value.as_object_mut().unwrap().retain(|_, v| !v.is_null());
        value["canManage"] = json!(false);
        value["schedulePreflight"] = json!(warning && state.phase == Phase::Missing);
        value["installedVersions"] = json!([]);
        if let Some(store) = self.store(host)? {
            value["canManage"] = json!(manage);
            // 介质验证前仅提供容量估计，签名描述符中的精确上限优先。
            if state.bytes == 0 {
                value["bytes"] = json!(193 * 1024 * 1024);
                value["expandedBytes"] = json!(466 * 1024 * 1024);
            }
            if state.phase != Phase::Ready || state.digest.is_some() {
                value["digest"] = json!(store.pin());
            }
            if !matches!(
                state.phase,
                Phase::Installing | Phase::Starting | Phase::Verified
            ) {
                value["installedVersions"] = json!(store.versions()?);
            }
        }
        if let Some(op) = &*self.lifecycle.operation.borrow() {
            value["operationId"] = json!(op.id);
        }
        if value.get("dependency").is_some() {
            value["dependency"]["command"] = json!("areal-harness browser runtime install");
        }
        // 和 provision 的安装条件一致。损坏或不合法的随包目录同样不能回退到外部安装。
        let missing = state.phase == Phase::Missing;
        let overridden = missing && Deployment::overridden(host).unwrap_or(true);
        let sibling = if missing && !overridden {
            bundled_sibling_for_recovery(self.executable())
        } else {
            None
        };
        if let Some(action) =
            recovery_action(&state, overridden, sibling, value["canManage"] == true)
        {
            value["recoveryAction"] = json!(action);
        }
        Ok(value)
    }
    pub fn cancel_runtime(&self, id: &str) -> Result<()> {
        let operation = self.lifecycle.operation.borrow();
        let op = operation
            .as_ref()
            .filter(|op| op.id == id)
            .context("RESYNC_REQUIRED")?;
        op.cancel.cancel();
        Ok(())
    }
    pub(super) fn runtime_busy(&self) -> bool {
        self.lifecycle.operation.borrow().is_some()
    }
    pub fn prune_runtime(&self, host: &Host) -> Result<()> {
        let _activity = self.begin_command();
        self.store(host)?.context("blocked")?.clear_old()
    }
    pub fn can_prefetch(&self, host: &Host) -> Result<bool> {
        let status = self.runtime_status();
        if status.phase != Phase::Missing
            || status.reason.is_some()
            || status.restart_required
            || self.store(host)?.is_none()
        {
            return Ok(false);
        }
        #[cfg(test)]
        if self.lifecycle.download.borrow().is_some() {
            return Ok(true);
        }
        Ok(runtime_store::media::configured_urls(None).is_ok())
    }
    pub fn start_runtime(
        &self,
        host: &Rc<Host>,
        id: String,
        params: Value,
        digest: String,
    ) -> Result<()> {
        let download = params.get("archive").is_none();
        if let Some(active) = self.lifecycle.operation.borrow_mut().as_mut() {
            // 附着者不改变原介质或取消标识。每个持久准入都随原操作一起结算。
            ensure!(download && active.download, "blocked");
            active.silent &= params["trigger"] == "desktopPrefetch";
            active.joined.push((id, digest));
            return Ok(());
        }
        if params.get("trigger").is_some() {
            ensure!(self.can_prefetch(host)?, "blocked");
        }
        ensure!(
            self.store(host)?.is_some() && self.runtime_status().phase == Phase::Missing,
            "blocked"
        );
        let cancel = CancellationToken::new();
        self.lifecycle.operation.replace(Some(RuntimeOperation {
            id: id.clone(),
            cancel: cancel.clone(),
            download,
            silent: params["trigger"] == "desktopPrefetch",
            joined: Vec::new(),
        }));
        self.lifecycle.status.send_replace(Snapshot {
            phase: Phase::Installing,
            ..Default::default()
        });
        let host = host.clone();
        tokio::task::spawn_local(async move {
            let service = host.browsers();
            // 仅替换本测试 Host 的下载介质，保留安装准入、验签和热激活路径。
            #[cfg(test)]
            let params = if params.get("archive").is_none() {
                service.lifecycle.download.take().unwrap_or(params)
            } else {
                params
            };
            let outcome = match Install::from_input(&host, params, cancel).await {
                Ok(request) => service.install_runtime(&host, request).await,
                Err(e) => Err(Reason::from_error(&e)),
            };
            if let Err(reason) = outcome {
                eprintln!("browser.runtime stage=provision outcome={reason:?}");
                if service
                    .lifecycle
                    .operation
                    .borrow()
                    .as_ref()
                    .is_some_and(|op| op.silent)
                    && reason != Reason::Cancelled
                {
                    service.lifecycle.status.send_modify(|s| {
                        if s.phase != Phase::Draining {
                            *s = Snapshot::default();
                        }
                    });
                } else {
                    service.failed(reason);
                }
            }
            if let Some(op) = service.lifecycle.operation.take() {
                for (joined, digest) in op.joined {
                    let _ = host.finish_runtime(&joined, &digest, outcome.is_ok());
                }
            }
            let _ = host.finish_runtime(&id, &digest, outcome.is_ok());
        });
        Ok(())
    }

    pub async fn install_runtime(&self, host: &Rc<Host>, request: Install) -> Result<(), Reason> {
        host.admission().map_err(|_| Reason::Blocked)?;
        if self.runtime_status().phase == Phase::Draining {
            return Err(Reason::Blocked);
        }
        if self.deployment.get().is_some() {
            return self
                .deployment()
                .and_then(Deployment::current)
                .map_err(|_| Reason::Blocked);
        }
        let mut result = {
            let mut flight = self.lifecycle.flight.borrow_mut();
            if let Some((rx, _)) = &*flight {
                rx.clone()
            } else {
                let (tx, rx) = watch::channel(None);
                *flight = Some((rx.clone(), request.cancel.clone()));
                let host = host.clone();
                tokio::task::spawn_local(async move {
                    let service = host.browsers();
                    let outcome = service
                        .provision(&host, request)
                        .await
                        .map_err(|e| Reason::from_error(&e));
                    if let Err(reason) = outcome
                        && service.lifecycle.operation.borrow().is_none()
                    {
                        service.failed(reason);
                    }
                    service.lifecycle.flight.borrow_mut().take();
                    tx.send_replace(Some(outcome));
                });
                rx
            }
        };
        result.changed().await.map_err(|_| Reason::Failed)?;
        let outcome = *result.borrow();
        outcome.ok_or(Reason::Failed)?
    }
    async fn provision(&self, host: &Rc<Host>, request: Install) -> Result<()> {
        let generation = host.identity.generation.clone();
        host.admission()?;
        ensure!(
            !Deployment::overridden(host)? && bundled::sibling(&self.executable()?)?.is_none(),
            "blocked"
        );
        let store = self.store(host)?.context("blocked")?;
        let status = self.lifecycle.status.clone();
        let cancel = request.cancel.clone();
        tokio::task::spawn_blocking(move || store.install(&request, &status)).await??;
        host.admission()?;
        ensure!(!cancel.is_cancelled(), "cancelled");
        ensure!(
            host.identity.generation == generation
                && self.runtime_status().phase != Phase::Draining,
            "blocked"
        );
        self.activate(host)?;
        ensure!(self.enabled(), "blocked");
        let projects = host
            .slots
            .borrow()
            .iter()
            .filter(|(_, slot)| slot.state == "ready")
            .map(|(p, _)| p.clone())
            .collect::<Vec<_>>();
        for project in projects {
            host.schedules
                .connections
                .frontend_project_ready(host, &project);
        }
        Ok(())
    }
    fn lost(&self, host: &Host) {
        self.lifecycle.status.send_modify(|s| {
            s.phase = Phase::Draining;
            s.reason = Some(Reason::Failed);
            s.restart_required = true;
        });
        for page in self.pages.take().values() {
            page.fail();
        }
        for client in self.clients.borrow().values() {
            *client.subscriptions.borrow_mut() = Subscriptions::default();
        }
        for (project, lease) in self.leases.take() {
            let _ = host
                .schedules
                .connections
                .workbench_detach(host, &project, &lease);
        }
        let _ = self.stop_provider();
    }
    pub fn stop_provider(&self) -> Result<()> {
        self.lifecycle
            .status
            .send_modify(|s| s.phase = Phase::Draining);
        if let Some(op) = &*self.lifecycle.operation.borrow() {
            op.cancel.cancel();
        }
        if let Some((_, cancel)) = &*self.lifecycle.flight.borrow() {
            cancel.cancel();
        }
        if let Some(provider) = self.deployment.get().and_then(|d| d.bundled.as_ref()) {
            provider.stop()?;
        }
        Ok(())
    }
}

#[test]
fn recovery_current_exe_failure_is_fail_closed() {
    let sibling = bundled_sibling_for_recovery(Err(std::io::Error::other("moved executable")));
    assert_eq!(
        recovery_action(&Snapshot::default(), false, sibling, true),
        Some("unavailable")
    );
}

#[test]
fn recovery_follows_deployment_precedence_and_worker_loss() {
    let mut state = Snapshot::default();
    for (overridden, sibling, manage, action) in [
        (false, true, true, "repairBundle"),
        (false, true, false, "repairBundle"),
        (false, false, true, "provisionStore"),
        (false, false, false, "unavailable"),
        (true, true, true, "unavailable"),
    ] {
        assert_eq!(
            recovery_action(&state, overridden, Some(sibling), manage),
            Some(action)
        );
    }
    state.phase = Phase::Ready;
    assert_eq!(recovery_action(&state, false, Some(true), true), None);
    state.phase = Phase::Draining;
    state.restart_required = true;
    assert_eq!(
        recovery_action(&state, false, Some(true), true),
        Some("restartHost")
    );
}
