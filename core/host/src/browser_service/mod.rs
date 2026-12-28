//! Host 本代唯一的页面与控制权所有者。连接只持有订阅，不持有页面。
mod annotation;
mod capture;
mod profile;
mod transfer;
type FeatureFuture<'a> = std::pin::Pin<Box<dyn Future<Output = Result<Value>> + 'a>>;
type Handler = for<'a> fn(&'a Host, &'a Page, &'a Value, &'a Value) -> FeatureFuture<'a>;

pub(super) struct Feature {
    pub enabled: bool,
    pub validate: fn(&Value) -> Result<()>,
    pub handle: Handler,
    pub event: fn(&Value) -> Option<Value>,
}
pub(super) fn feature(group: &str) -> Option<&'static Feature> {
    match group {
        "browserAnnotationV1" => Some(&annotation::FEATURE),
        "browserTransferV1" => Some(&transfer::FEATURE),
        "browserProfileV1" => Some(&profile::FEATURE),
        _ => None,
    }
}

mod bundled;
mod verified_binaries;
use verified_binaries::VerifiedBinaries;
mod control;
mod router;
pub(super) use router::{BrowserProvider, PendingPageBind};
mod crash_tail;
mod lifecycle;
mod provider;
pub(super) mod runtime_store;
mod session;
mod standby;

use super::Host;
use anyhow::{Context, Result, ensure};
pub(super) use capture::Streams;
pub(super) use provider::Deployment;
use serde_json::{Value, json};
pub(super) use session::Subscriptions;
use std::{
    cell::{OnceCell, RefCell},
    collections::BTreeMap,
    rc::Rc,
    time::Duration,
};
use uuid::Uuid;

#[derive(Clone)]
pub(super) struct ClientEntry {
    pub interactive: bool,
    pub desktop: Option<super::loopback::DesktopTicket>,
    pub frames: bool,
    pub subscriptions: Rc<RefCell<Subscriptions>>,
    pub methods: Vec<&'static str>,
}

pub(super) struct Profile {
    pub id: String,
    pub generation: std::cell::Cell<u64>,
    pub exclusive: std::sync::Arc<tokio::sync::Mutex<()>>,
}

#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "camelCase")]
pub(super) enum Permission {
    Observe,
    View,
    Submit,
    Browse,
    Capture,
    Manage,
    LocalHuman,
    DesktopInput,
    InteractiveCapture,
}
pub(super) type Permissions = std::collections::BTreeSet<Permission>;

pub(super) fn request_permissions(method: &str, params: &Value) -> Permissions {
    let op = params["op"].as_str().unwrap_or(method);
    let mut required = permissions(method, op, params["frames"] == true);
    if capture::interactive_request(method, params) {
        required.extend([Permission::LocalHuman, Permission::InteractiveCapture]);
    }
    required
}

pub(super) fn is_read(method: &str) -> bool {
    matches!(
        method,
        "browser.check"
            | "browser.session.subscribe"
            | "browser.annotation.query"
            | "browser.profile.query"
    )
}

pub(super) fn permissions(method: &str, op: &str, frames: bool) -> Permissions {
    use Permission::*;
    let mut required = Permissions::from([Observe, View]);
    if !is_read(method) {
        required.extend([Submit, Browse]);
    }
    if method == "browser.page.command" && op == "input" {
        required.extend([LocalHuman, DesktopInput]);
    }
    if frames || method == "browser.capture" || op == "captureStyleTrialAfter" {
        required.insert(Capture);
    }
    if matches!(
        op,
        "clearCache" | "clearAll" | "importChrome" | "devtools" | "standalone"
    ) {
        required.insert(Manage);
    }
    if matches!(
        op,
        "external"
            | "devtools"
            | "standalone"
            | "allowNextDownload"
            | "fileHandoff"
            | "importChrome"
            | "discoverFrames"
            | "registerDocument"
    ) {
        required.insert(LocalHuman);
    }
    required
}

#[derive(Default)]
pub(super) struct BrowserService {
    pub router: router::Router,
    pending_commands: Rc<std::cell::Cell<usize>>,
    clients: RefCell<BTreeMap<String, ClientEntry>>,
    deployment: OnceCell<Deployment>,
    lifecycle: lifecycle::Lifecycle,
    profiles: RefCell<BTreeMap<(String, String), Rc<Profile>>>,
    pages: RefCell<BTreeMap<String, Rc<Page>>>,
    standby: RefCell<standby::Standby>,
    pub leases: RefCell<BTreeMap<String, String>>,
    pub attach: tokio::sync::Mutex<()>,
}

#[derive(Clone, Default)]
pub(super) struct Authority {
    pub desktop: Option<super::loopback::DesktopTicket>,
    pub device: Option<String>,
    pub remote: Option<(String, Value, gateway_owner::TransportKind, String)>,
}
use super::gateway_owner;
pub(super) struct Page {
    authority: Authority,
    principal: String,
    project: String,
    lease: String,
    viewport: RefCell<Value>,
    tabs: RefCell<Vec<Value>>,
    state: RefCell<Value>,
    selection: RefCell<Option<Value>>,
    document: RefCell<Option<transfer::Document>>,
    capture: RefCell<Option<Value>>,
    plan: RefCell<Option<String>>,
    admission: tokio::sync::Mutex<()>,
    pub input_pending: std::cell::Cell<bool>,
    executing: std::cell::Cell<bool>,
    drained: tokio::sync::Notify,
    updates: tokio::sync::broadcast::Sender<Value>,
}
impl Authority {
    pub fn interactive(&self, host: &Host, principal: &str) -> bool {
        principal == "local-desktop"
            && self.remote.is_none()
            && self.device.is_none()
            && self
                .desktop
                .as_ref()
                .is_some_and(|ticket| ticket.current(host))
    }
}
impl Host {
    pub(super) fn browsers(&self) -> &BrowserService {
        &self.schedules.connections.browsers
    }
}
pub(super) fn uuid() -> String {
    Uuid::new_v4().to_string()
}
pub(super) fn id(s: &Value) -> Result<&str> {
    s.as_str()
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .context("INVALID_PARAMS")
}
pub(super) fn validate_uuid(s: &Value) -> Result<&str> {
    let s = id(s)?;
    ensure!(
        Uuid::parse_str(s).is_ok_and(|u| u.to_string() == s),
        "INVALID_PARAMS"
    );
    Ok(s)
}
pub(super) struct BrowserCommand(Rc<std::cell::Cell<usize>>);

impl Drop for BrowserCommand {
    fn drop(&mut self) {
        self.0.set(self.0.get() - 1);
    }
}

impl BrowserService {
    // 从第一次异步检查前计数，覆盖尚未创建页面的打开操作和断开后仍在结算的命令。
    pub fn begin_command(&self) -> BrowserCommand {
        self.pending_commands.set(self.pending_commands.get() + 1);
        BrowserCommand(self.pending_commands.clone())
    }

    pub fn blocks_idle_stop(&self) -> bool {
        self.pending_commands.get() > 0
            || self.runtime_busy()
            || self.pages.borrow().values().any(|page| {
                let state = page.state.borrow();
                page.executing.get()
                    || page.input_pending.get()
                    || (state["cleanupConfirmed"] != true
                        && state["phase"] != "closed"
                        && state["owner"] == "human")
            })
    }

    pub fn runtime_permitted(host: &Host, project: &str, service: &str, device: &str) -> bool {
        if !["observe", "submit", "manage"]
            .iter()
            .all(|cap| host.loopback.browser_permits(device, cap))
        {
            return false;
        }
        let Ok(policy) = provider::private(&host.home.join("host/browser-permissions.json")) else {
            return false;
        };
        let entry = &policy["projects"][project][format!("browser-{device}")];
        policy["hostGeneration"] == host.identity.generation
            && entry["serviceGeneration"] == service
            && entry["runtimeManage"] == true
            && entry["manage"] == true
            && host
                .slots
                .borrow()
                .get(project)
                .is_some_and(|slot| entry["workspace"] == json!(slot.registration.workspace))
    }
    pub fn enabled(&self) -> bool {
        self.deployment().and_then(Deployment::current).is_ok()
    }
    pub fn profile(&self, project: &str) -> Rc<Profile> {
        self.subject_profile(project, "local-desktop")
    }
    pub fn subject_profile(&self, project: &str, principal: &str) -> Rc<Profile> {
        // 保留项目清理的互斥边界，代次和资料标识只属于当前主体。
        let exclusive =
            (principal != "local-desktop").then(|| self.profile(project).exclusive.clone());
        self.profiles
            .borrow_mut()
            .entry((project.into(), principal.into()))
            .or_insert_with(|| {
                Rc::new(Profile {
                    id: uuid(),
                    generation: std::cell::Cell::new(1),
                    exclusive: exclusive.unwrap_or_default(),
                })
            })
            .clone()
    }
    pub fn owns(&self, project: &str) -> bool {
        self.enabled()
            && self.deployment.get().is_some_and(|d| {
                if d.candidate {
                    d.project_id == project
                } else {
                    d.bundled.is_some() || d.projects.contains_key(project)
                }
            })
    }
    pub fn deployment(&self) -> Result<&Deployment> {
        ensure!(
            self.runtime_status().phase != lifecycle::Phase::Draining,
            "PROVIDER_LOST"
        );
        self.deployment
            .get()
            .context("BROWSER_DEPENDENCY_MISSING: prefetch the browser runtime locally")
    }
    pub fn lookup(&self, page: &Value, principal: &str, project: &str) -> Result<Rc<Page>> {
        validate_uuid(&page["pageId"])?;
        let pages = self.pages.borrow();
        let current = pages
            .values()
            .find(|p| p.state.borrow()["fence"]["page"]["sessionId"] == page["sessionId"])
            .filter(|p| p.principal == principal && p.project == project)
            .context("FORBIDDEN")?;
        ensure!(
            current.state.borrow()["fence"]["page"] == *page,
            "STALE_GENERATION"
        );
        Ok(current.clone())
    }
    pub async fn admit_page(
        &self,
        page: &Rc<Page>,
        method: &str,
        input: bool,
        check: impl Fn() -> Result<()>,
        admit: impl Future<Output = Result<Value>>,
    ) -> Result<Value> {
        // 在首次等待前接管预留页。准入失败或调用者断开时尚未向浏览器派发。
        struct Reservation<'a>(&'a BrowserService, Option<&'a Rc<Page>>);
        impl Drop for Reservation<'_> {
            fn drop(&mut self) {
                if let Some(page) = self.1 {
                    self.0.remove(page)
                }
            }
        }
        let mut reservation = Reservation(self, (method == "browser.session.open").then_some(page));
        let _guard = page.admission.lock().await;
        check()?;
        let record = admit.await?;
        check()?;
        if input {
            page.input_pending.set(true)
        } else {
            page.begin(method)
        }
        // 调用者在同一次轮询中把已准入的命令转交给独立任务。
        reservation.1 = None;
        Ok(record)
    }
    pub fn reserve(
        &self,
        principal: &str,
        project: &str,
        lease: String,
        authority: Authority,
        params: &Value,
    ) -> Result<Rc<Page>> {
        self.reserve_page(
            principal,
            project,
            lease,
            authority,
            params,
            self.deployment()?.generation,
        )
    }

    fn reserve_page(
        &self,
        principal: &str,
        project: &str,
        lease: String,
        authority: Authority,
        params: &Value,
        generation: Uuid,
    ) -> Result<Rc<Page>> {
        let page_id = uuid();
        let page = json!({"target":params["target"],"sessionId":uuid(),"pageId":page_id,"providerGeneration":generation});
        let fence = json!({"page":page,"pageGeneration":1,"documentGeneration":1,"controlEpoch":1});
        let mut pages = self.pages.borrow_mut();
        pages.retain(|_, p| p.state.borrow()["cleanupConfirmed"] != true);
        ensure!(pages.len() < 32, "LIMIT_EXCEEDED");
        ensure!(
            !pages.values().any(|p| p.project == project
                && p.state.borrow()["fence"]["page"]["target"]["threadId"]
                    == params["target"]["threadId"]),
            "CONTROL_BUSY"
        );
        let page = Rc::new(Page {
            authority,
            principal: principal.into(),
            project: project.into(),
            lease,
            viewport: RefCell::new(params["viewport"].clone()),
            tabs: RefCell::new(vec![page]),
            state: RefCell::new(
                json!({"fence":fence,"revision":0,"owner":"transferring","phase":"draining","cleanupConfirmed":false}),
            ),
            capture: Default::default(),
            selection: Default::default(),
            document: Default::default(),
            plan: Default::default(),
            admission: Default::default(),
            input_pending: Default::default(),
            executing: Default::default(),
            drained: Default::default(),
            updates: tokio::sync::broadcast::channel(32).0,
        });
        pages.insert(page_id, page.clone());
        Ok(page)
    }
}
pub(super) struct Client<'a> {
    service: &'a BrowserService,
    connection: String,
    pub frames: bool,
    pub subscriptions: Rc<RefCell<Subscriptions>>,
}
impl Drop for Client<'_> {
    fn drop(&mut self) {
        self.service.clients.borrow_mut().remove(&self.connection);
    }
}
impl BrowserService {
    pub fn connect(
        &self,
        connection: &str,
        frames: bool,
        methods: Vec<&'static str>,
    ) -> Client<'_> {
        self.connect_with_ticket(connection, frames, methods, None)
    }
    pub fn connect_with_ticket(
        &self,
        connection: &str,
        frames: bool,
        methods: Vec<&'static str>,
        desktop: Option<super::loopback::DesktopTicket>,
    ) -> Client<'_> {
        let subscriptions = Rc::new(RefCell::new(Subscriptions::default()));
        self.clients.borrow_mut().insert(
            connection.into(),
            ClientEntry {
                interactive: false,
                desktop,
                frames,
                subscriptions: subscriptions.clone(),
                methods,
            },
        );
        Client {
            service: self,
            connection: connection.into(),
            frames,
            subscriptions,
        }
    }
    pub fn enable_interactive(&self, connection: &str, host: &Host) -> bool {
        let mut clients = self.clients.borrow_mut();
        let Some(client) = clients.get_mut(connection) else {
            return false;
        };
        client.interactive = client
            .desktop
            .as_ref()
            .is_some_and(|ticket| ticket.bound(host, connection));
        client.interactive
    }
    pub fn client(&self, connection: &str) -> Option<ClientEntry> {
        self.clients.borrow().get(connection).cloned()
    }
    pub fn remove(&self, page: &Rc<Page>) {
        self.pages.borrow_mut().retain(|_, v| !Rc::ptr_eq(v, page));
    }
}

// 意图只在 Host 内存内随已准入任务移动，不能通过传输或回执再提交。
pub(super) struct Intent {
    connection: String,
    expires: std::time::Instant,
    binding: String,
}
impl Intent {
    fn digest(
        page: &Page,
        method: &str,
        params: &Value,
        command: &str,
        connection: &str,
    ) -> String {
        areal_local_service::storage::digest(
            json!([
                connection,
                page.principal,
                page.project,
                page.lease,
                page.snapshot()["fence"],
                method,
                params["op"],
                params,
                command
            ])
            .to_string()
            .as_bytes(),
        )
    }
    pub fn mint(
        page: &Page,
        method: &str,
        params: &Value,
        command: &str,
        connection: &str,
    ) -> Self {
        Self {
            connection: connection.into(),
            expires: std::time::Instant::now()
                + Duration::from_secs(if method == "browser.session.open" {
                    35
                } else {
                    15
                }),
            binding: Self::digest(page, method, params, command, connection),
        }
    }
    fn verify(
        &self,
        host: &Host,
        page: &Page,
        method: &str,
        params: &Value,
        command: &str,
    ) -> Result<()> {
        if capture::interactive_request(method, params) {
            ensure!(
                host.browsers()
                    .client(&self.connection)
                    .is_some_and(|client| {
                        client.interactive
                            && client
                                .desktop
                                .is_some_and(|ticket| ticket.bound(host, &self.connection))
                    }),
                "FORBIDDEN"
            );
        }
        ensure!(
            std::time::Instant::now() < self.expires
                && (host.browsers().deployment()?.candidate
                    || host
                        .browsers()
                        .client(&self.connection)
                        .is_some_and(|c| c.methods.contains(&method)))
                && self.binding == Self::digest(page, method, params, command, &self.connection),
            "FORBIDDEN"
        );
        Ok(())
    }
}

#[cfg(test)]
mod stop_tests {
    use super::*;
    use crate::server::{Stop, StopStrategy};

    async fn stop(host: &Host, strategy: StopStrategy) -> Value {
        host.stop_host(Stop {
            request_id: uuid(),
            expected_generation: host.identity.generation.clone(),
            strategy,
            suppress_scheduling: true,
            project_id: None,
            service_generation: None,
        })
        .await
        .unwrap()
    }

    fn reserve(service: &BrowserService) -> Result<Rc<Page>> {
        service.reserve_page(
            "local-desktop",
            "project",
            "lease".into(),
            Authority::default(),
            &json!({"target":{"threadId":"thread"}}),
            Uuid::new_v4(),
        )
    }

    async fn persist(host: &Host, method: &str) -> Result<Value> {
        let entry = json!({"method":method,"operationId":uuid(),"params":{}});
        host.journal
            .native_admit("project", entry.clone(), false)
            .await?;
        Ok(entry)
    }

    #[tokio::test]
    async fn r2_cancelled_open_releases_unstarted_page() -> Result<()> {
        let root = tempfile::tempdir()?;
        let host = crate::server::schedules::tests::fixture(root.path());
        let service = host.browsers();
        let page = reserve(service)?;
        let method = "browser.session.open";
        host.journal.native_revision("project").await?;
        let (entered, release) = crate::journal::pause_next_write();
        {
            let admission =
                service.admit_page(&page, method, false, || Ok(()), persist(&host, method));
            tokio::pin!(admission);
            tokio::select! { _ = &mut admission => panic!("unexpected admission"), result = entered => result? }
            assert!(reserve(service).is_err());
        }
        release.send(())?;
        assert_eq!(host.journal.pending_read("project").await?.len(), 1);
        let next = reserve(service)?;
        assert!(!Rc::ptr_eq(&page, &next));
        Ok(())
    }
    #[tokio::test]
    async fn r2_page_preconditions_exclude_concurrent_commands() -> Result<()> {
        let root = tempfile::tempdir()?;
        let host = crate::server::schedules::tests::fixture(root.path());
        let service = host.browsers();
        let page = reserve(service)?;
        page.state.borrow_mut()["phase"] = json!("ready");
        let fence = page.snapshot()["fence"].clone();
        let method = "browser.control.take";
        let write = || {
            service.admit_page(
                &page,
                method,
                false,
                || page.validate(&fence),
                persist(&host, method),
            )
        };
        let (first, second) = tokio::join!(biased;write(),write());
        first?;
        assert_eq!(second.unwrap_err().to_string(), "STALE_EPOCH");
        assert_eq!(page.snapshot()["fence"]["controlEpoch"], 2);
        assert_eq!(host.journal.pending_read("project").await?.len(), 1);
        Ok(())
    }
    #[tokio::test]
    async fn r2_page_revalidates_authority_after_durable_admission() -> Result<()> {
        let root = tempfile::tempdir()?;
        let host = crate::server::schedules::tests::fixture(root.path());
        let service = host.browsers();
        let page = reserve(service)?;
        let allowed = std::cell::Cell::new(true);
        let before = page.snapshot();
        let method = "browser.close";
        let result = service
            .admit_page(
                &page,
                method,
                false,
                || {
                    ensure!(allowed.get(), "FORBIDDEN");
                    Ok(())
                },
                async {
                    let entry = persist(&host, method).await?;
                    allowed.set(false);
                    Ok(entry)
                },
            )
            .await;
        assert_eq!(result.unwrap_err().to_string(), "FORBIDDEN");
        assert_eq!(page.snapshot(), before);
        Ok(())
    }
    #[tokio::test]
    async fn human_page_open_and_command_each_block_idle_but_closed_pages_and_cancel_do_not() {
        for activity in ["human", "open", "command", "closed", "cancel"] {
            let root = tempfile::tempdir().unwrap();
            let host = crate::server::schedules::tests::fixture(root.path());
            let service = host.browsers();
            let _opening = (activity == "open").then(|| service.begin_command());
            if activity != "open" {
                let page = service
                    .reserve_page(
                        "local-desktop",
                        "project",
                        "test".into(),
                        Authority::default(),
                        &json!({"target":{"threadId":"t"}}),
                        Uuid::new_v4(),
                    )
                    .unwrap();
                let mut state = page.state.borrow_mut();
                state["owner"] = json!(if activity == "command" {
                    "agent"
                } else {
                    "human"
                });
                state["phase"] = json!(if activity == "closed" {
                    "closed"
                } else {
                    "ready"
                });
                state["cleanupConfirmed"] = json!(activity == "closed");
                page.executing.set(activity == "command");
            }
            let receipt = stop(
                &host,
                if activity == "cancel" {
                    StopStrategy::Cancel
                } else {
                    StopStrategy::IfIdle
                },
            )
            .await;
            if matches!(activity, "closed" | "cancel") {
                assert_eq!(receipt["state"], "completed", "{receipt}");
            } else {
                assert_eq!(receipt["state"], "blocked", "{receipt}");
                assert_eq!(receipt["hostBlocked"], true);
                assert_eq!(receipt["projects"], json!([]));
                assert!(
                    receipt["message"]
                        .as_str()
                        .unwrap()
                        .contains("activeBrowserPages")
                );
                let diagnostic = host.project_stop_diagnostic("host.stop", receipt).unwrap();
                assert_eq!(diagnostic["stopDiagnostic"]["category"], "activeWork");
                host.admission().unwrap();
            }
        }
    }
}
