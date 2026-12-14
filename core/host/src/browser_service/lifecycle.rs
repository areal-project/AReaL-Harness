//! 安装只由显式的本机管理入口调用。普通解析、工具枚举和会话请求不会触发下载。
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
pub(super) struct Lifecycle {
    pub status: Status,
    flight: RefCell<Option<(Completion, CancellationToken)>>,
    #[cfg(test)]
    pub trust: RefCell<Option<Trust>>,
}
impl Default for Lifecycle {
    fn default() -> Self {
        Self {
            status: watch::channel(Snapshot::default()).0,
            flight: Default::default(),
            #[cfg(test)]
            trust: Default::default(),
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
        if status.phase == Phase::Missing && status.reason.is_none() {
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
        self.deployment
            .set(deployment)
            .map_err(|_| anyhow::anyhow!("blocked"))?;
        self.lifecycle.status.send_modify(|s| {
            s.phase = Phase::Ready;
            s.reason = None;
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
            }
        });
        Ok(())
    }

    // Wave 3 在本机管理授权后调用。共享结果只针对本代固定摘要，调用方断开不重放安装。
    #[allow(dead_code)]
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
        if let Some((_, cancel)) = &*self.lifecycle.flight.borrow() {
            cancel.cancel();
        }
        if let Some(provider) = self.deployment.get().and_then(|d| d.bundled.as_ref()) {
            provider.stop()?;
        }
        Ok(())
    }
}
