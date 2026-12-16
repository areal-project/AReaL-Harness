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
    joined: Vec<(String, String)>,
}
pub(super) struct Lifecycle {
    pub status: Status,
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
impl BrowserService {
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
            value["dependency"]["command"] = json!("areal browser runtime install");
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
    pub fn prune_runtime(&self, host: &Host) -> Result<()> {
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
            let outcome = match Install::from_input(params, cancel).await {
                Ok(request) => service.install_runtime(&host, request).await,
                Err(e) => Err(Reason::from_error(&e)),
            };
            if let Err(reason) = outcome {
                service.failed(reason);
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
                    if let Err(reason) = outcome {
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
            !Deployment::overridden(host)?
                && bundled::sibling(&std::env::current_exe()?.canonicalize()?)?.is_none(),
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
