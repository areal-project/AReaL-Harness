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
pub(in crate::server) mod session;
pub(crate) use session::models::projectless_models;
pub(crate) use session::{
    CATALOG_METHODS, DEFERRED_METHODS, DEFERRED_SEND_ENABLED, UploadAdmissions, error_code,
    parse_first_message, rich_message_input_with_command, write_limits,
};

/// 执行方明确报出的失败：结果已知，不记成“结果未知”，也不需要事后核对。
/// 后台中途退出时未完成的请求也是 CAPABILITY_UNAVAILABLE，所以它和兜底的 CORE_UNAVAILABLE 不算。
pub(crate) fn settled_failure(code: &str) -> bool {
    error_code(code) == code
        && !matches!(
            code,
            "CAPABILITY_UNAVAILABLE" | "CORE_UNAVAILABLE" | "SUBMISSION_UNKNOWN"
        )
}

/// The original control has no journal entry after the target check failed.
#[derive(Debug)]
pub(super) struct ControlTargetChanged;

impl std::fmt::Display for ControlTargetChanged {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TARGET_CHANGED")
    }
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
    pub(crate) fn native_capabilities(&self, project: &str) -> Result<Value> {
        Ok(json!(self.0.effective(
            project,
            session::adapter::CORE,
            &session::adapter::NativeCoreAdapter
        )?))
    }
    pub(crate) fn set_adapter_features(&mut self, capabilities: bool, catalog: bool) {
        self.0.capabilities_v1 = capabilities;
        self.0.catalog_v1 = catalog;
    }
    pub(crate) fn set_deferred_send(&mut self, enabled: bool) {
        self.0.deferred_send = enabled;
    }
    pub(crate) fn set_activation_errors(&mut self, enabled: bool) {
        self.0.activation_errors = enabled;
    }
    pub(crate) fn upload_admissions(&self) -> UploadAdmissions {
        self.0.upload_admissions()
    }
    pub(crate) async fn request(&mut self, request: &Value) -> Result<Value> {
        self.0.local_request(request).await
    }
    pub(crate) async fn domain_request(
        &mut self,
        resolved: crate::domains::ResolvedDomainEnvelope,
        surface: crate::domains::schema::DomainSurface,
        read_only: bool,
        native_owner_live: bool,
        feed: &crate::domains::watch::DomainWatchFeed,
    ) -> crate::domains::ExecutedDomainReply {
        self.0
            .execute_domain_envelope(resolved, surface, read_only, native_owner_live, feed)
            .await
    }
    pub(crate) fn recheck_domain_watch(
        &self,
        surface: crate::domains::schema::DomainSurface,
        native_owner_live: bool,
        scope: &crate::domains::watch::WatchScopeBinding,
        required_grant: crate::domains::schema::DomainGrant,
    ) -> Option<&'static str> {
        self.0
            .recheck_domain_watch_binding(surface, native_owner_live, scope, required_grant)
    }
}

type QueueRemovalGates = RefCell<BTreeMap<(String, String), std::rc::Weak<tokio::sync::Mutex<()>>>>;

#[derive(Default)]
pub(super) struct Gateway {
    queue_removals: QueueRemovalGates,
    pub(crate) domains: crate::domains::DomainRuntime,
    pub(super) swarm: std::cell::OnceCell<super::swarm::Bus>,
    pub(super) deferred_host: std::cell::OnceCell<std::rc::Weak<Host>>,
    deferred_workers: RefCell<BTreeMap<(String, String), bool>>,
    #[cfg(test)]
    pub(super) disable_deferred: Cell<bool>,
    #[cfg(test)]
    pub(super) enable_swarm: Cell<bool>,
    #[cfg(test)]
    before_deferred_rpc: Cell<Option<fn(&Host)>>,
    #[cfg(test)]
    adapters: RefCell<BTreeMap<String, Rc<dyn session::adapter::AgentAdapter>>>,
    pub(super) local_relay: crate::local_relay::LocalRelay,
    pub(super) workbench: super::workbench_route::Supervisor,
    pub(in crate::server) generation: RefCell<String>,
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
    pub(super) pending_creations: RefCell<BTreeMap<PendingCreationKey, Rc<PendingCreationEntry>>>,
    pub(crate) capabilities_cache: CapabilitiesCache,
}

/// 按项目与在线 Core 连接代际严格隔离的 `areal/capabilities` 缓存键。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct CapabilitiesCacheKey {
    project_id: String,
    service_id: String,
    generation: String,
    connection_id: String,
}

impl CapabilitiesCacheKey {
    pub(crate) fn new(
        project_id: &str,
        service_id: &str,
        generation: &str,
        connection_id: &str,
    ) -> Self {
        Self {
            project_id: project_id.to_owned(),
            service_id: service_id.to_owned(),
            generation: generation.to_owned(),
            connection_id: connection_id.to_owned(),
        }
    }
}

struct CapabilitiesFlight {
    id: u64,
    notify: Notify,
    invalidated: std::cell::Cell<bool>,
}

enum CapabilitiesCacheEntry {
    InFlight(Rc<CapabilitiesFlight>),
    Ready(Value),
}

fn is_valid_capabilities(value: &Value) -> bool {
    value["features"].is_object()
        && value["methods"].as_array().is_some_and(|methods| {
            methods
                .iter()
                .all(|method| method.as_str().is_some_and(|name| !name.is_empty()))
        })
}

/// 同一 `(project_id, service_id, generation, connection_id)` 内单飞合并并缓存能力快照；
/// 失败、取消或畸形响应绝不写入缓存，换代、断连或同连接刷新时立即失效。
#[derive(Default)]
pub(crate) struct CapabilitiesCache {
    #[cfg(test)]
    waiter_joined: Notify,
    next_flight_id: std::cell::Cell<u64>,
    entries: RefCell<BTreeMap<CapabilitiesCacheKey, CapabilitiesCacheEntry>>,
}

struct CapabilitiesFlightGuard<'a> {
    cache: &'a CapabilitiesCache,
    key: CapabilitiesCacheKey,
    flight: Rc<CapabilitiesFlight>,
    completed: bool,
}

impl Drop for CapabilitiesFlightGuard<'_> {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let mut entries = self.cache.entries.borrow_mut();
        let matches = matches!(
            entries.get(&self.key),
            Some(CapabilitiesCacheEntry::InFlight(current))
                if Rc::ptr_eq(current, &self.flight) && current.id == self.flight.id
        );
        if matches {
            entries.remove(&self.key);
        }
        drop(entries);
        self.flight.notify.notify_waiters();
    }
}

impl CapabilitiesCache {
    pub(crate) fn invalidate_project(&self, project_id: &str) {
        let mut waiters = Vec::new();
        {
            let mut entries = self.entries.borrow_mut();
            let stale: Vec<_> = entries
                .keys()
                .filter(|key| key.project_id == project_id)
                .cloned()
                .collect();
            for key in stale {
                if let Some(CapabilitiesCacheEntry::InFlight(flight)) = entries.remove(&key) {
                    flight.invalidated.set(true);
                    waiters.push(flight);
                }
            }
        }
        for flight in waiters {
            flight.notify.notify_waiters();
        }
    }

    pub(crate) async fn get_or_fetch<F, Fut>(
        &self,
        key: CapabilitiesCacheKey,
        fetch: F,
    ) -> Result<Value>
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = Result<Value>>,
    {
        let mut waiter_retry = false;
        loop {
            let existing = {
                let entries = self.entries.borrow();
                match entries.get(&key) {
                    Some(CapabilitiesCacheEntry::Ready(caps)) => {
                        return Ok(caps.clone());
                    }
                    Some(CapabilitiesCacheEntry::InFlight(flight)) => Some(flight.clone()),
                    None => None,
                }
            };
            if let Some(flight) = existing {
                #[cfg(test)]
                self.waiter_joined.notify_waiters();
                flight.notify.notified().await;
                if flight.invalidated.get() {
                    // 已失效的陈旧等待者绝不能回环驱逐新代际的新建单飞条目，直接走原 fetch 收敛。
                    return fetch().await;
                }
                waiter_retry = true;
                continue;
            }
            let flight_id = self.next_flight_id.get().wrapping_add(1);
            self.next_flight_id.set(flight_id);
            let flight = Rc::new(CapabilitiesFlight {
                id: flight_id,
                notify: Notify::new(),
                invalidated: std::cell::Cell::new(false),
            });
            let mut stale_waiters = Vec::new();
            let bypass_cache = {
                let mut entries = self.entries.borrow_mut();
                let other_keys: Vec<_> = entries
                    .keys()
                    .filter(|candidate| {
                        candidate.project_id == key.project_id && *candidate != &key
                    })
                    .cloned()
                    .collect();
                if waiter_retry && !other_keys.is_empty() {
                    true
                } else {
                    // 仅由新发起的调用清理同一项目的旧代际或旧连接条目，避免换代后残留。
                    for old in other_keys {
                        if let Some(CapabilitiesCacheEntry::InFlight(old_flight)) =
                            entries.remove(&old)
                        {
                            old_flight.invalidated.set(true);
                            stale_waiters.push(old_flight);
                        }
                    }
                    entries.insert(
                        key.clone(),
                        CapabilitiesCacheEntry::InFlight(flight.clone()),
                    );
                    false
                }
            };
            for old_flight in stale_waiters {
                old_flight.notify.notify_waiters();
            }
            if bypass_cache {
                return fetch().await;
            }
            let mut guard = CapabilitiesFlightGuard {
                cache: self,
                key: key.clone(),
                flight: flight.clone(),
                completed: false,
            };
            let fetched = fetch().await?;
            {
                let mut entries = self.entries.borrow_mut();
                let still_owner = matches!(
                    entries.get(&key),
                    Some(CapabilitiesCacheEntry::InFlight(current))
                        if Rc::ptr_eq(current, &flight) && current.id == flight.id
                );
                if still_owner {
                    if is_valid_capabilities(&fetched) {
                        entries.insert(key, CapabilitiesCacheEntry::Ready(fetched.clone()));
                    } else {
                        entries.remove(&key);
                    }
                }
            }
            guard.completed = true;
            flight.notify.notify_waiters();
            return Ok(fetched);
        }
    }
}

impl Gateway {
    pub(crate) fn invalidate_capabilities(&self, project_id: &str) {
        self.capabilities_cache.invalidate_project(project_id);
    }

    pub(crate) async fn cached_capabilities<F, Fut>(
        &self,
        key: CapabilitiesCacheKey,
        fetch: F,
    ) -> Result<Value>
    where
        F: Fn() -> Fut,
        Fut: std::future::Future<Output = Result<Value>>,
    {
        self.capabilities_cache.get_or_fetch(key, fetch).await
    }
}

/// 待结算建会表按主体、项目与小写命令 ID 隔离，与持久化命令日志的归属范围一致。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct PendingCreationKey {
    host_peer: String,
    device_peer: String,
    project: String,
    command_id: String,
}

impl PendingCreationKey {
    pub(super) fn new(host_peer: &str, device_peer: &str, project: &str, command_id: &str) -> Self {
        Self {
            host_peer: host_peer.to_owned(),
            device_peer: device_peer.to_owned(),
            project: project.to_owned(),
            command_id: command_id.to_ascii_lowercase(),
        }
    }
}

/// 等待中的会话创建与绑定追发消息的 FIFO 协调态（仅存于 Host 运行态，最终由 Core 落盘回执为准）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum PendingCreationOutcome {
    InFlight,
    Accepted {
        thread_id: String,
        execution_project: String,
    },
    Rejected {
        code: String,
        message: String,
    },
    Unknown,
}

pub(super) struct PendingCreationEntry {
    pub(super) host_peer: String,
    pub(super) device_peer: String,
    pub(super) semantic_digest: String,
    pub(super) outcome: RefCell<PendingCreationOutcome>,
    pub(super) notify: Rc<Notify>,
    pub(super) fifo: RefCell<std::collections::VecDeque<(String, String)>>,
    pub(super) fifo_notify: Rc<Notify>,
    pub(super) created_at: u64,
}

impl Gateway {
    /// 仅由首个成功登记该在途建会槽位的调用方返回 `Ok(Some(entry))` 并持有结算守卫；
    /// 语义冲突的并发重试直接返回 `COMMAND_CONFLICT` 且不触碰原槽位；
    /// 同语义并发重试返回 `Ok(None)`，避免非拥有者在出错或取消时毒化原在途建会。
    pub(super) fn try_register_pending_creation(
        &self,
        host_peer: &str,
        device_peer: &str,
        project: &str,
        command_id: &str,
        semantic_digest: &str,
    ) -> Result<Option<Rc<PendingCreationEntry>>> {
        let mut map = self.pending_creations.borrow_mut();
        // 清理最旧的已结算且无待发追发项的条目，避免长时间运行后无界增长。
        while map.len() >= 128 {
            let oldest = map
                .iter()
                .filter(|(_, entry)| {
                    !matches!(*entry.outcome.borrow(), PendingCreationOutcome::InFlight)
                        && entry.fifo.borrow().is_empty()
                })
                .min_by_key(|(_, entry)| entry.created_at)
                .map(|(k, _)| k.clone());
            let Some(oldest) = oldest else { break };
            map.remove(&oldest);
        }
        let key = PendingCreationKey::new(host_peer, device_peer, project, command_id);
        if let Some(existing) = map.get(&key)
            && matches!(*existing.outcome.borrow(), PendingCreationOutcome::InFlight)
        {
            ensure!(
                existing.semantic_digest == semantic_digest,
                "COMMAND_CONFLICT"
            );
            return Ok(None);
        }
        let entry = Rc::new(PendingCreationEntry {
            host_peer: host_peer.to_owned(),
            device_peer: device_peer.to_owned(),
            semantic_digest: semantic_digest.to_owned(),
            outcome: RefCell::new(PendingCreationOutcome::InFlight),
            notify: Rc::new(Notify::new()),
            fifo: RefCell::new(std::collections::VecDeque::new()),
            fifo_notify: Rc::new(Notify::new()),
            created_at: now_ms(),
        });
        map.insert(key, entry.clone());
        Ok(Some(entry))
    }

    pub(super) fn get_pending_creation(
        &self,
        host_peer: &str,
        device_peer: &str,
        project: &str,
        command_id: &str,
    ) -> Option<Rc<PendingCreationEntry>> {
        let key = PendingCreationKey::new(host_peer, device_peer, project, command_id);
        self.pending_creations.borrow().get(&key).cloned()
    }

    /// 当 command.read 或日志对账确认了原先 UNKNOWN 的创建结果时，同步刷新缓存条目，避免后续追发继续被误判。
    pub(super) fn resolve_pending_creation_from_record(
        &self,
        host_peer: &str,
        device_peer: &str,
        project: &str,
        command_id: &str,
        record: &Value,
    ) {
        let outcome = match record["admissionState"].as_str() {
            Some("accepted") => {
                let Some(thread_id) = record["threadId"].as_str().filter(|id| !id.is_empty())
                else {
                    return;
                };
                let execution_project = record["receipt"]["result"]["executionProjectId"]
                    .as_str()
                    .filter(|id| !id.is_empty())
                    .unwrap_or(project)
                    .to_owned();
                PendingCreationOutcome::Accepted {
                    thread_id: thread_id.to_owned(),
                    execution_project,
                }
            }
            Some("rejected") => PendingCreationOutcome::Rejected {
                code: record["error"]["code"]
                    .as_str()
                    .unwrap_or("CREATION_FAILED")
                    .to_owned(),
                message: record["error"]["message"]
                    .as_str()
                    .unwrap_or("会话创建失败，待发消息已保留。")
                    .to_owned(),
            },
            _ => return,
        };
        let key = PendingCreationKey::new(host_peer, device_peer, project, command_id);
        if let Some(entry) = self.pending_creations.borrow().get(&key).cloned()
            && !matches!(
                *entry.outcome.borrow(),
                PendingCreationOutcome::Accepted { .. }
            )
        {
            *entry.outcome.borrow_mut() = outcome;
            entry.notify.notify_waiters();
        }
    }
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
pub(in crate::server) enum TransportKind {
    Relay,
    Direct,
}
pub(in crate::server) struct Admission {
    pub(in crate::server) generation: String,
    pub(in crate::server) kind: TransportKind,
    pub(in crate::server) transport: String,
    pub(in crate::server) close: Rc<dyn Fn()>,
}
struct ActiveSession {
    peer: String,
    kind: TransportKind,
    revision: Value,
    transport: String,
    close: Rc<dyn Fn()>,
}
pub(in crate::server) fn transport_key(config: &Value, kind: TransportKind) -> String {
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
    pub(super) fn has_direct(&self) -> bool {
        self.direct.borrow().is_some()
    }
    pub(super) fn deferred_enabled(&self) -> bool {
        #[cfg(test)]
        if self.disable_deferred.get() {
            return false;
        }
        DEFERRED_SEND_ENABLED
    }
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
    let mut changes = host.changes.subscribe();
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
            if let Ok(cached) = host.remote.snapshot(&host.registry) {
                next_snapshot_retry = None;
                last_snapshot_error = None;
                Ok(cached)
            } else if next_snapshot_retry.is_some_and(|until| std::time::Instant::now() < until) {
                Err(anyhow::anyhow!(last_snapshot_error.clone().unwrap_or_else(
                    || "Remote configuration is temporarily unavailable".into()
                )))
            } else {
                match host.remote.snapshot_async(&host.registry).await {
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
                        let headroom = stream.headroom();
                        current.tasks.spawn_local(async move{let _=session::Session::run_with_headroom(host,stream,identity,admission,Some(headroom)).await;});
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
            _=changes.changed()=>{},
            _=tokio::time::sleep(Duration::from_secs(1))=>{},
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
async fn prepare_direct(host: Rc<Host>, config: &Value) -> Result<DirectRunning> {
    use crate::gateway::direct::DirectOwner;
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
        DirectOwner::bind(port, external, host.gateway.counters.clone(), admit).await?;
    Ok(DirectRunning {
        owner: Some(owner),
        handle,
        events,
        identity,
        transport: transport_key(config, TransportKind::Direct),
        tasks: JoinSet::new(),
    })
}
async fn run_direct(host: Rc<Host>) {
    let mut running: Option<DirectRunning> = None;
    let mut attempted = None;
    let mut failure_backoff = Duration::from_secs(1);
    let mut retry_at: Option<std::time::Instant> = None;
    let mut changes = host.changes.subscribe();
    loop {
        let snapshot = if host.remote.native_owner().ok().flatten().is_some() {
            host.remote.snapshot_async(&host.registry).await.ok()
        } else {
            None
        };
        let desired = snapshot
            .as_ref()
            .filter(|snapshot| snapshot["config"]["directEnabled"] == true);
        let transport =
            desired.map(|snapshot| transport_key(&snapshot["config"], TransportKind::Direct));
        if attempted != transport {
            failure_backoff = Duration::from_secs(1);
            retry_at = None;
        }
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
            failure_backoff = Duration::from_secs(1);
            retry_at = None;
        }
        let backoff_due = retry_at.is_some_and(|at| std::time::Instant::now() >= at);
        if running.is_none() && (attempted != transport || backoff_due) {
            attempted = transport.clone();
            retry_at = None;
            if let Some(snapshot) = desired {
                let next = prepare_direct(host.clone(), &snapshot["config"]).await;
                match next {
                    Ok(next) => {
                        running = Some(next);
                        failure_backoff = Duration::from_secs(1);
                        host.gateway.direct_error.borrow_mut().clear();
                    }
                    Err(_) => {
                        *host.gateway.direct_error.borrow_mut() = "本机入口暂不可用".into();
                        retry_at = Some(std::time::Instant::now() + failure_backoff);
                        failure_backoff = (failure_backoff * 2).min(Duration::from_secs(30));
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
                let Some(crate::gateway::direct::DirectEvent::Channel {stream,close}) = event else {
                    running = None;
                    *host.gateway.direct.borrow_mut() = None;
                    retry_at = Some(std::time::Instant::now() + failure_backoff);
                    failure_backoff = (failure_backoff * 2).min(Duration::from_secs(30));
                    host.changed();
                    continue;
                };
                let current = running.as_mut().unwrap();
                let admission = Admission { generation:host.gateway.generation.borrow().clone(),kind:TransportKind::Direct,transport:current.transport.clone(),close };
                let host=host.clone();let identity=current.identity.clone();
                current.tasks.spawn_local(async move { let _=session::Session::run(host,stream,identity,admission).await; });
            },
            _ = changes.changed() => {},
            _ = tokio::time::sleep(Duration::from_secs(1)) => {},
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
enum MigrationStep {
    Done,
    RetryLater,
    OutcomeUnknown,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum LocalMigrationOutcome<'a> {
    /// 用户此前已显式关闭远程入口：仅停用旧本机自动拉起，绝不重新打开远程入口。
    PreserveDisabled,
    /// 未登录或凭据失效：停用旧本机并标记待登录切换。
    PausePendingSignIn,
    /// 已登录并拿到经验证的托管房间：原子切换至托管中继并停用旧本机。
    SwitchToHosted {
        relay_base: &'a str,
        owner_user_id: &'a str,
        room: &'a str,
        capability: &'a str,
    },
}

pub(super) fn should_migrate_local_relay(config: &Value, hosted_relay_base: Option<&str>) -> bool {
    if hosted_relay_base.is_none() {
        return false;
    }
    if config["relayLocal"]["enabled"] != true {
        return false;
    }
    if config["relayLocal"]["migrationHandled"] == true {
        return false;
    }
    let Some(local_origin) = config["relayLocal"]["origin"]
        .as_str()
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    // 仅当当前选中的中继明确指向旧本机地址时才触发收口；绝不覆盖外部自建 HTTPS/SSH 中继（无论启停）。
    config["relay"].as_str() == Some(local_origin)
}

/// 查找可复用候选的 Bot 房间：仅匹配当前 `owner_user_id`，或历史未写 `ownerUserId` 的旧档（需由服务端复核归属与 active）。
pub(super) fn find_candidate_bot_profile(
    config: &Value,
    relay_base: &str,
    owner_user_id: &str,
) -> Option<(String, String)> {
    let profiles = config["relayProfiles"].as_array()?;
    let exact = profiles.iter().find(|p| {
        p["kind"] == "bot"
            && p["origin"] == relay_base
            && !owner_user_id.is_empty()
            && p["ownerUserId"].as_str() == Some(owner_user_id)
    });
    // 过渡：到 0.2.0 删；兼容早期未写入 ownerUserId 的 Bot relayProfile。
    let legacy = profiles.iter().find(|p| {
        p["kind"] == "bot"
            && p["origin"] == relay_base
            && p.get("ownerUserId")
                .and_then(Value::as_str)
                .is_none_or(|s| s.is_empty())
    });
    // 过渡：到 0.2.0 删；移除无 ownerUserId 的旧 Bot relayProfile 兜底。
    let chosen = exact.or(legacy)?;
    let room = chosen["room"].as_str()?.trim();
    let capability = chosen["capability"].as_str()?.trim();
    if room.is_empty() || capability.is_empty() {
        return None;
    }
    Some((room.to_owned(), capability.to_owned()))
}

pub(super) fn upsert_bot_profile(
    config: &mut Value,
    relay_base: &str,
    owner_user_id: &str,
    room: &str,
    capability: &str,
) {
    let mut profiles = config["relayProfiles"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    profiles.retain(|profile| {
        if profile["kind"] != "bot" || profile["origin"] != relay_base {
            return true;
        }
        let existing_owner = profile["ownerUserId"].as_str().unwrap_or_default();
        !existing_owner.is_empty() && existing_owner != owner_user_id
    });
    let mut entry = json!({
        "origin": relay_base,
        "kind": "bot",
        "room": room,
        "capability": capability,
    });
    if !owner_user_id.is_empty() {
        entry["ownerUserId"] = json!(owner_user_id);
    }
    profiles.push(entry);
    config["relayProfiles"] = json!(profiles);
}

pub(super) fn apply_local_to_hosted_migration(
    config: &mut Value,
    outcome: LocalMigrationOutcome<'_>,
) {
    let local_origin = config["relayLocal"]["origin"].clone();
    config["relayLocal"]["enabled"] = json!(false);
    config["relayLocal"]["migrationHandled"] = json!(true);
    match outcome {
        LocalMigrationOutcome::PreserveDisabled => {
            config["relayLocal"]["migratedToHosted"] = json!(false);
            config["enabled"] = json!(false);
        }
        LocalMigrationOutcome::PausePendingSignIn => {
            config["relayLocal"]["migratedToHosted"] = json!(true);
            if config["relay"] == local_origin {
                config["enabled"] = json!(false);
            }
        }
        LocalMigrationOutcome::SwitchToHosted {
            relay_base,
            owner_user_id,
            room,
            capability,
        } => {
            config["relayLocal"]["migratedToHosted"] = json!(true);
            upsert_bot_profile(config, relay_base, owner_user_id, room, capability);
            config["relay"] = json!(relay_base);
            config["room"] = json!(room);
            config["capability"] = json!(capability);
            config["relayProtocol"] = json!("areal.remote.v2");
            config["enabled"] = json!(true);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BotEnrollmentIntent {
    pub(super) request_id: String,
    pub(super) relay_base: String,
    pub(super) owner_user_id: String,
    pub(super) state: String, // "in_flight" | "outcome_unknown" | "completed"
}

fn bot_enrollment_ledger_path(home: &std::path::Path) -> PathBuf {
    home.join("host/remote-bot-enrollments.json")
}

fn bot_enrollment_key(relay_base: &str, owner_user_id: &str) -> String {
    format!("{relay_base}::{owner_user_id}")
}

/// Fail-closed 读取按 `(relay_base, owner_user_id)` 隔离的 Bot 房间登记账本：
/// 仅文件明确不存在时返回空表；任何 I/O 或解码失败都向上报错，禁止启动迁移或手动开启发起新 POST。
pub(super) fn read_bot_enrollment_ledger(
    home: &std::path::Path,
) -> Result<std::collections::BTreeMap<String, BotEnrollmentIntent>> {
    let path = bot_enrollment_ledger_path(home);
    match std::fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw).context("failed to decode bot enrollment ledger"),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            Ok(std::collections::BTreeMap::new())
        }
        Err(err) => Err(err).context("failed to read bot enrollment ledger"),
    }
}

fn write_bot_enrollment_ledger(
    home: &std::path::Path,
    ledger: &std::collections::BTreeMap<String, BotEnrollmentIntent>,
) -> Result<()> {
    let path = bot_enrollment_ledger_path(home);
    if let Some(parent) = path.parent() {
        storage::private_dir(parent)?;
    }
    storage::write(&path, ledger)
}

pub(super) enum BotEnrollmentBeginError {
    InFlight,
    OutcomeUnknown,
    LedgerUnavailable,
}

/// 在发起 `POST /api/v1/rooms` 前登记共享的按 `(relay_base, owner_user_id)` 持久意图。
/// 启动迁移与手动开启共用此锁：任一侧 `in_flight` 或账本不可读时均阻断重复 POST；
/// 启动迁移（`block_on_unknown = true`）遇到历史 `outcome_unknown` 亦停止自动重发。
pub(super) fn begin_bot_enrollment_intent(
    home: &std::path::Path,
    request_id: &str,
    relay_base: &str,
    owner_user_id: &str,
    block_on_unknown: bool,
) -> std::result::Result<BotEnrollmentIntent, BotEnrollmentBeginError> {
    let mut ledger =
        read_bot_enrollment_ledger(home).map_err(|_| BotEnrollmentBeginError::LedgerUnavailable)?;
    let key = bot_enrollment_key(relay_base, owner_user_id);
    if let Some(existing) = ledger.get(&key) {
        if existing.state == "in_flight" {
            return Err(BotEnrollmentBeginError::InFlight);
        }
        if block_on_unknown && existing.state == "outcome_unknown" {
            return Err(BotEnrollmentBeginError::OutcomeUnknown);
        }
    }
    let intent = BotEnrollmentIntent {
        request_id: request_id.to_owned(),
        relay_base: relay_base.to_owned(),
        owner_user_id: owner_user_id.to_owned(),
        state: "in_flight".to_owned(),
    };
    ledger.insert(key, intent.clone());
    write_bot_enrollment_ledger(home, &ledger)
        .map_err(|_| BotEnrollmentBeginError::LedgerUnavailable)?;
    Ok(intent)
}

pub(super) fn set_bot_enrollment_intent_state(
    home: &std::path::Path,
    intent: &BotEnrollmentIntent,
    state: &str,
) -> Result<()> {
    let mut ledger = read_bot_enrollment_ledger(home)?;
    let key = bot_enrollment_key(&intent.relay_base, &intent.owner_user_id);
    if ledger
        .get(&key)
        .is_some_and(|cur| cur.request_id == intent.request_id)
    {
        ledger.insert(
            key,
            BotEnrollmentIntent {
                state: state.to_owned(),
                ..intent.clone()
            },
        );
        write_bot_enrollment_ledger(home, &ledger)?;
    }
    Ok(())
}

pub(super) fn clear_bot_enrollment_intent(home: &std::path::Path, intent: &BotEnrollmentIntent) {
    if let Ok(mut ledger) = read_bot_enrollment_ledger(home) {
        let key = bot_enrollment_key(&intent.relay_base, &intent.owner_user_id);
        if ledger
            .get(&key)
            .is_some_and(|cur| cur.request_id == intent.request_id)
        {
            ledger.remove(&key);
            let _ = write_bot_enrollment_ledger(home, &ledger);
        }
    }
}

async fn commit_migrated_config_async(
    host: &Host,
    source_id: &str,
    expected_revision: u64,
    config: Value,
    auth_fence: Option<crate::server::bots::AuthEpochFence>,
) -> Result<()> {
    host.admission()?;
    let current = host
        .slots
        .borrow()
        .values()
        .map(|slot| slot.registration.clone())
        .collect::<Vec<_>>();
    let projects = host.registry.remote_projects(source_id, &current)?;
    let replacement = json!({
        "requestId": uuid::Uuid::new_v4().to_string(),
        "expectedGeneration": host.identity.generation,
        "expectedRevision": expected_revision,
        "sourceId": source_id,
        "config": config,
    });
    // 使用 dispatch_async_fenced 将 Vault/Keychain 写入卸载到凭据工作线程，
    // 并在提交边界持有 Bot state_lock 校验 auth_epoch，防止等待 Keychain 期间切号或登出导致串号提交。
    host.remote
        .dispatch_async_fenced(
            "remote.gateway.replace",
            replacement,
            "native-gateway-migration",
            &host.identity.generation,
            &host.registry,
            &projects,
            auth_fence,
        )
        .await?;
    Ok(())
}

async fn maybe_migrate_local_relay(
    host: &Host,
    snapshot: &Value,
    hosted_relay_base: &str,
) -> MigrationStep {
    let Some(source_id) = snapshot["sourceId"].as_str() else {
        return MigrationStep::RetryLater;
    };
    let Some(expected_revision) = snapshot["revision"].as_u64() else {
        return MigrationStep::RetryLater;
    };

    // 1. 用户已显式关闭远程入口：仅停用旧本机自动拉起并保留关闭态，不发起远端建房。
    if snapshot["config"]["enabled"] != true {
        let mut config = snapshot["config"].clone();
        apply_local_to_hosted_migration(&mut config, LocalMigrationOutcome::PreserveDisabled);
        if commit_migrated_config_async(host, source_id, expected_revision, config, None)
            .await
            .is_ok()
        {
            let _ = host.gateway.local_relay.stop().await;
            host.changed();
            return MigrationStep::Done;
        }
        return MigrationStep::RetryLater;
    }

    // 2. 未登录 Bot 账号（或已登录网关与当前托管地址不匹配）：停用旧本机自动拉起，引导登录切换。
    let session = match host.bots.active_session_with_owner() {
        Ok(Some((gw_url, token, owner_user_id, start_epoch)))
            if enrollment::bot_relay_base(&gw_url, None).ok().as_deref()
                == Some(hosted_relay_base) =>
        {
            Some((token, owner_user_id, start_epoch))
        }
        _ => None,
    };
    let Some((token, owner_user_id, start_epoch)) = session else {
        let mut config = snapshot["config"].clone();
        apply_local_to_hosted_migration(&mut config, LocalMigrationOutcome::PausePendingSignIn);
        if commit_migrated_config_async(host, source_id, expected_revision, config, None)
            .await
            .is_ok()
        {
            let _ = host.gateway.local_relay.stop().await;
            host.changed();
            return MigrationStep::Done;
        }
        return MigrationStep::RetryLater;
    };

    // 3. 已登录且本机中继处于启用态：在托管登记与提交成功前保持本机中继运行，
    // 防止办公网外启动时网络失败把原有局域网连接一并中断。
    let mut verified_room: Option<(String, String)> = None;
    if let Some((cand_room, cand_cap)) =
        find_candidate_bot_profile(&snapshot["config"], hosted_relay_base, &owner_user_id)
    {
        match enrollment::list_bot_rooms(hosted_relay_base, &token).await {
            Ok(list) if enrollment::has_active_room(&list, &cand_room) => {
                verified_room = Some((cand_room, cand_cap));
            }
            Ok(_) => {}
            // Fail-closed：无法核实已有候选房间状态时绝不盲目新建，保留本机中继并稍后重试查询。
            Err(_) => return MigrationStep::RetryLater,
        }
    }

    let mut active_intent: Option<BotEnrollmentIntent> = None;
    let request_id = uuid::Uuid::new_v4().to_string();
    let (room, capability) = if let Some(reused) = verified_room {
        reused
    } else {
        let intent = match begin_bot_enrollment_intent(
            &host.home,
            &request_id,
            hosted_relay_base,
            &owner_user_id,
            true,
        ) {
            Ok(intent) => intent,
            Err(BotEnrollmentBeginError::InFlight) => return MigrationStep::RetryLater,
            Err(
                BotEnrollmentBeginError::OutcomeUnknown
                | BotEnrollmentBeginError::LedgerUnavailable,
            ) => return MigrationStep::OutcomeUnknown,
        };
        active_intent = Some(intent.clone());
        let label: String = std::env::var("HOSTNAME")
            .or_else(|_| std::env::var("COMPUTERNAME"))
            .unwrap_or_else(|_| "AReaL Desktop".to_owned())
            .chars()
            .take(64)
            .collect();
        match enrollment::register_with_bot_bearer(hosted_relay_base, &token, &label).await {
            Ok(enrollment::Outcome::Registered(reg)) => {
                match (reg["room"].as_str(), reg["capability"].as_str()) {
                    (Some(room), Some(cap)) if !room.is_empty() && !cap.is_empty() => {
                        (room.to_owned(), cap.to_owned())
                    }
                    _ => {
                        let _ =
                            set_bot_enrollment_intent_state(&host.home, &intent, "outcome_unknown");
                        return MigrationStep::OutcomeUnknown;
                    }
                }
            }
            // 确定未建连（如未开 VPN / DNS 失败 / 证书拒绝）：服务端未收到 POST，清除 intent 并保留本机中继继续工作。
            Ok(
                enrollment::Outcome::ConnectFailed | enrollment::Outcome::CertificateRejected(_),
            ) => {
                clear_bot_enrollment_intent(&host.home, &intent);
                return MigrationStep::RetryLater;
            }
            // 429 房间配额已满：账号有效但托管未建成，清除 intent 并保留原有本机 LAN 可用，不再反复自动建房。
            Ok(enrollment::Outcome::QuotaExceeded) => {
                clear_bot_enrollment_intent(&host.home, &intent);
                return MigrationStep::OutcomeUnknown;
            }
            // 401/403 凭据失效：清除 intent，按未登录态暂停本机自动拉起并引导重新登录。
            Ok(enrollment::Outcome::Rejected) => {
                clear_bot_enrollment_intent(&host.home, &intent);
                let mut config = snapshot["config"].clone();
                apply_local_to_hosted_migration(
                    &mut config,
                    LocalMigrationOutcome::PausePendingSignIn,
                );
                if commit_migrated_config_async(
                    host,
                    source_id,
                    expected_revision,
                    config,
                    Some(host.bots.auth_epoch_fence(start_epoch)),
                )
                .await
                .is_ok()
                {
                    let _ = host.gateway.local_relay.stop().await;
                    host.changed();
                    return MigrationStep::Done;
                }
                return MigrationStep::RetryLater;
            }
            // 请求可能已到达服务端但响应丢失：固化 outcome_unknown，绝不自动重复 POST。
            Err(_) => {
                let _ = set_bot_enrollment_intent_state(&host.home, &intent, "outcome_unknown");
                return MigrationStep::OutcomeUnknown;
            }
        }
    };

    // 已拿到有效 (room, capability)：本地 CAS 冲突时仅刷新 snapshot 重试本地提交，绝不重复 POST；
    // 每次提交均携带 auth_epoch_fence，确保提交边界持有 Bot state_lock 校验账号代际。
    let mut current_snapshot = snapshot.clone();
    for attempt in 0..3 {
        if host.admission().is_err() || host.bots.current_auth_epoch() != start_epoch {
            if let Some(intent) = &active_intent {
                let _ = set_bot_enrollment_intent_state(&host.home, intent, "outcome_unknown");
            }
            return MigrationStep::OutcomeUnknown;
        }
        if !should_migrate_local_relay(&current_snapshot["config"], Some(hosted_relay_base))
            || current_snapshot["config"]["enabled"] != true
        {
            if let Some(intent) = &active_intent {
                let _ = set_bot_enrollment_intent_state(&host.home, intent, "completed");
            }
            return MigrationStep::Done;
        }
        let Some(rev) = current_snapshot["revision"].as_u64() else {
            break;
        };
        let mut config = current_snapshot["config"].clone();
        apply_local_to_hosted_migration(
            &mut config,
            LocalMigrationOutcome::SwitchToHosted {
                relay_base: hosted_relay_base,
                owner_user_id: &owner_user_id,
                room: &room,
                capability: &capability,
            },
        );
        if commit_migrated_config_async(
            host,
            source_id,
            rev,
            config,
            Some(host.bots.auth_epoch_fence(start_epoch)),
        )
        .await
        .is_ok()
        {
            if let Some(intent) = &active_intent {
                let _ = set_bot_enrollment_intent_state(&host.home, intent, "completed");
            }
            let _ = host.gateway.local_relay.stop().await;
            host.gateway.relay_reconnect.set(true);
            host.changed();
            return MigrationStep::Done;
        }
        if attempt < 2 {
            match host.remote.snapshot_async(&host.registry).await {
                Ok(refreshed) => current_snapshot = refreshed,
                Err(_) => break,
            }
        }
    }

    if let Some(intent) = &active_intent {
        let _ = set_bot_enrollment_intent_state(&host.home, intent, "outcome_unknown");
    }
    MigrationStep::OutcomeUnknown
}

async fn run_local_relay(host: Rc<Host>) {
    let mut last_migration_attempt: Option<std::time::Instant> = None;
    let mut start_backoff = Duration::from_secs(2);
    let mut next_start_at: Option<std::time::Instant> = None;
    loop {
        let previous = host.gateway.local_relay.routing_state();
        let _ = host.gateway.local_relay.poll().await;
        if host.admission().is_ok()
            && host.remote.native_owner().ok().flatten().is_some()
            && let Ok(snapshot) = host.remote.snapshot_async(&host.registry).await
        {
            let hosted_relay_base = host
                .bots
                .relay_gateway_info()
                .ok()
                .and_then(|(gw, _, _)| gw)
                .and_then(|gw| enrollment::bot_relay_base(&gw, None).ok());
            let mut migrated = false;
            if should_migrate_local_relay(&snapshot["config"], hosted_relay_base.as_deref()) {
                let ready_to_try =
                    last_migration_attempt.is_none_or(|t| t.elapsed() >= Duration::from_secs(15));
                if ready_to_try {
                    last_migration_attempt = Some(std::time::Instant::now());
                    if let Some(base) = hosted_relay_base.as_deref() {
                        match maybe_migrate_local_relay(&host, &snapshot, base).await {
                            MigrationStep::Done => {
                                last_migration_attempt = None;
                                migrated = true;
                            }
                            MigrationStep::OutcomeUnknown => {
                                // 保持长冷却且不重复 POST，原有本机中继维持可用。
                            }
                            MigrationStep::RetryLater => {}
                        }
                    }
                }
            }
            if !migrated {
                if snapshot["config"]["relayLocal"]["enabled"] == true {
                    let due = next_start_at.is_none_or(|at| std::time::Instant::now() >= at);
                    if due {
                        match host
                            .local_relay_source(snapshot["sourceId"].as_str().unwrap_or_default())
                        {
                            Ok(source_store) => {
                                match host
                                    .gateway
                                    .local_relay
                                    .start(
                                        &host.home,
                                        &host.bin,
                                        &snapshot["config"],
                                        source_store.as_ref(),
                                    )
                                    .await
                                {
                                    Ok(()) => {
                                        start_backoff = Duration::from_secs(2);
                                        next_start_at = None;
                                    }
                                    Err(_) => {
                                        // 指数退避，防止 Node Relay 异常时以固定 2s 周期高频重启。
                                        next_start_at =
                                            Some(std::time::Instant::now() + start_backoff);
                                        start_backoff =
                                            (start_backoff * 2).min(Duration::from_secs(30));
                                    }
                                }
                            }
                            Err(_) => host.gateway.local_relay.block_source().await,
                        }
                    }
                } else {
                    start_backoff = Duration::from_secs(2);
                    next_start_at = None;
                    let _ = host.gateway.local_relay.stop().await;
                }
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
    fn local_relay_source(
        &self,
        source: &str,
    ) -> Result<Option<crate::local_relay::takeover::Source>> {
        self.registry.local_relay_home(source)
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
                    #[expect(clippy::result_large_err, reason = "tungstenite 握手回调要求按值返回 HTTP 错误响应")]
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

    #[test]
    fn local_relay_migration_targets_only_previous_local_and_never_touches_custom_external() {
        let hosted_url = "https://gateway.example.org/bot/relay";
        let hosted = Some(hosted_url);
        let previous_local = json!({
            "enabled": true,
            "relay": "http://192.168.1.10:47820",
            "relayLocal": { "enabled": true, "origin": "http://192.168.1.10:47820", "port": 47820 }
        });
        assert!(should_migrate_local_relay(&previous_local, hosted));
        assert!(!should_migrate_local_relay(&previous_local, None));

        // Explicit external HTTPS relay must never be migrated whether enabled OR disabled!
        let custom_external_enabled = json!({
            "enabled": true,
            "relay": "https://self-hosted.example.org",
            "relayLocal": { "enabled": true, "origin": "http://192.168.1.10:47820", "port": 47820 }
        });
        assert!(!should_migrate_local_relay(
            &custom_external_enabled,
            hosted
        ));

        let custom_external_disabled = json!({
            "enabled": false,
            "relay": "https://self-hosted.example.org",
            "relayLocal": { "enabled": true, "origin": "http://192.168.1.10:47820", "port": 47820 }
        });
        assert!(!should_migrate_local_relay(
            &custom_external_disabled,
            hosted
        ));

        // Disabled previous local relay preserves enabled=false (never re-enables remote entry).
        let mut disabled_local = previous_local.clone();
        disabled_local["enabled"] = json!(false);
        assert!(should_migrate_local_relay(&disabled_local, hosted));
        apply_local_to_hosted_migration(
            &mut disabled_local,
            LocalMigrationOutcome::PreserveDisabled,
        );
        assert_eq!(disabled_local["enabled"], false);
        assert_eq!(disabled_local["relayLocal"]["enabled"], false);
        assert_eq!(disabled_local["relayLocal"]["migrationHandled"], true);
        assert_eq!(disabled_local["relayLocal"]["migratedToHosted"], false);

        // Once migrationHandled is true (e.g. user re-enabled local relay manually), never re-migrate.
        let mut user_re_enabled = previous_local.clone();
        user_re_enabled["relayLocal"]["migrationHandled"] = json!(true);
        assert!(!should_migrate_local_relay(&user_re_enabled, hosted));

        // Signed-in migration binds ownerUserId and never matches another user's cached room.
        let mut signed_in_cfg = previous_local.clone();
        let room_a = "a".repeat(64);
        apply_local_to_hosted_migration(
            &mut signed_in_cfg,
            LocalMigrationOutcome::SwitchToHosted {
                relay_base: hosted_url,
                owner_user_id: "user-a",
                room: &room_a,
                capability: "cap-a",
            },
        );
        assert_eq!(signed_in_cfg["enabled"], true);
        assert_eq!(signed_in_cfg["relay"], hosted_url);
        assert_eq!(signed_in_cfg["relayLocal"]["enabled"], false);
        assert_eq!(signed_in_cfg["relayLocal"]["migrationHandled"], true);
        assert_eq!(signed_in_cfg["relayLocal"]["migratedToHosted"], true);
        assert_eq!(
            find_candidate_bot_profile(&signed_in_cfg, hosted_url, "user-a"),
            Some((room_a.clone(), "cap-a".to_owned()))
        );
        assert_eq!(
            find_candidate_bot_profile(&signed_in_cfg, hosted_url, "user-b"),
            None,
            "account B must never reuse account A's cached room on the same gateway"
        );

        // Signed-out migration pauses local relay auto-start without enabling an invalid relay.
        let mut signed_out_cfg = previous_local.clone();
        apply_local_to_hosted_migration(
            &mut signed_out_cfg,
            LocalMigrationOutcome::PausePendingSignIn,
        );
        assert_eq!(signed_out_cfg["enabled"], false);
        assert_eq!(signed_out_cfg["relayLocal"]["enabled"], false);
        assert_eq!(signed_out_cfg["relayLocal"]["migrationHandled"], true);
        assert_eq!(signed_out_cfg["relayLocal"]["migratedToHosted"], true);
    }

    #[test]
    fn shared_bot_enrollment_ledger_isolates_accounts_blocks_concurrent_post_and_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let base = "https://gateway.example.org/bot/relay";

        // Account A starts enrollment -> concurrent POST for A is blocked, while account B is isolated.
        let intent_a = begin_bot_enrollment_intent(dir.path(), "req-a1", base, "user-a", true)
            .ok()
            .expect("initial intent for user-a should succeed");
        assert!(matches!(
            begin_bot_enrollment_intent(dir.path(), "req-a2", base, "user-a", false),
            Err(BotEnrollmentBeginError::InFlight)
        ));
        let intent_b = begin_bot_enrollment_intent(dir.path(), "req-b1", base, "user-b", true)
            .ok()
            .expect("account B must not be blocked or overwritten by account A");
        clear_bot_enrollment_intent(dir.path(), &intent_b);

        // Ambiguous outcome_unknown blocks background auto-migration (block_on_unknown=true).
        set_bot_enrollment_intent_state(dir.path(), &intent_a, "outcome_unknown").unwrap();
        assert!(matches!(
            begin_bot_enrollment_intent(dir.path(), "req-a3", base, "user-a", true),
            Err(BotEnrollmentBeginError::OutcomeUnknown)
        ));

        // Corrupt ledger file fails closed (blocks BOTH migration and manual POST).
        std::fs::write(bot_enrollment_ledger_path(dir.path()), "{corrupt json").unwrap();
        assert!(matches!(
            begin_bot_enrollment_intent(dir.path(), "req-a4", base, "user-a", false),
            Err(BotEnrollmentBeginError::LedgerUnavailable)
        ));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn capabilities_cache_rejects_malformed_payload_and_prevents_stale_waiter_eviction() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let cache = Rc::new(CapabilitiesCache::default());
                let key1 = CapabilitiesCacheKey::new("proj", "svc", "gen1", "conn1");
                let key2 = CapabilitiesCacheKey::new("proj", "svc", "gen2", "conn2");
                let valid_caps = json!({"methods": ["areal/thread/start"], "features": {"threadStartFirstInput": true}});

                // 1. 畸形能力响应（缺字段、methods 含 null/空串/非字符串）绝不能写入缓存；下一次调用重新拉取并缓存合法响应。
                let calls = Rc::new(std::cell::Cell::new(0usize));
                for malformed in [
                    json!({}),
                    json!({"methods": [null], "features": {}}),
                    json!({"methods": [""], "features": {}}),
                    json!({"methods": ["areal/thread/start", 42], "features": {}}),
                ] {
                    let expected_calls = calls.get() + 1;
                    let c = calls.clone();
                    let payload = malformed.clone();
                    let bad = cache
                        .get_or_fetch(key1.clone(), move || {
                            let c = c.clone();
                            let payload = payload.clone();
                            async move {
                                c.set(c.get() + 1);
                                Ok(payload)
                            }
                        })
                        .await
                        .unwrap();
                    assert_eq!(bad, malformed);
                    assert_eq!(calls.get(), expected_calls);
                }
                let after_malformed = calls.get();

                let c = calls.clone();
                let vc = valid_caps.clone();
                let good1 = cache
                    .get_or_fetch(key1.clone(), move || {
                        let c = c.clone();
                        let vc = vc.clone();
                        async move {
                            c.set(c.get() + 1);
                            Ok(vc)
                        }
                    })
                    .await
                    .unwrap();
                assert_eq!(good1, valid_caps);
                assert_eq!(calls.get(), after_malformed + 1);

                let c = calls.clone();
                let good2 = cache
                    .get_or_fetch(key1.clone(), move || {
                        let c = c.clone();
                        async move {
                            c.set(c.get() + 1);
                            Ok(json!({}))
                        }
                    })
                    .await
                    .unwrap();
                assert_eq!(good2, valid_caps);
                assert_eq!(
                    calls.get(),
                    after_malformed + 1,
                    "valid capabilities must hit cache"
                );

                // 显式失效（同连接刷新）清除缓存并触发重新拉取。
                cache.invalidate_project("proj");
                let c = calls.clone();
                let vc = valid_caps.clone();
                let refreshed = cache
                    .get_or_fetch(key1.clone(), move || {
                        let c = c.clone();
                        let vc = vc.clone();
                        async move {
                            c.set(c.get() + 1);
                            Ok(vc)
                        }
                    })
                    .await
                    .unwrap();
                assert_eq!(refreshed, valid_caps);
                assert_eq!(calls.get(), after_malformed + 2);

                // 2. 陈旧等待者被换代失效唤醒后，绝不能回环驱逐新代际正在进行的单飞拉取。
                cache.invalidate_project("proj");
                let (gen1_tx, gen1_rx) = tokio::sync::oneshot::channel::<Value>();
                let gen1_rx = Rc::new(RefCell::new(Some(gen1_rx)));
                let cache_a = cache.clone();
                let key1_a = key1.clone();
                let owner1 = tokio::task::spawn_local(async move {
                    cache_a
                        .get_or_fetch(key1_a, move || {
                            let rx = gen1_rx.borrow_mut().take().unwrap();
                            async move { Ok(rx.await.unwrap()) }
                        })
                        .await
                });
                tokio::task::yield_now().await;

                // waiter1 加入 gen1 单飞等待。
                let cache_w1 = cache.clone();
                let key1_w = key1.clone();
                let waiter1 = tokio::task::spawn_local(async move {
                    cache_w1
                        .get_or_fetch(key1_w, || async { anyhow::bail!("RESYNC_REQUIRED") })
                        .await
                });
                tokio::task::yield_now().await;

                // gen2 发起新代际拉取（挂起在 gen2_rx），立即失效 gen1 并唤醒 waiter1。
                let gen2_fetches = Rc::new(std::cell::Cell::new(0usize));
                let (gen2_tx, gen2_rx) = tokio::sync::oneshot::channel::<Value>();
                let gen2_rx = Rc::new(RefCell::new(Some(gen2_rx)));
                let cache_g2 = cache.clone();
                let key2_a = key2.clone();
                let g2_count = gen2_fetches.clone();
                let owner2 = tokio::task::spawn_local(async move {
                    cache_g2
                        .get_or_fetch(key2_a, move || {
                            let rx = gen2_rx.borrow_mut().take().unwrap();
                            let g2_count = g2_count.clone();
                            async move {
                                g2_count.set(g2_count.get() + 1);
                                Ok(rx.await.unwrap())
                            }
                        })
                        .await
                });
                tokio::task::yield_now().await;

                // 让 waiter1 完成（返回陈旧 RESYNC_REQUIRED），不得驱逐 gen2！
                let w1_res = waiter1.await.unwrap();
                assert_eq!(w1_res.unwrap_err().to_string(), "RESYNC_REQUIRED");

                // 此时 waiter2 请求 gen2 必须命中 owner2 的单飞，不得触发第二次 gen2 拉取。
                let cache_w2 = cache.clone();
                let key2_w = key2.clone();
                let g2_count2 = gen2_fetches.clone();
                let waiter2 = tokio::task::spawn_local(async move {
                    cache_w2
                        .get_or_fetch(key2_w, move || {
                            let g2_count2 = g2_count2.clone();
                            async move {
                                g2_count2.set(g2_count2.get() + 1);
                                Ok(json!({"methods": [], "features": {}}))
                            }
                        })
                        .await
                });
                tokio::task::yield_now().await;

                let gen2_caps = json!({"methods": ["areal/thread/start", "thread/read"], "features": {"v": 2}});
                gen2_tx.send(gen2_caps.clone()).unwrap();
                gen1_tx.send(valid_caps).unwrap();

                assert_eq!(owner2.await.unwrap().unwrap(), gen2_caps);
                assert_eq!(waiter2.await.unwrap().unwrap(), gen2_caps);
                let _ = owner1.await.unwrap();
                assert_eq!(
                    gen2_fetches.get(),
                    1,
                    "stale gen1 waiter must never evict gen2 in-flight fetch"
                );
            })
            .await;
    }
}
