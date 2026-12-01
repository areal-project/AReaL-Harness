use super::*;
use crate::gateway::{
    relay::{RelayConfig, RelayEvent, RelayHandle, RelayOwner},
    wire,
};
use tokio::task::JoinSet;
#[path = "control.rs"]
mod control;
#[path = "enrollment.rs"]
mod enrollment;
#[path = "push.rs"]
mod push;
#[path = "session.rs"]
mod session;
pub(crate) use session::models::projectless_models;
pub(crate) use session::{error_code, rich_message_input_with_command, write_limits};

/// 执行方明确报出的失败：结果已知，不记成“结果未知”，也不需要事后核对。
/// 后台中途退出时未完成的请求也是 CAPABILITY_UNAVAILABLE，所以它和兜底的 CORE_UNAVAILABLE 不算。
pub(crate) fn settled_failure(code: &str) -> bool {
    error_code(code) == code
        && !matches!(
            code,
            "CAPABILITY_UNAVAILABLE" | "CORE_UNAVAILABLE" | "SUBMISSION_UNKNOWN"
        )
}

/// 本机桌面写入口，包装 Gateway 会话的本机主体。
pub(crate) struct LocalSession(session::Session);
impl LocalSession {
    pub(crate) fn random_token_key() -> Result<[u8; 32]> {
        session::Session::random_token_key()
    }
    pub(crate) fn new(host: Rc<Host>, connection: String) -> Result<Self> {
        Ok(Self(session::Session::local(host, connection)?))
    }
    pub(crate) fn new_with_key(
        host: Rc<Host>,
        connection: String,
        token_key: [u8; 32],
    ) -> Result<Self> {
        Ok(Self(session::Session::local_with_key(
            host, connection, token_key,
        )?))
    }
    pub(crate) fn browser_with_key(
        host: Rc<Host>,
        connection: String,
        device: String,
        token_key: [u8; 32],
    ) -> Result<Self> {
        Ok(Self(session::Session::browser_with_key(
            host, connection, device, token_key,
        )?))
    }
    pub(crate) async fn request(&mut self, request: &Value) -> Result<Value> {
        self.0.local_request(request).await
    }
}

#[derive(Default)]
pub(super) struct Gateway {
    pub(super) local_relay: crate::local_relay::LocalRelay,
    pub(super) workbench: super::workbench_route::Supervisor,
    generation: RefCell<String>,
    status: RefCell<Value>,
    pub pending: std::cell::Cell<usize>,
    pub peers: RefCell<BTreeMap<String, usize>>,
    active: RefCell<BTreeMap<String, ActiveSession>>,
    last_seen: RefCell<BTreeMap<String, u64>>,
    invite: RefCell<Option<Invite>>,
    pairs: RefCell<BTreeMap<String, PendingPair>>,
    counters: Arc<crate::gateway::relay::Counters>,
    direct: RefCell<Option<crate::gateway::direct::DirectHandle>>,
    prepared_direct: RefCell<Option<DirectRunning>>,
    direct_error: RefCell<String>,
    push_supported: std::cell::Cell<bool>,
    relay_reconnect: std::cell::Cell<bool>,
    push_diagnostic: RefCell<String>,
    completions: RefCell<BTreeMap<String, push::Completion>>,
    completion_changed: Notify,
    sending: Rc<RefCell<std::collections::BTreeSet<String>>>,
}
struct Invite {
    request_id: String,
    digest: String,
    secret: String,
    expires_at: u64,
    transport: String,
}
#[derive(Clone)]
struct PendingPair {
    id: String,
    name: String,
    client_kind: Option<String>,
    expires_at: u64,
    previous_revision: u64,
    signal: Rc<Notify>,
    rejected: Rc<std::cell::Cell<Option<&'static str>>>,
}
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
#[derive(Clone, Copy)]
pub(super) enum TransportKind {
    Relay,
    Direct,
}
pub(super) struct Admission {
    generation: String,
    kind: TransportKind,
    transport: String,
    close: Rc<dyn Fn()>,
}
struct ActiveSession {
    peer: String,
    kind: TransportKind,
    revision: Value,
    transport: String,
    close: Rc<dyn Fn()>,
}
pub(super) fn transport_key(config: &Value, kind: TransportKind) -> String {
    let fields: &[&str] = match kind {
        TransportKind::Relay => &[
            "identity",
            "enabled",
            "relay",
            "relayProtocol",
            "room",
            "capability",
            "relayLocal",
        ],
        TransportKind::Direct => &["identity", "directEnabled", "directPort", "network"],
    };
    let transport = fields
        .iter()
        .filter_map(|key| {
            config
                .get(*key)
                .map(|value| ((*key).to_owned(), value.clone()))
        })
        .collect::<serde_json::Map<_, _>>();
    storage::digest(&serde_json::to_vec(&transport).unwrap())
}
impl Gateway {
    pub fn current(&self, generation: &str) -> bool {
        self.generation.borrow().as_str() == generation
    }
    pub fn status(&self) -> Value {
        let mut status = self.status.borrow().clone();
        if let Some(status) = status.as_object_mut() {
            status.insert("pushSupported".into(), json!(self.push_supported.get()));
            status.insert(
                "pushDiagnostic".into(),
                json!(self.push_diagnostic.borrow().as_str()),
            );
        }
        status
    }
    fn cancel_pair(&self) {
        *self.invite.borrow_mut() = None;
        for pair in self.pairs.borrow().values() {
            pair.rejected.set(Some("PAIRING_CANCELLED"));
            pair.signal.notify_one();
        }
    }
    fn claim(&self, peer: &str, hello: &Value, config: &Value) -> Result<PendingPair> {
        use subtle::ConstantTimeEq;
        let mut active = self.invite.borrow_mut();
        let invite = active.as_ref().context("PAIRING_USED")?;
        ensure!(invite.expires_at > now_ms(), "PAIRING_EXPIRED");
        let secret = hello["inviteSecret"]
            .as_str()
            .filter(|secret| {
                secret.len() == 64
                    && secret
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            })
            .context("FORBIDDEN")?;
        ensure!(
            bool::from(secret.as_bytes().ct_eq(invite.secret.as_bytes())),
            "FORBIDDEN"
        );
        let pair = PendingPair {
            id: uuid::Uuid::new_v4().to_string(),
            name: hello["displayName"].as_str().unwrap().into(),
            client_kind: hello["clientKind"].as_str().map(str::to_owned),
            expires_at: invite.expires_at,
            previous_revision: config["deviceGrants"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|grant| grant["devicePeerId"] == peer)
                .and_then(|grant| grant["revision"].as_u64())
                .unwrap_or(0),
            signal: Rc::new(Notify::new()),
            rejected: Rc::new(std::cell::Cell::new(None)),
        };
        *active = None;
        self.pairs.borrow_mut().insert(peer.into(), pair.clone());
        Ok(pair)
    }
    pub fn refresh_config(&self, config: &Value) {
        for active in self.active.borrow().values() {
            if active.transport != transport_key(config, active.kind)
                || grant(config, &active.peer)
                    .is_none_or(|grant| grant["revision"] != active.revision)
            {
                (active.close)();
            }
        }
        for pair in self.pairs.borrow().values() {
            pair.signal.notify_one();
        }
    }
}
pub(crate) fn grant_allows_project(grant: &Value, alias: &str) -> bool {
    grant["projectIds"]
        .as_array()
        .is_some_and(|ids| ids.iter().any(|id| id == "*" || id == alias))
}
pub(super) fn grant(config: &Value, peer: &str) -> Option<Value> {
    config["deviceGrants"]
        .as_array()?
        .iter()
        .find(|grant| {
            grant["devicePeerId"] == peer
                && grant["status"] == "active"
                && grant["projectIds"].is_array()
                && grant["capabilities"]
                    .as_array()
                    .is_some_and(|caps| caps.iter().any(|cap| cap == "observe"))
        })
        .cloned()
}
fn relay(config: &Value, local: &Value) -> Result<Option<RelayConfig>> {
    if config["enabled"] != true {
        return Ok(None);
    }
    ensure!(
        config["relayProtocol"] == "areal.remote.v2",
        "unsupported Relay protocol"
    );
    let raw_relay = config["relay"]
        .as_str()
        .context("Remote Relay origin missing")?;
    let mut origin = url::Url::parse(raw_relay)?;
    ensure!(
        origin.username().is_empty()
            && origin.password().is_none()
            && origin.query().is_none()
            && origin.fragment().is_none(),
        "invalid Relay origin"
    );
    let clean_path = enrollment::normalize_relay_path(raw_relay, origin.path())?;
    let is_local_tls = origin.scheme() == "https"
        && clean_path.is_empty()
        && config["relayLocal"]["origin"].as_str()
            == Some(origin.origin().ascii_serialization().as_str());
    let local_host = if origin.scheme() == "http" || is_local_tls {
        ensure!(clean_path.is_empty(), "local Relay cannot use path prefix");
        let expected = crate::local_relay::local_origin(config)?;
        ensure!(
            config["relayLocal"]["enabled"] == true
                && local["phase"] == "running"
                && local["address"] == origin.origin().ascii_serialization()
                && origin == expected,
            "local Relay is not owned"
        );
        let authority = origin[url::Position::BeforeHost..url::Position::AfterPort].to_owned();
        let loopback = match origin.host() {
            _ if is_local_tls => std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
            Some(url::Host::Ipv6(_)) => std::net::IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
            _ => std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
        };
        origin
            .set_ip_host(loopback)
            .map_err(|_| anyhow::anyhow!("invalid local Relay loopback address"))?;
        if is_local_tls {
            let port = local["loopbackPort"]
                .as_u64()
                .and_then(|port| u16::try_from(port).ok())
                .filter(|port| *port >= 1024)
                .context("local Relay loopback port missing")?;
            origin
                .set_port(Some(port))
                .map_err(|_| anyhow::anyhow!("invalid local Relay loopback port"))?;
        }
        Some(authority)
    } else {
        ensure!(origin.scheme() == "https", "Relay requires HTTPS");
        None
    };
    origin
        .set_scheme(if local_host.is_some() { "ws" } else { "wss" })
        .map_err(|_| anyhow::anyhow!("Relay scheme"))?;
    origin.set_path(&format!("{clean_path}/remote/socket"));
    Ok(Some(RelayConfig {
        url: origin.to_string(),
        room: config["room"]
            .as_str()
            .context("Relay room missing")?
            .into(),
        capability: config["capability"]
            .as_str()
            .context("Relay capability missing")?
            .into(),
        local_host,
    }))
}
struct Running {
    handle: RelayHandle,
    tasks: JoinSet<()>,
    events: tokio::sync::mpsc::Receiver<RelayEvent>,
    identity: Rc<wire::Identity>,
    transport: String,
    attention: Rc<Mutex<push::Attention>>,
    scanning: Rc<std::cell::Cell<bool>>,
    last_scan: std::time::Instant,
    commands: std::collections::BTreeSet<String>,
}
impl Drop for Running {
    fn drop(&mut self) {
        self.handle.stop();
        self.tasks.abort_all();
    }
}
async fn run_relay(host: Rc<Host>) {
    let mut running: Option<Running> = None;
    let mut terminal_transport = None;
    let mut observed_revision = None;
    let mut next_snapshot_retry: Option<std::time::Instant> = None;
    let mut last_snapshot_error: Option<String> = None;
    loop {
        let previous_status = host.gateway.status();
        let reconnect_requested = host.gateway.relay_reconnect.replace(false);
        if reconnect_requested {
            running = None;
            terminal_transport = None;
            host.gateway.push_supported.set(false);
            next_snapshot_retry = None;
        }
        let native_owned = host.remote.native_owner().ok().flatten().is_some();
        let snapshot = if native_owned {
            if let Ok(cached) = host.remote.snapshot(&host.migration) {
                next_snapshot_retry = None;
                last_snapshot_error = None;
                Ok(cached)
            } else if next_snapshot_retry.is_some_and(|until| std::time::Instant::now() < until) {
                Err(anyhow::anyhow!(last_snapshot_error.clone().unwrap_or_else(
                    || "Remote configuration is temporarily unavailable".into()
                )))
            } else {
                match host.remote.snapshot_async(&host.migration).await {
                    Ok(loaded) => {
                        next_snapshot_retry = None;
                        last_snapshot_error = None;
                        Ok(loaded)
                    }
                    Err(error) => {
                        let message = format!("{error:#}");
                        if last_snapshot_error.as_deref() != Some(&message) {
                            eprintln!("Host remote state unavailable: {message}");
                            last_snapshot_error = Some(message);
                        }
                        // 冷加载失败（如钥匙串未授权或凭据缺失）时退避重试，避免 250ms 轮询反复触发 helper 与写盘。
                        next_snapshot_retry =
                            Some(std::time::Instant::now() + Duration::from_secs(5));
                        Err(error)
                    }
                }
            }
        } else {
            next_snapshot_retry = None;
            last_snapshot_error = None;
            Ok(Value::Null)
        };
        let desired = snapshot.as_ref().ok().filter(|_| native_owned);
        let transport =
            desired.map(|snapshot| transport_key(&snapshot["config"], TransportKind::Relay));
        if let Some(snapshot) = desired {
            if host.gateway.generation.borrow().is_empty() {
                *host.gateway.generation.borrow_mut() = uuid::Uuid::new_v4().to_string();
            }
            if observed_revision != snapshot["revision"].as_u64() {
                host.gateway.refresh_config(&snapshot["config"]);
                observed_revision = snapshot["revision"].as_u64();
            }
        }
        if snapshot.is_err() && host.remote.native_owner().ok().flatten().is_some() {
            *host.gateway.status.borrow_mut() =
                json!({"owner":"native","connected":false,"state":"unavailable"});
        }
        if running
            .as_ref()
            .is_some_and(|running| Some(&running.transport) != transport.as_ref())
        {
            running = None;
            host.gateway.push_supported.set(false);
        }
        if running.is_none()
            && terminal_transport != transport
            && let Some(snapshot) = desired
        {
            let config = &snapshot["config"];
            let startup = (|| -> Result<_> {
                let Some(configured) = relay(config, &host.gateway.local_relay.routing_state())?
                else {
                    return Ok(None);
                };
                let identity = Rc::new(wire::Identity::from_base64(
                    config["identity"]
                        .as_str()
                        .context("Remote identity missing")?,
                )?);
                let (owner, handle, events) =
                    RelayOwner::with_counters(configured, host.gateway.counters.clone());
                let mut tasks = JoinSet::new();
                tasks.spawn_local(owner.run());
                Ok(Some(Running {
                    handle,
                    tasks,
                    events,
                    identity,
                    transport: transport_key(config, TransportKind::Relay),
                    attention: Rc::new(Mutex::new(push::Attention::default())),
                    scanning: Rc::new(std::cell::Cell::new(false)),
                    last_scan: std::time::Instant::now() - Duration::from_secs(5),
                    commands: std::collections::BTreeSet::new(),
                }))
            })();
            match startup {
                Ok(next) => {
                    running = next;

                    *host.gateway.status.borrow_mut() = json!({"owner":"native","connected":false,"state":if running.is_some(){"connecting"}else{"disabled"}});
                }
                Err(_) => {
                    *host.gateway.status.borrow_mut() =
                        json!({"owner":"native","connected":false,"state":"unavailable"});
                }
            }
        }
        let event = async {
            match &mut running {
                Some(running) => running.events.recv().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            event=event=>{
                let Some(event)=event else{running=None;host.gateway.push_supported.set(false);continue;};
                match event{
                    RelayEvent::Ready{push,..}=>{host.gateway.push_supported.set(push);*host.gateway.status.borrow_mut()=json!({"owner":"native","connected":true,"state":"ready"});},
                    RelayEvent::Channel{generation: relay_generation, id, stream}=>{
                        let current=running.as_mut().unwrap();
                        let host=host.clone();let identity=current.identity.clone();let generation=host.gateway.generation.borrow().clone();
                        let handle = current.handle.clone();
                        let close = Rc::new(move || handle.abort(relay_generation, &id));
                        let admission = Admission { generation, kind:TransportKind::Relay, transport:current.transport.clone(), close };
                        current.tasks.spawn_local(async move{let _=session::Session::run(host,stream,identity,admission).await;});
                    },
                    RelayEvent::Disconnected { reason, retry, .. } => {
                        host.gateway.push_supported.set(false);
                        if !retry {
                            terminal_transport = running.as_ref().map(|running| running.transport.clone());
                        }
                        let diagnostic = match reason.as_str() {
                            "REPLACED" => Some("replaced"),
                            "UNSUPPORTED" => Some("unsupported"),
                            _ => None,
                        };
                        *host.gateway.status.borrow_mut() = json!({"owner":"native","connected":false,"state":if retry{"reconnecting"}else{"unavailable"},"relayDiagnostic":diagnostic});
                    },
                    RelayEvent::PushUnregistered(token)=>{if push::unregister_token(&host,&token).is_err(){*host.gateway.push_diagnostic.borrow_mut()="push-unregister-unavailable".into();}},
                    RelayEvent::PushDropped=>{*host.gateway.push_diagnostic.borrow_mut()="push-dropped".into();},
                }
            },
            _=tokio::time::sleep(Duration::from_millis(250))=>{},
            _=host.gateway.completion_changed.notified()=>{},
        }
        if host.gateway.status() != previous_status {
            host.changed();
        }
        if let Some(running) = &mut running {
            if host.gateway.push_supported.get()
                && !running.scanning.get()
                && running.last_scan.elapsed() >= Duration::from_secs(5)
            {
                running.last_scan = std::time::Instant::now();
                running.scanning.set(true);
                let slot = push::ScanSlot(running.scanning.clone());
                let attention = running.attention.clone();
                let host = host.clone();
                let handle = running.handle.clone();
                let transport = running.transport.clone();
                let generation = host.gateway.generation.borrow().clone();
                running.tasks.spawn_local(async move {
                    let _slot = slot;
                    push::historical(&host).await;
                    if attention
                        .lock()
                        .await
                        .tick(host.clone(), handle, transport, generation)
                        .await
                        .is_err()
                    {
                        *host.gateway.push_diagnostic.borrow_mut() = "push-scan-unavailable".into();
                    }
                });
            }
            push::start_completions(&host, running);
            while running.tasks.try_join_next().is_some() {}
        }
    }
}

struct DirectRunning {
    owner: Option<crate::gateway::direct::DirectOwner>,
    handle: crate::gateway::direct::DirectHandle,
    events: tokio::sync::mpsc::Receiver<crate::gateway::direct::DirectEvent>,
    identity: Rc<wire::Identity>,
    transport: String,
    tasks: JoinSet<()>,
}
impl Drop for DirectRunning {
    fn drop(&mut self) {
        self.handle.stop();
        self.tasks.abort_all();
    }
}
async fn prepare_direct(
    host: Rc<Host>,
    config: &Value,
    root: &std::path::Path,
) -> Result<DirectRunning> {
    use crate::gateway::direct::{Assets, DirectOwner};
    let assets = Rc::new(Assets::load(root)?);
    let port = config
        .get("directPort")
        .map(|port| {
            port.as_u64()
                .filter(|port| *port <= 65535)
                .context("invalid Direct port")
        })
        .transpose()?
        .unwrap_or(0) as u16;
    let identity = Rc::new(wire::Identity::from_base64(
        config["identity"]
            .as_str()
            .context("Remote identity missing")?,
    )?);
    let external = if config["network"]["kind"] == "organization" {
        config["network"]["publicOrigin"]
            .as_str()
            .map(str::to_owned)
    } else {
        None
    };
    let weak = Rc::downgrade(&host);
    let admit = Rc::new(move || {
        weak.upgrade().is_some_and(|host| {
            host.admission().is_ok()
                && host.gateway.pending.get() < 8
                && host.gateway.pending.get() + host.gateway.active.borrow().len() < 16
        })
    });
    let (owner, handle, events) =
        DirectOwner::bind(port, assets, external, host.gateway.counters.clone(), admit).await?;
    Ok(DirectRunning {
        owner: Some(owner),
        handle,
        events,
        identity,
        transport: transport_key(config, TransportKind::Direct),
        tasks: JoinSet::new(),
    })
}
fn asset_root(host: &Host) -> Result<PathBuf> {
    host.remote
        .native_owner()?
        .and_then(|receipt| receipt["assetRoot"].as_str().map(PathBuf::from))
        .context("Remote assets are missing")
}
async fn run_direct(host: Rc<Host>) {
    let mut running: Option<DirectRunning> = None;
    let mut attempted = None;
    loop {
        let snapshot = if host.remote.native_owner().ok().flatten().is_some() {
            host.remote.snapshot_async(&host.migration).await.ok()
        } else {
            None
        };
        let desired = snapshot
            .as_ref()
            .filter(|snapshot| snapshot["config"]["directEnabled"] == true);
        let transport =
            desired.map(|snapshot| transport_key(&snapshot["config"], TransportKind::Direct));
        if running
            .as_ref()
            .is_some_and(|running| Some(&running.transport) != transport.as_ref())
        {
            if let Some(mut previous) = running.take() {
                previous.handle.stop();
                previous.tasks.abort_all();
                while previous.tasks.join_next().await.is_some() {}
            }
            *host.gateway.direct.borrow_mut() = None;
            host.changed();
        }
        let prepared = host.gateway.prepared_direct.borrow_mut().take();
        if let Some(prepared) = prepared
            && Some(&prepared.transport) == transport.as_ref()
        {
            running = Some(prepared);
            attempted = transport.clone();
        }
        if running.is_none() && attempted != transport {
            attempted = transport.clone();
            if let Some(snapshot) = desired {
                let next = match asset_root(&host) {
                    Ok(root) => prepare_direct(host.clone(), &snapshot["config"], &root).await,
                    Err(error) => Err(error),
                };
                match next {
                    Ok(next) => {
                        running = Some(next);
                        host.gateway.direct_error.borrow_mut().clear();
                    }
                    Err(_) => {
                        *host.gateway.direct_error.borrow_mut() = "本机入口暂不可用".into();
                        host.changed();
                    }
                }
            }
        }
        if let Some(current) = &mut running
            && let Some(owner) = current.owner.take()
        {
            *host.gateway.direct.borrow_mut() = Some(current.handle.clone());
            host.gateway.direct_error.borrow_mut().clear();
            current.tasks.spawn_local(owner.run());
            host.changed();
        }
        tokio::select! {
            event = async { match &mut running { Some(current) => current.events.recv().await, None => std::future::pending().await } } => {
                let Some(crate::gateway::direct::DirectEvent::Channel {stream,close}) = event else { running=None; *host.gateway.direct.borrow_mut()=None;host.changed();continue; };
                let current = running.as_mut().unwrap();
                let admission = Admission { generation:host.gateway.generation.borrow().clone(),kind:TransportKind::Direct,transport:current.transport.clone(),close };
                let host=host.clone();let identity=current.identity.clone();
                current.tasks.spawn_local(async move { let _=session::Session::run(host,stream,identity,admission).await; });
            },
            _ = tokio::time::sleep(Duration::from_millis(250)) => {},
        }
        if let Some(current) = &mut running {
            while current.tasks.try_join_next().is_some() {}
        }
    }
}
pub(super) async fn run(host: Rc<Host>) {
    tokio::join!(
        run_relay(host.clone()),
        run_direct(host.clone()),
        run_local_relay(host)
    );
}
async fn run_local_relay(host: Rc<Host>) {
    loop {
        let previous = host.gateway.local_relay.routing_state();
        let _ = host.gateway.local_relay.poll().await;
        if host.admission().is_ok()
            && host.remote.native_owner().ok().flatten().is_some()
            && let Ok(snapshot) = host.remote.snapshot_async(&host.migration).await
        {
            if snapshot["config"]["relayLocal"]["enabled"] == true {
                match host.local_relay_source(snapshot["sourceId"].as_str().unwrap_or_default()) {
                    Ok(legacy_home) => {
                        let _ = host
                            .gateway
                            .local_relay
                            .start(
                                &host.home,
                                &host.bin,
                                &snapshot["config"],
                                legacy_home.as_deref(),
                            )
                            .await;
                    }
                    Err(_) => host.gateway.local_relay.block_source().await,
                }
            } else {
                let _ = host.gateway.local_relay.stop().await;
            }
        }
        let current = host.gateway.local_relay.routing_state();
        if previous["loopbackPort"] != current["loopbackPort"] {
            host.gateway.relay_reconnect.set(true);
        }
        if previous != current {
            host.changed();
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
impl Host {
    fn local_relay_source(&self, source: &str) -> Result<Option<PathBuf>> {
        self.migration.local_relay_home(source)
    }
}

#[cfg(test)]
mod local_relay_tests {
    use super::*;

    #[tokio::test]
    async fn ipv6_local_relay_registers_over_loopback_with_public_authority() {
        tokio::task::LocalSet::new()
            .run_until(async {
                use futures_util::{SinkExt, StreamExt};
                use tokio_tungstenite::tungstenite::{
                    Message,
                    handshake::server::{Request, Response},
                };

                let listener = tokio::net::TcpListener::bind("[::1]:0").await.unwrap();
                let port = listener.local_addr().unwrap().port();
                let authority = format!("[fd00::1]:{port}");
                let origin = format!("http://{authority}");
                let config = json!({
                    "enabled": true,
                    "relay": origin,
                    "relayProtocol": "areal.remote.v2",
                    "room": "room",
                    "capability": "capability",
                    "relayLocal": {"enabled": true, "origin": origin, "port": port}
                });
                let local = json!({"phase":"running","address":origin});
                let connected = relay(&config, &local).unwrap().unwrap();
                let peer = tokio::task::spawn_local(async move {
                    let (stream, source) = listener.accept().await.unwrap();
                    assert_eq!(source.ip(), std::net::Ipv6Addr::LOCALHOST);
                    #[allow(clippy::result_large_err)]
                    let mut socket = tokio_tungstenite::accept_hdr_async(
                        stream,
                        |request: &Request, response: Response| {
                            assert_eq!(request.headers()["Host"], authority);
                            assert_eq!(request.uri().path(), "/remote/socket");
                            Ok(response)
                        },
                    )
                    .await
                    .unwrap();
                    let registration = socket.next().await.unwrap().unwrap();
                    assert_eq!(
                        serde_json::from_str::<Value>(registration.to_text().unwrap()).unwrap(),
                        json!({"protocol":"areal.relay.v1","role":"host","room":"room","capability":"capability"})
                    );
                    let ready = json!({
                        "type": "ready",
                        "limits": {
                            "framesPerSecond": 12,
                            "bytesPerSecond": 65536,
                            "maxFrameBytes": 16384,
                            "heartbeatIntervalMs": 500
                        }
                    });
                    socket.send(Message::Text(ready.to_string().into())).await.unwrap();
                });
                let (owner, handle, mut events) = RelayOwner::new(connected);
                let owner = tokio::task::spawn_local(owner.run());
                match tokio::time::timeout(Duration::from_secs(5), events.recv()).await.unwrap() {
                    Some(RelayEvent::Ready { .. }) => {}
                    Some(RelayEvent::Disconnected { reason, .. }) => panic!("{reason}"),
                    _ => panic!("missing Relay ready event"),
                }
                handle.stop();
                owner.await.unwrap();
                peer.await.unwrap();
            })
            .await;
    }

    #[test]
    fn http_requires_the_exact_supervised_local_origin() {
        let config = json!({"enabled":true,"relay":"http://192.168.1.2:47820","relayProtocol":"areal.remote.v2","room":"room","capability":"capability","relayLocal":{"enabled":true,"origin":"http://192.168.1.2:47820","port":47820}});
        let local = json!({"phase":"running","address":"http://192.168.1.2:47820"});
        let connected = relay(&config, &local).unwrap().unwrap();
        assert_eq!(connected.url, "ws://127.0.0.1:47820/remote/socket");
        assert_eq!(connected.local_host.as_deref(), Some("192.168.1.2:47820"));
        assert!(relay(&config, &json!({"phase":"stopped"})).is_err());
        let mut changed = config.clone();
        changed["relay"] = json!("http://192.168.1.3:47820");
        assert!(relay(&changed, &local).is_err());
        changed["relay"] = json!("https://relay.example");
        assert_eq!(
            relay(&changed, &json!({})).unwrap().unwrap().local_host,
            None
        );

        let mut prefixed = config.clone();
        prefixed["relay"] = json!("https://gateway.example.org/app/bot/relay");
        prefixed["relayLocal"]["enabled"] = json!(false);
        let parsed = relay(&prefixed, &json!({})).unwrap().unwrap();
        assert_eq!(
            parsed.url,
            "wss://gateway.example.org/app/bot/relay/remote/socket"
        );
        assert!(parsed.local_host.is_none());
    }
}
