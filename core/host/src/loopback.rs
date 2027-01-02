#[path = "web_http.rs"]
mod http;
#[path = "scoped_surface.rs"]
pub(super) mod scoped;
use super::{Host, gateway_owner::session::Composer, swarm};
use crate::{VERSION, wire};
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use areal_protocol::host as protocol;
use areal_protocol::host::{
    LocalWebTicketParams, LocalWebTicketResult, LoopbackEndpoint, LoopbackHelloParams,
    RemoteMethodLane,
};
use bytes::Bytes;
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{Request, Response, body::Incoming, service::service_fn};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, VecDeque},
    convert::Infallible,
    io::Read,
    path::{Path, PathBuf},
    rc::Rc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::oneshot,
    task::JoinSet,
    time::Instant,
};
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{
        Message,
        protocol::{Role, WebSocketConfig},
    },
};
use tokio_util::{sync::CancellationToken, task::AbortOnDropHandle};

const METHODS: &[&str] = &[
    "side.start",
    "side.send",
    "side.create",
    "side.close",
    "side.recover",
    "side.openOwned",
    "side.closeOwned",
    "side.list",
    "side.context",
    "resources.command",
    "resources.status",
    "resources.prepareCreator",
    "projectless.command",
    "worktree.project.add",
    "plugins.importArchive",
    "workspace.resolve",
    "workspace.command",
    "native.receipt",
    "web.mintSurfaceBootstrap",
    "web.redeemSurfaceBootstrap",
    "web.revokeSurfaceBootstrap",
    "web.surfaceSession",
    "browser.runtime.status",
    "browser.runtime.install",
    "browser.runtime.import",
    "browser.runtime.cancel",
    "browser.runtime.prune",
    "host.status",
    "diagnostics.healthSummary",
    "shell.subscribe",
    "shell.unsubscribe",
    "session.open",
    "session.watch",
    "session.openPersisted",
    "session.history",
    "subscription.close",
    "artifact.read",
];
// 桌面票据连接协商 gui-write-v1 后可用；沿用远程封装，由 Gateway 的本机主体执行。
const BROWSER_WRITES: &[&str] = &[
    "browser.session.open",
    "browser.control.take",
    "browser.control.release",
    "browser.close",
    "browser.capture",
    "browser.select",
    "browser.page.command",
    "browser.annotation.command",
    "browser.transfer.command",
    "browser.profile.command",
];
use super::gateway_owner::{CATALOG_METHODS, DEFERRED_METHODS};
const WRITE_METHODS: &[&str] = &[
    "session.create",
    "session.send",
    "session.control",
    "turn.stop",
    "interaction.respond",
    "task.pause",
    "task.question.reply",
    "task.read",
    "task.question.read",
    "review.read",
    "attention.read",
    "project.models",
    "project.activate",
    "command.read",
    "attachment.upload",
    "attachment.read",
    "worktree.project.add",
    "analytics.activity",
    "analytics.import",
    "analytics.read",
    "analytics.sync",
    "library.command",
    "worktree.read",
    "schedules.list",
    "schedules.read",
    "schedules.runHistory",
    "schedules.subscribe",
    "schedules.unsubscribe",
    "schedules.create",
    "schedules.edit",
    "schedules.pause",
    "schedules.resume",
    "schedules.runNow",
    "schedules.stop",
    "schedules.delete",
    "schedules.receipt",
    "tasks.read",
    "trajectory.read",
    "trajectory.command",
    "feedback.read",
    "feedback.command",
    "manage.read",
    "manage.command",
    "providers.read",
    "providers.command",
    "plugins.read",
    "plugins.command",
    "bots.read",
    "bots.command",
    "diagnostics.collect",
    "diagnostics.healthSummary",
    "worktree.command",
    "desktop.command",
];
const TTL: Duration = Duration::from_secs(30);
const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_TICKETS: usize = 64;
const MAX_CONNECTIONS: usize = 32;
const MAX_WATCHED: usize = 4;
const MAX_PENDING_COMMANDS: usize = 16;
const MAX_PENDING_QUERIES: usize = 16;
const MAX_PENDING_RECOVERY: usize = 4;
const NSH_ORIGIN: &str = "areal-nsh://app";
const ELECTRON_ORIGIN: &str = "areal-ui://app";
type Socket = WebSocketStream<TokioIo<hyper::upgrade::Upgraded>>;
#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BrowserBinding {
    host_id: String,
    port: u16,
}

pub(super) fn ui_root(bin: &Path) -> Option<PathBuf> {
    if let Some(resources) = crate::staged_runtime::resources() {
        crate::staged_runtime::verify_group("web").ok()?;
        return Some(resources.join("web"));
    }
    let configured = std::env::var_os("AREAL_WEB_UI_ROOT").map(PathBuf::from);
    #[cfg(debug_assertions)]
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).ancestors().nth(2);
    #[cfg(not(debug_assertions))]
    let source = None;
    find_ui_root(bin, configured.as_deref(), source)
}

fn find_ui_root(bin: &Path, configured: Option<&Path>, source: Option<&Path>) -> Option<PathBuf> {
    let installed = [bin.join("../share/web")];
    installed
        .into_iter()
        .chain(
            configured
                .filter(|path| path.is_absolute())
                .map(Path::to_owned),
        )
        .chain(source.map(|_| bin.join("../../clients/gui/renderer/dist")))
        .chain(source.map(|root| root.join("clients/gui/renderer/dist")))
        .find_map(|candidate| {
            let root = candidate.canonicalize().ok()?;
            root.join("index.html").is_file().then_some(root)
        })
}

fn random_secret() -> Result<String> {
    let mut random = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut random)?;
    Ok(random
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>())
}

struct Ticket {
    window: Option<super::window_terminals::Key>,
    desktop: Option<DesktopTicketKind>,
    device_id: Option<String>,
    origin: String,
    generation: String,
    deadline: Instant,
}
// 只在一次性票据通过来源和代际校验后签发，不保存票据秘密。
#[derive(Clone)]
enum DesktopTicketKind {
    Electron,
    Native { parent: String, desktop: bool },
}
#[derive(Clone)]
pub(super) struct DesktopTicket {
    generation: String,
    connection: String,
    kind: DesktopTicketKind,
}
tokio::task_local! {
    pub(super) static MUTATION_OWNER: Option<DesktopTicket>;
}
impl DesktopTicket {
    pub(super) fn current(&self, host: &Host) -> bool {
        self.generation == host.identity.generation
            && match &self.kind {
                DesktopTicketKind::Electron => true,
                DesktopTicketKind::Native { parent, .. } => host
                    .loopback
                    .native
                    .borrow()
                    .get(&self.connection)
                    .is_some_and(|child| &child.parent == parent),
            }
    }
    pub(super) fn local_desktop(&self, host: &Host) -> bool {
        matches!(
            self.kind,
            DesktopTicketKind::Electron | DesktopTicketKind::Native { desktop: true, .. }
        ) && self.current(host)
    }
    pub(super) fn bound(&self, host: &Host, connection: &str) -> bool {
        self.connection == connection && self.current(host)
    }
}
struct ClientConnection {
    host: Rc<Host>,
    connection: String,
}
impl Drop for ClientConnection {
    fn drop(&mut self) {
        self.host
            .schedules
            .streams
            .borrow_mut()
            .remove(&self.connection);
        self.host
            .loopback
            .native
            .borrow_mut()
            .remove(&self.connection);
        self.host.browsers().router.disconnect(&self.connection);
        self.host
            .loopback
            .surfaces
            .borrow_mut()
            .disconnect(&self.connection);
        self.host
            .loopback
            .sessions
            .borrow_mut()
            .remove(&self.connection);
        self.host.disconnect_client(&self.connection);
        self.host
            .gateway
            .workbench
            .disconnect_connection(&self.host, &self.connection);
    }
}
struct NativeChild {
    surface_v2: bool,
    parent: String,
    socket: std::net::TcpStream,
    cancel: CancellationToken,
}

impl Drop for NativeChild {
    fn drop(&mut self) {
        self.cancel.cancel();
        let _ = self.socket.shutdown(std::net::Shutdown::Both);
    }
}

#[derive(Default)]
pub(super) struct Loopback {
    endpoint: RefCell<Option<LoopbackEndpoint>>,
    surfaces: RefCell<scoped::Registry>,
    sessions: RefCell<BTreeMap<String, (String, std::net::TcpStream)>>,
    native: RefCell<BTreeMap<String, NativeChild>>,
    #[cfg(test)]
    pause_after_enqueue: RefCell<Option<oneshot::Sender<oneshot::Sender<()>>>>,
    #[cfg(test)]
    pub(crate) pause_domain_mutation: RefCell<Option<oneshot::Sender<oneshot::Sender<()>>>>,
    #[cfg(test)]
    pause_side_watch: RefCell<Option<oneshot::Sender<oneshot::Sender<()>>>>,
    tickets: RefCell<BTreeMap<String, Ticket>>,
    browser: RefCell<Option<crate::browser_auth::BrowserAuth>>,
    ui_root: RefCell<Option<Rc<BTreeMap<String, Bytes>>>>,
    slots: [Rc<std::cell::Cell<usize>>; 3],
}
impl Loopback {
    #[cfg(test)]
    pub(super) fn ticket(&self, input: LocalWebTicketParams) -> Result<LocalWebTicketResult> {
        self.mint_ticket(input, None)
    }
    pub(super) fn native_ticket(
        &self,
        parent: &str,
        generation: String,
    ) -> Result<LocalWebTicketResult> {
        self.issue(
            LocalWebTicketParams {
                client_instance_id: None,
                window_epoch: None,
                origin: NSH_ORIGIN.into(),
                expected_generation: generation,
            },
            None,
            Some(DesktopTicketKind::Native {
                desktop: false,
                parent: parent.into(),
            }),
        )
    }
    pub(super) fn desktop_ticket(
        &self,
        parent: &str,
        input: LocalWebTicketParams,
    ) -> Result<LocalWebTicketResult> {
        ensure!(
            matches!(input.origin.as_str(), ELECTRON_ORIGIN | NSH_ORIGIN),
            "FORBIDDEN"
        );
        self.issue(
            input,
            None,
            Some(DesktopTicketKind::Native {
                parent: parent.into(),
                desktop: true,
            }),
        )
    }
    pub(super) fn native_surface(
        &self,
        host: &Host,
        parent: &str,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        ensure!(host.gateway.workbench.desktop.parent(parent), "FORBIDDEN");
        ensure!(
            method != "web.mintSurfaceBootstrap" || params["pageOrigin"].is_string(),
            "FORBIDDEN"
        );
        self.surface_control(host, parent, None, method, params)
    }
    pub(super) fn revoke_native(&self, parent: &str) {
        self.surfaces.borrow_mut().disconnect(parent);
        self.tickets.borrow_mut().retain(|_, t| !matches!(&t.desktop, Some(DesktopTicketKind::Native { parent: id,.. }) if id == parent));
        self.native
            .borrow_mut()
            .retain(|_, child| child.parent != parent);
    }
    fn mint_ticket(
        &self,
        input: LocalWebTicketParams,
        device_id: Option<String>,
    ) -> Result<LocalWebTicketResult> {
        let desktop = (device_id.is_none() && input.origin == ELECTRON_ORIGIN)
            .then_some(DesktopTicketKind::Electron);
        self.issue(input, device_id, desktop)
    }
    fn issue(
        &self,
        input: LocalWebTicketParams,
        device_id: Option<String>,
        desktop: Option<DesktopTicketKind>,
    ) -> Result<LocalWebTicketResult> {
        let endpoint = self.endpoint.borrow();
        let endpoint = endpoint
            .as_ref()
            .ok_or_else(|| wire::error("unavailable", "loopback transport is disabled"))?;
        ensure!(
            input.expected_generation == endpoint.generation,
            wire::error("generationMismatch", "Host generation changed")
        );
        ensure!(
            input.origin == endpoint.origin || desktop.is_some(),
            wire::error("invalidOrigin", "origin is not allowed")
        );
        let window = match (input.client_instance_id.as_deref(), input.window_epoch) {
            (None, None) => None,
            (Some(client), Some(epoch))
                if (matches!(
                    desktop,
                    Some(DesktopTicketKind::Native { desktop: true, .. })
                )) && device_id.is_none() =>
            {
                Some(super::window_terminals::Key::new(client, epoch)?)
            }
            _ => anyhow::bail!("INVALID_PARAMS"),
        };
        let mut tickets = self.tickets.borrow_mut();
        tickets.retain(|_, ticket| ticket.deadline > Instant::now());
        ensure!(
            tickets.len() < MAX_TICKETS,
            wire::error("resourceLimit", "too many pending tickets")
        );
        let ticket = random_secret()?;
        tickets.insert(
            storage::digest(ticket.as_bytes()),
            Ticket {
                window,
                desktop,
                device_id,
                origin: input.origin.clone(),
                generation: endpoint.generation.clone(),
                deadline: Instant::now() + TTL,
            },
        );
        Ok(LocalWebTicketResult {
            version: VERSION.into(),
            host_id: endpoint.host_id.clone(),
            generation: endpoint.generation.clone(),
            origin: input.origin,
            websocket_url: endpoint.websocket_url.clone(),
            ticket,
            expires_at: (SystemTime::now().duration_since(UNIX_EPOCH)? + TTL).as_millis() as u64,
        })
    }
    pub(super) fn endpoint(&self) -> Result<LoopbackEndpoint> {
        self.endpoint
            .borrow()
            .clone()
            .context("loopback unavailable")
    }
    pub(super) fn approve(&self, host: &Host, params: Value) -> Result<Value> {
        let input: protocol::LocalWebApproveParams = serde_json::from_value(params.clone())?;
        ensure!(
            input.expected_generation == host.identity.generation,
            wire::error("generationMismatch", "Host generation changed")
        );
        self.browser
            .borrow_mut()
            .as_mut()
            .context("loopback unavailable")?
            .approve(&input.request_id, &params["scopes"])
    }
    pub(super) fn devices(&self) -> Result<Value> {
        Ok(self
            .browser
            .borrow()
            .as_ref()
            .context("loopback unavailable")?
            .devices())
    }
    pub(super) fn revoke(&self, host: &Host, params: Value) -> Result<Value> {
        let input: protocol::LocalWebRevokeParams = serde_json::from_value(params)?;
        ensure!(
            input.expected_generation == host.identity.generation,
            wire::error("generationMismatch", "Host generation changed")
        );
        let result = self
            .browser
            .borrow_mut()
            .as_mut()
            .context("loopback unavailable")?
            .revoke(&input.device_id)?;
        self.retire(host, &input.device_id)?;
        Ok(result)
    }
    // 撤权到关闭连接之间没有 await。回执发出前先使所有派生票和已升级的传输失效。
    fn retire(&self, host: &Host, device: &str) -> Result<()> {
        self.surfaces.borrow_mut().retire(device);
        self.tickets
            .borrow_mut()
            .retain(|_, t| t.device_id.as_deref() != Some(device));
        let result =
            self.retire_sessions(device, |socket| socket.shutdown(std::net::Shutdown::Both));
        host.changed();
        result
    }

    fn retire_sessions(
        &self,
        device: &str,
        shutdown: impl Fn(&std::net::TcpStream) -> std::io::Result<()>,
    ) -> Result<()> {
        use std::io::ErrorKind;
        let mut failure = None;
        self.sessions.borrow_mut().retain(|_, (id, socket)| {
            if id != device {
                return true;
            }
            if let Err(e) = shutdown(socket)
                && !matches!(
                    e.kind(),
                    ErrorKind::NotConnected | ErrorKind::ConnectionReset | ErrorKind::BrokenPipe
                )
            {
                failure = Some(e);
                return true;
            }
            false
        });
        if let Some(e) = failure {
            return Err(e.into());
        }
        Ok(())
    }
    pub(crate) fn browser_permits(&self, device_id: &str, capability: &str) -> bool {
        self.browser
            .borrow()
            .as_ref()
            .is_some_and(|auth| auth.permits(device_id, capability))
    }
    fn browser_method_permitted(&self, device_id: &str, method: &str) -> bool {
        if method.starts_with("schedules.") {
            return false;
        }
        let capability = match method {
            method if super::browser_service::is_read(method) => "observe",
            method if method.starts_with("browser.") => "submit",
            "session.create"
            | "session.send"
            | "session.sendDeferred"
            | "command.cancel"
            | "session.control"
            | "attachment.upload" => "submit",
            "turn.stop" => "interrupt",
            "interaction.respond" | "task.question.reply" => "answer",
            "task.pause" => "pauseTask",
            "attachment.read"
            | "worktree.project.add"
            | "library.command"
            | "analytics.import"
            | "worktree.read"
            | "worktree.command"
            | "tasks.read"
            | "trajectory.read"
            | "trajectory.command"
            | "feedback.read"
            | "feedback.command"
            | "manage.read"
            | "manage.command"
            | "providers.read"
            | "providers.command"
            | "plugins.read"
            | "bots.read"
            | "bots.command"
            | "diagnostics.collect"
            | "plugins.command"
            | "desktop.command" => "manage",
            "diagnostics.healthSummary" => "observe",
            _ if WRITE_METHODS.contains(&method) || CATALOG_METHODS.contains(&method) => "observe",
            _ => return false,
        };
        self.browser_permits(device_id, capability)
    }
    fn browser_scopes(&self, device_id: &str) -> Result<Value> {
        self.browser
            .borrow()
            .as_ref()
            .and_then(|auth| auth.scopes(device_id))
            .context("FORBIDDEN")
    }
    pub(super) fn current(&self, device_id: Option<&str>) -> bool {
        device_id.is_none_or(|id| {
            self.browser
                .borrow()
                .as_ref()
                .is_some_and(|auth| auth.current(id))
        })
    }
    fn consume(&self, secret: &str, origin: &str, generation: &str) -> Result<Ticket> {
        ensure!(secret.len() == 64, "authentication failed");
        let key = storage::digest(secret.as_bytes());
        let mut tickets = self.tickets.borrow_mut();
        let ticket = tickets.get(&key).context("authentication failed")?;
        ensure!(
            ticket.deadline > Instant::now()
                && ticket.origin == origin
                && ticket.generation == generation
                && self.current(ticket.device_id.as_deref()),
            "authentication failed"
        );
        Ok(tickets.remove(&key).unwrap())
    }
}

pub(super) struct Listener {
    host: Rc<Host>,
    listener: Option<TcpListener>,
    connections: JoinSet<()>,
    last_accept_error: Option<std::time::Instant>,
    accept_backoff_until: Option<tokio::time::Instant>,
}
impl Drop for Listener {
    fn drop(&mut self) {
        self.connections.abort_all();
        self.host.loopback.surfaces.replace(Default::default());
        self.host.loopback.native.borrow_mut().clear();
        self.host.loopback.tickets.borrow_mut().clear();
        self.host.loopback.endpoint.borrow_mut().take();
        self.host.loopback.browser.borrow_mut().take();
        self.host.loopback.ui_root.borrow_mut().take();
        let path = self.host.home.join("host/endpoint.json");
        if storage::read_optional::<LoopbackEndpoint>(&path)
            .ok()
            .flatten()
            .is_some_and(|endpoint| endpoint.generation == self.host.identity.generation)
        {
            let _ = std::fs::remove_file(path);
        }
    }
}
pub(super) async fn bind(host: Rc<Host>, enabled: bool) -> Result<Listener> {
    let path = host.home.join("host/endpoint.json");
    // host.lock 在整个监听器生命周期中保持持有，旧代描述不会与新代并发写入。
    if storage::read_optional::<LoopbackEndpoint>(&path)?.is_some() {
        std::fs::remove_file(&path)?;
    }
    let listener = if enabled {
        let previous: Option<BrowserBinding> =
            storage::read_optional(&host.home.join("host/web-bind.json"))?;
        let port = previous
            .filter(|binding| binding.host_id == host.identity.host_id)
            .map_or(0, |binding| binding.port);
        let listener = match TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await {
            Ok(listener) => listener,
            Err(error) if port != 0 && error.kind() == std::io::ErrorKind::AddrInUse => {
                TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?
            }
            Err(error) => return Err(error.into()),
        };
        let authority = listener.local_addr()?.to_string();
        storage::write(
            &host.home.join("host/web-bind.json"),
            &BrowserBinding {
                host_id: host.identity.host_id.clone(),
                port: listener.local_addr()?.port(),
            },
        )?;
        let endpoint = LoopbackEndpoint {
            version: VERSION.into(),
            host_id: host.identity.host_id.clone(),
            generation: host.identity.generation.clone(),
            origin: format!("http://{authority}"),
            websocket_url: format!("ws://{authority}/host/socket"),
        };
        storage::write(&path, &endpoint)?;
        *host.loopback.browser.borrow_mut() = Some(crate::browser_auth::BrowserAuth::new(
            &host.home,
            &host.identity.host_id,
        )?);
        *host.loopback.ui_root.borrow_mut() =
            ui_root(&host.bin).and_then(|root| http::snapshot(&root));
        *host.loopback.endpoint.borrow_mut() = Some(endpoint);
        Some(listener)
    } else {
        None
    };
    Ok(Listener {
        host,
        listener,
        connections: JoinSet::new(),
        last_accept_error: None,
        accept_backoff_until: None,
    })
}
impl Listener {
    pub(super) async fn run(&mut self) -> Result<()> {
        let Some(listener) = &self.listener else {
            return std::future::pending().await;
        };
        loop {
            if let Some(until) = self.accept_backoff_until {
                if tokio::time::Instant::now() < until {
                    tokio::select! {
                        _ = tokio::time::sleep_until(until) => {
                            self.accept_backoff_until = None;
                        }
                        _ = self.connections.join_next(), if !self.connections.is_empty() => {}
                    }
                    continue;
                }
                self.accept_backoff_until = None;
            }
            tokio::select! {
                accepted = listener.accept() => match accepted {
                    Ok((stream, peer)) => {
                        while self.connections.try_join_next().is_some() {}
                        if !peer.ip().is_loopback(){continue;} let Some(parser)=Slot::take(&self.host.loopback.slots[0],8) else{continue};
                        let host = self.host.clone();
                        self.connections.spawn_local(async move {
                            let cancel = CancellationToken::new();
                            // 连接包含限域会话等大型状态机，避免在取消分支中再次按值搬移。
                            let work = Box::pin(connection(host, stream, &cancel,parser));
                            let _ = revocable(&cancel, work).await;
                        });
                    }
                    Err(_) => {
                        // 瞬态 accept 错误（如 EMFILE/ECONNRESET）跨 select 轮次保持节流与退避，避免外层取消重置计时器。
                        if self.last_accept_error.is_none_or(|t| t.elapsed() >= Duration::from_secs(5)) {
                            self.last_accept_error = Some(std::time::Instant::now());
                            crate::fault_events::record_and_log(
                                "listenerAcceptError",
                                "host.loopback",
                                "listener",
                                "loopback",
                                false,
                            );
                        }
                        self.accept_backoff_until =
                            Some(tokio::time::Instant::now() + Duration::from_millis(50));
                    }
                },
                _ = self.connections.join_next(), if !self.connections.is_empty() => {}
            }
        }
    }
}
// 每次唤醒先看撤权，覆盖缓冲读、分支内部等待和已派发但尚未执行的独立任务。
// 只偏向取消，正常消息、推送和帧之间仍公平调度。
async fn revocable<T>(cancel: &CancellationToken, work: impl Future<Output = T>) -> Option<T> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        result = work => Some(result),
    }
}

struct Slot(Rc<std::cell::Cell<usize>>);
impl Slot {
    fn take(pool: &Rc<std::cell::Cell<usize>>, limit: usize) -> Option<Self> {
        if pool.get() >= limit {
            return None;
        }
        pool.set(pool.get() + 1);
        Some(Self(pool.clone()))
    }
}
impl Drop for Slot {
    fn drop(&mut self) {
        self.0.set(self.0.get() - 1)
    }
}
struct Attempt(Rc<Host>, Option<String>);
impl Drop for Attempt {
    fn drop(&mut self) {
        if let Some(origin) = &self.1 {
            self.0.loopback.surfaces.borrow_mut().failure(origin)
        }
    }
}

// 仅供隔离签名包验收计数，不记录路径、来源、请求头或票据。
#[cfg(debug_assertions)]
fn surface_probe(event: &'static str) {
    if std::env::var_os("AREAL_NSH_SURFACE_PROBE").as_deref() == Some(std::ffi::OsStr::new("1"))
        && std::env::var_os("AREAL_HARNESS_SERVICE_HOME").is_some()
        && std::env::var_os("AREAL_HARNESS_HOME").is_some()
    {
        eprintln!("nsh-stage {event}");
    }
}

async fn connection(
    host: Rc<Host>,
    stream: TcpStream,
    cancel: &CancellationToken,
    parser: Slot,
) -> Result<()> {
    let endpoint = host
        .loopback
        .endpoint
        .borrow()
        .clone()
        .context("loopback disabled")?;
    let tcp = stream.into_std()?;
    let stream = TcpStream::from_std(tcp.try_clone()?)?;
    let (sender, receiver) = oneshot::channel();
    let sender = Rc::new(RefCell::new(Some(sender)));
    let http_host = host.clone();
    let slot = Rc::new(RefCell::new(Some(parser)));
    let classified = slot.clone();
    let (start, started) = oneshot::channel();
    let start = Rc::new(RefCell::new(Some(start)));
    let service = service_fn(move |mut request: Request<Incoming>| {
        let slot = classified.clone();
        let start = start.clone();
        let endpoint = endpoint.clone();
        let sender = sender.clone();
        let host = http_host.clone();
        async move {
            #[cfg(debug_assertions)]
            if request.method() == hyper::Method::GET && request.uri().path() != "/host/socket" {
                surface_probe("GET");
            }
            if let Some(rejection) = http::reject_invalid_target(&endpoint.origin, &request) {
                return Ok::<_, Infallible>(rejection);
            }

            let origin = request
                .headers()
                .get("origin")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_owned();
            let reject = |code| {
                Response::builder()
                    .status(code)
                    .header("connection", "close")
                    .body(Full::new(Bytes::new()))
                    .unwrap()
            };
            let ws = request.uri().path() == "/host/socket";
            let v2 = ws
                && origin != ELECTRON_ORIGIN
                && origin != NSH_ORIGIN
                && origin != endpoint.origin;
            let cookie = request.headers().contains_key("cookie");
            if ws
                && (request.headers().get_all("origin").iter().count() != 1
                    || (v2
                        && (cookie
                            || !host
                                .loopback
                                .surfaces
                                .borrow_mut()
                                .has_pending_v2_ticket_for_origin(&host, &origin))))
            {
                return Ok(reject(403));
            }
            // 先验证升级请求。普通 HTTP 即使来自待兑换页面，也不能占用限域连接配额。
            let upgrade = if ws {
                use tokio_tungstenite::tungstenite::handshake::server::create_response_with_body;
                let Ok(response) = create_response_with_body(&request, || Full::new(Bytes::new()))
                else {
                    return Ok(reject(403));
                };
                Some(response)
            } else {
                None
            };
            let (pool, limit) = if v2 { (2, 4) } else { (1, MAX_CONNECTIONS) };
            if !slot
                .borrow()
                .as_ref()
                .is_some_and(|current| Rc::ptr_eq(&current.0, &host.loopback.slots[pool]))
            {
                let Some(permit) = Slot::take(&host.loopback.slots[pool], limit) else {
                    return Ok(reject(503));
                };
                slot.replace(Some(permit));
            }
            let Some(response) = upgrade else {
                return Ok(http::request(&host, &endpoint, request).await);
            };
            let Some(sender) = sender.borrow_mut().take() else {
                return Ok(reject(403));
            };
            let deadline =
                tokio::time::Instant::now() + if v2 { Duration::from_secs(3) } else { TIMEOUT };
            if v2 && let Some(tx) = start.borrow_mut().take() {
                let _ = tx.send(deadline);
            }
            let attempt = v2.then(|| Attempt(host.clone(), Some(origin.clone())));
            let _ = sender.send((
                hyper::upgrade::on(&mut request),
                origin,
                cookie,
                deadline,
                attempt,
            ));
            Ok(response)
        }
    });
    let http = tokio::time::timeout(
        TIMEOUT,
        hyper::server::conn::http1::Builder::new()
            .timer(TokioTimer::new())
            .header_read_timeout(TIMEOUT)
            .max_buf_size(8192)
            .serve_connection(TokioIo::new(stream), service)
            .with_upgrades(),
    );
    tokio::select! {
        result = http => result??,
        _ = async {
            match started.await {
                Ok(time) => tokio::time::sleep_until(time).await,
                Err(_) => std::future::pending().await,
            }
        } => anyhow::bail!("hello timeout"),
    }
    let (upgrade, origin, cookie, deadline, mut attempt) =
        receiver.await.context("upgrade rejected")?;
    let upgraded = tokio::time::timeout_at(deadline, upgrade).await??;
    let config = WebSocketConfig::default()
        .max_message_size(Some(wire::MAX_FRAME))
        .max_frame_size(Some(wire::MAX_FRAME))
        .write_buffer_size(0)
        .max_write_buffer_size(8388608 + 4096);
    let mut socket =
        WebSocketStream::from_raw_socket(TokioIo::new(upgraded), Role::Server, Some(config)).await;
    let first = tokio::time::timeout_at(deadline, socket.next())
        .await?
        .context("hello required")??;
    let Message::Text(bytes) = first else {
        anyhow::bail!("hello required");
    };
    let request: wire::Request = serde_json::from_str(&bytes)?;
    ensure!(
        request.version == VERSION
            && !request.id.is_empty()
            && request.id.len() <= 256
            && request.method == "hello",
        "hello required"
    );
    let hello: LoopbackHelloParams = serde_json::from_value(request.params)?;
    ensure!(
        hello.expected_generation == host.identity.generation
            && hello.protocol_versions.contains(&u64::from(VERSION))
            && hello
                .protocol_versions
                .iter()
                .all(|v| *v <= u32::MAX.into()),
        "authentication failed"
    );
    // 限域票与普通票分别查找。这里直接进入封闭的请求和推送循环，不能落入下方全局订阅和 bots.event 广播。
    let v2 = attempt.is_some();
    if v2
        || hello
            .capabilities
            .iter()
            .any(|c| c == "surface-v1" || c == "surface-v2")
    {
        if v2 {
            ensure!(
                hello.capabilities == ["gui-read-v1", "gui-write-v1", "surface-v2"]
                    && tokio::time::Instant::now() < deadline,
                "FORBIDDEN"
            )
        } else {
            ensure!(
                !hello.capabilities.iter().any(|c| c == "surface-v2"),
                "FORBIDDEN"
            );
            ensure!(
                !cookie
                    && origin == host.loopback.endpoint()?.origin
                    && ["gui-read-v1", "gui-write-v1"]
                        .iter()
                        .all(|offer| hello.capabilities.iter().any(|c| c == offer)),
                "FORBIDDEN"
            );
        }
        let connection = uuid::Uuid::new_v4().to_string();
        let (principal, revoked) = host.loopback.surfaces.borrow_mut().consume(
            &host,
            v2.then_some(origin.as_str()),
            &hello.ticket,
            &connection,
        )?;
        #[cfg(debug_assertions)]
        if v2 {
            surface_probe("v2");
        }
        if let Some(mut accepted) = attempt.take() {
            accepted.1 = None;
        }
        host.connect_client(connection.clone(), None);
        let _guard = ClientConnection {
            host: host.clone(),
            connection: connection.clone(),
        };
        drop(tcp);
        return tokio::select! {
            biased;
            _=revoked=>Ok(()),
            result=scoped::run(host,socket,&connection,&request.id,principal)=>result,
        };
    }
    let mut changes = host.changes.subscribe();
    let Ticket {
        device_id,
        desktop,
        window,
        ..
    } = host
        .loopback
        .consume(&hello.ticket, &origin, &hello.expected_generation)?;
    ensure!(
        !matches!(desktop, Some(DesktopTicketKind::Native { .. }))
            || (device_id.is_none() && !cookie),
        "FORBIDDEN"
    );
    let negotiated = hello
        .capabilities
        .iter()
        .any(|capability| capability == "gui-read-v1");
    let persisted_history = negotiated
        && hello
            .capabilities
            .iter()
            .any(|capability| capability == "persistedHistoryV1");
    let persisted_watch = persisted_history
        && hello
            .capabilities
            .iter()
            .any(|cap| cap == "sessionWatchPersistedV1");
    let activation_errors = negotiated
        && hello
            .capabilities
            .iter()
            .any(|cap| cap == "activationErrorV1");
    let session_open_auto = negotiated
        && hello
            .capabilities
            .iter()
            .any(|capability| capability == "sessionOpenAutoV1");
    let conversation_text_append = negotiated
        && hello
            .capabilities
            .iter()
            .any(|capability| capability == "conversationTextAppendV1");
    let connection_id = uuid::Uuid::new_v4().to_string();
    // 同一 WebSocket 连接上的 Query / Control / Mutation 会话共享 token_key，确保 reviewToken / cursor 可跨通道校验。
    let token_key = super::gateway_owner::LocalSession::random_token_key()?;
    host.connect_client(connection_id.clone(), None);
    let nsh_desktop = negotiated
        && hello.capabilities.iter().any(|c| c == "gui-write-v1")
        && device_id.is_none()
        && !cookie
        && origin == NSH_ORIGIN
        && matches!(&desktop,Some(DesktopTicketKind::Native{parent,..}) if host.clients.borrow().contains_key(parent));
    let surface_v2 = nsh_desktop && hello.capabilities.iter().any(|c| c == "surfaceV2");
    if let Some(DesktopTicketKind::Native { parent, .. }) = &desktop {
        host.loopback.native.borrow_mut().insert(
            connection_id.clone(),
            NativeChild {
                surface_v2,
                parent: parent.clone(),
                socket: tcp,
                cancel: cancel.clone(),
            },
        );
    } else if let Some(id) = &device_id {
        host.loopback
            .sessions
            .borrow_mut()
            .insert(connection_id.clone(), (id.clone(), tcp));
    } else {
        drop(tcp);
    }
    let _connection = ClientConnection {
        host: host.clone(),
        connection: connection_id.clone(),
    };
    let new_session = || match &device_id {
        Some(id) => super::gateway_owner::LocalSession::browser_with_key(
            host.clone(),
            connection_id.clone(),
            id.clone(),
            token_key,
        ),
        None => super::gateway_owner::LocalSession::new_with_key(
            host.clone(),
            connection_id.clone(),
            token_key,
        ),
    };
    // 写能力同时要求协议协商和本机用户明确授予的范围；旧浏览器仍只有 observe。
    let mut writer = (negotiated
        && device_id.as_ref().is_none_or(|id| {
            ["submit", "review", "manage"]
                .iter()
                .any(|capability| host.loopback.browser_permits(id, capability))
        })
        && hello
            .capabilities
            .iter()
            .any(|capability| capability == "gui-write-v1"))
    .then(new_session)
    .transpose()?;
    if let Some(key) = window {
        ensure!(device_id.is_none() && writer.is_some(), "FORBIDDEN");
        let windows = &host.gateway.workbench.windows;
        let source = match &desktop {
            Some(DesktopTicketKind::Native {
                desktop: true,
                parent,
            }) => {
                windows.check_connection(key, parent)?;
                super::native_desktop::source(&host)?
            }
            _ => anyhow::bail!("FORBIDDEN"),
        };
        host.gateway
            .workbench
            .windows
            .bind(key, source, &connection_id)?;
    }
    if device_id.is_none()
        && writer.is_some()
        && !cookie
        && hello
            .capabilities
            .iter()
            .any(|v| v == "browserNativeParentV1")
    {
        host.browsers().router.parent(&connection_id);
    }
    let runtime = negotiated && hello.capabilities.iter().any(|v| v == "browserRuntimeV1");
    // 预先协商页面通道，执行仍由实时提供方和项目授权检查。旧客户端保留原有就绪条件。
    let browser_enabled = negotiated
        && (host.browsers().enabled() || runtime)
        && hello.capabilities.iter().any(|v| v == "browserServiceV1");
    let permits = |cap| {
        device_id
            .as_deref()
            .is_none_or(|id| host.loopback.browser_permits(id, cap))
    };
    let methods = super::gateway_owner::LocalSession::browser_methods(
        |name| hello.capabilities.iter().any(|v| v == name),
        permits("observe"),
        writer.is_some() && permits("submit"),
    );
    let desktop = desktop
        .filter(|_| device_id.is_none() && writer.is_some())
        .map(|kind| DesktopTicket {
            generation: hello.expected_generation.clone(),
            connection: connection_id.clone(),
            kind,
        });
    let browser = browser_enabled.then(|| {
        host.browsers().connect_with_ticket(
            &connection_id,
            hello.capabilities.iter().any(|v| v == "browserFramesV1"),
            methods.clone(),
            desktop.clone(),
        )
    });
    let interactive = browser.as_ref().is_some_and(|client| client.frames)
        && methods.contains(&"browser.page.command")
        && hello
            .capabilities
            .iter()
            .any(|v| v == "browserInteractiveV1")
        && host.browsers().enable_interactive(&connection_id, &host);
    let capabilities_v1 = writer.is_some()
        && hello
            .capabilities
            .iter()
            .any(|v| v == "sessionCapabilitiesV1");
    let deferred_send = host.gateway.deferred_enabled()
        && writer.is_some()
        && hello.capabilities.iter().any(|v| v == "deferredSendV1");
    // 写会话会转交给命令任务，通知必须能在任务进行期间独立复核当前授权。
    let mut reader_session = (capabilities_v1 || deferred_send)
        .then(new_session)
        .transpose()?;
    let catalog_v1 = writer.is_some() && hello.capabilities.iter().any(|v| v == "modelsCatalogV1");
    if let Some(local) = writer.as_mut() {
        local.set_adapter_features(capabilities_v1, catalog_v1);
        local.set_deferred_send(deferred_send);
    }
    let mut updates = reader_session
        .as_mut()
        .map(|local| {
            local.set_deferred_send(deferred_send);
            local.deferred_updates()
        })
        .unwrap_or_default();
    let mut streams = super::browser_service::Streams::default();
    let mut stream_tick =
        tokio::time::interval(Duration::from_millis(if interactive { 8 } else { 50 }));
    stream_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let side_watch = writer.is_some()
        && device_id.is_none()
        && !cookie
        && desktop.as_ref().is_some_and(|t| t.local_desktop(&host))
        && hello.capabilities.iter().any(|v| v == "sideCreateWatchV1");
    let swarm_feed = swarm::Feed::default();
    let swarm_v1 = host
        .gateway
        .negotiate_swarm(negotiated && hello.capabilities.iter().any(|v| v == "swarmV1"));
    let domains_v1 = negotiated
        && hello
            .capabilities
            .iter()
            .any(|v| v == crate::domains::CAPABILITY_DOMAINS_V1);
    let domain_watches = crate::domains::watch::DomainWatchFeed::new();
    let loopback_surface = if device_id.is_none()
        && !cookie
        && desktop
            .as_ref()
            .is_some_and(|t| t.local_desktop(&host) && t.bound(&host, &connection_id))
    {
        crate::domains::schema::DomainSurface::NativeDesktopLoopback
    } else {
        crate::domains::schema::DomainSurface::WebLoopback
    };
    let result = protocol::LoopbackHelloResult {
        scoped_settings_capabilities: None,
        version: VERSION.into(),
        host_id: host.identity.host_id.clone(),
        generation: host.identity.generation.clone(),
        executable_version: host.identity.executable_version.clone(),
        capabilities: Vec::new(),
        methods: if negotiated {
            METHODS
                .iter()
                .filter(|method| !method.starts_with("browser.runtime."))
                .filter(|method| {
                    !super::NATIVE_METHODS.contains(method)
                        || method.starts_with("web.")
                        || writer.is_some()
                            && device_id.is_none()
                            && !cookie
                            && desktop.as_ref().is_some_and(|t| t.local_desktop(&host))
                })
                .filter(|method| {
                    !method.starts_with("web.")
                        || (**method != "web.surfaceSession"
                            && (writer.is_some() || device_id.is_some()))
                })
                .filter(|method| **method != "session.openPersisted" || persisted_history)
                .copied()
                .chain(swarm::reads().filter(|_| swarm_v1))
                .map(String::from)
                .collect()
        } else {
            vec!["host.status".into()]
        },
        transport: protocol::LoopbackHelloResultFieldTransport::Value1,
        scopes: vec![protocol::LoopbackHelloResultFieldScopesItem::Value1],
        limits: protocol::LoopbackLimits {
            max_frame_bytes: wire::MAX_FRAME as i64,
        },
        connection_id: negotiated.then(|| connection_id.clone()),
        gateway_generation: negotiated.then(|| host.identity.generation.clone()),
        negotiated_capabilities: negotiated.then(|| {
            let mut capabilities =
                vec![protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value1];
            if writer.is_some() {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value2);
            }
            if deferred_send {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value20);
            }
            if swarm_v1 {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value21);
            }
            if domains_v1 {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value22);
            }
            if side_watch {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value19);
            }
            if capabilities_v1 {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value17);
            }
            if catalog_v1 {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value18);
            }
            if surface_v2 && writer.is_some() {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value16);
            }
            if persisted_history {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value3);
            }
            if persisted_watch {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value15);
            }
            if session_open_auto {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value4);
            }
            if activation_errors {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value5);
            }
            if conversation_text_append {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value6);
            }
            if let Some(client) = &browser {
                capabilities
                    .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value7);
                if client.frames {
                    capabilities
                        .push(protocol::LoopbackHelloResultFieldNegotiatedCapabilitiesItem::Value8);
                }
            }
            capabilities
        }),
        write_methods: None,
        write_limits: None,
    };
    let mut result = serde_json::to_value(result)?;
    if runtime {
        result["negotiatedCapabilities"]
            .as_array_mut()
            .unwrap()
            .push(json!("browserRuntimeV1"));
        result["methods"]
            .as_array_mut()
            .unwrap()
            .push(json!("browser.runtime.status"));
    }
    if interactive {
        result["negotiatedCapabilities"]
            .as_array_mut()
            .unwrap()
            .push(json!("browserInteractiveV1"));
    }
    if browser_enabled {
        result["negotiatedCapabilities"]
            .as_array_mut()
            .context("INVALID_PARAMS")?
            .extend(
                super::gateway_owner::LocalSession::browser_groups(&methods)
                    .into_iter()
                    .map(Value::from),
            );
        result["methods"].as_array_mut().unwrap().extend(
            methods
                .iter()
                .filter(|m| super::browser_service::is_read(m))
                .map(|m| json!(m)),
        );
    }
    if let Some(device) = &device_id {
        result["scopes"] = host.loopback.browser_scopes(device)?;
    } else if writer.is_some() {
        result["scopes"] = json!(["observe", "submit", "approve", "manage"]);
    }
    if writer.is_some() {
        result["writeMethods"] = json!(
            WRITE_METHODS
                .iter()
                .chain(CATALOG_METHODS.iter().filter(|_| catalog_v1))
                .chain(DEFERRED_METHODS.iter().filter(|_| deferred_send))
                .chain(METHODS.iter().filter(|m| runtime
                    && permits("manage")
                    && m.starts_with("browser.runtime.")
                    && **m != "browser.runtime.status"))
                .chain(
                    BROWSER_WRITES
                        .iter()
                        .filter(|m| browser_enabled && methods.contains(m))
                )
                .filter(|method| device_id
                    .as_ref()
                    .is_none_or(|device| host.loopback.browser_method_permitted(device, method)))
                .chain(
                    swarm::WRITES
                        .iter()
                        .filter(|_| swarm_v1 && permits("submit"))
                )
                .collect::<Vec<_>>()
        );
        result["writeLimits"] = super::gateway_owner::write_limits();
    }
    send(
        &mut socket,
        &json!({"version":VERSION,"id":request.id,"result":result}),
    )
    .await?;
    let mut shell: Option<super::shell_subscription::Subscription> = None;
    let mut reader: Option<super::conversation_read::ConversationReader> = None;
    // 选中会话之外的附加观察（侧边讨论、任务运行对话），各自独立订阅，选中会话切换不影响它们。
    let mut watched: Vec<super::conversation_read::ConversationReader> = Vec::new();
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let writable = writer.is_some();
    let upload_admissions = writer.as_ref().map(|local| local.upload_admissions());
    let mut inflight_upload = None;
    let mut inflight_command = None;
    let mut bot_events = host.bots.subscribe_events();
    let mut commands = VecDeque::<Value>::new();
    let mut queries = JoinSet::new();
    let mut domain_watch_opens = JoinSet::<(Value, Option<String>)>::new();
    let mut recovery = JoinSet::new();
    type Mutation = AbortOnDropHandle<(super::gateway_owner::LocalSession, Value)>;
    let mut command: Option<Mutation> = None;
    let mut activation: Option<Mutation> = None;
    // 会话打开（含 Cloud 冷启动与本地 Core 等待）独立挂在可取消任务上，不阻塞同连接的目录推送、查询与命令。
    type PendingOpen = (
        String,
        String,
        String,
        AbortOnDropHandle<Result<(super::conversation_read::ConversationReader, Value)>>,
    );
    let mut pending_open: Option<PendingOpen> = None;
    type Creation = (Value, Result<Value>, super::session_commands::CreateWatch);
    let mut creates = JoinSet::<Option<Creation>>::new();
    struct PendingWatch {
        created: Option<(Value, String)>,
        id: String,
        project: String,
        thread: String,
        handle: AbortOnDropHandle<Result<(super::conversation_read::ConversationReader, Value)>>,
    }
    let mut pending_watches: Vec<PendingWatch> = Vec::new();
    let alive = || {
        host.loopback.current(device_id.as_deref())
            && desktop.as_ref().is_none_or(|ticket| ticket.current(&host))
    };
    loop {
        ensure!(alive(), "authentication failed");
        // 激活仍占写队列额度。仅队首待发送可在激活期间落盘，不能越过其它写入或并行准入多条消息。
        while command.is_none()
            && (activation.is_none()
                || commands
                    .front()
                    .is_some_and(|raw| raw["method"] == "session.sendDeferred"))
            && let Some(raw) = commands.pop_front()
        {
            inflight_upload = super::gateway_owner::UploadAdmissions::request_id(&raw);
            inflight_command = raw["commandId"].as_str().map(str::to_owned);
            // 激活不消费上传或观察状态，独立会话仍绑定同一主体、连接和令牌密钥。
            let (slot, mut local) = if raw["method"] == "project.activate" {
                (&mut activation, new_session()?)
            } else {
                (&mut command, writer.take().unwrap())
            };
            let host = host.clone();
            let device = device_id.clone();
            let desktop_ticket = desktop.clone();
            let conn_for_domain = connection_id.clone();
            let watches_for_domain = domain_watches.clone();
            // 读取分支也会等待共享锁；已进入的业务必须独立被轮询，断连仍取消本连接任务。
            let cancel = cancel.clone();
            *slot =
                Some(AbortOnDropHandle::new(tokio::task::spawn_local(
                    async move {
                        let response = revocable(&cancel, async {
                        if raw["method"]
                            .as_str()
                            .is_some_and(crate::domains::is_domain_wire_method)
                        {
                            #[cfg(test)]
                            let pause = { host.loopback.pause_domain_mutation.borrow_mut().take() };
                            #[cfg(test)]
                            if let Some(pause) = pause {
                                let (release, wait) = oneshot::channel();
                                let _ = pause.send(release);
                                let _ = wait.await;
                            }
                            let resolved =
                                crate::domains::resolve_pre_queue(&raw, domains_v1, true)
                                    .expect("pre-validated domain mutation")
                                    .expect("domain method");
                            let native_live = device.is_none()
                                && !cookie
                                && desktop_ticket.as_ref().is_some_and(|t| {
                                    t.local_desktop(&host) && t.bound(&host, &conn_for_domain)
                                });
                            let executed = MUTATION_OWNER.scope(desktop_ticket,local
                                .domain_request(
                                    resolved,
                                    loopback_surface,
                                    false,
                                    native_live,
                                    &watches_for_domain,
                                ))
                                .await;
                            return match executed.payload {
                                Ok(res) => {
                                    json!({ "version": VERSION, "id": executed.id, "result": res })
                                }
                                Err(err) => {
                                    json!({ "version": VERSION, "id": executed.id, "error": err })
                                }
                            };
                        }
                        local_request(&host, &mut local, device.as_deref(), activation_errors, raw)
                            .await
                    })
                    .await
                    .unwrap_or_default();
                        (local, response)
                    },
                )));
        }
        let pending_commands =
            commands.len() + usize::from(command.is_some()) + usize::from(activation.is_some());
        tokio::select! {
            mut event=swarm_feed.next(), if swarm_v1 => {
                ensure!(alive(), "authentication failed");
                event["version"]=json!(VERSION);
                send(&mut socket,&event).await?;
            }
            item = domain_watches.next_deliverable(|_| true), if domains_v1 => {
                ensure!(alive(), "authentication failed");
                if item.invalidated {
                    let method = item.event["event"].as_str().unwrap_or("domain.invalidated");
                    send(&mut socket, &json!({"version":VERSION,"method":method,"params":item.event})).await?;
                } else {
                    let check_session = new_session()?;
                    let native_live = device_id.is_none()
                        && !cookie
                        && desktop
                            .as_ref()
                            .is_some_and(|t| t.local_desktop(&host) && t.bound(&host, &connection_id));
                    if let Some(reason) = check_session.recheck_domain_watch(
                        loopback_surface,
                        native_live,
                        &item.scope,
                        item.required_grant,
                    ) {
                        let invalidated = domain_watches.invalidate_where(
                            &host.gateway.domains.watches,
                            |scope, _| (scope == &item.scope).then_some(reason),
                        );
                        for ev in invalidated {
                            send(&mut socket, &json!({"version":VERSION,"method":"domain.invalidated","params":ev})).await?;
                        }
                    } else {
                        send(&mut socket, &json!({"version":VERSION,"method":"domain.event","params":item.event})).await?;
                    }
                }
            }
            Some(done) = domain_watch_opens.join_next(), if !domain_watch_opens.is_empty() => {
                let (response, maybe_sub) = done.context("Host domain watch task failed")?;
                ensure!(alive(), "authentication failed");
                send(&mut socket, &response).await?;
                if let Some(sub_id) = maybe_sub {
                    domain_watches.activate_after_baseline(&sub_id);
                }
            }
            completed = async { activation.as_mut().unwrap().await }, if activation.is_some() => {
                let (_, response) = completed.context("Host activation task failed")?;
                activation = None;
                ensure!(alive(), "authentication failed");
                send(&mut socket, &response).await?;
            }
            Some(response) = queries.join_next(), if !queries.is_empty() => {
                let response = response.context("Host query task failed")?;
                ensure!(alive(), "authentication failed");
                send(&mut socket, &response).await?;
            }
            Some(response) = recovery.join_next(), if !recovery.is_empty() => {
                let response = response.context("Host recovery task failed")?;
                ensure!(alive(), "authentication failed");
                send(&mut socket, &response).await?;
            }
            completed = async { command.as_mut().unwrap().await }, if command.is_some() => {
                let (local, response) = completed.context("Host command task failed")?;
                command = None;
                inflight_upload = None;
                inflight_command = None;
                writer = Some(local);
                ensure!(alive(), "authentication failed");
                send(&mut socket, &response).await?;
            }
            Some(done) = creates.join_next(), if !creates.is_empty() => {
                let (raw, result, watch) = done?.context("FORBIDDEN")?;
                ensure!(alive(), "FORBIDDEN");
                let id = raw["id"].as_str().unwrap().to_owned();
                let mut receipt = match result {
                    Ok(receipt) => receipt,
                    Err(e) => {
                        send(&mut socket,&json!({"version":VERSION,"id":id,"error":loopback_error_with_host(Some(&host),&raw,&e)})).await?;
                        continue;
                    }
                };
                let thread = receipt["threadId"].as_str().context("INVALID_RESPONSE")?.to_owned();
                let code = if let Some(project) = watch.project.filter(|p| host.ready_generation(p).as_ref()==Some(&watch.generation)) {
                    if !host.gateway.workbench.side_owners.owns(&connection_id,&receipt["requestId"],&thread)
                        || pending_watches.iter().any(|w|w.project==project && w.thread==thread)
                        || watched.iter().any(|w|w.project()==project && w.thread()==thread) {
                        "SUPERSEDED"
                    } else if watched.len()+pending_watches.len()>=MAX_WATCHED {
                        "MAX_WATCHED"
                    } else {
                        let (h,p,g,t,c)=(host.clone(),project.clone(),watch.generation.clone(),thread.clone(),cancel.clone());
                        pending_watches.push(PendingWatch {
                            id, project, thread, created:Some((receipt,watch.generation)),
                            handle: AbortOnDropHandle::new(tokio::task::spawn_local(async move {
                                let result=revocable(&c, super::conversation_read::ConversationReader::open_auto(
                                    &h,&p,Some(&g),&t,super::conversation_read::OpenMode::Live,false,false,
                                    &super::cloud_sessions::CloudActivationAuth::DesktopLocal,
                                )).await.context("FORBIDDEN")?;
                                #[cfg(test)]
                                if let Some(pause)=h.loopback.pause_side_watch.take() {
                                    let (release,wait)=oneshot::channel();
                                    let _=pause.send(release);
                                    let _=wait.await;
                                }
                                result
                            })),
                        });
                        continue;
                    }
                } else { "STALE_GENERATION" };
                receipt["watchError"]=json!({"code":code});
                send(&mut socket,&json!({"version":VERSION,"id":id,"result":receipt})).await?;
            }
            (index, completed) = async {
                let handles = pending_watches.iter_mut().map(|watch| &mut watch.handle);
                let (completed, index, _) = futures_util::future::select_all(handles).await;
                (index, completed)
            }, if !pending_watches.is_empty() => {
                let PendingWatch { id, project, thread, created, .. } = pending_watches.swap_remove(index);
                let result = completed.context("Host watch task failed").and_then(|r|r);
                ensure!(alive(), "authentication failed");
                if let Some((receipt,generation))=created {
                    let mut reply=json!({"version":VERSION,"id":id,"result":receipt});
                    let code=if host.ready_generation(&project).as_ref()!=Some(&generation) {
                        "STALE_GENERATION"
                    } else if !host.gateway.workbench.side_owners.owns(&connection_id,&reply["result"]["requestId"],&thread) {
                        "SUPERSEDED"
                    } else {
                        if let Ok((mut active,value))=result && active.current(&host) {
                            reply["result"]["watch"]=keys(&host,&connection_id,value);
                            if serde_json::to_vec(&reply)?.len()<=wire::MAX_FRAME {
                                active.set_text_append(conversation_text_append);
                                watched.push(active);
                                send(&mut socket,&reply).await?;
                                continue;
                            }
                            reply["result"].as_object_mut().unwrap().remove("watch");
                        }
                        "READ_FAILED"
                    };
                    reply["result"]["watchError"]=json!({"code":code});
                    send(&mut socket,&reply).await?;
                    continue;
                }
                let response = match result {
                    Ok((mut active, value)) if active.current(&host) => {
                        active.set_text_append(conversation_text_append);
                        watched.push(active);
                        json!({"version":VERSION,"id":id,"result":keys(&host,&connection_id,value)})
                    }
                    other => {
                        let error = other.err().unwrap_or_else(|| anyhow::anyhow!("RESYNC_REQUIRED"));
                        json!({"version":VERSION,"id":id,"error":read_error_for_host(Some(&host), &error, "session.watch", Some(&project))})
                    }
                };
                send(&mut socket, &response).await?;
            }
            opened = async { (&mut pending_open.as_mut().unwrap().3).await }, if pending_open.is_some() => {
                let (req_id, req_method, req_project, _) = pending_open.take().unwrap();
                ensure!(alive(), "authentication failed");
                let response = match opened.context("Host session open task failed").and_then(|res| res) {
                    Ok((mut opened_reader, mut value)) => {
                        // 安装前再次核验代际归属：若打开期间项目已换代或断开，丢弃陈旧基线并要求重同步。
                        if !opened_reader.current(&host) {
                            drop(opened_reader);
                            json!({"version":VERSION,"id":req_id,"error":read_error_for_host(Some(&host), &anyhow::anyhow!("RESYNC_REQUIRED"), &req_method, Some(&req_project))})
                        } else {
                            opened_reader.set_text_append(conversation_text_append);
                            if interactive {
                                host.prepare_browser_standby(&connection_id, opened_reader.project(), opened_reader.generation());
                            }
                            if capabilities_v1 && let Some(local)=&reader_session && let Ok(caps)=local.native_capabilities(&req_project){
                                value["sessionCapabilities"]=caps;
                            }
                            reader = Some(opened_reader);
                            json!({"version":VERSION,"id":req_id,"result":keys(&host,&connection_id,value)})
                        }
                    }
                    Err(error) => {
                        json!({"version":VERSION,"id":req_id,"error":read_error_for_host(Some(&host), &error, &req_method, Some(&req_project))})
                    }
                };
                send(&mut socket, &response).await?;
            }
            update = updates.recv() => {
                let update = update?;
                ensure!(alive(), "authentication failed");
                if reader_session.as_ref().is_some_and(|local| local.can_observe_deferred(&update.logical)) {
                    notify(&mut socket, serde_json::to_value(&update.event)?).await?;
                }
            }
            event = bot_events.recv(), if writable => {
                let event = match event {
                    Ok(event) => event,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(error) => return Err(error).context("bot event stream interrupted"),
                };
                ensure!(alive(), "authentication failed");
                if let Some(device) = &device_id
                    && !host.loopback.browser_permits(device, "manage")
                {
                    continue;
                }
                send(&mut socket, &json!({"version":VERSION,"method":"bots.event","params":{
                    "event":"bots.event","connectionId":connection_id,
                    "gatewayGeneration":host.identity.generation,
                    "notification":event
                }})).await?;
            }
            message = socket.next() => {
                let Some(message) = message else { break; };
                match message? {
                    Message::Text(bytes) => {
                        ensure!(alive(), "authentication failed");
                        let raw: Value = serde_json::from_str(&bytes)?;
                        if raw["method"].as_str().is_some_and(crate::domains::is_domain_wire_method) {
                            let resolved = match crate::domains::resolve_pre_queue(&raw, domains_v1, true) {
                                Ok(Some(resolved)) => resolved,
                                Ok(None) => unreachable!(),
                                Err(err) => {
                                    let Some(reply) = crate::domains::format_pre_queue_error(err, true) else {
                                        anyhow::bail!("invalid request");
                                    };
                                    send(&mut socket, &reply).await?;
                                    continue;
                                }
                            };
                            match resolved.lane {
                                crate::domains::schema::DomainLane::Control => {
                                    if recovery.len() >= MAX_PENDING_RECOVERY {
                                        let err = crate::domains::format_domain_error(
                                            "CAPACITY_EXCEEDED",
                                            "Host recovery queue full",
                                            Some("recoveryQueueFull"),
                                            None,
                                            Some(false),
                                        );
                                        send(&mut socket, &json!({"version":VERSION,"id":resolved.id,"error":err})).await?;
                                        continue;
                                    }
                                    let host = host.clone();
                                    let device = device_id.clone();
                                    let connection = connection_id.clone();
                                    let desktop_ticket = desktop.clone();
                                    let watches = domain_watches.clone();
                                    let cancel = cancel.clone();
                                    let req_id = resolved.id.clone();
                                    recovery.spawn_local(async move {
                                        let local = match &device {
                                            Some(dev) => super::gateway_owner::LocalSession::browser_with_key(
                                                host.clone(),
                                                connection.clone(),
                                                dev.clone(),
                                                token_key,
                                            ),
                                            None => super::gateway_owner::LocalSession::new_with_key(
                                                host.clone(),
                                                connection.clone(),
                                                token_key,
                                            ),
                                        };
                                        match local {
                                            Ok(mut local) => revocable(&cancel, async move {
                                                let native_live = device.is_none()
                                                    && !cookie
                                                    && desktop_ticket.as_ref().is_some_and(|t| {
                                                        t.local_desktop(&host) && t.bound(&host, &connection)
                                                    });
                                                let executed = local
                                                    .domain_request(
                                                        resolved,
                                                        loopback_surface,
                                                        !writable,
                                                        native_live,
                                                        &watches,
                                                    )
                                                    .await;
                                                match executed.payload {
                                                    Ok(res) => json!({"version":VERSION,"id":executed.id,"result":res}),
                                                    Err(err) => json!({"version":VERSION,"id":executed.id,"error":err}),
                                                }
                                            })
                                            .await
                                            .unwrap_or_default(),
                                            Err(_) => json!({
                                                "version": VERSION,
                                                "id": req_id,
                                                "error": crate::domains::format_domain_error(
                                                    "FORBIDDEN",
                                                    "forbidden",
                                                    None,
                                                    None,
                                                    Some(false),
                                                )
                                            }),
                                        }
                                    });
                                }
                                crate::domains::schema::DomainLane::Query => {
                                    if queries.len() + domain_watch_opens.len() >= MAX_PENDING_QUERIES {
                                        let err = crate::domains::format_domain_error(
                                            "CAPACITY_EXCEEDED",
                                            "Host query queue full",
                                            Some("queryQueueFull"),
                                            None,
                                            Some(false),
                                        );
                                        send(&mut socket, &json!({"version":VERSION,"id":resolved.id,"error":err})).await?;
                                        continue;
                                    }
                                    let is_watch = matches!(
                                        resolved.target,
                                        crate::domains::DomainCallTarget::Method(spec)
                                            if spec.kind == crate::domains::schema::DomainMethodKind::Watch
                                    );
                                    let host = host.clone();
                                    let device = device_id.clone();
                                    let connection = connection_id.clone();
                                    let desktop_ticket = desktop.clone();
                                    let watches = domain_watches.clone();
                                    let cancel = cancel.clone();
                                    let req_id = resolved.id.clone();
                                    if is_watch {
                                        domain_watch_opens.spawn_local(async move {
                                            let local = match &device {
                                                Some(dev) => super::gateway_owner::LocalSession::browser_with_key(
                                                    host.clone(),
                                                    connection.clone(),
                                                    dev.clone(),
                                                    token_key,
                                                ),
                                                None => super::gateway_owner::LocalSession::new_with_key(
                                                    host.clone(),
                                                    connection.clone(),
                                                    token_key,
                                                ),
                                            };
                                            match local {
                                                Ok(mut local) => revocable(&cancel, async move {
                                                    let native_live = device.is_none()
                                                        && !cookie
                                                        && desktop_ticket.as_ref().is_some_and(|t| {
                                                            t.local_desktop(&host) && t.bound(&host, &connection)
                                                        });
                                                    let executed = local
                                                        .domain_request(
                                                            resolved,
                                                            loopback_surface,
                                                            !writable,
                                                            native_live,
                                                            &watches,
                                                        )
                                                        .await;
                                                    let reply = match executed.payload {
                                                        Ok(res) => json!({"version":VERSION,"id":executed.id,"result":res}),
                                                        Err(err) => json!({"version":VERSION,"id":executed.id,"error":err}),
                                                    };
                                                    (reply, executed.activate_watch_after_send)
                                                })
                                                .await
                                                .unwrap_or_default(),
                                                Err(_) => (
                                                    json!({
                                                        "version": VERSION,
                                                        "id": req_id,
                                                        "error": crate::domains::format_domain_error(
                                                            "FORBIDDEN",
                                                            "forbidden",
                                                            None,
                                                            None,
                                                            Some(false),
                                                        )
                                                    }),
                                                    None,
                                                ),
                                            }
                                        });
                                    } else {
                                        queries.spawn_local(async move {
                                            let local = match &device {
                                                Some(dev) => super::gateway_owner::LocalSession::browser_with_key(
                                                    host.clone(),
                                                    connection.clone(),
                                                    dev.clone(),
                                                    token_key,
                                                ),
                                                None => super::gateway_owner::LocalSession::new_with_key(
                                                    host.clone(),
                                                    connection.clone(),
                                                    token_key,
                                                ),
                                            };
                                            match local {
                                                Ok(mut local) => revocable(&cancel, async move {
                                                    let native_live = device.is_none()
                                                        && !cookie
                                                        && desktop_ticket.as_ref().is_some_and(|t| {
                                                            t.local_desktop(&host) && t.bound(&host, &connection)
                                                        });
                                                    // Only the WS that consumed this native desktop ticket can
                                                    // provide pages. Never accept a parent identifier on the wire.
                                                    let channel = match desktop_ticket.as_ref().map(|ticket| &ticket.kind) {
                                                        Some(DesktopTicketKind::Native { parent, desktop: true })
                                                            if native_live && nsh_desktop && writable
                                                                && host.gateway.workbench.desktop.parent(parent)
                                                                && matches!(&resolved.target, crate::domains::DomainCallTarget::Method(spec) if spec.domain=="nsh_browser")
                                                            => Some(host.browsers().router.channel(&connection,parent)),
                                                        _ => None,
                                                    };
                                                    let executed = crate::domains::nsh_browser::CHANNEL.scope(channel,
                                                        local.domain_request(resolved,loopback_surface,!writable,native_live,&watches)
                                                    ).await;
                                                    match executed.payload {
                                                        Ok(res) => json!({"version":VERSION,"id":executed.id,"result":res}),
                                                        Err(err) => json!({"version":VERSION,"id":executed.id,"error":err}),
                                                    }
                                                })
                                                .await
                                                .unwrap_or_default(),
                                                Err(_) => json!({
                                                    "version": VERSION,
                                                    "id": req_id,
                                                    "error": crate::domains::format_domain_error(
                                                        "FORBIDDEN",
                                                        "forbidden",
                                                        None,
                                                        None,
                                                        Some(false),
                                                    )
                                                }),
                                            }
                                        });
                                    }
                                }
                                crate::domains::schema::DomainLane::Mutation => {
                                    if !writable {
                                        let err = crate::domains::format_domain_error(
                                            "FORBIDDEN",
                                            "forbidden",
                                            Some("readOnly"),
                                            resolved.command_id.as_deref(),
                                            Some(false),
                                        );
                                        send(&mut socket, &json!({"version":VERSION,"id":resolved.id,"error":err})).await?;
                                        continue;
                                    }
                                    if pending_commands >= MAX_PENDING_COMMANDS {
                                        let err = crate::domains::format_domain_error(
                                            "CAPACITY_EXCEEDED",
                                            "Host command queue full",
                                            Some("commandQueueFull"),
                                            resolved.command_id.as_deref(),
                                            Some(false),
                                        );
                                        send(&mut socket, &json!({"version":VERSION,"id":resolved.id,"error":err})).await?;
                                        continue;
                                    }
                                    commands.push_back(raw);
                                }
                            }
                            continue;
                        }
                        if let Some(method) = raw["method"].as_str().filter(|m| swarm::registered(m)) {
                            // 无法关联的请求直接断开，避免回写协议不允许的 id。
                            let id = raw["id"].as_str().filter(|id| (1..=64).contains(&id.len())).context("invalid request")?;
                            if let Some(error) = validate_swarm_envelope(&raw).err()
                                .or_else(|| swarm::route(method, swarm_v1, writable && permits("submit")))
                            {
                                let error = read_error_for_host(Some(&host), &error, method, None);
                                send(&mut socket, &json!({"version":VERSION,"id":id,"error":error})).await?;
                                continue;
                            }
                            let result=Box::pin(host.swarm_request(&swarm_feed,method,&raw["params"])).await;
                            ensure!(alive(), "authentication failed");
                            let response=match result {
                                Ok(result)=>json!({"version":VERSION,"id":id,"result":result}),
                                Err(e)=>json!({"version":VERSION,"id":id,"error":read_error_for_host(Some(&host),&e,method,None)}),
                            };
                            send(&mut socket,&response).await?;
                            continue;
                        }
                        if let Some(method)=raw["method"].as_str().filter(|m|super::NATIVE_METHODS.contains(m) && METHODS.contains(m) && !m.starts_with("web.") && (*m!="worktree.project.add" || raw["params"].get("expectedGeneration").is_some())) {
                            let result=async{
                                ensure!(raw["version"]==VERSION && raw["id"].as_str().is_some_and(|id|!id.is_empty()) && raw.get("context").is_none() && raw.get("commandId").is_none(),"INVALID_PARAMS");
                                ensure!(writable && device_id.is_none() && !cookie && desktop.as_ref().is_some_and(|ticket|ticket.local_desktop(&host)),"FORBIDDEN");
                                let mut params=raw["params"].clone();
                                let watch=super::session_commands::take_side_watch(method,&mut params,side_watch)?;
                                host.generation(params["expectedGeneration"].as_str().context("INVALID_PARAMS")?)?;
                                params.as_object_mut().unwrap().remove("expectedGeneration");
                                host.admission()?;
                                if let Some(generation)=watch {
                                    ensure!(creates.len()+pending_commands<MAX_PENDING_COMMANDS,"CAPACITY_EXCEEDED");
                                    let (h,conn,c,request,ticket)=(host.clone(),connection_id.clone(),cancel.clone(),raw.clone(),desktop.clone().unwrap());
                                    creates.spawn_local(async move {
                                        revocable(&c,async move {
                                            let mut watch=super::session_commands::CreateWatch { generation, project:None, alias:None };
                                            let result=async {
                                                ensure!(ticket.local_desktop(&h) && ticket.bound(&h,&conn),"FORBIDDEN");
                                                h.admission()?;
                                                Box::pin(super::native_desktop::gateway_with_watch(&h,&conn,"side.create",params,Some(&mut watch))).await
                                            }.await;
                                            (request,result,watch)
                                        }).await
                                    });
                                    return Ok(None);
                                }
                                Box::pin(super::native_desktop::gateway(&host,&connection_id,method,params)).await.map(Some)
                            }.await;
                            ensure!(alive(),"FORBIDDEN");
                            let reply=match result{
                                Ok(None)=>continue,
                                Ok(Some(result))=>json!({"version":VERSION,"id":raw["id"],"result":result}),
                                Err(e)=>json!({"version":VERSION,"id":raw["id"],"error":loopback_error_with_host(Some(&host),&raw,&e)}),
                            };
                            send(&mut socket,&reply).await?;
                            continue;
                        }
                        if let Some(method)=raw["method"].as_str().filter(|m|m.starts_with("browser.runtime.")) {
                            let result = if runtime && METHODS.contains(&method) {
                                host.runtime_rpc(method,raw.clone(),Some((device_id.as_deref(),writable,desktop.as_ref()))).await
                            } else { Err(anyhow::anyhow!("FORBIDDEN")) };
                            let reply=match result {
                                Ok(result)=>json!({"version":VERSION,"id":raw["id"],"result":result}),
                                Err(e)=>json!({"version":VERSION,"id":raw["id"],"error":loopback_error_with_host(Some(&host),&raw,&e)}),
                            };
                            send(&mut socket,&reply).await?;
                            continue;
                        }
                        if matches!(raw["method"].as_str(),Some("browser.session.subscribe"|"browser.check")){
                            let mut local=match &device_id{
                                Some(device)=>super::gateway_owner::LocalSession::browser_with_key(host.clone(),connection_id.clone(),device.clone(),token_key)?,
                                None=>super::gateway_owner::LocalSession::new_with_key(host.clone(),connection_id.clone(),token_key)?,
                            };
                            let reply=Box::pin(local_request(&host,&mut local,device_id.as_deref(),activation_errors,raw)).await;
                            ensure!(alive(),"FORBIDDEN");
                            send(&mut socket,&reply).await?;
                            continue
                        }
                        if let Some(method) = raw["method"].as_str().filter(|method| matches!(*method,"browser.annotation.query"|"browser.profile.query") || (writable && (WRITE_METHODS.contains(method) || CATALOG_METHODS.contains(method) || DEFERRED_METHODS.contains(method) || BROWSER_WRITES.contains(method)))) {
                            let id = raw["id"].as_str().filter(|id| !id.is_empty() && id.len() <= 64).context("invalid request")?.to_owned();
                            let lane = request_lane(method, &raw["params"]).context("missing Host method lane")?;
                            let (full, reason) = match lane {
                                RemoteMethodLane::Control => (recovery.len() >= MAX_PENDING_RECOVERY, "recoveryQueueFull"),
                                RemoteMethodLane::Query => (queries.len() >= MAX_PENDING_QUERIES, "queryQueueFull"),
                                RemoteMethodLane::Mutation => (pending_commands >= MAX_PENDING_COMMANDS, "commandQueueFull"),
                            };
                            if full {
                                let mut error = loopback_error_with_host(Some(&host), &raw, &anyhow::anyhow!("CAPACITY_EXCEEDED"));
                                // 同一 code 可能来自命令、查询或核对队列，写明哪一队满了才能在详情里定位。
                                error["reason"] = json!(reason);
                                error["method"] = json!(raw["method"]);
                                if let Some(composer) = Composer::parse(&raw) {
                                    let duplicate = raw["commandId"].as_str().is_some_and(|id| {
                                        inflight_command.as_deref().is_some_and(|active| active.eq_ignore_ascii_case(id))
                                        || commands.iter().any(|queued| queued["commandId"].as_str().is_some_and(|other| other.eq_ignore_ascii_case(id)))
                                    });
                                    composer.refuse_local(&new_session()?, &mut error, duplicate).await;
                                } else {
                                    error["submissionUnknown"] = json!(queued_upload_outcome_unknown(
                                        &raw, inflight_upload.as_deref(), &commands,
                                        |id| upload_admissions.as_ref().is_some_and(|ledger| ledger.never_dispatched(id)),
                                    ));
                                    eprintln!("Host request not admitted: method={} reason={reason}", raw["method"].as_str().filter(|m|known_loopback_method(m)).unwrap_or("<unknown>"));
                                }
                                send(&mut socket, &json!({"version":VERSION,"id":id,
                                    "error":error
                                })).await?;
                            } else if matches!(method,"schedules.subscribe"|"schedules.unsubscribe") {
                                // 同一写循环内发布订阅基线，再允许发送首个增量。
                                let mut local = match &device_id {
                                    Some(device)=>super::gateway_owner::LocalSession::browser_with_key(host.clone(),connection_id.clone(),device.clone(),token_key)?,
                                    None=>super::gateway_owner::LocalSession::new_with_key(host.clone(),connection_id.clone(),token_key)?,
                                };
                                let response=local_request(&host,&mut local,device_id.as_deref(),activation_errors,raw).await;
                                ensure!(alive(),"authentication failed");
                                send(&mut socket,&response).await?;
                            } else if lane == RemoteMethodLane::Mutation {
                                commands.push_back(raw);
                                #[cfg(test)]
                                if let Some(queued) = host.loopback.pause_after_enqueue.take() {
                                    let (resume, paused) = oneshot::channel();
                                    let _ = queued.send(resume);
                                    let _ = paused.await;
                                }
                            } else {
                                let host = host.clone();
                                let device = device_id.clone();
                                let connection = connection_id.clone();
                                let tasks = if lane == RemoteMethodLane::Control { &mut recovery } else { &mut queries };
                                let cancel = cancel.clone();
                                tasks.spawn_local(async move {
                                    // 独立通道不消费上传或观察状态，仍绑定原主体与连接。
                                    let local = match &device {
                                        Some(device) => {
                                            super::gateway_owner::LocalSession::browser_with_key(
                                                host.clone(),
                                                connection,
                                                device.clone(),
                                                token_key,
                                            )
                                        }
                                        None => super::gateway_owner::LocalSession::new_with_key(
                                            host.clone(),
                                            connection,
                                            token_key,
                                        ),
                                    };
                                    match local {
                                        Ok(mut local) => {local.set_adapter_features(capabilities_v1,catalog_v1); local.set_deferred_send(deferred_send); revocable(&cancel, local_request(&host, &mut local, device.as_deref(), activation_errors, raw)).await.unwrap_or_default()},
                                        Err(error) => json!({"version":VERSION,"id":id,"error":loopback_error_with_host(Some(&host), &raw, &error)}),
                                    }
                                });
                            }
                            continue;
                        }
                        if let (false, Some(id)) = (writable, raw["method"].as_str().filter(|method| WRITE_METHODS.contains(method) || CATALOG_METHODS.contains(method) || DEFERRED_METHODS.contains(method) || BROWSER_WRITES.contains(method)).and(raw["id"].as_str())) {
                            let mut error = read_error(&wire::error("methodNotFound","method is not available on this connection"));
                            if let Some(composer) = Composer::parse(&raw) {
                                composer.refuse_local(&new_session()?, &mut error, false).await;
                            }
                            send(&mut socket,&json!({"version":VERSION,"id":id,"error":error})).await?;
                            continue;
                        }
                        let input: ReadRequest = serde_json::from_value(raw)?;
                        ensure!(input.id.len() <= 256, "invalid request");
                        let req_method = input.method.clone();
                        let req_project = input.context.as_ref().map(|c| c.project_id.clone());
                        let watching = input.method == "session.watch";
                        if watching || matches!(input.method.as_str(), "session.open" | "session.openPersisted") {
                            let validated: Result<(
                                ReadContext,
                                String,
                                super::conversation_read::OpenMode,
                                bool,
                            )> = (|| {
                                ensure!(input.version == VERSION, wire::error("unsupportedVersion","Host requires version 1"));
                                ensure!(!input.id.is_empty(), wire::error("invalidRequest","id must be nonempty"));
                                ensure!(METHODS.contains(&input.method.as_str()) && negotiated, wire::error("methodNotFound","method is not available on this connection"));
                                let context = input.context.context("INVALID_PARAMS")?;
                                if watching {
                                    let params: protocol::LoopbackSessionWatchParams = serde_json::from_value(input.params)?;
                                    let mode = if params.mode.is_some() {
                                        ensure!(persisted_watch, wire::error("methodNotFound", "persisted watch was not negotiated"));
                                        super::conversation_read::OpenMode::Persisted
                                    } else {
                                        ensure!(context.service_generation.is_some(), "INVALID_PARAMS");
                                        super::conversation_read::OpenMode::Live
                                    };
                                    ensure!(!params.thread_id.is_empty() && params.thread_id.len() <= 256, "INVALID_PARAMS");
                                    return Ok((context, params.thread_id, mode, false));
                                }
                                if input.method == "session.openPersisted" {
                                    ensure!(persisted_history, wire::error("methodNotFound", "persisted history was not negotiated"));
                                    let params: protocol::ConversationOpenParams = serde_json::from_value(input.params)?;
                                    return Ok((
                                        context,
                                        params.thread_id,
                                        super::conversation_read::OpenMode::Persisted,
                                        false,
                                    ));
                                }
                                let params: protocol::LoopbackSessionOpenParams = serde_json::from_value(input.params)?;
                                // 未协商 sessionOpenAutoV1 时严格拒绝新增 mode/reconnect 字段，防止协议面漂移。
                                if params.mode.is_some() || params.reconnect.is_some() {
                                    ensure!(session_open_auto, "INVALID_PARAMS");
                                }
                                let mode = match params.mode {
                                    Some(protocol::LoopbackSessionOpenParamsFieldMode::Value1) => {
                                        super::conversation_read::OpenMode::Auto
                                    }
                                    Some(protocol::LoopbackSessionOpenParamsFieldMode::Value3) => {
                                        ensure!(persisted_history, wire::error("methodNotFound", "persisted history was not negotiated"));
                                        super::conversation_read::OpenMode::Persisted
                                    }
                                    None | Some(protocol::LoopbackSessionOpenParamsFieldMode::Value2) => {
                                        ensure!(context.service_generation.is_some(), "INVALID_PARAMS");
                                        super::conversation_read::OpenMode::Live
                                    }
                                };
                                Ok((
                                    context,
                                    params.thread_id,
                                    mode,
                                    params.reconnect.unwrap_or(false),
                                ))
                            })();
                            match validated {
                                Ok((context, thread_id, mode, reconnect)) => {
                                    // 同一目标只保留最后一次在途读取。移出时立即取消旧任务并释放名额。
                                    if watching {
                                        if let Some(index) = pending_watches.iter().position(|watch| watch.project == context.project_id && watch.thread == thread_id) {
                                            let PendingWatch { id, project, created, .. } = pending_watches.swap_remove(index);
                                            if let Some((mut receipt,_))=created {
                                                receipt["watchError"]=json!({"code":"SUPERSEDED"});
                                                send(&mut socket,&json!({"version":VERSION,"id":id,"result":receipt})).await?;
                                            } else {
                                                let cancelled = read_error_for_host(Some(&host), &anyhow::anyhow!("RESYNC_REQUIRED"), "session.watch", Some(&project));
                                                send(&mut socket, &json!({"version":VERSION,"id":id,"error":cancelled})).await?;
                                            }
                                        } else if watched.len() + pending_watches.len() >= MAX_WATCHED {
                                            let limit = wire::error("LIMIT_EXCEEDED","close another watched conversation first");
                                            send(&mut socket, &json!({"version":VERSION,"id":input.id,"error":read_error_for_host(Some(&host), &limit, "session.watch", Some(&context.project_id))})).await?;
                                            continue;
                                        }
                                    }
                                    let host_clone = host.clone();
                                    let project_id = context.project_id.clone();
                                    let watch_thread = watching.then(|| thread_id.clone());
                                    let expected_generation = context.service_generation.clone();
                                    let allow_persisted = persisted_history;
                                    let cloud_auth = match &device_id {
                                        Some(id) => super::cloud_sessions::CloudActivationAuth::BrowserDevice {
                                            device_id: id.clone(),
                                        },
                                        None => super::cloud_sessions::CloudActivationAuth::DesktopLocal,
                                    };
                                    let cancel = cancel.clone();
                                    let open = async move {
                                        revocable(&cancel, super::conversation_read::ConversationReader::open_auto(
                                            &host_clone,
                                            &project_id,
                                            expected_generation.as_deref(),
                                            &thread_id,
                                            mode,
                                            reconnect,
                                            allow_persisted,
                                            &cloud_auth,
                                        )).await.context("FORBIDDEN")?
                                    };
                                    // 附加观察独立占用配额，等待项目锁时仍允许主会话切换和设备撤权。
                                    if let Some(thread) = watch_thread {
                                        pending_watches.push(PendingWatch {
                                            created: None, id: input.id,
                                            project: context.project_id,
                                            thread,
                                            handle: AbortOnDropHandle::new(tokio::task::spawn_local(open)),
                                        });
                                        continue;
                                    }
                                    if let Some((old_id, old_method, old_project, old_handle)) = pending_open.take() {
                                        drop(old_handle);
                                        let cancelled = read_error_for_host(Some(&host), &anyhow::anyhow!("RESYNC_REQUIRED"), &old_method, Some(&old_project));
                                        send(&mut socket, &json!({"version":VERSION,"id":old_id,"error":cancelled})).await?;
                                    }
                                    reader = None;
                                    let handle = AbortOnDropHandle::new(tokio::task::spawn_local(open));
                                    pending_open = Some((input.id, req_method, context.project_id, handle));
                                }
                                Err(error) => {
                                    send(&mut socket, &json!({"version":VERSION,"id":input.id,"error":read_error_for_host(Some(&host), &error, &req_method, req_project.as_deref())})).await?;
                                }
                            }
                            continue;
                        }
                        let result: Result<Value> = async {
                            ensure!(input.version == VERSION, wire::error("unsupportedVersion","Host requires version 1"));
                            ensure!(!input.id.is_empty(), wire::error("invalidRequest","id must be nonempty"));
                            ensure!(METHODS.contains(&input.method.as_str()) && (negotiated || input.method == "host.status"), wire::error("methodNotFound","method is not available on this connection"));
                            match input.method.as_str() {
                                "web.mintSurfaceBootstrap"|"web.redeemSurfaceBootstrap"|"web.revokeSurfaceBootstrap"|"web.surfaceSession" => {
                                    ensure!(input.context.is_none() && (writable || device_id.is_some()
                                        && (input.method != "web.mintSurfaceBootstrap" || input.params["readOnly"] == true)), "FORBIDDEN");
                                    host.loopback.surface_control(&host,&connection_id,device_id.as_deref(),&input.method,input.params)
                                }
                                "host.status" => { ensure!(input.context.is_none() && input.params.as_object().is_some_and(|params|params.is_empty()), wire::error("invalidRequest","status takes no arguments")); host.dispatch("host.status",input.params).await },
                                "diagnostics.healthSummary" => {
                                    ensure!(input.context.is_none() && input.params.as_object().is_some_and(|params|params.is_empty()), "INVALID_PARAMS");
                                    if device_id.as_deref().is_none_or(|d| host.loopback.browser_permits(d, "manage")) {
                                        Ok(host.diagnostics_health_summary_local().await)
                                    } else {
                                        let degraded: Vec<String> = host.degraded_project_ids().into_iter().collect();
                                        Ok(crate::diagnostics::health_summary_project_scoped(degraded))
                                    }
                                }
                                "shell.subscribe" => {
                                    ensure!(input.context.is_none() && input.params.as_object().is_some_and(|params|params.is_empty()), "INVALID_PARAMS");
                                    let (subscription,value) = super::shell_subscription::Subscription::open(&host,&connection_id).await?;
                                    shell=Some(subscription); Ok(value)
                                }
                                "shell.unsubscribe" => {
                                    ensure!(input.context.is_none(), "INVALID_PARAMS");
                                    let params: protocol::ReadSubscriptionParams = serde_json::from_value(input.params)?;
                                    let closed=shell.as_ref().is_some_and(|sub|sub.id()==params.subscription_id);
                                    if closed {shell=None;}
                                    Ok(json!({"closed":closed}))
                                }
                                "session.history" | "artifact.read" => {
                                    let context=input.context.context("INVALID_PARAMS")?;
                                    let subscription=input.params.get("subscriptionId").and_then(Value::as_str);
                                    let active=match watched.iter_mut().find(|value|Some(value.subscription())==subscription) {
                                        Some(value)=>value,
                                        None=>reader.as_mut().context("RESYNC_REQUIRED")?,
                                    };
                                    ensure!(active.project()==context.project_id && context.service_generation.as_deref()==Some(active.generation()), "RESYNC_REQUIRED");
                                    let value=if input.method=="session.history" {
                                        active.history(&host,serde_json::from_value(input.params)?).await?
                                    } else {active.media(&host,&input.params).await?};
                                    Ok(keys(&host,&connection_id,value))
                                }
                                "subscription.close" => {
                                    let context=input.context.context("INVALID_PARAMS")?;
                                    let params: protocol::ReadSubscriptionParams=serde_json::from_value(input.params)?;
                                    if let Some(client)=&browser && client.subscriptions.borrow_mut().close(&context.project_id,&params.subscription_id)?{
                                        return Ok(json!({"closed":true}));
                                    }
                                    if let Some(index)=watched.iter().position(|value|value.subscription()==params.subscription_id) {
                                        ensure!(watched[index].project()==context.project_id, "FORBIDDEN");
                                        watched.remove(index);
                                        return Ok(json!({"closed":true}));
                                    }
                                    if let Some(active)=&reader {ensure!(active.project()==context.project_id, "FORBIDDEN");}
                                    let closed=reader.as_ref().is_some_and(|active|active.subscription()==params.subscription_id);
                                    if closed {reader=None;}
                                    Ok(json!({"closed":closed}))
                                }
                                _=>unreachable!(),
                            }
                        }.await;
                        ensure!(alive(), "authentication failed");
                        let response=match result {
                            Ok(value)=>json!({"version":VERSION,"id":input.id,"result":value}),
                            Err(error)=>json!({"version":VERSION,"id":input.id,"error":read_error_for_host(Some(&host), &error, &req_method, req_project.as_deref())}),
                        };
                        send(&mut socket,&response).await?;
                    }
                    Message::Ping(_)=>{tokio::time::timeout(TIMEOUT,socket.flush()).await??;}
                    Message::Pong(_)=>{},
                    _=>break,
                }
            }
            event=async {match reader.as_mut(){Some(reader)=>reader.next_event().await,None=>std::future::pending().await}} => {
                let active=reader.as_mut().unwrap();
                let outcome=match event {Ok(event)=>active.event(&host,event).await,Err(error)=>Err(error)};
                ensure!(alive(), "authentication failed");
                match outcome {
                    Ok(Some(event))=>notify(&mut socket,keys(&host,&connection_id,event)).await?,
                    Ok(None)=>{},
                    Err(error)=>{
                        let value=keys(&host,&connection_id,active.invalidated(&error));
                        reader=None;
                        notify(&mut socket,value).await?;
                    }
                }
            }
            (event,index)=next_watched(&mut watched), if !watched.is_empty() => {
                let active=&mut watched[index];
                let outcome=match event {Ok(event)=>active.event(&host,event).await,Err(error)=>Err(error)};
                ensure!(alive(), "authentication failed");
                match outcome {
                    Ok(Some(event))=>notify(&mut socket,keys(&host,&connection_id,event)).await?,
                    Ok(None)=>{},
                    Err(error)=>{
                        let value=keys(&host,&connection_id,watched.remove(index).invalidated(&error));
                        notify(&mut socket,value).await?;
                    }
                }
            }
            _=tick.tick(), if shell.is_some()=>{
                let active=shell.as_mut().unwrap();
                let refreshed = active.refresh(&host).await;
                ensure!(alive(), "authentication failed");
                match refreshed {
                    Ok(Some(event))=>notify(&mut socket,event).await?,
                    Ok(None)=>{},
                    Err(error)=>{
                        let mut event=active.invalidated();
                        event["error"]=read_error(&error);
                        shell=None;
                        notify(&mut socket,event).await?;
                    }
                }
            }
            // 配对设备仍按原频率检查撤权。本机订阅由同一连接的命令建立，完成时重新进入 select。
            _=async { browser.as_ref().unwrap().wait_for_poll(&mut stream_tick, device_id.is_some()).await },if browser.as_ref().is_some_and(|client| device_id.is_some() || !client.subscriptions.borrow().is_empty())=>{
                let client=browser.as_ref().unwrap();
                ensure!(alive(),"FORBIDDEN");
                let events=client.subscriptions.borrow_mut().poll(&host)?;
                for event in events{notify(&mut socket,event).await?;}
                ensure!(alive(),"FORBIDDEN");
                streams.poll(&host,&client.subscriptions.borrow(),cancel);
            }
            frame=streams.next(),if browser_enabled && command.is_none() && recovery.is_empty() && queries.is_empty() && commands.is_empty()=>{
                if let Some(frame)=frame{
                    let client=browser.as_ref().unwrap();
                    ensure!(alive(),"FORBIDDEN");
                    if frame.current(&host,&client.subscriptions.borrow())?{
                        send_browser_frame(&mut socket,frame.bytes).await?;
                    }
                }
            }
            _=changes.changed()=>{
                if !alive() { break; }
                if writable && device_id.is_none(){for event in host.schedule_events(&connection_id)? {notify(&mut socket,event).await?;}}
                // 先送出最新目录状态，再发 session.invalidated，避免客户端在过期 ready 状态下误重开正在停止的会话。
                if let Some(active)=shell.as_mut() {
                    let refreshed = active.refresh(&host).await;
                    ensure!(alive(), "authentication failed");
                    match refreshed {
                        Ok(Some(event))=>notify(&mut socket,event).await?,
                        Ok(None)=>{},
                        Err(error)=>{
                            let mut event=active.invalidated();
                            event["error"]=read_error(&error);
                            shell=None;
                            notify(&mut socket,event).await?;
                        }
                    }
                }
                if let Some(active)=&reader
                    && !active.current(&host) {
                        let event=keys(&host,&connection_id,active.invalidated(&anyhow::anyhow!("RESYNC_REQUIRED")));
                        reader=None;
                        notify(&mut socket,event).await?;
                    }
                while let Some(index)=watched.iter().position(|value|!value.current(&host)) {
                    let event=keys(&host,&connection_id,watched.remove(index).invalidated(&anyhow::anyhow!("RESYNC_REQUIRED")));
                    notify(&mut socket,event).await?;
                }
                if domains_v1 {
                    let check_session = new_session()?;
                    let native_live = device_id.is_none()
                        && !cookie
                        && desktop
                            .as_ref()
                            .is_some_and(|t| t.local_desktop(&host) && t.bound(&host, &connection_id));
                    let invalidated = domain_watches.invalidate_where(
                        &host.gateway.domains.watches,
                        |scope, grant| {
                            check_session.recheck_domain_watch(
                                loopback_surface,
                                native_live,
                                scope,
                                grant,
                            )
                        },
                    );
                    for ev in invalidated {
                        send(&mut socket, &json!({"version":VERSION,"method":"domain.invalidated","params":ev})).await?;
                    }
                }
            }
        }
    }
    domain_watches.clear_all(&host.gateway.domains.watches);
    Ok(())
}

fn validate_swarm_envelope(raw: &Value) -> Result<()> {
    ensure!(
        raw["version"] == VERSION,
        wire::error("unsupportedVersion", "Host requires version 1")
    );
    ensure!(
        raw["params"].is_object()
            && raw.as_object().is_some_and(|frame| frame
                .keys()
                .all(|key| matches!(key.as_str(), "version" | "id" | "method" | "params"))),
        "INVALID_PARAMS"
    );
    Ok(())
}

fn request_lane(method: &str, params: &Value) -> Option<RemoteMethodLane> {
    // 创建正在等待 setup 时，取消必须能越过同连接的业务队列。
    if method == "worktree.command" && params["operation"] == "worktreeCancel" {
        return Some(RemoteMethodLane::Control);
    }
    // 手动压缩会等待模型摘要，避免占满单并发 Mutation 队列阻塞同连接发送；线程互斥由 Core 的 state.compacting 保证。
    if method == "manage.command" && params["operation"] == "contextCompact" {
        return Some(RemoteMethodLane::Query);
    }
    // 过渡：到 0.2.0 删。desktop.command 拆分后由各 Schema 方法声明通道。
    if method == "desktop.command" {
        match (
            params["command"].as_str(),
            params["request"]["operation"].as_str(),
        ) {
            (Some("reconcile"), _) => return Some(RemoteMethodLane::Control),
            // 终端长轮询、只读面板查询与长耗时手动压缩走 Query 通道，避免占满单并发 Mutation 队列阻塞其它写操作；压缩互斥由 Core 的 state.compacting 保证。
            (
                Some("manage"),
                Some(
                    "inspect"
                    | "context"
                    | "contextCompact"
                    | "mcpForms"
                    | "plan"
                    | "goal"
                    | "permissions"
                    | "interactions"
                    | "processes"
                    | "process"
                    | "processOutput"
                    | "processWait"
                    | "processSubmission"
                    | "skills"
                    | "skill"
                    | "providers"
                    | "profile"
                    | "workflows"
                    | "workflow"
                    | "workgroups"
                    | "workgroup"
                    | "workgroupPolicy"
                    | "workgroupArtifact"
                    | "workgroupArtifactStatus"
                    | "workgroupCapabilities"
                    | "workgroupSubmission"
                    | "executions"
                    | "execution"
                    | "executionTrace"
                    | "executionTraceResult"
                    | "executionArtifact"
                    | "agents"
                    | "agentSubmission",
                ),
            )
            | (
                Some("workspace"),
                Some(
                    "info"
                    | "status"
                    | "list"
                    | "search"
                    | "read"
                    | "review"
                    | "reviewCommits"
                    | "reviewBranches"
                    | "turnReview"
                    | "gitState"
                    | "localDirectoryReference",
                ),
            )
            | (Some("resources"), Some("skills"))
            | (Some("chatgpt"), Some("status"))
            | (Some("prediction"), Some("request" | "cancel")) => {
                return Some(RemoteMethodLane::Query);
            }
            _ => {}
        }
    }
    protocol::remote_method_lane(method)
}

fn queued_upload_outcome_unknown(
    request: &Value,
    inflight: Option<&str>,
    queued: &VecDeque<Value>,
    never_dispatched: impl FnOnce(&str) -> bool,
) -> bool {
    let Some(id) = super::gateway_owner::UploadAdmissions::request_id(request) else {
        return false;
    };
    // 拒绝的是本帧；同一上传的其它帧可能已交给 Core，或将在写队列中继续执行。
    !never_dispatched(&id)
        || inflight == Some(id.as_str())
        || queued.iter().any(|raw| {
            super::gateway_owner::UploadAdmissions::request_id(raw).as_deref() == Some(id.as_str())
        })
}

async fn local_request(
    host: &Host,
    local: &mut super::gateway_owner::LocalSession,
    device: Option<&str>,
    activation_errors: bool,
    raw: Value,
) -> Value {
    local.set_activation_errors(activation_errors);
    let result = async {
        ensure!(host.loopback.current(device), "FORBIDDEN");
        ensure!(
            raw["version"] == VERSION,
            wire::error("unsupportedVersion", "Host requires version 1")
        );
        let object = raw.as_object().context("INVALID_PARAMS")?;
        ensure!(
            object.keys().all(|key| matches!(
                key.as_str(),
                "version" | "id" | "method" | "params" | "context" | "commandId"
            )),
            "INVALID_PARAMS"
        );
        if let Some(device) = device {
            ensure!(
                host.loopback
                    .browser_method_permitted(device, raw["method"].as_str().unwrap_or_default()),
                "FORBIDDEN"
            );
        }
        let mut envelope = raw.clone();
        envelope.as_object_mut().unwrap().remove("version");
        local.request(&envelope).await
    }
    .await;
    match result {
        Ok(value) => json!({"version":VERSION,"id":raw["id"],"result":value}),
        Err(error) => {
            let mut reply = loopback_error_with_host(Some(host), &raw, &error);
            local
                .annotate_submission_rejection(&raw, &error, &mut reply)
                .await;
            local.upload_admissions().annotate_error(&raw, &mut reply);
            json!({"version":VERSION,"id":raw["id"],"error":reply})
        }
    }
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadContext {
    project_id: String,
    service_generation: Option<String>,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadRequest {
    version: u32,
    id: String,
    method: String,
    params: Value,
    context: Option<ReadContext>,
}
/// 等任一附加观察的下一条 Core 事件；广播接收可安全取消，未选中的不会丢事件。
async fn next_watched(
    watched: &mut [super::conversation_read::ConversationReader],
) -> (Result<Option<super::schedule_connection::CoreEvent>>, usize) {
    let (event, index, _) = futures_util::future::select_all(
        watched
            .iter_mut()
            .map(|reader| Box::pin(reader.next_event())),
    )
    .await;
    (event, index)
}

fn keys(host: &Host, connection: &str, mut value: Value) -> Value {
    value["connectionId"] = json!(connection);
    value["gatewayGeneration"] = json!(host.identity.generation);
    value
}
fn verified_loopback_project(host: &Host, supplied: &str) -> bool {
    host.slots.borrow().contains_key(supplied)
        || (super::cloud_sessions::CloudSessions::is_virtual(supplied)
            && host
                .gateway
                .workbench
                .cloud
                .sessions
                .owner(host, supplied)
                .is_ok())
}

fn known_loopback_method(method: &str) -> bool {
    swarm::registered(method)
        || method == crate::domains::METHOD_DOMAIN_RECEIPT
        || method == crate::domains::METHOD_DOMAIN_UNSUBSCRIBE
        || crate::domains::lookup_method_spec(method).is_some()
        || METHODS.contains(&method)
        || WRITE_METHODS.contains(&method)
        || CATALOG_METHODS.contains(&method)
        || DEFERRED_METHODS.contains(&method)
        || BROWSER_WRITES.contains(&method)
        || super::browser_service::is_read(method)
        || method == "read"
}

#[cfg(test)]
pub(super) fn loopback_error(request: &Value, error: &anyhow::Error) -> Value {
    loopback_error_with_host(None, request, error)
}

fn mark_rejected(result: &mut Value, command: Option<&Value>) {
    result["submissionUnknown"] = json!(false);
    if let Some(command) = command {
        result["commandId"] = command.clone();
    }
}

fn loopback_error_with_host(host: Option<&Host>, request: &Value, error: &anyhow::Error) -> Value {
    if let Some(mut result) = super::task_catalog::task_rejection_response(error) {
        mark_rejected(&mut result, request.get("commandId"));
        return result;
    }
    let message = error.to_string();
    let wire_err = error.downcast_ref::<wire::Error>();
    let classified_read = request["method"]
        .as_str()
        .and_then(|method| crate::read_errors::classify_read_error(method, error));
    let code = wire_err
        .map(|error| error.code)
        .or_else(|| classified_read.as_ref().map(|classified| classified.code))
        .unwrap_or_else(|| super::gateway_owner::error_code(&message));
    let diag_id = wire::diagnostic_id();
    let mut value = json!({"code":code,"message":"Host command failed","diagnosticId":diag_id});
    // Host 自己写的错误说明可以给界面看；其余原因可能带内部细节，只给代码与脱敏摘要。
    if let Some(error) = wire_err {
        value["message"] = json!(error.message);
        if let Some(stage) = error.stage {
            value["stage"] = json!(stage);
        }
        if let Some(detail) = &error.detail {
            value["detail"] = json!(detail);
        }
        if let Some(retryable) = error.retryable {
            value["retryable"] = json!(retryable);
        }
    } else if let Some(classified) = &classified_read {
        value["message"] = json!(classified.message);
        value["retryable"] = json!(classified.retryable);
        if let Some(core_error) = &classified.synthesized_core_error {
            value["coreError"] = core_error.clone();
        }
        if let Some(native) = error.downcast_ref::<super::schedule_connection::RpcFailure>() {
            value["coreError"] = native.0.clone();
        }
    }
    if request["method"] == "session.control"
        && error.is::<super::gateway_owner::ControlTargetChanged>()
    {
        mark_rejected(&mut value, request.get("commandId"));
    }
    if request["method"] == "desktop.command"
        && let Some(rejection) = error.downcast_ref::<super::workbench_submissions::CoreRejection>()
        && request["params"]["request"]["requestId"] == rejection.request_id
    {
        mark_rejected(&mut value, request["params"]["request"].get("requestId"));
        value["admissionState"] = json!("rejected");
        if let Some(reason) = rejection.reason {
            value["reason"] = json!(reason);
            value["message"] = json!(reason);
        } else {
            // 未识别的 Core 拒绝可能含私有细节，不能把原文当成公开原因。
            value["message"] = json!(code);
        }
    }
    if request["method"] == "manage.command"
        && request["params"]["operation"] == "processStart"
        && code == "COMMAND_FAILED"
        && value["message"] == super::manage_service::CONNECTION_PROCESSES_DISABLED
    {
        value["reason"] = json!("connectionProcessesDisabled");
    }
    if Composer::parse(request).is_none() {
        let log_cause = loopback_log_cause(error, wire_err, code, &message);
        let log_method = request["method"]
            .as_str()
            .filter(|name| known_loopback_method(name))
            .unwrap_or("<unknown>");
        let log_project = request["context"]["projectId"]
            .as_str()
            .filter(|supplied| host.is_some_and(|h| verified_loopback_project(h, supplied)))
            .unwrap_or("-");
        eprintln!(
            "Host command failed: diagnosticId={diag_id} method={log_method} project={log_project} code={code} stage={} cause={log_cause}",
            value["stage"].as_str().unwrap_or("-"),
        );
    }
    if matches!(
        request["method"].as_str(),
        Some(
            "library.command"
                | "worktree.command"
                | "trajectory.command"
                | "feedback.command"
                | "manage.command"
                | "providers.command"
                | "plugins.command"
                | "bots.command"
                | "analytics.import"
        )
    ) {
        value["commandId"] = request["commandId"].clone();
        value["submissionUnknown"] = json!(
            !(super::gateway_owner::settled_failure(code)
                || matches!(
                    code,
                    "CAPABILITY_UNAVAILABLE"
                        | "COMMAND_FAILED"
                        | "scheduleWorkspaceRequired"
                        | "botsUnavailable"
                        | "stopInProgress"
                ))
        );
    } else if matches!(
        request["method"].as_str(),
        Some("providers.read" | "bots.read" | "diagnostics.collect" | "diagnostics.healthSummary")
    ) {
        value["submissionUnknown"] = json!(false);
    }
    value
}

fn read_error(error: &anyhow::Error) -> Value {
    read_error_for_host(None, error, "read", None)
}

#[cfg(test)]
fn read_error_for(error: &anyhow::Error, method: &str, project: Option<&str>) -> Value {
    read_error_for_host(None, error, method, project)
}

fn read_error_for_host(
    host: Option<&Host>,
    error: &anyhow::Error,
    method: &str,
    project: Option<&str>,
) -> Value {
    let message = error.to_string();
    let wire_err = error.downcast_ref::<wire::Error>();
    let classified_read = crate::read_errors::classify_read_error(method, error);
    let code = wire_err
        .map(|error| error.code)
        .or_else(|| classified_read.as_ref().map(|classified| classified.code))
        .unwrap_or_else(|| match message.as_str() {
            _ if error.downcast_ref::<serde_json::Error>().is_some() => "INVALID_PARAMS",
            "INVALID_PARAMS" => "INVALID_PARAMS",
            "FORBIDDEN" => "FORBIDDEN",
            "RESYNC_REQUIRED" => "RESYNC_REQUIRED",
            "RESOURCE_UNAVAILABLE" => "RESOURCE_UNAVAILABLE",
            "CORE_INCOMPATIBLE" => "CORE_INCOMPATIBLE",
            "CORE_CONNECTION_TIMEOUT" => "CORE_CONNECTION_TIMEOUT",
            "CORE_EXPLICITLY_STOPPED" => "CORE_EXPLICITLY_STOPPED",
            "CLOUD_NOT_CONFIGURED" => "CLOUD_NOT_CONFIGURED",
            "CLOUD_AUTH_REJECTED" => "CLOUD_AUTH_REJECTED",
            "CLOUD_SANDBOX_EXPIRED" => "CLOUD_SANDBOX_EXPIRED",
            "CLOUD_GATEWAY_UNAVAILABLE" => "CLOUD_GATEWAY_UNAVAILABLE",
            "CLOUD_HANDSHAKE_TIMEOUT" => "CLOUD_HANDSHAKE_TIMEOUT",
            "CLOUD_DISCONNECTED" => "CLOUD_DISCONNECTED",
            "CLOUD_CONNECTION_CLOSED" => "CLOUD_CONNECTION_CLOSED",
            "CLOUD_UNSUPPORTED_SESSION" => "CLOUD_UNSUPPORTED_SESSION",
            _ => "CORE_UNAVAILABLE",
        });
    let diag_id = wire::diagnostic_id();
    let mut value =
        json!({"code":code,"message":"Host read request failed","diagnosticId":diag_id});
    if let Some(error) = wire_err {
        value["message"] = json!(error.message);
        if let Some(stage) = error.stage {
            value["stage"] = json!(stage);
        }
        if let Some(detail) = &error.detail {
            value["detail"] = json!(detail);
        }
        if let Some(retryable) = error.retryable {
            value["retryable"] = json!(retryable);
        }
    } else if let Some(classified) = &classified_read {
        value["message"] = json!(classified.message);
        value["retryable"] = json!(classified.retryable);
        if let Some(core_error) = &classified.synthesized_core_error {
            value["coreError"] = core_error.clone();
        }
    }
    if let Some(native) = error.downcast_ref::<super::schedule_connection::RpcFailure>() {
        value["coreError"] = native.0.clone();
    }
    let log_cause = loopback_log_cause(error, wire_err, code, &message);
    let log_method = if known_loopback_method(method) {
        method
    } else {
        "<unknown>"
    };
    let log_project = project
        .filter(|supplied| host.is_some_and(|h| verified_loopback_project(h, supplied)))
        .unwrap_or("-");
    eprintln!(
        "Host read failed: diagnosticId={diag_id} method={log_method} project={log_project} code={code} stage={} cause={log_cause}",
        value["stage"].as_str().unwrap_or("-"),
    );
    value
}

fn loopback_log_cause(
    error: &anyhow::Error,
    wire_err: Option<&wire::Error>,
    code: &str,
    message: &str,
) -> String {
    if error.downcast_ref::<serde_json::Error>().is_some() {
        return "invalid_json_params".to_owned();
    }
    if let Some(err) = wire_err {
        return err
            .detail
            .as_deref()
            .map(wire::sanitize_detail)
            .unwrap_or_else(|| err.code.to_owned());
    }
    if let Some(areal_engine::Error::HistoryRead { reason, .. }) =
        error.downcast_ref::<areal_engine::Error>()
    {
        return (*reason).to_owned();
    }
    if let Some(native) = error.downcast_ref::<super::schedule_connection::RpcFailure>() {
        if let Some(reason) = native.0["data"]["reason"]
            .as_str()
            .filter(|reason| !reason.is_empty())
        {
            return wire::sanitize_detail(reason);
        }
        let rpc_message = native.0["message"]
            .as_str()
            .filter(|text| !text.is_empty())
            .map(wire::sanitize_detail);
        return match (native.0["code"].as_i64(), rpc_message) {
            (Some(rpc_code), Some(rpc_message)) => format!("rpc({rpc_code}): {rpc_message}"),
            (Some(rpc_code), None) => format!("rpc({rpc_code})"),
            (None, Some(rpc_message)) => rpc_message,
            (None, None) => wire::sanitize_detail(message),
        };
    }
    if matches!(
        code,
        "INVALID_PARAMS" | "FORBIDDEN" | "RESYNC_REQUIRED" | "RESOURCE_UNAVAILABLE"
    ) {
        return code.to_owned();
    }
    wire::sanitize_detail(message)
}
// 部分 WS 帧无法撤回，慢写超时必须丢弃整个连接，不能继续复用半帧。
async fn send_browser_frame<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    bytes: Vec<u8>,
) -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(2),
        socket.send(Message::Binary(bytes.into())),
    )
    .await??;
    Ok(())
}

#[tokio::test]
async fn browser_slow_consumer_stops_binary_write() {
    let (send, _stalled) = tokio::io::duplex(1);
    let mut socket = WebSocketStream::from_raw_socket(send, Role::Server, None).await;
    let error = send_browser_frame(&mut socket, vec![0; 524288])
        .await
        .unwrap_err();
    assert!(error.is::<tokio::time::error::Elapsed>());
}
async fn notify(socket: &mut Socket, event: Value) -> Result<()> {
    let method = event["event"].as_str().context("invalid event")?;
    send(
        socket,
        &json!({"version":VERSION,"method":method,"params":event}),
    )
    .await
}

async fn send<S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(
    socket: &mut WebSocketStream<S>,
    value: &Value,
) -> Result<()> {
    let mut bytes = serde_json::to_string(value)?;
    if bytes.len() > wire::MAX_FRAME && value.get("id").is_some() {
        // 响应超限只结算传输失败，不能断开整个连接，也不能把已执行的写入改判为未受理。
        let mut error = json!({"code":"LIMIT_EXCEEDED",
            "message":"请求结果超过传输大小限制，请缩小读取范围；连接仍可继续使用",
            "reason":"responseTooLarge","submissionUnknown":true});
        if let Some(command) = value["result"].get("commandId") {
            error["commandId"] = command.clone();
        }
        bytes = serde_json::to_string(&json!({"version":VERSION,"id":value["id"],"error":error}))?;
    }
    ensure!(
        bytes.len() <= wire::MAX_FRAME,
        "response exceeds frame limit"
    );
    tokio::time::timeout(TIMEOUT, socket.send(Message::Text(bytes.into()))).await??;
    Ok(())
}

#[cfg(test)]
#[path = "loopback_tests.rs"]
mod tests;
