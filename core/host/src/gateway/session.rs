#[path = "adapter.rs"]
pub(super) mod adapter;
use adapter::{AgentAdapter, NativeCoreAdapter, native::NativeSession};
pub(crate) const CATALOG_METHODS: &[&str] = &["project.models.page"];
pub(crate) const DEFERRED_SEND_ENABLED: bool = true;
pub(crate) const DEFERRED_METHODS: &[&str] = &["session.sendDeferred", "command.cancel"];
#[path = "browser.rs"]
mod browser;
const BROWSER_METHODS: &[&str] = &[
    "browser.session.open",
    "browser.session.subscribe",
    "browser.control.take",
    "browser.control.release",
    "browser.capture",
    "browser.select",
    "browser.check",
    "browser.close",
    "browser.page.command",
    "browser.annotation.command",
    "browser.annotation.query",
    "browser.transfer.command",
    "browser.profile.command",
    "browser.profile.query",
];
#[path = "activate.rs"]
mod activate;
#[path = "artifacts.rs"]
mod artifacts;
#[path = "composer_envelope.rs"]
mod composer_envelope;
pub(in crate::server) use composer_envelope::Composer;
#[path = "controls.rs"]
pub(super) mod controls;
#[path = "create.rs"]
mod create;
#[path = "deferred.rs"]
mod deferred;
#[cfg(test)]
#[path = "interaction_tests.rs"]
mod interaction_tests;
#[path = "models.rs"]
pub(super) mod models;
#[path = "observer.rs"]
mod observer;
#[path = "overview.rs"]
pub(super) mod overview;
#[path = "projection.rs"]
mod projection;
#[path = "review.rs"]
mod review;
#[path = "send.rs"]
pub(super) mod send;
#[path = "shared_reads.rs"]
mod shared_reads;
#[path = "stop.rs"]
mod stop;
#[path = "tasks.rs"]
pub(super) mod tasks;
#[path = "uploads.rs"]
mod uploads;
use super::wire;
use crate::server::{Host, gateway_owner, swarm, workbench_route};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
pub(crate) use create::parse_first_message;
use futures_util::io::{AsyncRead, AsyncWrite, AsyncWriteExt};
use hmac::{Hmac, Mac};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    rc::Rc,
    time::{Duration, Instant},
};
pub(crate) use uploads::UploadAdmissions;

const METHODS: &[&str] = &[
    "session.create",
    "session.send",
    "session.control",
    "turn.stop",
    "project.models",
    "project.activate",
    "device.push.register",
    "device.push.unregister",
    "host.describe",
    "project.list",
    "task.read",
    "task.pause",
    "task.question.read",
    "task.question.reply",
    "attention.read",
    "interaction.respond",
    "command.read",
    "review.read",
    "artifact.read",
    "session.open",
    "session.history",
    "session.body",
    "subscription.close",
    "work.list",
    "attention.list",
    "diagnostics.healthSummary",
];

#[derive(Debug, PartialEq, Eq)]
enum BudgetExceeded {
    Requests,
    Writes,
}

#[derive(Debug)]
struct ProjectUnavailableBeforeAdmission;

impl std::fmt::Display for ProjectUnavailableBeforeAdmission {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CORE_UNAVAILABLE")
    }
}

impl std::error::Error for ProjectUnavailableBeforeAdmission {}

type DeferredUpdate = std::sync::Arc<crate::journal::deferred::Update>;
#[derive(Default)]
pub(in crate::server) struct DeferredUpdates(Option<tokio::sync::mpsc::Receiver<DeferredUpdate>>);
impl DeferredUpdates {
    pub(in crate::server) async fn recv(&mut self) -> Result<DeferredUpdate> {
        match &mut self.0 {
            Some(rx) => rx.recv().await.context("RESYNC_REQUIRED"),
            None => std::future::pending().await,
        }
    }
}
impl Session {
    fn deferred_updates(&self) -> DeferredUpdates {
        DeferredUpdates(self.deferred_send.then(|| {
            self.host
                .journal
                .subscribe_deferred(self.deferred_principal())
        }))
    }
    fn can_observe_deferred(&self, project: &str) -> bool {
        self.deferred_send
            && self.authorize(Some(project), "observe").is_ok()
            && self.authorize(Some(project), "submit").is_ok()
    }
}
impl gateway_owner::LocalSession {
    pub(in crate::server) fn deferred_updates(&self) -> DeferredUpdates {
        self.0.deferred_updates()
    }
    pub(in crate::server) fn can_observe_deferred(&self, project: &str) -> bool {
        self.0.can_observe_deferred(project)
    }

    pub(crate) async fn annotate_submission_rejection(
        &self,
        request: &Value,
        error: &anyhow::Error,
        reply: &mut Value,
    ) {
        let method = request["method"].as_str().unwrap_or_default();
        if (method != "session.sendDeferred" || self.0.deferred_send)
            && let Some(composer) = Composer::parse(request)
        {
            return composer.refuse(&self.0, Some(error), reply, false).await;
        }
        // 禁用期间这两个方法在解析项目和查日志前就已拒绝，不能依赖项目可用性。
        let disabled = !self.0.deferred_send
            && DEFERRED_METHODS.contains(&method)
            && reply["code"] == "CAPABILITY_UNAVAILABLE";
        let deferred = self.0.deferred_send && DEFERRED_METHODS.contains(&method);
        if !disabled && !deferred {
            return;
        }
        let (Some(project), Some(command)) = (
            request["context"]["projectId"].as_str(),
            request["commandId"].as_str(),
        ) else {
            return;
        };
        if deferred {
            reply["commandId"] = json!(command);
            let code = reply["code"].as_str().unwrap_or_default();
            // 只有查明原主体没有持久记录时，才能声明这次拒绝未受理。
            let absent = if let Ok(id) = uuid::Uuid::parse_str(command) {
                matches!(
                    self.0
                        .host
                        .journal
                        .deferred_find(&self.0.deferred_principal(), project, id)
                        .await,
                    Ok(None)
                )
            } else {
                false
            };
            reply["submissionUnknown"] = json!(!absent || submission_unknown(code, error));
            return;
        }
        if uuid::Uuid::parse_str(command).is_ok() {
            reply["commandId"] = json!(command);
            reply["submissionUnknown"] = json!(false);
        }
    }
}

const UNKNOWN_SUBMISSION_CODE: &str = "SUBMISSION_UNKNOWN";

fn reply_submission_unknown(reply: &Value) -> bool {
    reply["submissionUnknown"] == true
}

#[derive(Clone, Copy, PartialEq)]
enum ComposerDisposition {
    Rejected,
    Unknown,
}

impl ComposerDisposition {
    fn attach(self, reply: &mut Value) {
        reply["submissionUnknown"] = json!(self == Self::Unknown);
    }
}

impl Composer<'_> {
    async fn classify(
        &self,
        session: &Session,
        error: Option<&anyhow::Error>,
        reply: &mut Value,
        duplicate: bool,
    ) -> (ComposerDisposition, &'static str) {
        if reply["code"] == "CAPABILITY_UNAVAILABLE"
            && !session.deferred_send
            && self.method == "session.sendDeferred"
        {
            return (ComposerDisposition::Rejected, "pre_admit");
        }
        let pending = error.is_some_and(|e| e.is::<crate::journal::PendingTarget>());
        let uncertain = if self.method == "session.sendDeferred" {
            error.is_some_and(|e| submission_unknown(reply["code"].as_str().unwrap_or_default(), e))
        } else {
            !pending
                && matches!(
                    reply["code"].as_str(),
                    Some(
                        UNKNOWN_SUBMISSION_CODE
                            | "admissionUnknown"
                            | "readError"
                            | "COMMAND_CONFLICT"
                    )
                )
        };
        let unknown = duplicate || uncertain || !matches!(self.absent(session).await, Ok(true));
        if pending && !unknown {
            reply["code"] = json!("SUBMISSION_PENDING");
            reply["retryable"] = json!(true);
        }

        let stage = if reply["reason"] == "commandQueueFull" {
            "queue_full"
        } else if pending || reply["code"] == "SUBMISSION_PENDING" {
            "admit_pending"
        } else if unknown {
            "reconcile"
        } else {
            "pre_admit"
        };
        (
            if unknown {
                ComposerDisposition::Unknown
            } else {
                ComposerDisposition::Rejected
            },
            stage,
        )
    }
}

fn submission_unknown(code: &str, error: &anyhow::Error) -> bool {
    matches!(
        code,
        "CORE_UNAVAILABLE" | UNKNOWN_SUBMISSION_CODE | "admissionUnknown" | "readError"
    ) && !error.is::<ProjectUnavailableBeforeAdmission>()
}

impl std::fmt::Display for BudgetExceeded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("LIMIT_EXCEEDED")
    }
}

impl std::error::Error for BudgetExceeded {}

struct RequestBudget {
    window: Instant,
    reads: u32,
    writes: f64,
    refilled: Instant,
    logged_requests: bool,
    logged_writes: bool,
}
impl RequestBudget {
    fn new(now: Instant) -> Self {
        Self {
            window: now,
            reads: 0,
            writes: 10.0,
            refilled: now,
            logged_requests: false,
            logged_writes: false,
        }
    }
    fn check(
        &mut self,
        method: Option<&str>,
        now: Instant,
    ) -> std::result::Result<(), BudgetExceeded> {
        if now.duration_since(self.window) >= Duration::from_secs(1) {
            self.window = now;
            self.reads = 0;
        }
        self.reads += 1;
        if self.reads > 20 {
            return Err(BudgetExceeded::Requests);
        }
        if matches!(
            method,
            Some(
                "interaction.respond"
                    | "project.activate"
                    | "session.create"
                    | "session.send"
                    | "session.sendDeferred"
                    | "command.cancel"
                    | "session.control"
                    | "turn.stop"
                    | "task.pause"
                    | "task.question.reply"
                    | "device.push.register"
                    | "device.push.unregister"
                    | "library.command"
                    | "worktree.command"
                    | "browser.session.open"
                    | "browser.control.take"
                    | "browser.control.release"
                    | "browser.close"
                    | "browser.select"
                    | "browser.capture"
                    | "browser.page.command"
                    | "browser.annotation.command"
                    | "browser.transfer.command"
                    | "browser.profile.command"
            )
        ) || method
            .and_then(crate::domains::lookup_method_spec)
            .is_some_and(|spec| spec.kind == crate::domains::schema::DomainMethodKind::Mutation)
        {
            self.writes =
                (self.writes + now.duration_since(self.refilled).as_secs_f64() * 5.0).min(10.0);
            self.refilled = now;
            if self.writes < 1.0 {
                return Err(BudgetExceeded::Writes);
            }
            self.writes -= 1.0;
        }
        Ok(())
    }
    fn rejection_diagnostic(
        &mut self,
        error: &BudgetExceeded,
        method: Option<&str>,
        now: Instant,
        kind: gateway_owner::TransportKind,
        connection: &str,
        generation: &str,
    ) -> Option<Value> {
        let (logged, reason) = match error {
            BudgetExceeded::Requests => (&mut self.logged_requests, "requests"),
            BudgetExceeded::Writes => (&mut self.logged_writes, "writes"),
        };
        if *logged {
            return None;
        }
        *logged = true;
        Some(json!({
            "event": "gateway.budget_exceeded",
            "reason": reason,
            "elapsed_ms": now.duration_since(self.window).as_millis(),
            "reads": self.reads,
            "write_tokens": self.writes,
            "method": method.filter(|method| METHODS.contains(method)),
            "transport": match kind {
                gateway_owner::TransportKind::Direct => "direct",
                gateway_owner::TransportKind::Relay => "relay",
            },
            "connectionId": connection,
            "gatewayGeneration": generation,
        }))
    }
}

/// 远程与本机写入口共用的错误码；其余一律归为 CORE_UNAVAILABLE。
pub(crate) fn error_code(message: &str) -> &str {
    if let Some(code) = crate::server::provider_probe::known_code(message) {
        return code;
    }
    match message {
        "INVALID_PARAMS"
        | "EXPIRED"
        | "STALE_GENERATION"
        | "STALE_EPOCH"
        | "CONTROL_BUSY"
        | "CAPTURE_BLOCKED"
        | "PROVIDER_LOST"
        | "ID_CONFLICT"
        | "ATTACHMENT_UNSUPPORTED"
        | "PROVIDER_CREDENTIAL_REQUIRED"
        | "EXECUTION_CONFIGURATION_UNAVAILABLE"
        | "FORBIDDEN"
        | "GRANT_CHANGED"
        | "RESYNC_REQUIRED"
        | "REVIEW_INCOMPLETE"
        | "PROFILE_NOT_SUPPORTED"
        | "TARGET_CHANGED"
        | "CREATION_FAILED"
        | "CONFLICT"
        | "COMMAND_CONFLICT"
        | "CAPABILITY_UNAVAILABLE"
        | "RESOURCE_UNAVAILABLE"
        | "CORE_INCOMPATIBLE"
        | "CORE_CONNECTION_TIMEOUT"
        | "CORE_EXPLICITLY_STOPPED"
        | "CLOUD_NOT_CONFIGURED"
        | "CLOUD_AUTH_REJECTED"
        | "CLOUD_SANDBOX_EXPIRED"
        | "CLOUD_GATEWAY_UNAVAILABLE"
        | "CLOUD_HANDSHAKE_TIMEOUT"
        | "CLOUD_DISCONNECTED"
        | "CLOUD_CONNECTION_CLOSED"
        | "CLOUD_UNSUPPORTED_SESSION"
        | "LIMIT_EXCEEDED"
        | "CAPACITY_EXCEEDED"
        | "TURN_BUSY"
        | "TASK_CONTROL_REQUIRED"
        | "MIGRATION_PENDING"
        | "migrationBlocked"
        | "remoteCredentialUnreadable"
        | "localRelayAddressUnavailable"
        | "RECONNECTING"
        | "NOT_FOUND"
        | "SUBMISSION_PENDING"
        | "ARENA_NOT_CONFIGURED"
        | "REMOTE_CREDENTIAL_UNSUPPORTED"
        | "BOT_MODEL_AUTH_REQUIRED"
        | "PROVIDER_MANAGED"
        | UNKNOWN_SUBMISSION_CODE => message,
        _ => "CORE_UNAVAILABLE",
    }
}
pub(crate) const LOCAL_PEER: &str = "local-desktop";
pub(crate) use send::{GUI_WRITE_PENDING_BYTES, rich_message_input_with_command, write_limits};

pub(crate) struct Session {
    pub(crate) host: Rc<Host>,
    pub(crate) peer: String,
    pub(crate) grant: Value,
    pub(crate) generation: String,
    pub(crate) connection: String,
    pub(crate) host_peer: String,
    transport: String,
    kind: gateway_owner::TransportKind,
    source_id: String,
    viewer: Option<observer::Viewer>,
    shell: Option<crate::server::shell_subscription::Subscription>,
    gui_read: bool,
    domains_v1: bool,
    domain_watches: crate::domains::watch::DomainWatchFeed,
    swarm_v1: bool,
    swarm_feed: swarm::Feed,
    gui_write: bool,
    pub(super) capabilities_v1: bool,
    pub(super) catalog_v1: bool,
    pub(super) deferred_send: bool,
    adapter_subscriptions: std::collections::BTreeMap<String, (String, adapter::Binding)>,
    session_open_auto: bool,
    pub(super) activation_errors: bool,
    pub(super) conversation_text_append: bool,
    local: bool,
    browser_device: Option<String>,
    uploads: uploads::Uploads,
    download: Option<Box<uploads::Download>>,
    token_key: [u8; 32],
}
struct SessionSlot {
    host: Rc<Host>,
    peer: Option<String>,
    pending: bool,
    connection: Option<String>,
}
impl Drop for SessionSlot {
    fn drop(&mut self) {
        if self.pending {
            self.host
                .gateway
                .pending
                .set(self.host.gateway.pending.get() - 1);
        }
        if let Some(connection) = &self.connection {
            self.host
                .gateway
                .workbench
                .disconnect_connection(&self.host, connection);
            if let Some(active) = self.host.gateway.active.borrow_mut().remove(connection) {
                self.host
                    .gateway
                    .last_seen
                    .borrow_mut()
                    .insert(active.peer, gateway_owner::now_ms());
            }
            self.host.changed();
        }
        if let Some(peer) = &self.peer {
            let mut peers = self.host.gateway.peers.borrow_mut();
            if let Some(count) = peers.get_mut(peer) {
                *count -= 1;
                if *count == 0 {
                    peers.remove(peer);
                }
            }
        }
    }
}
struct RequestMessage {
    bytes: Vec<u8>,
    counters: std::sync::Arc<crate::gateway::relay::Counters>,
}
impl Drop for RequestMessage {
    fn drop(&mut self) {
        self.counters.release_receive(self.bytes.len());
    }
}
struct PairSlot {
    host: Rc<Host>,
    peer: String,
    id: String,
}
impl Drop for PairSlot {
    fn drop(&mut self) {
        if self
            .host
            .gateway
            .pairs
            .borrow()
            .get(&self.peer)
            .is_some_and(|pair| pair.id == self.id)
        {
            self.host.gateway.pairs.borrow_mut().remove(&self.peer);
            self.host.changed();
        }
    }
}
// 同时接受 Host ID 与设备别名的入口必须检查两种解释，不能按枚举顺序选择写入目标。
fn unique_project_alias(bindings: Vec<(String, String)>, supplied: &str) -> Result<String> {
    let mut matches = bindings
        .into_iter()
        .filter(|(id, alias)| id == supplied || alias == supplied);
    let (_, alias) = matches.next().context("FORBIDDEN")?;
    ensure!(matches.next().is_none(), "FORBIDDEN");
    Ok(alias)
}

#[test]
fn mixed_project_identity_rejects_cross_project_aliases() {
    let mut bindings = vec![
        ("gui".into(), "shared".into()),
        ("shared".into(), "cli".into()),
    ];
    for _ in 0..2 {
        assert!(unique_project_alias(bindings.clone(), "shared").is_err());
        assert_eq!(
            unique_project_alias(bindings.clone(), "gui").unwrap(),
            "shared"
        );
        assert_eq!(
            unique_project_alias(bindings.clone(), "cli").unwrap(),
            "cli"
        );
        bindings.reverse();
    }
}

fn exact(value: &Value, keys: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|object| object.keys().all(|key| keys.contains(&key.as_str())))
}
fn text<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .context("INVALID_PARAMS")
}
fn fail(code: &str) -> anyhow::Error {
    anyhow::anyhow!("{code}")
}
impl Session {
    pub(crate) async fn run<S>(
        host: Rc<Host>,
        stream: S,
        identity: Rc<wire::Identity>,
        admission: gateway_owner::Admission,
    ) -> Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        Self::run_with_headroom(host, stream, identity, admission, None).await
    }

    pub(crate) async fn run_with_headroom<S>(
        host: Rc<Host>,
        stream: S,
        identity: Rc<wire::Identity>,
        admission: gateway_owner::Admission,
        relay_headroom: Option<crate::gateway::relay::RelayHeadroom>,
    ) -> Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        ensure!(
            host.gateway.pending.get() < 8
                && host.gateway.pending.get() + host.gateway.active.borrow().len() < 16,
            "LIMIT_EXCEEDED"
        );
        host.gateway.pending.set(host.gateway.pending.get() + 1);
        let mut slot = SessionSlot {
            host: host.clone(),
            peer: None,
            pending: true,
            connection: None,
        };
        let channel =
            wire::authenticate(stream, &identity, None, wire::WireLimits::default()).await?;
        let peer = channel.peer.to_string();
        let count = host.gateway.peers.borrow().get(&peer).copied().unwrap_or(0);
        ensure!(count < 2, "LIMIT_EXCEEDED");
        host.gateway
            .peers
            .borrow_mut()
            .insert(peer.clone(), count + 1);
        slot.peer = Some(peer.clone());
        let counters = host.gateway.counters.clone();
        let limits = Rc::new(std::cell::Cell::new(channel.limits));
        let read_limits = limits.clone();
        let (mut reader, writer) = futures_util::io::AsyncReadExt::split(channel.stream);
        let (incoming, requests) = tokio::sync::mpsc::channel(1);
        // 读取所有者贯穿 hello、等待配对与通知派发，任何控制事件都不能截断正在读取的消息。
        let reading = async move {
            let mut next = wire::read_json(&mut reader, read_limits.get()).await?;
            while let Some(bytes) = next {
                ensure!(counters.reserve_receive(bytes.len()), "LIMIT_EXCEEDED");
                let message = RequestMessage {
                    bytes,
                    counters: counters.clone(),
                };
                if incoming.send(message).await.is_err() {
                    return Ok::<(), anyhow::Error>(());
                }
                next = wire::read_json_with_limits(&mut reader, || read_limits.get()).await?;
            }
            Ok(())
        };
        let app = Self::app(
            host,
            identity,
            peer,
            limits,
            (requests, writer),
            &mut slot,
            (admission, relay_headroom),
        );
        tokio::pin!(reading, app);
        tokio::select! {
            result = &mut app => result,
            result = &mut reading => { let application = app.await; result?; application }
        }
    }
    async fn app<W>(
        host: Rc<Host>,
        identity: Rc<wire::Identity>,
        peer: String,
        read_limits: Rc<std::cell::Cell<wire::WireLimits>>,
        (mut requests, mut writer): (tokio::sync::mpsc::Receiver<RequestMessage>, W),
        slot: &mut SessionSlot,
        (admission, relay_headroom): (
            gateway_owner::Admission,
            Option<crate::gateway::relay::RelayHeadroom>,
        ),
    ) -> Result<()>
    where
        W: AsyncWrite + Unpin,
    {
        let limits = read_limits.get();
        let first = tokio::time::timeout(Duration::from_secs(15), requests.recv())
            .await?
            .context("hello missing")?;
        let hello: Value = serde_json::from_slice(&first.bytes)?;
        drop(first);
        let valid = exact(
            &hello,
            &[
                "method",
                "apiVersion",
                "clientVersion",
                "displayName",
                "clientKind",
                "inviteSecret",
                "capabilities",
            ],
        ) && hello.get("capabilities").is_none_or(|capabilities| {
            capabilities.as_array().is_some_and(|capabilities| {
                capabilities.len() <= 32
                    && capabilities.iter().all(|capability| {
                        capability
                            .as_str()
                            .is_some_and(|value| !value.is_empty() && value.len() <= 80)
                    })
            })
        }) && hello["method"] == "hello"
            && hello["displayName"]
                .as_str()
                .is_some_and(|name| !name.trim().is_empty() && name.chars().count() <= 80)
            && hello["clientVersion"]
                .as_str()
                .is_some_and(|version| version.chars().count() <= 80)
            && hello
                .get("clientKind")
                .is_none_or(|kind| matches!(kind.as_str(), Some("web" | "ios" | "android")));
        if !valid {
            return Self::reject_hello(&mut writer, limits, "INVALID_PARAMS").await;
        }
        if hello["apiVersion"] != "areal.remote.v2" {
            return Self::reject_hello(&mut writer, limits, "PROTOCOL_UNSUPPORTED").await;
        }
        let mut config = host.remote.snapshot(&host.registry)?;
        ensure!(
            gateway_owner::transport_key(&config["config"], admission.kind) == admission.transport
                && host.gateway.current(&admission.generation),
            "RESYNC_REQUIRED"
        );
        if hello.get("inviteSecret").is_some() {
            let pair = match host.gateway.claim(&peer, &hello, &config["config"]) {
                Ok(pair) => pair,
                Err(error) => {
                    return Self::reject_hello(&mut writer, limits, &error.to_string()).await;
                }
            };
            host.changed();
            let _pair_slot = PairSlot {
                host: host.clone(),
                peer: peer.clone(),
                id: pair.id.clone(),
            };
            wire::write_json(
                &mut writer,
                &serde_json::to_vec(&json!({"event":"pairing","fingerprint":peer}))?,
                limits,
            )
            .await?;
            loop {
                if let Some(code) = pair.rejected.get() {
                    return Self::reject_hello(&mut writer, limits, code).await;
                }
                config = host.remote.snapshot(&host.registry)?;
                if gateway_owner::grant(&config["config"], &peer).is_some_and(|grant| {
                    grant["revision"]
                        .as_u64()
                        .is_some_and(|revision| revision > pair.previous_revision)
                }) {
                    break;
                }
                if pair.expires_at <= gateway_owner::now_ms() {
                    return Self::reject_hello(&mut writer, limits, "PAIRING_EXPIRED").await;
                }
                tokio::select! {
                    _=pair.signal.notified()=>{},
                    packet=requests.recv()=>{if packet.is_none(){return Ok(());}return Self::reject_hello(&mut writer,limits,"INVALID_PARAMS").await;},
                    _=tokio::time::sleep(Duration::from_millis(pair.expires_at.saturating_sub(gateway_owner::now_ms())))=>{},
                }
            }
        }
        ensure!(
            gateway_owner::transport_key(&config["config"], admission.kind) == admission.transport,
            "RESYNC_REQUIRED"
        );
        let Some(grant) = gateway_owner::grant(&config["config"], &peer) else {
            return Self::reject_hello(&mut writer, limits, "FORBIDDEN").await;
        };
        // hello 与等待配对期间仍用小上限；只有已授权设备才能发送 GUI 大消息。
        let limits = wire::WireLimits::authenticated();
        read_limits.set(limits);
        host.gateway.pending.set(host.gateway.pending.get() - 1);
        slot.pending = false;
        let mut token_key = [0; 32];
        std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut token_key)?;
        let offered = |name: &str| {
            hello["capabilities"]
                .as_array()
                .is_some_and(|caps| caps.iter().any(|cap| cap == name))
        };
        let host_browser = host.clone();
        let mut session = Self {
            host,
            peer,
            grant,
            generation: admission.generation,
            connection: uuid::Uuid::new_v4().to_string(),
            host_peer: identity.peer().to_string(),
            token_key,
            viewer: None,
            shell: None,
            gui_read: offered("gui-read-v1"),
            domains_v1: offered(crate::domains::CAPABILITY_DOMAINS_V1),
            domain_watches: crate::domains::watch::DomainWatchFeed::new(),
            swarm_feed: Default::default(),
            swarm_v1: host_browser
                .gateway
                .negotiate_swarm(offered("gui-read-v1") && offered("swarmV1")),
            capabilities_v1: offered("gui-read-v1") && offered("sessionCapabilitiesV1"),
            deferred_send: host_browser.gateway.deferred_enabled()
                && offered("gui-read-v1")
                && offered("gui-write-v1")
                && offered("deferredSendV1"),
            catalog_v1: offered("gui-read-v1") && offered("modelsCatalogV1"),
            adapter_subscriptions: Default::default(),
            gui_write: offered("gui-write-v1"),
            session_open_auto: offered("gui-read-v1") && offered("sessionOpenAutoV1"),
            activation_errors: offered("gui-read-v1") && offered("activationErrorV1"),
            conversation_text_append: offered("gui-read-v1") && offered("conversationTextAppendV1"),
            local: false,
            browser_device: None,
            uploads: Default::default(),
            download: None,
            transport: admission.transport,
            kind: admission.kind,
            source_id: config["sourceId"]
                .as_str()
                .context("RESYNC_REQUIRED")?
                .into(),
        };
        let browser =
            (session.gui_read && offered("browserServiceV1") && session.host.browsers().enabled())
                .then(|| {
                    host_browser.browsers().connect(
                        &session.connection,
                        false,
                        gateway_owner::LocalSession::browser_methods(
                            offered,
                            session.authorize(None, "observe").is_ok(),
                            session.gui_write && session.authorize(None, "submit").is_ok(),
                        ),
                    )
                });
        let mut browser_tick = tokio::time::interval(Duration::from_millis(100));
        slot.connection = Some(session.connection.clone());
        session.host.gateway.active.borrow_mut().insert(
            session.connection.clone(),
            gateway_owner::ActiveSession {
                peer: session.peer.clone(),
                kind: session.kind,
                revision: session.grant["revision"].clone(),
                transport: session.transport.clone(),
                close: admission.close,
            },
        );
        session
            .host
            .gateway
            .last_seen
            .borrow_mut()
            .insert(session.peer.clone(), gateway_owner::now_ms());
        session.host.changed();
        let mut updates = session.deferred_updates();
        let swarm_feed = session.swarm_feed.clone();
        let domain_watches = session.domain_watches.clone();
        let mut host_changes = session.host.changes.subscribe();
        let ready = session.describe(true);
        wire::write_json(&mut writer, &serde_json::to_vec(&ready)?, limits).await?;
        let mut budget = RequestBudget::new(Instant::now());
        let mut shell_tick = tokio::time::interval(Duration::from_millis(500));
        shell_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        type PendingRemoteOpen = (
            Value,
            observer::PreparedConversationOpen,
            tokio_util::task::AbortOnDropHandle<
                Result<(crate::server::conversation_read::ConversationReader, Value)>,
            >,
        );
        let mut pending_open: Option<PendingRemoteOpen> = None;
        let remote_surface = match session.kind {
            gateway_owner::TransportKind::Direct => {
                crate::domains::schema::DomainSurface::RemoteDirect
            }
            gateway_owner::TransportKind::Relay => {
                crate::domains::schema::DomainSurface::RemoteRelay
            }
        };
        let remote_read_only = session.gui_read && !session.gui_write;
        loop {
            enum Incoming {
                Request(Option<RequestMessage>),
                Deferred(DeferredUpdate),
                Swarm(Value),
                DomainWatch(crate::domains::watch::DequeuedDomainEvent),
                HostChanged,
                RelayDrained,
                Event(Result<observer::ViewerEvent>),
                Browser,
                Shell,
                Opened(
                    Box<
                        std::result::Result<
                            Result<(crate::server::conversation_read::ConversationReader, Value)>,
                            tokio::task::JoinError,
                        >,
                    >,
                ),
            }
            let incoming = tokio::select! {
                _=browser_tick.tick(), if browser.is_some()=>Incoming::Browser,
                request = requests.recv() => Incoming::Request(request),
                update = updates.recv() => Incoming::Deferred(update?),
                event = swarm_feed.next(), if session.swarm_v1 => Incoming::Swarm(event),
                item = domain_watches.next_deliverable(|plain_len| {
                    relay_headroom
                        .as_ref()
                        .is_none_or(|h| h.can_emit_domain_watch(plain_len))
                }), if session.domains_v1 => Incoming::DomainWatch(item),
                _ = async {
                    match &relay_headroom {
                        Some(h) => h.wait_drained().await,
                        None => std::future::pending().await,
                    }
                }, if session.domains_v1 && relay_headroom.is_some() => Incoming::RelayDrained,
                _ = host_changes.changed(), if session.domains_v1 => Incoming::HostChanged,
                event = session.next_event() => Incoming::Event(event),
                _ = shell_tick.tick(), if session.shell.is_some() => Incoming::Shell,
                opened = async { (&mut pending_open.as_mut().unwrap().2).await }, if pending_open.is_some() => Incoming::Opened(Box::new(opened)),
            };
            let bytes = match incoming {
                Incoming::RelayDrained => {
                    domain_watches.notify_headroom_available();
                    continue;
                }
                Incoming::HostChanged => {
                    let invalidated = domain_watches.invalidate_where(
                        &session.host.gateway.domains.watches,
                        |scope, grant| {
                            session.recheck_domain_watch_binding(
                                remote_surface,
                                false,
                                scope,
                                grant,
                            )
                        },
                    );
                    for event in invalidated {
                        wire::write_json(&mut writer, &serde_json::to_vec(&event)?, limits).await?;
                    }
                    continue;
                }
                Incoming::DomainWatch(item) => {
                    if item.invalidated {
                        wire::write_json(&mut writer, &serde_json::to_vec(&item.event)?, limits)
                            .await?;
                    } else if let Some(reason) = session.recheck_domain_watch_binding(
                        remote_surface,
                        false,
                        &item.scope,
                        item.required_grant,
                    ) {
                        let invalidated = domain_watches
                            .invalidate_where(&session.host.gateway.domains.watches, |scope, _| {
                                (scope == &item.scope).then_some(reason)
                            });
                        for ev in invalidated {
                            wire::write_json(&mut writer, &serde_json::to_vec(&ev)?, limits)
                                .await?;
                        }
                    } else {
                        wire::write_json(&mut writer, &serde_json::to_vec(&item.event)?, limits)
                            .await?;
                    }
                    continue;
                }
                Incoming::Swarm(event) => {
                    session.write_swarm(&mut writer, &event, limits).await?;
                    continue;
                }
                Incoming::Deferred(update) => {
                    if session.can_observe_deferred(&update.logical) {
                        wire::write_json(&mut writer, &serde_json::to_vec(&update.event)?, limits)
                            .await?;
                    }
                    continue;
                }
                Incoming::Browser => {
                    session.authorize(None, "observe")?;
                    let events = browser
                        .as_ref()
                        .unwrap()
                        .subscriptions
                        .borrow_mut()
                        .poll(&session.host)?;
                    for event in events {
                        session.authorize(
                            event["state"]["fence"]["page"]["target"]["projectId"].as_str(),
                            "observe",
                        )?;
                        wire::write_json(&mut writer, &serde_json::to_vec(&event)?, limits).await?;
                    }
                    continue;
                }
                Incoming::Shell => {
                    if let Some(event) = session.shell_event().await? {
                        wire::write_json(&mut writer, &serde_json::to_vec(&event)?, limits).await?;
                    }
                    continue;
                }
                Incoming::Opened(opened) => {
                    let (req, prepared, _) = pending_open.take().unwrap();
                    let result = (*opened)
                        .context("Host session open task failed")
                        .and_then(|res| session.install_conversation_open(&prepared, res));
                    let response = match result {
                        Ok(result) => json!({"id":req["id"],"result":result}),
                        Err(error) => session.format_error_response(&req, &error),
                    };
                    wire::write_json(&mut writer, &serde_json::to_vec(&response)?, limits).await?;
                    continue;
                }
                Incoming::Request(bytes) => bytes,
                Incoming::Event(event) => {
                    let update = match event {
                        Ok(event) => session.event(event).await,
                        Err(error) => Err(error),
                    };
                    let value = match update {
                        Ok(value) => value,
                        Err(error) => session.invalidate_session(&error),
                    };
                    if let Some(value) = value {
                        wire::write_json(&mut writer, &serde_json::to_vec(&value)?, limits).await?;
                    }
                    continue;
                }
            };
            let Some(bytes) = bytes else {
                return Ok(());
            };
            let request: Value = serde_json::from_slice(&bytes.bytes)?;
            drop(bytes);
            let now = Instant::now();
            let method = request["method"].as_str();
            if let Err(error) = budget.check(method, now) {
                if let Some(diagnostic) = budget.rejection_diagnostic(
                    &error,
                    method,
                    now,
                    session.kind,
                    &session.connection,
                    &session.generation,
                ) {
                    use std::io::Write;
                    let _ = writeln!(
                        std::io::stderr().lock(),
                        "{} {diagnostic}",
                        crate::log_timestamp()
                    );
                }
                let response = session.remote_error(&request, &error.into()).await;
                wire::write_json(&mut writer, &serde_json::to_vec(&response)?, limits).await?;
                continue;
            }
            // 远端 gui-read-v1 的会话打开（含 Cloud 冷启动）挂在可取消任务上，不阻塞目录推送与其他请求。
            if session.gui_read
                && method == Some("session.open")
                && request["params"]["view"] == "conversation"
            {
                match session.prepare_conversation_open(&request) {
                    Ok(prepared) => {
                        if let Some((old_req, _, old_handle)) = pending_open.take() {
                            drop(old_handle);
                            let cancelled = session.format_error_response(
                                &old_req,
                                &anyhow::anyhow!("RESYNC_REQUIRED"),
                            );
                            wire::write_json(&mut writer, &serde_json::to_vec(&cancelled)?, limits)
                                .await?;
                        }
                        let host = session.host.clone();
                        let project_id = prepared.project_id.clone();
                        let expected_generation = prepared.expected_generation.clone();
                        let thread_id = prepared.thread_id.clone();
                        let mode = prepared.mode;
                        let reconnect = prepared.reconnect;
                        let cloud_auth = prepared.cloud_auth.clone();
                        let handle = tokio_util::task::AbortOnDropHandle::new(
                            tokio::task::spawn_local(async move {
                                crate::server::conversation_read::ConversationReader::open_auto(
                                    &host,
                                    &project_id,
                                    expected_generation.as_deref(),
                                    &thread_id,
                                    mode,
                                    reconnect,
                                    false,
                                    &cloud_auth,
                                )
                                .await
                            }),
                        );
                        pending_open = Some((request, prepared, handle));
                    }
                    Err(error) => {
                        let response = session.format_error_response(&request, &error);
                        wire::write_json(&mut writer, &serde_json::to_vec(&response)?, limits)
                            .await?;
                    }
                }
                continue;
            }
            // 旧版 session.open（不带 view: "conversation"）也必须取消挂起中的 native open，
            // 防止旧任务稍后完成并覆盖更新的 viewer；subscription.close 只关闭参数指定的已建立订阅，不得误取消新打开。
            if method == Some("session.open")
                && let Some((old_req, _, old_handle)) = pending_open.take()
            {
                drop(old_handle);
                let cancelled =
                    session.format_error_response(&old_req, &anyhow::anyhow!("RESYNC_REQUIRED"));
                wire::write_json(&mut writer, &serde_json::to_vec(&cancelled)?, limits).await?;
            }
            if method.is_some_and(crate::domains::is_domain_wire_method) {
                match crate::domains::resolve_pre_queue(&request, session.domains_v1, false) {
                    Ok(Some(resolved)) => {
                        let executed = session
                            .execute_domain_envelope(
                                resolved,
                                remote_surface,
                                remote_read_only,
                                false,
                                &domain_watches,
                            )
                            .await;
                        let response = match executed.payload {
                            Ok(res) => json!({ "id": executed.id, "result": res }),
                            Err(err) => json!({ "id": executed.id, "error": err }),
                        };
                        wire::write_json(&mut writer, &serde_json::to_vec(&response)?, limits)
                            .await?;
                        if let Some(sub_id) = executed.activate_watch_after_send {
                            domain_watches.activate_after_baseline(&sub_id);
                        }
                    }
                    Ok(None) => unreachable!(),
                    Err(err) => {
                        let Some(response) = crate::domains::format_pre_queue_error(err, false)
                        else {
                            let bad = session.format_error_response(
                                &request,
                                &anyhow::anyhow!("INVALID_PARAMS"),
                            );
                            wire::write_json(&mut writer, &serde_json::to_vec(&bad)?, limits)
                                .await?;
                            continue;
                        };
                        wire::write_json(&mut writer, &serde_json::to_vec(&response)?, limits)
                            .await?;
                    }
                }
                continue;
            }
            let result = session.request(&request).await;
            let response = match result {
                Ok(result) => json!({"id":request["id"],"result":result}),
                Err(error) => session.remote_error(&request, &error).await,
            };
            wire::write_json(&mut writer, &serde_json::to_vec(&response)?, limits).await?;
        }
    }

    fn known_method(method: &str) -> bool {
        swarm::registered(method)
            || method == crate::domains::METHOD_DOMAIN_RECEIPT
            || method == crate::domains::METHOD_DOMAIN_UNSUBSCRIBE
            || crate::domains::lookup_method_spec(method).is_some()
            || BROWSER_METHODS.contains(&method)
            || CATALOG_METHODS.contains(&method)
            || DEFERRED_METHODS.contains(&method)
            || METHODS.contains(&method)
            || shared_reads::METHODS.contains(&method)
            || uploads::METHODS.contains(&method)
            || workbench_route::METHODS.contains(&method)
            || crate::server::plugins::METHODS.contains(&method)
            || crate::server::bots::METHODS.contains(&method)
            || matches!(method, "desktop.command" | "worktree.project.add")
    }

    fn verified_project_label(&self, supplied: &str) -> Option<String> {
        if self.host.slots.borrow().contains_key(supplied) {
            return Some(supplied.to_owned());
        }
        if crate::server::cloud_sessions::CloudSessions::is_virtual(supplied)
            && self
                .host
                .gateway
                .workbench
                .cloud
                .sessions
                .owner(&self.host, supplied)
                .is_ok()
        {
            return Some(supplied.to_owned());
        }
        self.bindings()
            .ok()?
            .into_iter()
            .find(|(id, alias)| id == supplied || alias == supplied)
            .map(|(id, _)| id)
    }

    fn format_error_response(&self, request: &Value, error: &anyhow::Error) -> Value {
        let method = request["method"].as_str();
        let message = error.to_string();
        let wire_err = error.downcast_ref::<crate::wire::Error>();
        let classified_read =
            method.and_then(|name| crate::read_errors::classify_read_error(name, error));
        let code = wire_err
            .map(|err| err.code)
            .or_else(|| classified_read.as_ref().map(|classified| classified.code))
            .unwrap_or_else(|| error_code(&message));
        let description = match error.downcast_ref::<BudgetExceeded>() {
            Some(BudgetExceeded::Requests) => "请求过于频繁",
            Some(BudgetExceeded::Writes) => "命令超过允许的预算",
            None => wire_err
                .map(|err| err.message.as_str())
                .or_else(|| {
                    classified_read
                        .as_ref()
                        .map(|classified| classified.message)
                })
                .unwrap_or("请求暂不可用，请重新读取原状态"),
        };
        let diag_id = crate::wire::diagnostic_id();
        let mut error_obj = json!({"code":code,"message":description,"diagnosticId":diag_id});
        if let Some(err) = wire_err {
            if let Some(stage) = err.stage {
                error_obj["stage"] = json!(stage);
            }
            if let Some(detail) = &err.detail {
                error_obj["detail"] = json!(detail);
            }
            if let Some(retryable) = err.retryable {
                error_obj["retryable"] = json!(retryable);
            }
        } else if let Some(classified) = &classified_read {
            error_obj["retryable"] = json!(classified.retryable);
        }
        if Composer::parse(request).is_none() {
            let log_cause = if error.downcast_ref::<serde_json::Error>().is_some() {
                "invalid_json_params".to_owned()
            } else if let Some(err) = wire_err {
                err.detail
                    .as_deref()
                    .map(crate::wire::sanitize_detail)
                    .unwrap_or_else(|| err.code.to_owned())
            } else if let Some(classified) = &classified_read {
                classified.code.to_owned()
            } else if matches!(
                code,
                "INVALID_PARAMS" | "FORBIDDEN" | "RESYNC_REQUIRED" | "RESOURCE_UNAVAILABLE"
            ) {
                code.to_owned()
            } else {
                crate::wire::sanitize_detail(&message)
            };
            let log_method = method
                .filter(|name| Self::known_method(name))
                .unwrap_or("<unknown>");
            let log_project = request["context"]["projectId"]
                .as_str()
                .and_then(|supplied| self.verified_project_label(supplied))
                .unwrap_or_else(|| "-".into());
            eprintln!(
                "Host gateway request failed: diagnosticId={diag_id} method={log_method} project={log_project} code={code} stage={} cause={log_cause}",
                error_obj["stage"].as_str().unwrap_or("-"),
            );
        }
        let mut response = json!({"id":request["id"],"error":error_obj});
        if self.gui_read
            && matches!(
                method,
                Some("session.open" | "session.history" | "artifact.read" | "attention.read")
            )
        {
            if let Some(native) =
                error.downcast_ref::<crate::server::schedule_connection::RpcFailure>()
            {
                response["error"]["coreError"] = native.0.clone();
            } else if let Some(core_error) = classified_read
                .as_ref()
                .and_then(|classified| classified.synthesized_core_error.as_ref())
            {
                response["error"]["coreError"] = core_error.clone();
            }
        }
        self.uploads
            .admitted
            .annotate_error(request, &mut response["error"]);
        if matches!(
            method,
            Some(
                "session.create"
                    | "session.send"
                    | "session.sendDeferred"
                    | "command.cancel"
                    | "session.control"
                    | "turn.stop"
                    | "task.pause"
                    | "task.question.reply"
                    | "interaction.respond"
                    | "device.push.register"
                    | "device.push.unregister"
                    | "command.read"
                    | "library.command"
                    | "worktree.command"
            )
        ) {
            response["error"]["submissionUnknown"] = json!(submission_unknown(code, error));
            if let Some(id) = request
                .get("commandId")
                .or_else(|| request["params"].get("commandId"))
                .and_then(Value::as_str)
            {
                response["error"]["commandId"] = json!(id);
            }
        }
        response
    }
    async fn reject_hello<W: AsyncWrite + Unpin>(
        writer: &mut W,
        limits: wire::WireLimits,
        code: &str,
    ) -> Result<()> {
        let code = match code {
            "INVALID_PARAMS"
            | "PROTOCOL_UNSUPPORTED"
            | "PAIRING_CANCELLED"
            | "PAIRING_USED"
            | "PAIRING_EXPIRED" => code,
            _ => "FORBIDDEN",
        };
        let message = match code {
            "PROTOCOL_UNSUPPORTED" => "请更新远程客户端",
            "PAIRING_USED" => "邀请已使用或取消",
            "PAIRING_EXPIRED" => "邀请已过期",
            "PAIRING_CANCELLED" => "配对已取消",
            "FORBIDDEN" => "设备未获授权",
            _ => "无效的连接请求",
        };
        wire::write_json(
            writer,
            &serde_json::to_vec(&json!({"error":{"code":code,"message":message}}))?,
            limits,
        )
        .await?;
        writer.close().await?;
        Ok(())
    }
    fn describe(&self, ready: bool) -> Value {
        let limits: [(&str, u64); 44] = [
            (
                "applicationMessageBytes",
                wire::WireLimits::authenticated().max_message_bytes as u64,
            ),
            ("transportFrameBytes", 512 * 1024),
            ("receiveBufferedBytes", 2 * 1024 * 1024),
            ("sendBufferedBytes", 2 * 1024 * 1024),
            ("sendPlaintextBufferedBytes", 1024 * 1024),
            ("sendTransportBufferedBytes", 1024 * 1024),
            ("activeHostConnections", 16),
            ("hostReceiveBufferedBytes", 8 * 1024 * 1024),
            ("hostSendBufferedBytes", 8 * 1024 * 1024),
            ("activeDeviceConnections", 2),
            ("readRequestsPerSecond", 20),
            ("writeRequestsPerSecond", 5),
            ("writeBurst", 10),
            ("pendingHandshakes", 8),
            ("helloDeadlineMs", 15000),
            ("heartbeatIntervalMs", 15000),
            ("heartbeatTimeoutMs", 45000),
            ("projectPageDefault", 30),
            ("projectPageMaximum", 100),
            ("overviewPageDefault", 30),
            ("overviewPageMaximum", 100),
            ("overviewPageBytes", 128 * 1024),
            ("observerConnections", 16),
            ("observerSubscriptions", 16),
            ("observerPendingRequests", 16),
            ("sessionItems", 100),
            ("sessionPreviewBytes", 1024),
            ("nativeHistoryBytes", 4 * 1024 * 1024),
            ("sessionBodyPageBytes", 32 * 1024),
            ("reviewPageBytes", 16 * 1024),
            ("reviewBodyBytes", 4 * 1024 * 1024),
            ("artifactBytes", 16 * 1024 * 1024),
            ("artifactChunkBytes", 48 * 1024),
            ("interactionPageBytes", 16 * 1024),
            ("interactionQuestions", 8),
            ("interactionAnswerBytes", 4096),
            ("taskQuestionPages", 8),
            ("taskQuestionBytes", 32 * 1024),
            ("taskQuestions", 8),
            ("taskAnswerBytes", 4096),
            ("commandTextBytes", 64 * 1024),
            ("commandJournalEntries", 4096),
            ("commandPendingBytes", 72 * 1024),
            ("commandOutcomeBytes", 4096),
        ];
        let limits = Value::Object(
            limits
                .into_iter()
                .map(|(key, value)| (key.to_owned(), json!(value)))
                .collect(),
        );
        let mut value = json!({"apiVersion":"areal.remote.v2","hostId":self.host_peer,"gatewayGeneration":self.generation,"connectionId":self.connection,"grantRevision":self.grant["revision"],"capabilities":self.grant["capabilities"],"methods":METHODS,"limits":limits,"sessionCreateFirstMessage":true});
        if self.gui_write {
            value["writeLimits"] = write_limits();
        }
        let domains = areal_protocol::host::RemoteReadyFieldNegotiatedCapabilitiesItem::Value15;
        if self.gui_read {
            let mut negotiated = vec!["gui-read-v1"];
            if self.gui_write {
                negotiated.push("gui-write-v1");
            }
            if self.session_open_auto {
                negotiated.push("sessionOpenAutoV1");
            }
            if self.activation_errors {
                negotiated.push("activationErrorV1");
            }
            if self.conversation_text_append {
                negotiated.push("conversationTextAppendV1");
            }
            if let Some(client) = self.host.browsers().client(&self.connection) {
                negotiated.push("browserServiceV1");
                negotiated.extend(gateway_owner::LocalSession::browser_groups(&client.methods));
                value["browserMethods"] = json!(client.methods);
            }
            if self.capabilities_v1 {
                negotiated.push("sessionCapabilitiesV1");
            }
            if self.deferred_send {
                negotiated.push("deferredSendV1");
            }
            if self.catalog_v1 {
                negotiated.push("modelsCatalogV1");
            }
            if self.swarm_v1 {
                negotiated.push("swarmV1");
            }
            let mut negotiated: Vec<_> = negotiated.into_iter().map(Value::from).collect();
            if self.domains_v1 {
                negotiated.push(json!(domains));
            }
            value["negotiatedCapabilities"] = Value::Array(negotiated);
            value["authorityHostId"] = json!(self.host.identity.host_id);
            value["hostGeneration"] = json!(self.host.identity.generation);
            value["readMethods"] = json!([
                "shell.subscribe",
                "shell.unsubscribe",
                "session.open",
                "session.history",
                "subscription.close",
                "artifact.read"
            ]);
            if self.catalog_v1 {
                value["readMethods"]
                    .as_array_mut()
                    .unwrap()
                    .push(json!("project.models.page"));
            }
            if self.swarm_v1 {
                value["readMethods"]
                    .as_array_mut()
                    .unwrap()
                    .extend(swarm::reads().map(Value::from));
            }
            value["readLimits"] = json!({"historyPageBytes":131072,"mediaChunkBytes":65536});
        } else if self.domains_v1 {
            value["negotiatedCapabilities"] = json!([domains]);
        }
        if self.host.gateway.push_supported.get() {
            value["capabilities"]
                .as_array_mut()
                .unwrap()
                .push(json!("push"));
        }
        if ready {
            value["event"] = json!("ready");
        }
        value
    }
    /// 本机桌面票据连接：本机用户即主人，拥有全部项目的全部能力；
    /// 回执用固定的本机设备 ID 记账，项目 ID 不经远程别名。
    pub(crate) fn random_token_key() -> Result<[u8; 32]> {
        let mut token_key = [0; 32];
        std::io::Read::read_exact(&mut std::fs::File::open("/dev/urandom")?, &mut token_key)?;
        Ok(token_key)
    }
    pub(crate) fn local(host: Rc<Host>, connection: String) -> Result<Self> {
        Self::local_with_key(host, connection, Self::random_token_key()?)
    }
    pub(crate) fn local_with_key(
        host: Rc<Host>,
        connection: String,
        token_key: [u8; 32],
    ) -> Result<Self> {
        Ok(Self {
            peer: LOCAL_PEER.into(),
            grant: json!({"revision":0,"capabilities":["observe","review","submit","interrupt","answer","pauseTask","manage"],"projectIds":[]}),
            generation: host.identity.generation.clone(),
            connection,
            host_peer: host.identity.host_id.clone(),
            token_key,
            viewer: None,
            shell: None,
            gui_read: true,
            domains_v1: false,
            domain_watches: crate::domains::watch::DomainWatchFeed::new(),
            swarm_feed: Default::default(),
            swarm_v1: false,
            gui_write: true,
            capabilities_v1: false,
            catalog_v1: false,
            deferred_send: false,
            adapter_subscriptions: Default::default(),
            session_open_auto: true,
            activation_errors: false,
            conversation_text_append: false,
            local: true,
            browser_device: None,
            uploads: Default::default(),
            download: None,
            transport: String::new(),
            kind: gateway_owner::TransportKind::Direct,
            source_id: String::new(),
            host,
        })
    }
    /// 浏览器沿用本机项目 ID，但每次副作用前检查独立设备授权，回执不与 Main 共用。
    #[cfg(test)]
    pub(crate) fn browser(host: Rc<Host>, connection: String, device: String) -> Result<Self> {
        Self::browser_with_key(host, connection, device, Self::random_token_key()?)
    }
    pub(crate) fn browser_with_key(
        host: Rc<Host>,
        connection: String,
        device: String,
        token_key: [u8; 32],
    ) -> Result<Self> {
        let mut session = Self::local_with_key(host, connection, token_key)?;
        let capabilities: Vec<_> = [
            "observe",
            "review",
            "submit",
            "interrupt",
            "answer",
            "pauseTask",
            "manage",
        ]
        .into_iter()
        .filter(|capability| session.host.loopback.browser_permits(&device, capability))
        .collect();
        session.grant["capabilities"] = json!(capabilities);
        session.peer = format!("browser-{device}");
        session.browser_device = Some(device);
        Ok(session)
    }
    pub(super) fn upload_admissions(&self) -> UploadAdmissions {
        self.uploads.admitted.clone()
    }
    /// 本机写请求沿用远程封装；上下文里的网关代次与授权版本由本连接补齐。
    pub(crate) async fn local_request(&mut self, request: &Value) -> Result<Value> {
        ensure!(self.local, "FORBIDDEN");
        self.request(request).await
    }
    pub(super) fn command_text_bytes(&self) -> usize {
        64 * 1024
    }
    /// 已发布的 iOS 与 PWA 只发正文，沿用 72 KiB；声明 gui-write-v1 的客户端可带附件、引用与 MCP 内容。
    pub(super) fn command_pending_bytes(&self) -> usize {
        if self.gui_write {
            GUI_WRITE_PENDING_BYTES
        } else {
            72 * 1024
        }
    }
    fn authorize(&self, project: Option<&str>, capability: &str) -> Result<()> {
        if let Some(device) = &self.browser_device {
            ensure!(
                self.host.loopback.browser_permits(device, capability),
                "FORBIDDEN"
            );
        }
        let cloud_owner = project
            .filter(|id| crate::server::cloud_sessions::CloudSessions::is_virtual(id))
            .map(|id| {
                self.host
                    .gateway
                    .workbench
                    .cloud
                    .sessions
                    .owner(&self.host, id)
            })
            .transpose()?;
        if self.local {
            if let Some(project) = project {
                let project = cloud_owner
                    .as_ref()
                    .map(|(_, id, _)| id.as_str())
                    .unwrap_or(project);
                ensure!(self.host.slots.borrow().contains_key(project), "FORBIDDEN");
            }
            return Ok(());
        }
        let snapshot = self.host.remote.snapshot(&self.host.registry)?;
        ensure!(
            gateway_owner::transport_key(&snapshot["config"], self.kind) == self.transport,
            "RESYNC_REQUIRED"
        );
        let current =
            gateway_owner::grant(&snapshot["config"], &self.peer).context("GRANT_CHANGED")?;
        ensure!(
            current["revision"] == self.grant["revision"],
            "GRANT_CHANGED"
        );
        ensure!(
            self.host.gateway.current(&self.generation),
            "RESYNC_REQUIRED"
        );
        ensure!(
            current["capabilities"]
                .as_array()
                .is_some_and(|c| c.iter().any(|c| c == capability)),
            "FORBIDDEN"
        );
        if let Some(project) = project {
            let project = if let Some((source, _, alias)) = &cloud_owner {
                ensure!(source == &self.source_id, "FORBIDDEN");
                alias.as_str()
            } else {
                project
            };
            ensure!(
                gateway_owner::grant_allows_project(&current, project),
                "FORBIDDEN"
            );
        }
        Ok(())
    }
    fn bindings(&self) -> Result<Vec<(String, String)>> {
        if self.local {
            return Ok(self
                .host
                .slots
                .borrow()
                .keys()
                .map(|id| (id.clone(), id.clone()))
                .collect());
        }
        gateway_owner::push::bindings(&self.host, &self.source_id)
    }
    fn uses_workbench_execution(&self) -> bool {
        // 远程会话沿配对来源使用同一个后台；不能把别的来源绑定到桌面工具宿主。
        if self.local {
            self.gui_write
        } else {
            self.host
                .gateway
                .workbench
                .backend_has_source(&self.source_id)
        }
    }
    fn project_id(&self, alias: &str) -> Result<String> {
        if crate::server::cloud_sessions::CloudSessions::is_virtual(alias) {
            self.authorize(Some(alias), "observe")?;
            return Ok(alias.into());
        }
        self.bindings()?
            .into_iter()
            .find(|(_, candidate)| candidate == alias)
            .map(|(id, _)| id)
            .filter(|id| self.host.slots.borrow().contains_key(id))
            .context("FORBIDDEN")
    }
    fn project(&self, alias: &str) -> Result<(String, String)> {
        let id = self.project_id(alias)?;
        if crate::server::cloud_sessions::CloudSessions::is_virtual(&id) {
            let scope = self
                .host
                .gateway
                .workbench
                .cloud
                .sessions
                .scope(&self.host, &id)?;
            return Ok((id, scope.identity.1));
        }
        let slots = self.host.slots.borrow();
        let slot = slots.get(&id).context("FORBIDDEN")?;
        let service = slot
            .service
            .as_ref()
            .filter(|_| slot.state == "ready")
            .context("CORE_UNAVAILABLE")?;
        Ok((id, service.identity.generation.clone()))
    }
    async fn rpc(
        &self,
        alias: &str,
        generation: &str,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        self.authorize(Some(alias), "observe")?;
        let (id, current) = self.project(alias)?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        if crate::server::cloud_sessions::CloudSessions::is_virtual(&id) {
            let result = self
                .host
                .gateway
                .workbench
                .cloud
                .sessions
                .request(&self.host, &id, method, params)
                .await;
            self.authorize(Some(alias), "observe")?;
            ensure!(self.project(alias)?.1 == generation, "RESYNC_REQUIRED");
            return result;
        }
        let (service_id, current, connection_id) = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        let result = self
            .host
            .schedules
            .connections
            .remote_request(
                &self.host,
                &id,
                (&service_id, generation, &connection_id),
                method,
                params,
            )
            .await;
        self.authorize(Some(alias), "observe")?;
        ensure!(self.project(alias)?.1 == generation, "RESYNC_REQUIRED");
        let result = result?;
        ensure!(
            serde_json::to_vec(&result)?.len() <= 4 * 1024 * 1024,
            "RESOURCE_UNAVAILABLE"
        );
        Ok(result)
    }
    /// 按在线项目与代际单飞缓存 `areal/capabilities`，命中后仍复核当前授权与代际身份。
    async fn capabilities(&self, alias: &str, generation: &str) -> Result<Value> {
        self.authorize(Some(alias), "observe")?;
        let (id, current) = self.project(alias)?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        let (key, expected_scope) = if crate::server::cloud_sessions::CloudSessions::is_virtual(&id)
        {
            let scope = self
                .host
                .gateway
                .workbench
                .cloud
                .sessions
                .scope(&self.host, &id)?;
            ensure!(scope.identity.1 == generation, "RESYNC_REQUIRED");
            (
                gateway_owner::CapabilitiesCacheKey::new(
                    &id,
                    &scope.identity.0,
                    &scope.identity.1,
                    &scope.identity.2,
                ),
                None,
            )
        } else {
            let scope = self
                .host
                .schedules
                .connections
                .shared_identity(&self.host, &id)?;
            ensure!(scope.1 == generation, "RESYNC_REQUIRED");
            (
                gateway_owner::CapabilitiesCacheKey::new(&id, &scope.0, &scope.1, &scope.2),
                Some(scope),
            )
        };
        let caps = self
            .host
            .gateway
            .cached_capabilities(key, || async {
                self.rpc(alias, generation, "areal/capabilities", json!({}))
                    .await
            })
            .await?;
        self.authorize(Some(alias), "observe")?;
        ensure!(self.project(alias)?.1 == generation, "RESYNC_REQUIRED");
        if let Some(scope) = expected_scope {
            ensure!(
                self.host
                    .schedules
                    .connections
                    .shared_identity(&self.host, &id)?
                    == scope,
                "RESYNC_REQUIRED"
            );
        }
        Ok(caps)
    }
    fn seal(&self, scope: String, offset: usize) -> Result<String> {
        let body = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&(scope, offset))?);
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(&self.token_key)?;
        mac.update(body.as_bytes());
        Ok(format!(
            "{body}.{}",
            URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
        ))
    }
    fn decode_cursor_unverified(&self, token: &Value) -> Result<(String, usize)> {
        let token = token
            .as_str()
            .filter(|token| token.len() <= 2048)
            .context("TARGET_CHANGED")?;
        let (body, signature) = token.split_once('.').context("TARGET_CHANGED")?;
        let mut mac = Hmac::<sha2::Sha256>::new_from_slice(&self.token_key)?;
        mac.update(body.as_bytes());
        mac.verify_slice(
            &URL_SAFE_NO_PAD
                .decode(signature)
                .map_err(|_| fail("TARGET_CHANGED"))?,
        )
        .map_err(|_| fail("TARGET_CHANGED"))?;
        serde_json::from_slice(
            &URL_SAFE_NO_PAD
                .decode(body)
                .map_err(|_| fail("TARGET_CHANGED"))?,
        )
        .map_err(|_| fail("TARGET_CHANGED"))
    }
    fn offset(&self, token: Option<&Value>, scope: &str) -> Result<usize> {
        let Some(token) = token else {
            return Ok(0);
        };
        let (current, offset) = self.decode_cursor_unverified(token)?;
        ensure!(current == scope, "TARGET_CHANGED");
        Ok(offset)
    }
    fn scope(&self, project: &str, generation: &str, target: &Value, body: &str) -> String {
        let epoch = self.project(project).ok().and_then(|(id, _)| {
            self.host
                .schedules
                .connections
                .shared_identity(&self.host, &id)
                .ok()
        });
        areal_local_service::storage::digest(
            serde_json::to_string(&json!([
                self.peer,
                self.connection,
                self.grant["revision"],
                self.generation,
                project,
                generation,
                epoch,
                target,
                body
            ]))
            .unwrap()
            .as_bytes(),
        )
    }
    async fn write_swarm(
        &self,
        writer: &mut (impl futures_util::io::AsyncWrite + Unpin),
        event: &Value,
        limits: wire::WireLimits,
    ) -> Result<()> {
        self.authorize_swarm(&event["params"])?;
        wire::write_json(writer, &serde_json::to_vec(&event["params"])?, limits).await
    }
    fn authorize_swarm(&self, p: &Value) -> Result<()> {
        let project = self
            .host
            .swarm_project(p["swarmId"].as_str().context("INVALID_PARAMS")?)
            .map_err(|_| anyhow::anyhow!("FORBIDDEN"))?;
        let (_, alias) = self
            .bindings()?
            .into_iter()
            .find(|(id, _)| *id == project)
            .context("FORBIDDEN")?;
        self.authorize(Some(&alias), "observe")
    }
    async fn request(&mut self, request: &Value) -> Result<Value> {
        let mut result = self.handle_request(request).await?;
        self.composer_result(request, &mut result);
        Ok(result)
    }
    async fn handle_request(&mut self, request: &Value) -> Result<Value> {
        ensure!(
            exact(request, &["id", "method", "context", "params", "commandId"])
                && request["id"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && id.len() <= 64),
            "INVALID_PARAMS"
        );
        let method = text(request, "method")?;
        let params = &request["params"];
        ensure!(params.is_object(), "INVALID_PARAMS");
        self.authorize(None, "observe")?;
        if let Some(error) = swarm::route(method, self.swarm_v1, false) {
            return Err(error);
        }
        if swarm::registered(method) {
            if method != "swarm.unsubscribe" {
                self.authorize_swarm(params)?;
            }
            let value = Box::pin(self.host.swarm_request(&self.swarm_feed, method, params)).await?;
            if method != "swarm.unsubscribe" {
                self.authorize_swarm(params)?;
            }
            return Ok(value);
        }
        ensure!(
            self.deferred_send || !DEFERRED_METHODS.contains(&method),
            "CAPABILITY_UNAVAILABLE"
        );
        // 来源解析仅供本机父连接使用，配对浏览器即使有管理权限也不能跳转。
        if matches!(
            (method, params["operation"].as_str()),
            ("manage.read", Some("resolveTaskRunThread"))
                | ("bots.read", Some("resolveWatchTarget"))
        ) {
            ensure!(self.local && self.browser_device.is_none(), "FORBIDDEN");
        }
        if method.starts_with("schedules.") {
            ensure!(
                self.local
                    && self.gui_write
                    && self.browser_device.is_none()
                    && request.get("context").is_none(),
                "FORBIDDEN"
            );
            self.authorize(None, "manage")?;
            return self.host.schedule_rpc(&self.connection, method, params);
        }
        if BROWSER_METHODS.contains(&method) {
            return Box::pin(self.browser_request(method, request)).await;
        }
        if method == "subscription.close"
            && let Some(client) = self.host.browsers().client(&self.connection)
            && client.subscriptions.borrow_mut().close(
                text(&request["context"], "projectId")?,
                text(params, "subscriptionId")?,
            )?
        {
            return Ok(json!({"closed":true}));
        }
        if matches!(
            method,
            "library.command"
                | "worktree.command"
                | "worktree.read"
                | "tasks.read"
                | "trajectory.read"
                | "trajectory.command"
                | "feedback.read"
                | "feedback.command"
                | "manage.read"
                | "manage.command"
                | "providers.read"
                | "providers.command"
        ) {
            ensure!(self.local && self.gui_write, "FORBIDDEN");
            self.authorize(None, "manage")?;
            // 提交、中断类管理操作按语义另需各自能力；本机桌面连接不受影响。
            if let Some(capability) = workbench_route::manage_capability(method, params) {
                self.authorize(None, capability)?;
            }
            ensure!(request.get("context").is_none(), "INVALID_PARAMS");
            // 客户端不再指定工作台来源：省略时用 Host 当前工作台后台的来源。
            let mut request = request.clone();
            if request["params"].is_object() && request["params"].get("sourceId").is_none() {
                let workbench = &self.host.gateway.workbench;
                workbench.restore_source(&self.host)?;
                let source = workbench.active_source();
                request["params"]["sourceId"] = json!(source.context("CAPABILITY_UNAVAILABLE")?);
            }
            if method.ends_with(".read") {
                ensure!(request.get("commandId").is_none(), "INVALID_PARAMS");
                // 受限窗口由 scoped_surface 固定来源，配对浏览器仍只读其原有资料库。
                let desktop_directory = self.browser_device.is_none()
                    && params.get("sourceId").is_none()
                    && method == "tasks.read"
                    && matches!(
                        params["operation"].as_str(),
                        Some("observe" | "list" | "preview")
                    );
                return Box::pin(workbench_route::backend_read_with_scope(
                    &self.host,
                    &self.peer,
                    &request,
                    desktop_directory,
                    &self.connection,
                ))
                .await;
            }
            return Box::pin(workbench_route::backend_command_for(
                &self.host,
                &self.peer,
                &request,
                &self.connection,
            ))
            .await;
        }
        if method == "worktree.project.add" {
            ensure!(self.local && self.gui_write, "FORBIDDEN");
            self.authorize(None, "manage")?;
            ensure!(
                request.get("context").is_none() && request.get("commandId").is_none(),
                "INVALID_PARAMS"
            );
            let input: areal_protocol::host::RemoteWorktreeProjectAddParams =
                serde_json::from_value(params.clone()).context("INVALID_PARAMS")?;
            ensure!(
                (1..=32768).contains(&input.root.len()) && !input.root.contains('\0'),
                "INVALID_PARAMS"
            );
            let workbench = &self.host.gateway.workbench;
            workbench.restore_source(&self.host)?;
            let source = workbench
                .active_source()
                .context("CAPABILITY_UNAVAILABLE")?;
            ensure!(input.source_id.is_none_or(|id| id == source), "FORBIDDEN");
            return Box::pin(crate::server::worktree_catalog::add_project(
                &self.host,
                &source,
                json!({"root":input.root}),
            ))
            .await;
        }
        if method == "desktop.command"
            || crate::server::plugins::METHODS.contains(&method)
            || crate::server::bots::METHODS.contains(&method)
        {
            ensure!(self.local && self.gui_write, "FORBIDDEN");
            self.authorize(None, "manage")?;
            ensure!(request.get("context").is_none(), "INVALID_PARAMS");
            let (host, peer) = (&self.host, &self.peer);
            if method == "desktop.command" {
                if let Some(capability) = workbench_route::desktop_command_capability(params) {
                    self.authorize(None, capability)?;
                }
                return workbench_route::desktop_command_negotiated(
                    host,
                    peer,
                    &self.connection,
                    request,
                    self.activation_errors,
                )
                .await;
            }
            if crate::server::bots::METHODS.contains(&method) {
                return Box::pin(crate::server::bots::gateway(host, method, request)).await;
            }
            return Box::pin(crate::server::plugins::gateway(host, method, request)).await;
        }
        if method == "command.read" && self.local && request.get("context").is_none() {
            ensure!(exact(params, &["commandId"]), "INVALID_PARAMS");
            if let Some(mut receipt) =
                workbench_route::backend_receipt(&self.host, &self.peer, text(params, "commandId")?)
                    .await?
            {
                receipt.as_object_mut().unwrap().remove("semanticDigest");
                return Ok(receipt);
            }
        }
        if method.starts_with("analytics.") && workbench_route::METHODS.contains(&method) {
            ensure!(self.local, "FORBIDDEN");
            ensure!(
                request.get("context").is_none() && request.get("commandId").is_none(),
                "INVALID_PARAMS"
            );
            let context = json!({"principal":self.peer,"connection":self.connection});
            return self
                .host
                .gateway
                .workbench
                .analytics_request(&self.host, method, params, &context)
                .await;
        }
        if shared_reads::METHODS.contains(&method) {
            ensure!(request.get("context").is_none(), "INVALID_PARAMS");
            return self.shell_request(method, params).await;
        }
        if method == "diagnostics.collect" {
            // 完整本机脱敏包严格限定 local && gui_write && manage，绝不对 Remote/Mobile、单项目、observe-only 或已撤权设备放行。
            ensure!(self.local && self.gui_write, "FORBIDDEN");
            self.authorize(None, "manage")?;
            ensure!(
                request.get("context").is_none()
                    && request.get("commandId").is_none()
                    && exact(params, &[]),
                "INVALID_PARAMS"
            );
            return Ok(self.host.diagnostics_collect().await);
        }
        if method == "diagnostics.healthSummary" {
            ensure!(
                request.get("context").is_none()
                    && request.get("commandId").is_none()
                    && exact(params, &[]),
                "INVALID_PARAMS"
            );
            let full_local = self.local
                && self
                    .browser_device
                    .as_deref()
                    .is_none_or(|d| self.host.loopback.browser_permits(d, "manage"));
            if full_local {
                return Ok(self.host.diagnostics_health_summary_local().await);
            }
            // Remote / Mobile 或仅 observe 的本机浏览器只可见自己授权范围内的项目降级信号，绝不泄漏宿主级或他项故障。
            let degraded_ids = self.host.degraded_project_ids();
            let authorized_degraded: Vec<String> = self
                .bindings()?
                .into_iter()
                .filter_map(|(id, alias)| {
                    if !degraded_ids.contains(&id) {
                        return None;
                    }
                    if self.local || gateway_owner::grant_allows_project(&self.grant, &alias) {
                        Some(alias)
                    } else {
                        None
                    }
                })
                .collect();
            return Ok(crate::diagnostics::health_summary_project_scoped(
                authorized_degraded,
            ));
        }
        if method == "host.describe" {
            ensure!(
                request.get("context").is_none() && exact(params, &[]),
                "INVALID_PARAMS"
            );
            return Ok(self.describe(false));
        }
        if matches!(method, "device.push.register" | "device.push.unregister")
            || (method == "command.read" && request.get("context").is_none())
        {
            ensure!(request.get("context").is_none(), "INVALID_PARAMS");
            return gateway_owner::push::device_command(&self.host, &self.peer, request);
        }
        if method == "project.list" {
            ensure!(
                exact(params, &["limit", "cursor"])
                    && request
                        .get("context")
                        .is_none_or(|c| exact(c, &["projectId"])),
                "INVALID_PARAMS"
            );
            let limit = params
                .get("limit")
                .map(|n| n.as_u64().context("INVALID_PARAMS"))
                .transpose()?
                .unwrap_or(30);
            ensure!((1..=100).contains(&limit), "INVALID_PARAMS");
            let offset = params
                .get("cursor")
                .map(|c| {
                    c.as_str()
                        .context("INVALID_PARAMS")?
                        .parse::<usize>()
                        .map_err(|_| fail("INVALID_PARAMS"))
                })
                .transpose()?
                .unwrap_or(0);
            let aliases = self
                .bindings()?
                .into_iter()
                .collect::<std::collections::BTreeMap<_, _>>();
            let projects: Vec<_> = self.host.slots.borrow().values().filter_map(|slot| {
                let alias = aliases.get(&slot.registration.project_id)?;
                (self.local || gateway_owner::grant_allows_project(&self.grant, alias)).then(|| json!({"projectId":alias,"name":slot.registration.workspace.file_name().unwrap_or_default().to_string_lossy(),"connectionState":if slot.state=="ready" {"online"} else {"offline"},"serviceGeneration":slot.service.as_ref().map(|s|s.identity.generation.clone())}))
            }).collect();
            ensure!(offset <= projects.len(), "INVALID_PARAMS");
            let end = projects.len().min(offset + limit as usize);
            return Ok(
                json!({"projects":projects[offset..end],"nextCursor":(end<projects.len()).then(||end.to_string())}),
            );
        }
        let native = self.gui_read
            && (params["view"] == "conversation"
                || (method == "session.history" && params.get("subscriptionId").is_some())
                || (method == "subscription.close" && self.conversation_active()));
        let supplied = request["context"]["projectId"].as_str();
        let cloud =
            supplied.filter(|id| crate::server::cloud_sessions::CloudSessions::is_virtual(id));
        let project = if let Some(id) = cloud {
            self.authorize(Some(id), "observe")?;
            ensure!(
                [
                    "project.activate",
                    "project.models",
                    "project.models.page",
                    "session.open",
                    "session.history",
                    "session.body",
                    "subscription.close",
                    "session.send",
                    "turn.stop",
                    "attachment.upload",
                    "attachment.read",
                    "artifact.read",
                    "attention.read",
                    "command.read",
                    "interaction.respond",
                ]
                .contains(&method),
                "FORBIDDEN"
            );
            if let Some(thread) = params["threadId"].as_str() {
                self.host
                    .gateway
                    .workbench
                    .cloud
                    .sessions
                    .bound_thread(&self.host, id, thread)?;
            }
            id.to_owned()
        } else if native {
            self.native_alias(text(&request["context"], "projectId")?)?
        } else if self.gui_write {
            // 共享清单给出 Host ID；旧远程调用仍可用别名，授权和 journal 统一回到来源别名。
            let supplied = text(&request["context"], "projectId")?;
            unique_project_alias(self.bindings()?, supplied)?
        } else {
            text(&request["context"], "projectId")?.to_owned()
        };
        self.authorize(Some(&project), "observe")?;
        if DEFERRED_METHODS.contains(&method) {
            return Box::pin(self.deferred_request(&project, request)).await;
        }
        if method == "project.activate" {
            return Box::pin(self.activate_project(&project, request)).await;
        }
        if method == "artifact.read" && native {
            let generation = text(&request["context"], "serviceGeneration")?;
            return self.conversation_media(&project, generation, params).await;
        }
        if method == "command.read" {
            return self.command_read(&project, params).await;
        }
        if uploads::METHODS.contains(&method) {
            if method == "attachment.read" {
                return Box::pin(self.read_attachment(&project, request)).await;
            }
            let generation = text(&request["context"], "serviceGeneration")?.to_owned();
            return Box::pin(self.upload_attachment(&project, &generation, request)).await;
        }
        if method == "project.models.page" {
            return self.catalog_page(&project, request).await;
        }
        if method == "project.models" {
            return Box::pin(NativeCoreAdapter::unpaged_models(self, &project, request)).await;
        }
        if matches!(
            method,
            "session.create"
                | "session.send"
                | "session.open"
                | "interaction.respond"
                | "turn.stop"
                | "subscription.close"
        ) {
            return Box::pin(self.adapter_request(&project, request)).await;
        }
        if method == "session.control" {
            let generation = text(&request["context"], "serviceGeneration")?;
            return self.control_session(&project, generation, request).await;
        }
        if matches!(method, "task.pause" | "task.question.reply") {
            let generation = text(&request["context"], "serviceGeneration")?;
            return self.task_command(&project, generation, request).await;
        }
        if method == "review.read" {
            return self.review(&project, request).await;
        }
        let (_, generation) = self.project(&project)?;
        match method {
            "work.list" | "attention.list" => {
                self.overview(&project, &generation, method, params).await
            }

            "session.history" => self.session_history(&project, &generation, params).await,
            "session.body" => self.session_body(&project, &generation, params).await,
            "task.read" | "task.question.read" => {
                self.task_read(
                    &project,
                    &generation,
                    params,
                    method == "task.question.read",
                )
                .await
            }
            "attention.read" => self.attention_read(&project, &generation, params).await,
            "artifact.read" => self.artifact(&project, &generation, params).await,
            _ => Err(fail("INVALID_PARAMS")),
        }
    }
    async fn attention_read(
        &mut self,
        project: &str,
        generation: &str,
        params: &Value,
    ) -> Result<Value> {
        ensure!(
            exact(params, &["threadId", "turnId", "interactionId", "cursor"]),
            "INVALID_PARAMS"
        );
        let claimed = params
            .get("cursor")
            .map(|token| self.decode_cursor_unverified(token))
            .transpose()?;
        let offset = claimed.as_ref().map(|(_, offset)| *offset).unwrap_or(0);
        let (item, body_version, total_bytes, chunk, end) = match NativeSession(self, None)
            .interaction_page(project, generation, params, offset, 16384)
            .await
        {
            Ok(page) => page,
            Err(error)
                if claimed.is_some()
                    && (error
                        .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                        .and_then(|failure| failure.0["code"].as_i64())
                        == Some(-32602)
                        || error.to_string() == "INVALID_PARAMS") =>
            {
                return Err(fail("TARGET_CHANGED"));
            }
            Err(error) => return Err(error),
        };
        let target = json!({"threadId":params["threadId"],"turnId":params["turnId"],"interactionId":params["interactionId"],"kind":item["kind"],"argumentsDigest":item["argumentsDigest"],"expiresAt":item["expiresAt"]});
        let scope = self.scope(project, generation, &target, &body_version);
        if let Some((claimed_scope, _)) = claimed {
            ensure!(claimed_scope == scope, "TARGET_CHANGED");
        }
        ensure!(offset < total_bytes || offset == 0, "INVALID_PARAMS");
        let complete = end == total_bytes;
        let next = if complete {
            None
        } else {
            Some(self.seal(scope.clone(), end)?)
        };
        let token = if complete {
            Some(self.seal(scope, total_bytes)?)
        } else {
            None
        };
        let mut result = json!({"projectId":project,"serviceGeneration":generation,"threadId":params["threadId"],"turnId":params["turnId"],"interactionId":params["interactionId"],"kind":if item["kind"]=="question" {"syncQuestion"} else {"approval"},"status":item["status"],"expiresAt":item["expiresAt"],"argumentsDigest":item["argumentsDigest"],"review":{"encoding":"json-utf8","offset":offset,"totalBytes":total_bytes,"chunk":chunk},"complete":complete,"nextCursor":next,"reviewToken":token});
        if complete
            && offset == 0
            && let Ok(Value::Object(review)) = serde_json::from_str::<Value>(&chunk)
        {
            let target_obj = result.as_object_mut().unwrap();
            for key in [
                "tool",
                "generation",
                "effectiveArguments",
                "effectivePermissions",
                "questions",
            ] {
                if let Some(value) = review.get(key) {
                    target_obj.insert(key.into(), value.clone());
                }
            }
        }
        Ok(result)
    }
    async fn command_record(&self, project: &str, command: &str) -> Result<Option<Value>> {
        let id = self.project_id(project)?;
        // 新工作台创建命令与原生受理日志分离；旧记录仍按原 scope 只读恢复。
        for scope in [self.creation_command_scope(&id), id] {
            let Some(snapshot) = self.host.journal.existing_snapshot(&scope).await? else {
                continue;
            };
            let mut entries = snapshot["outcomes"]
                .as_object()
                .context("RESOURCE_UNAVAILABLE")?
                .values()
                .chain(
                    snapshot["pending"]
                        .as_array()
                        .context("RESOURCE_UNAVAILABLE")?
                        .iter(),
                );
            if let Some(entry) = entries.find(|entry| {
                entry["remote"]["hostId"] == self.host_peer
                    && entry["remote"]["devicePeerId"] == self.peer
                    && entry["remote"]["projectId"] == project
                    && entry["remote"]["commandId"]
                        .as_str()
                        .is_some_and(|id| id.eq_ignore_ascii_case(command))
            }) {
                return Ok(Some(entry.clone()));
            }
        }
        Ok(None)
    }

    async fn resync_rejection(&self, request: &Value) -> Result<Value> {
        let composer = Composer::parse(request).context("INVALID_PARAMS")?;
        if !matches!(composer.absent(self).await, Ok(true)) {
            return Err(fail(UNKNOWN_SUBMISSION_CODE));
        }
        Ok(composer
            .rejected(json!({"code":"RESYNC_REQUIRED","message":"项目状态已变化，请刷新后重试"})))
    }

    fn command_ack(command: &str, status: &str) -> Value {
        json!({
            "commandId":command,
            "admissionState":status,
            "submissionUnknown":matches!(status, "unknown" | "notFound"),
        })
    }
    fn command_view(record: Option<&Value>, command: &str) -> Value {
        let Some(record) = record else {
            return Self::command_ack(command, "notFound");
        };
        let mut result = Self::command_ack(
            command,
            record["admissionState"].as_str().unwrap_or("unknown"),
        );
        result["method"] = record["remote"]["method"].clone();
        result["target"] = record["remote"]["target"].clone();
        result["operationId"] = record["operationId"].clone();
        if matches!(adapter::Binding::original(record), Ok(None)) {
            NativeCoreAdapter::project_receipt(record, &mut result);
        }
        for key in [
            "threadId",
            "turnId",
            "configRevision",
            "receipt",
            "browserResult",
        ] {
            if let Some(value) = record.get(key) {
                result[key] = value.clone();
            }
        }
        result
    }
    async fn command_read(&self, project: &str, params: &Value) -> Result<Value> {
        ensure!(exact(params, &["commandId"]), "INVALID_PARAMS");
        let command = text(params, "commandId")?;
        let id = uuid::Uuid::parse_str(command).map_err(|_| fail("INVALID_PARAMS"))?;
        if self.deferred_send
            && let Some(receipt) = Box::pin(self.read_deferred(project, id)).await?
        {
            return Ok(receipt);
        }
        let record = self.command_record(project, command).await?;
        self.authorize(
            Some(project),
            record
                .as_ref()
                .and_then(|r| r["remote"]["capability"].as_str())
                .unwrap_or("observe"),
        )?;
        if let Some(row) = record.as_ref().filter(|r| {
            r["remote"]["method"]
                .as_str()
                .is_some_and(|m| BROWSER_METHODS.contains(&m))
        }) {
            ensure!(
                self.host.browsers().client(&self.connection).is_some(),
                "FORBIDDEN"
            );
            self.authorize_browser_record(project, row)?;
            return Ok(Self::command_view(Some(row), command));
        }
        if record.is_none() {
            self.host.check_command_miss(&self.project_id(project)?)?;
        }
        let mut view = self
            .command_result(project, record.as_ref(), command)
            .await?;
        if self.capabilities_v1
            && let Some(row) = record.as_ref()
            && adapter::Binding::original(row)?.is_none()
            && matches!(
                row["remote"]["method"].as_str(),
                Some("session.create" | "session.send")
            )
        {
            view["sessionCapabilities"] =
                json!(self.effective(project, adapter::CORE, &NativeCoreAdapter)?);
        }
        Ok(view)
    }
    async fn command_result(
        &self,
        project: &str,
        record: Option<&Value>,
        command: &str,
    ) -> Result<Value> {
        let recovered;
        let record = if let Some(row) = record {
            if let Some(binding) = adapter::Binding::original(row)? {
                // 已结算的准入事实独立于适配器在线状态。查不到新证据时保留原未决行。
                let receipt = if row.get("admissionState").is_none()
                    && let Ok(adapter) = self.adapter(&binding.backend_id)
                {
                    adapter
                        .reconcile(self, project, Some(&binding), row)
                        .await
                        .unwrap_or(adapter::Receipt::Bound(None))
                } else {
                    adapter::Receipt::Bound(None)
                };
                self.authorize(Some(project), text(&row["remote"], "capability")?)?;
                return self.bound_result(project, row, receipt).await;
            }
            let receipt = NativeCoreAdapter
                .reconcile(self, project, None, row)
                .await?;
            let adapter::Receipt::Native(row) = receipt else {
                return Err(fail("INVALID_RESPONSE"));
            };
            if row["remote"]["method"] == "session.create" {
                self.host.gateway.resolve_pending_creation_from_record(
                    &self.host_peer,
                    &self.peer,
                    project,
                    command,
                    &row,
                );
            }
            recovered = row;
            Some(&recovered)
        } else {
            None
        };
        let mut result = Self::command_view(record, command);
        if record.is_some_and(|record| {
            matches!(
                record["remote"]["method"].as_str(),
                Some("session.send" | "turn.stop")
            ) && record.get("admissionState").is_none()
                && gateway_owner::push::awaiting(&self.host, record)
        }) {
            result["admissionState"] = json!("pending");
        }
        if let Some(record) = record {
            if record["remote"]["method"] == "interaction.respond" {
                let target = &record["remote"]["target"];
                let observed = match self.project(project) {
                    Ok((id, generation)) => {
                        let scope = self
                            .host
                            .schedules
                            .connections
                            .shared_identity(&self.host, &id)
                            .ok();
                        let observed = NativeSession(self, None)
                            .interaction_page(project, &generation, target, 0, 0)
                            .await
                            .map(|(item, _, _, _, _)| item);
                        if let Some(scope) = scope {
                            ensure!(
                                self.project(project).ok() == Some((id.clone(), generation))
                                    && self
                                        .host
                                        .schedules
                                        .connections
                                        .shared_identity(&self.host, &id)
                                        .ok()
                                        == Some(scope),
                                "RESYNC_REQUIRED"
                            );
                        }
                        match observed {
                            Ok(item) => Some(item),
                            Err(error) if error.to_string() == "RESYNC_REQUIRED" => {
                                return Err(error);
                            }
                            Err(_) => None,
                        }
                    }
                    Err(_) => None,
                };
                result["observedState"] = match observed {
                    Some(item) => {
                        json!({"source":"interaction.read","status":item["status"],"expiresAt":item["expiresAt"],"threadId":target["threadId"],"turnId":target["turnId"],"interactionId":target["interactionId"],"provesCommandAdmission":false})
                    }
                    None => {
                        json!({"source":"interaction.read","status":"unavailable","provesCommandAdmission":false})
                    }
                };
            }
            if matches!(
                record["remote"]["method"].as_str(),
                Some("task.pause" | "task.question.reply")
            ) {
                result["observedState"] = self.task_observation(project, record).await;
            }
            self.authorize(
                Some(project),
                record["remote"]["capability"].as_str().unwrap_or("observe"),
            )?;
        }
        Ok(result)
    }

    fn map_domain_auth_error(err: &anyhow::Error) -> (&str, &str, Option<String>) {
        if let Some(w) = err.downcast_ref::<crate::wire::Error>() {
            return (w.code, &w.message, w.detail.clone());
        }
        let message = err.to_string();
        let (code, msg) = match error_code(&message) {
            "FORBIDDEN" => ("FORBIDDEN", "forbidden"),
            "GRANT_CHANGED" => ("GRANT_CHANGED", "grant changed"),
            "RESYNC_REQUIRED" => ("RESYNC_REQUIRED", "stale generation"),
            "INVALID_PARAMS" => ("INVALID_PARAMS", "invalid parameters"),
            "LIMIT_EXCEEDED" => ("LIMIT_EXCEEDED", "limit exceeded"),
            "CAPACITY_EXCEEDED" => ("CAPACITY_EXCEEDED", "capacity exceeded"),
            _ => ("CORE_UNAVAILABLE", "Host domain request failed"),
        };
        (code, msg, None)
    }

    fn live_project_service_generation(
        &self,
        canonical_project_id: &str,
    ) -> Result<Option<String>> {
        if crate::server::cloud_sessions::CloudSessions::is_virtual(canonical_project_id) {
            let scope = self
                .host
                .gateway
                .workbench
                .cloud
                .sessions
                .scope(&self.host, canonical_project_id)?;
            return Ok(Some(scope.identity.1));
        }
        let slots = self.host.slots.borrow();
        let slot = slots.get(canonical_project_id).context("FORBIDDEN")?;
        Ok(slot
            .service
            .as_ref()
            .filter(|_| slot.state == "ready")
            .map(|s| s.identity.generation.clone()))
    }

    fn authorize_domain_grant(
        &self,
        surface: crate::domains::schema::DomainSurface,
        native_owner_live: bool,
        project_for_auth: Option<&str>,
        required_grant: crate::domains::schema::DomainGrant,
    ) -> Result<()> {
        use crate::domains::schema::{DomainGrant, DomainSurface};
        if surface == DomainSurface::NativeDesktopLoopback && !native_owner_live {
            return Err(crate::wire::staged_error(
                "FORBIDDEN",
                "nativeTicketRevoked",
                "forbidden",
                Some("nativeTicketRevoked".into()),
                false,
            ));
        }
        match required_grant {
            DomainGrant::NativeOwnerOnly => {
                if surface != DomainSurface::NativeDesktopLoopback
                    || !self.local
                    || self.browser_device.is_some()
                    || !native_owner_live
                {
                    return Err(crate::wire::staged_error(
                        "FORBIDDEN",
                        "nativeOwnerOnly",
                        "forbidden",
                        Some("nativeOwnerOnly".into()),
                        false,
                    ));
                }
                self.authorize(project_for_auth, "observe")?;
                Ok(())
            }
            other => {
                self.authorize(project_for_auth, "observe")?;
                if other != DomainGrant::Observe {
                    self.authorize(project_for_auth, other.as_str())?;
                }
                Ok(())
            }
        }
    }

    pub(crate) fn authorize_domain_scope(
        &self,
        surface: crate::domains::schema::DomainSurface,
        native_owner_live: bool,
        target_scope: crate::domains::schema::DomainTargetScope,
        wire_ctx: Option<&crate::domains::DomainWireContext>,
        required_grant: crate::domains::schema::DomainGrant,
        allowed_surfaces: &[crate::domains::schema::DomainSurface],
    ) -> Result<crate::domains::DomainAuthFence> {
        if !allowed_surfaces.contains(&surface) {
            return Err(crate::wire::staged_error(
                "FORBIDDEN",
                "surfaceForbidden",
                "forbidden",
                Some("surfaceForbidden".into()),
                false,
            ));
        }
        if let Some(ctx) = wire_ctx {
            if let Some(gw_gen) = &ctx.gateway_generation {
                let expected_gw = if self.local {
                    &self.host.identity.generation
                } else {
                    &self.generation
                };
                ensure!(gw_gen == expected_gw, "RESYNC_REQUIRED");
            }
            if let Some(rev) = ctx.grant_revision
                && !self.local
            {
                ensure!(
                    self.grant["revision"].as_u64() == Some(rev),
                    "GRANT_CHANGED"
                );
            }
        }
        match target_scope {
            crate::domains::schema::DomainTargetScope::HostScope => {
                ensure!(wire_ctx.is_none(), "INVALID_PARAMS");
                self.authorize_domain_grant(surface, native_owner_live, None, required_grant)?;
                Ok(crate::domains::DomainAuthFence::Host {
                    host_generation: self.host.identity.generation.clone(),
                })
            }
            crate::domains::schema::DomainTargetScope::ProjectScope {
                require_live_service,
            } => {
                let ctx = wire_ctx.context("INVALID_PARAMS")?;
                let (canonical_project_id, caller_project_id) = if self.local {
                    ensure!(
                        self.host.slots.borrow().contains_key(&ctx.project_id)
                            || crate::server::cloud_sessions::CloudSessions::is_virtual(
                                &ctx.project_id
                            ),
                        "FORBIDDEN"
                    );
                    self.authorize_domain_grant(
                        surface,
                        native_owner_live,
                        Some(&ctx.project_id),
                        required_grant,
                    )?;
                    (ctx.project_id.clone(), ctx.project_id.clone())
                } else if crate::server::cloud_sessions::CloudSessions::is_virtual(&ctx.project_id)
                {
                    self.authorize_domain_grant(
                        surface,
                        native_owner_live,
                        Some(&ctx.project_id),
                        required_grant,
                    )?;
                    (ctx.project_id.clone(), ctx.project_id.clone())
                } else {
                    let alias = unique_project_alias(self.bindings()?, &ctx.project_id)?;
                    self.authorize_domain_grant(
                        surface,
                        native_owner_live,
                        Some(&alias),
                        required_grant,
                    )?;
                    let canonical = self.project_id(&alias)?;
                    (canonical, alias)
                };
                let observed_service_generation =
                    self.live_project_service_generation(&canonical_project_id)?;
                if require_live_service {
                    let expected = ctx
                        .service_generation
                        .as_deref()
                        .context("INVALID_PARAMS")?;
                    let live = observed_service_generation
                        .as_deref()
                        .context("CORE_UNAVAILABLE")?;
                    ensure!(live == expected, "RESYNC_REQUIRED");
                } else if let Some(expected) = ctx.service_generation.as_deref() {
                    ensure!(
                        observed_service_generation.as_deref() == Some(expected),
                        "RESYNC_REQUIRED"
                    );
                }
                Ok(crate::domains::DomainAuthFence::Project {
                    canonical_project_id,
                    caller_project_id,
                    host_generation: self.host.identity.generation.clone(),
                    observed_service_generation,
                    explicit_service_generation: ctx.service_generation.clone(),
                    require_live_service,
                })
            }
        }
    }

    pub(crate) fn recheck_domain_fence(
        &self,
        fence: &crate::domains::DomainAuthFence,
        surface: crate::domains::schema::DomainSurface,
        native_owner_live: bool,
        allowed_surfaces: &[crate::domains::schema::DomainSurface],
        required_grant: crate::domains::schema::DomainGrant,
    ) -> Result<()> {
        if !allowed_surfaces.contains(&surface) {
            return Err(crate::wire::staged_error(
                "FORBIDDEN",
                "surfaceForbidden",
                "forbidden",
                Some("surfaceForbidden".into()),
                false,
            ));
        }
        match fence {
            crate::domains::DomainAuthFence::Host { host_generation } => {
                ensure!(
                    &self.host.identity.generation == host_generation,
                    "RESYNC_REQUIRED"
                );
                self.authorize_domain_grant(surface, native_owner_live, None, required_grant)
            }
            crate::domains::DomainAuthFence::Project {
                canonical_project_id,
                caller_project_id,
                host_generation,
                observed_service_generation,
                explicit_service_generation,
                require_live_service,
            } => {
                ensure!(
                    &self.host.identity.generation == host_generation,
                    "RESYNC_REQUIRED"
                );
                self.authorize_domain_grant(
                    surface,
                    native_owner_live,
                    Some(caller_project_id),
                    required_grant,
                )?;
                if !self.local
                    && !crate::server::cloud_sessions::CloudSessions::is_virtual(caller_project_id)
                {
                    let current_id = self.project_id(caller_project_id)?;
                    ensure!(&current_id == canonical_project_id, "RESYNC_REQUIRED");
                }
                let current_service_gen =
                    self.live_project_service_generation(canonical_project_id)?;
                if *require_live_service {
                    ensure!(
                        current_service_gen.is_some()
                            && &current_service_gen == explicit_service_generation,
                        "RESYNC_REQUIRED"
                    );
                } else {
                    ensure!(
                        &current_service_gen == observed_service_generation,
                        "RESYNC_REQUIRED"
                    );
                }
                Ok(())
            }
        }
    }

    pub(crate) fn recheck_domain_watch_binding(
        &self,
        surface: crate::domains::schema::DomainSurface,
        native_owner_live: bool,
        scope: &crate::domains::watch::WatchScopeBinding,
        required_grant: crate::domains::schema::DomainGrant,
    ) -> Option<&'static str> {
        match scope {
            crate::domains::watch::WatchScopeBinding::Host { host_generation } => {
                if &self.host.identity.generation != host_generation {
                    return Some("STALE_GENERATION");
                }
                if self
                    .authorize_domain_grant(surface, native_owner_live, None, required_grant)
                    .is_err()
                {
                    return Some("GRANT_CHANGED");
                }
                None
            }
            crate::domains::watch::WatchScopeBinding::Project {
                canonical_project_id,
                caller_project_id,
                host_generation,
                observed_service_generation,
                explicit_service_generation,
            } => {
                if &self.host.identity.generation != host_generation {
                    return Some("STALE_GENERATION");
                }
                if self
                    .authorize_domain_grant(
                        surface,
                        native_owner_live,
                        Some(caller_project_id),
                        required_grant,
                    )
                    .is_err()
                {
                    return Some("GRANT_CHANGED");
                }
                if !self.local
                    && !crate::server::cloud_sessions::CloudSessions::is_virtual(caller_project_id)
                    && self.project_id(caller_project_id).ok().as_deref()
                        != Some(canonical_project_id.as_str())
                {
                    return Some("STALE_GENERATION");
                }
                let Ok(current_gen) = self.live_project_service_generation(canonical_project_id)
                else {
                    return Some("GRANT_CHANGED");
                };
                if explicit_service_generation.is_some()
                    && &current_gen != explicit_service_generation
                {
                    return Some("STALE_GENERATION");
                }
                if &current_gen != observed_service_generation {
                    return Some("STALE_GENERATION");
                }
                None
            }
        }
    }

    pub(crate) async fn execute_domain_envelope(
        &self,
        resolved: crate::domains::ResolvedDomainEnvelope,
        surface: crate::domains::schema::DomainSurface,
        read_only: bool,
        native_owner_live: bool,
        feed: &crate::domains::watch::DomainWatchFeed,
    ) -> crate::domains::ExecutedDomainReply {
        use crate::domains::{
            DomainCallTarget, DomainExecutionContext, DomainHandlerError, ExecutedDomainReply,
            dispatch_mutation, dispatch_prepare_mutation, dispatch_query, dispatch_watch_baseline,
            format_domain_error, lookup_method_spec,
            schema::{DomainGrant, DomainMethodKind, DomainSurface, DomainTargetScope},
        };
        use crate::server::workbench_submissions::domain_journal::{
            DomainAdmissionOutcome, DomainReceiptLookup, DomainSettlement, DomainSubmissionBinding,
            DomainSubmissionKey, admit_domain_mutation, canonical_payload_sha256,
            format_receipt_view, lookup_domain_receipt, settle_domain_mutation,
        };

        let id = resolved.id.clone();
        let err_reply = |code: &str,
                         msg: &str,
                         reason: Option<&str>,
                         cmd_id: Option<&str>,
                         unknown: Option<bool>| ExecutedDomainReply {
            id: id.clone(),
            payload: Err(format_domain_error(code, msg, reason, cmd_id, unknown)),
            activate_watch_after_send: None,
        };

        match resolved.target {
            DomainCallTarget::Unsubscribe { subscription_id } => {
                if let Err(err) = self.authorize_domain_grant(
                    surface,
                    native_owner_live,
                    None,
                    DomainGrant::Observe,
                ) {
                    let _ = self
                        .host
                        .gateway
                        .domains
                        .watches
                        .unsubscribe(feed, &subscription_id);
                    let (code, msg, reason) = Self::map_domain_auth_error(&err);
                    return err_reply(code, msg, reason.as_deref(), None, Some(false));
                }
                let closed = self
                    .host
                    .gateway
                    .domains
                    .watches
                    .unsubscribe(feed, &subscription_id);
                ExecutedDomainReply {
                    id,
                    payload: Ok(json!({ "closed": closed })),
                    activate_watch_after_send: None,
                }
            }
            DomainCallTarget::Receipt { command_id } => {
                let scope = if resolved.context.is_some() {
                    DomainTargetScope::ProjectScope {
                        require_live_service: false,
                    }
                } else {
                    DomainTargetScope::HostScope
                };
                let fence = match self.authorize_domain_scope(
                    surface,
                    native_owner_live,
                    scope,
                    resolved.context.as_ref(),
                    DomainGrant::Observe,
                    DomainSurface::ALL,
                ) {
                    Ok(fence) => fence,
                    Err(err) => {
                        let (code, msg, reason) = Self::map_domain_auth_error(&err);
                        return err_reply(code, msg, reason.as_deref(), Some(&command_id), None);
                    }
                };
                let key = match DomainSubmissionKey::new(
                    &self.peer,
                    fence.canonical_scope_key(),
                    &command_id,
                ) {
                    Ok(k) => k,
                    Err(err) => {
                        let (code, msg, reason) = Self::map_domain_auth_error(&err);
                        return err_reply(
                            code,
                            msg,
                            reason.as_deref(),
                            Some(&command_id),
                            Some(false),
                        );
                    }
                };
                let lookup = match lookup_domain_receipt(&self.host, &key).await {
                    Ok(res) => res,
                    Err(_) => DomainReceiptLookup::UnknownIncomplete,
                };
                self.host.gateway.domains.yield_point().await;
                if let Err(err) = self.recheck_domain_fence(
                    &fence,
                    surface,
                    native_owner_live,
                    DomainSurface::ALL,
                    DomainGrant::Observe,
                ) {
                    let (code, msg, reason) = Self::map_domain_auth_error(&err);
                    return err_reply(code, msg, reason.as_deref(), Some(&command_id), None);
                }
                if let DomainReceiptLookup::Record {
                    ref method,
                    required_grant,
                    ..
                } = lookup
                {
                    let Some(spec) = lookup_method_spec(method) else {
                        return err_reply(
                            "METHOD_NOT_FOUND",
                            "unknown domain method",
                            Some("methodNotFound"),
                            Some(&command_id),
                            Some(false),
                        );
                    };
                    let allowed_surfaces = spec.surfaces;
                    if let Err(err) = self.recheck_domain_fence(
                        &fence,
                        surface,
                        native_owner_live,
                        allowed_surfaces,
                        required_grant,
                    ) {
                        let (code, msg, reason) = Self::map_domain_auth_error(&err);
                        return err_reply(code, msg, reason.as_deref(), Some(&command_id), None);
                    }
                    if spec.required_grant != required_grant
                        && let Err(err) = self.recheck_domain_fence(
                            &fence,
                            surface,
                            native_owner_live,
                            allowed_surfaces,
                            spec.required_grant,
                        )
                    {
                        let (code, msg, reason) = Self::map_domain_auth_error(&err);
                        return err_reply(code, msg, reason.as_deref(), Some(&command_id), None);
                    }
                }
                let mut view = format_receipt_view(&command_id, &lookup);
                if let Some(caller_proj) = fence.caller_project_id() {
                    view["scope"] = json!({ "kind": "project", "projectId": caller_proj });
                } else {
                    view["scope"] = json!({ "kind": "host" });
                }
                ExecutedDomainReply {
                    id,
                    payload: Ok(view),
                    activate_watch_after_send: None,
                }
            }
            DomainCallTarget::Method(spec) => {
                let cmd_id = resolved.command_id.as_deref();
                let fence = match self.authorize_domain_scope(
                    surface,
                    native_owner_live,
                    spec.target_scope,
                    resolved.context.as_ref(),
                    spec.required_grant,
                    spec.surfaces,
                ) {
                    Ok(f) => f,
                    Err(err) => {
                        let (code, msg, reason) = Self::map_domain_auth_error(&err);
                        return err_reply(code, msg, reason.as_deref(), cmd_id, Some(false));
                    }
                };

                match spec.kind {
                    DomainMethodKind::Query => {
                        self.host.gateway.domains.yield_point().await;
                        if let Err(err) = self.recheck_domain_fence(
                            &fence,
                            surface,
                            native_owner_live,
                            spec.surfaces,
                            spec.required_grant,
                        ) {
                            let (code, msg, reason) = Self::map_domain_auth_error(&err);
                            return err_reply(code, msg, reason.as_deref(), None, Some(false));
                        }
                        let store = match self.host.gateway.domains.store(&self.host.home) {
                            Ok(s) => s,
                            Err(_) => {
                                return err_reply(
                                    "RESOURCE_UNAVAILABLE",
                                    "Host domain store unavailable",
                                    None,
                                    None,
                                    Some(false),
                                );
                            }
                        };
                        let ctx = DomainExecutionContext {
                            schedules: self.host.as_ref(),
                            command_id: resolved.command_id.as_deref(),
                            canonical_scope: &fence.canonical_scope_key(),
                            host: &self.host,
                            mutation: None,
                            store,
                            watches: &self.host.gateway.domains.watches,
                            host_id: &self.host.identity.host_id,
                            host_generation: &self.host.identity.generation,
                            principal_id: &self.peer,
                            surface,
                            canonical_project_id: fence.canonical_project_id(),
                            caller_project_id: fence.caller_project_id(),
                            service_generation: fence.service_generation(),
                        };
                        let query_res = dispatch_query(spec, &ctx, &resolved.params).await;
                        if let Err(err) = self.recheck_domain_fence(
                            &fence,
                            surface,
                            native_owner_live,
                            spec.surfaces,
                            spec.required_grant,
                        ) {
                            let (code, msg, reason) = Self::map_domain_auth_error(&err);
                            return err_reply(code, msg, reason.as_deref(), None, Some(false));
                        }
                        match query_res {
                            Ok(val) => ExecutedDomainReply {
                                id,
                                payload: Ok(val),
                                activate_watch_after_send: None,
                            },
                            Err(DomainHandlerError::Rejected { code, message }) => {
                                err_reply(code, &message, None, None, Some(false))
                            }
                            Err(DomainHandlerError::Indeterminate(_)) => err_reply(
                                "RESOURCE_UNAVAILABLE",
                                "Host domain query unavailable",
                                None,
                                None,
                                Some(false),
                            ),
                        }
                    }
                    DomainMethodKind::Watch => {
                        let (topic, watch) = match crate::domains::prepare_watch(
                            spec,
                            fence.canonical_project_id(),
                            &resolved.params,
                        ) {
                            Ok(prepared) => prepared,
                            Err(DomainHandlerError::Rejected { code, message }) => {
                                return err_reply(code, &message, None, None, Some(false));
                            }
                            Err(DomainHandlerError::Indeterminate(_)) => {
                                return err_reply(
                                    "RESOURCE_UNAVAILABLE",
                                    "Host domain watch unavailable",
                                    None,
                                    None,
                                    Some(false),
                                );
                            }
                        };
                        let mut pending = match self.host.gateway.domains.watches.reserve(
                            feed,
                            spec,
                            topic,
                            fence.to_watch_scope(),
                        ) {
                            Ok(p) => p,
                            Err(err) => {
                                let (code, msg, reason) = Self::map_domain_auth_error(&err);
                                return err_reply(
                                    code,
                                    msg,
                                    reason.as_deref().or(Some("domainWatchLimitExceeded")),
                                    None,
                                    Some(false),
                                );
                            }
                        };
                        self.host.gateway.domains.yield_point().await;
                        if let Err(err) = self.recheck_domain_fence(
                            &fence,
                            surface,
                            native_owner_live,
                            spec.surfaces,
                            spec.required_grant,
                        ) {
                            let (code, msg, reason) = Self::map_domain_auth_error(&err);
                            return err_reply(code, msg, reason.as_deref(), None, Some(false));
                        }
                        let store = match self.host.gateway.domains.store(&self.host.home) {
                            Ok(s) => s,
                            Err(_) => {
                                return err_reply(
                                    "RESOURCE_UNAVAILABLE",
                                    "Host domain store unavailable",
                                    None,
                                    None,
                                    Some(false),
                                );
                            }
                        };
                        let ctx = DomainExecutionContext {
                            schedules: self.host.as_ref(),
                            command_id: resolved.command_id.as_deref(),
                            canonical_scope: &fence.canonical_scope_key(),
                            host: &self.host,
                            mutation: None,
                            store,
                            watches: &self.host.gateway.domains.watches,
                            host_id: &self.host.identity.host_id,
                            host_generation: &self.host.identity.generation,
                            principal_id: &self.peer,
                            surface,
                            canonical_project_id: fence.canonical_project_id(),
                            caller_project_id: fence.caller_project_id(),
                            service_generation: fence.service_generation(),
                        };
                        let baseline = dispatch_watch_baseline(watch, &ctx).await;
                        if let Err(err) = self.recheck_domain_fence(
                            &fence,
                            surface,
                            native_owner_live,
                            spec.surfaces,
                            spec.required_grant,
                        ) {
                            let (code, msg, reason) = Self::map_domain_auth_error(&err);
                            return err_reply(code, msg, reason.as_deref(), None, Some(false));
                        }
                        let (baseline_seq, snapshot) = match baseline {
                            Ok(snapshot) => snapshot,
                            Err(DomainHandlerError::Rejected { code, message }) => {
                                return err_reply(code, &message, None, None, Some(false));
                            }
                            Err(DomainHandlerError::Indeterminate(_)) => {
                                return err_reply(
                                    "RESOURCE_UNAVAILABLE",
                                    "Host domain watch unavailable",
                                    None,
                                    None,
                                    Some(false),
                                );
                            }
                        };
                        if pending.bind_baseline_seq(baseline_seq).is_err() {
                            return err_reply(
                                "RESYNC_REQUIRED",
                                "stale generation",
                                None,
                                None,
                                Some(false),
                            );
                        }
                        let sub_id = pending.subscription_id().to_owned();
                        let mut result = json!({
                            "subscriptionId": sub_id,
                            "domain": spec.domain,
                            "method": spec.wire_method,
                            "hostGeneration": self.host.identity.generation,
                            "baselineSeq": baseline_seq,
                            "snapshot": snapshot,
                        });
                        if let Some(sgen) = fence.service_generation() {
                            result["serviceGeneration"] = json!(sgen);
                        }
                        ExecutedDomainReply {
                            id,
                            payload: Ok(result),
                            activate_watch_after_send: Some(sub_id),
                        }
                    }
                    DomainMethodKind::Mutation => {
                        let command_id =
                            cmd_id.expect("validated commandId for Mutation").to_owned();
                        let mut effective_read_only = read_only;
                        if !effective_read_only
                            && let (Some(proj), Some(thread_id)) = (
                                fence.canonical_project_id(),
                                resolved.params.get("threadId").and_then(Value::as_str),
                            )
                            && self
                                .host
                                .swarm_guard(proj, thread_id, Some(&json!({"readOnly": false})))
                                .is_err()
                        {
                            effective_read_only = true;
                        }
                        if effective_read_only {
                            return err_reply(
                                "FORBIDDEN",
                                "forbidden",
                                Some("readOnly"),
                                Some(&command_id),
                                Some(false),
                            );
                        }
                        let (canonical_params, safe_target) =
                            match dispatch_prepare_mutation(spec, &resolved.params) {
                                Ok(pair) => pair,
                                Err(DomainHandlerError::Rejected { code, message }) => {
                                    return err_reply(
                                        code,
                                        &message,
                                        None,
                                        Some(&command_id),
                                        Some(false),
                                    );
                                }
                                Err(DomainHandlerError::Indeterminate(_)) => {
                                    return err_reply(
                                        "INVALID_PARAMS",
                                        "invalid parameters",
                                        None,
                                        Some(&command_id),
                                        Some(false),
                                    );
                                }
                            };
                        let Ok(payload_sha) = canonical_payload_sha256(&canonical_params) else {
                            return err_reply(
                                "INVALID_PARAMS",
                                "invalid parameters",
                                None,
                                Some(&command_id),
                                Some(false),
                            );
                        };
                        let Ok(key) = DomainSubmissionKey::new(
                            &self.peer,
                            fence.canonical_scope_key(),
                            &command_id,
                        ) else {
                            return err_reply(
                                "INVALID_PARAMS",
                                "invalid request",
                                None,
                                Some(&command_id),
                                Some(false),
                            );
                        };
                        let mut exec_id = json!({
                            "hostId": self.host.identity.host_id,
                            "hostGeneration": self.host.identity.generation,
                            "surface": surface.as_str(),
                        });
                        if let Some(proj) = fence.canonical_project_id() {
                            exec_id["projectId"] = json!(proj);
                        }
                        if let Some(sgen) = fence.service_generation() {
                            exec_id["serviceGeneration"] = json!(sgen);
                        }
                        let binding = DomainSubmissionBinding {
                            domain: spec.domain.to_owned(),
                            method: spec.wire_method.to_owned(),
                            target: safe_target,
                            canonical_payload_sha256: payload_sha,
                            required_grant: spec.required_grant,
                            execution_identity: exec_id,
                        };
                        let admission =
                            admit_domain_mutation(&self.host, effective_read_only, &key, &binding)
                                .await;
                        // A duplicate or conflict reveals prior journal activity just like a receipt.
                        // Newly admitted requests also need a durable rejection if authority changed.
                        if !matches!(admission, Ok(DomainAdmissionOutcome::Admitted))
                            && let Err(err) = self.recheck_domain_fence(
                                &fence,
                                surface,
                                native_owner_live,
                                spec.surfaces,
                                spec.required_grant,
                            )
                        {
                            let (code, msg, reason) = Self::map_domain_auth_error(&err);
                            return err_reply(code, msg, reason.as_deref(), cmd_id, Some(true));
                        }
                        match admission {
                            Ok(DomainAdmissionOutcome::Conflict) => {
                                return err_reply(
                                    "CONFLICT",
                                    "conflicting request",
                                    Some("payloadConflict"),
                                    Some(&command_id),
                                    Some(false),
                                );
                            }
                            Ok(DomainAdmissionOutcome::RejectKnown { settled }) => {
                                let code = if settled {
                                    "CONFLICT"
                                } else {
                                    "SUBMISSION_PENDING"
                                };
                                return err_reply(
                                    code,
                                    "conflicting request",
                                    Some("rejectKnown"),
                                    Some(&command_id),
                                    Some(true),
                                );
                            }
                            Ok(DomainAdmissionOutcome::Admitted) => {}
                            Err(err) => {
                                let (code, msg, reason) = Self::map_domain_auth_error(&err);
                                let unknown = !gateway_owner::settled_failure(code);
                                return err_reply(
                                    code,
                                    msg,
                                    reason.as_deref(),
                                    Some(&command_id),
                                    Some(unknown),
                                );
                            }
                        }

                        // Post-await recheck after journal write and BEFORE executing domain side effects (`B1`).
                        self.host.gateway.domains.yield_point().await;
                        if let Err(err) = self.recheck_domain_fence(
                            &fence,
                            surface,
                            native_owner_live,
                            spec.surfaces,
                            spec.required_grant,
                        ) {
                            let (code, msg, reason) = Self::map_domain_auth_error(&err);
                            let _ = settle_domain_mutation(
                                &self.host,
                                &key,
                                &binding,
                                DomainSettlement::Rejected {
                                    code: code.to_owned(),
                                    message: msg.to_owned(),
                                    no_mutation: true,
                                },
                            )
                            .await;
                            return err_reply(
                                code,
                                msg,
                                reason.as_deref(),
                                Some(&command_id),
                                Some(false),
                            );
                        }

                        let store = match self.host.gateway.domains.store(&self.host.home) {
                            Ok(s) => s,
                            Err(_) => {
                                let _ = settle_domain_mutation(
                                    &self.host,
                                    &key,
                                    &binding,
                                    DomainSettlement::Rejected {
                                        code: "RESOURCE_UNAVAILABLE".to_owned(),
                                        message: "Host domain store unavailable".to_owned(),
                                        no_mutation: true,
                                    },
                                )
                                .await;
                                return err_reply(
                                    "RESOURCE_UNAVAILABLE",
                                    "Host domain store unavailable",
                                    None,
                                    Some(&command_id),
                                    Some(false),
                                );
                            }
                        };
                        let check_owner = || {
                            let live = crate::server::loopback::MUTATION_OWNER
                                .try_with(|ticket| {
                                    ticket.as_ref().is_some_and(|t| {
                                        t.local_desktop(&self.host)
                                            && t.bound(&self.host, &self.connection)
                                    })
                                })
                                .unwrap_or(false);
                            self.recheck_domain_fence(
                                &fence,
                                surface,
                                live,
                                spec.surfaces,
                                spec.required_grant,
                            )
                        };
                        let ctx = DomainExecutionContext {
                            schedules: self.host.as_ref(),
                            command_id: Some(&command_id),
                            canonical_scope: &fence.canonical_scope_key(),
                            host: &self.host,
                            mutation: Some((&command_id, &check_owner)),
                            store,
                            watches: &self.host.gateway.domains.watches,
                            host_id: &self.host.identity.host_id,
                            host_generation: &self.host.identity.generation,
                            principal_id: &self.peer,
                            surface,
                            canonical_project_id: fence.canonical_project_id(),
                            caller_project_id: fence.caller_project_id(),
                            service_generation: fence.service_generation(),
                        };
                        match dispatch_mutation(spec, &ctx, &canonical_params).await {
                            Ok(result) => {
                                if settle_domain_mutation(
                                    &self.host,
                                    &key,
                                    &binding,
                                    DomainSettlement::Accepted {
                                        result: result.clone(),
                                    },
                                )
                                .await
                                .is_err()
                                {
                                    return err_reply(
                                        "SUBMISSION_UNKNOWN",
                                        "Host domain settlement unconfirmed",
                                        None,
                                        Some(&command_id),
                                        Some(true),
                                    );
                                }
                                // Post-await live recheck prior to emitting mutation response (`B1`).
                                if let Err(err) = self.recheck_domain_fence(
                                    &fence,
                                    surface,
                                    native_owner_live,
                                    spec.surfaces,
                                    spec.required_grant,
                                ) {
                                    let (code, msg, reason) = Self::map_domain_auth_error(&err);
                                    return err_reply(
                                        code,
                                        msg,
                                        reason.as_deref(),
                                        Some(&command_id),
                                        Some(true),
                                    );
                                }
                                ExecutedDomainReply {
                                    id,
                                    payload: Ok(result),
                                    activate_watch_after_send: None,
                                }
                            }
                            Err(DomainHandlerError::Rejected { code, message }) => {
                                let settled = settle_domain_mutation(
                                    &self.host,
                                    &key,
                                    &binding,
                                    DomainSettlement::Rejected {
                                        code: code.to_owned(),
                                        message: message.clone(),
                                        no_mutation: true,
                                    },
                                )
                                .await
                                .is_ok();
                                if let Err(err) = self.recheck_domain_fence(
                                    &fence,
                                    surface,
                                    native_owner_live,
                                    spec.surfaces,
                                    spec.required_grant,
                                ) {
                                    let (code, msg, reason) = Self::map_domain_auth_error(&err);
                                    return err_reply(
                                        code,
                                        msg,
                                        reason.as_deref(),
                                        cmd_id,
                                        Some(!settled),
                                    );
                                }
                                err_reply(code, &message, None, Some(&command_id), Some(!settled))
                            }
                            Err(DomainHandlerError::Indeterminate(_)) => err_reply(
                                "SUBMISSION_UNKNOWN",
                                "Host domain mutation outcome unknown",
                                None,
                                Some(&command_id),
                                Some(true),
                            ),
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod request_budget_tests {
    use super::*;

    #[test]
    fn diagnostics_capture_each_rejection_once_and_filter_methods() {
        let start = Instant::now();
        let mut budget = RequestBudget::new(start);
        for _ in 0..10 {
            budget.check(Some("session.create"), start).unwrap();
        }
        let error = budget.check(Some("session.create"), start).unwrap_err();
        let diagnostic = budget
            .rejection_diagnostic(
                &error,
                Some("session.create"),
                start,
                gateway_owner::TransportKind::Relay,
                "connection",
                "generation",
            )
            .unwrap();
        assert_eq!(
            diagnostic,
            json!({"event":"gateway.budget_exceeded","reason":"writes","elapsed_ms":0,"reads":11,"write_tokens":0.0,"method":"session.create","transport":"relay","connectionId":"connection","gatewayGeneration":"generation"})
        );
        assert!(
            budget
                .rejection_diagnostic(
                    &error,
                    Some("session.create"),
                    start,
                    gateway_owner::TransportKind::Relay,
                    "connection",
                    "generation"
                )
                .is_none()
        );
        for _ in 0..9 {
            budget.check(Some("command.read"), start).unwrap();
        }
        let later = start + Duration::from_millis(50);
        let error = budget.check(Some("untrusted secret"), later).unwrap_err();
        let diagnostic = budget
            .rejection_diagnostic(
                &error,
                Some("untrusted secret"),
                later,
                gateway_owner::TransportKind::Direct,
                "connection",
                "generation",
            )
            .unwrap();
        assert_eq!(
            diagnostic,
            json!({"event":"gateway.budget_exceeded","reason":"requests","elapsed_ms":50,"reads":21,"write_tokens":0.0,"method":null,"transport":"direct","connectionId":"connection","gatewayGeneration":"generation"})
        );
        assert!(
            budget
                .rejection_diagnostic(
                    &error,
                    Some("untrusted secret"),
                    later,
                    gateway_owner::TransportKind::Direct,
                    "connection",
                    "generation"
                )
                .is_none()
        );
    }

    #[test]
    fn write_burst_refills_at_200ms_and_stays_capped_after_idle() {
        let start = Instant::now();
        let mut budget = RequestBudget::new(start);
        for _ in 0..10 {
            budget.check(Some("session.create"), start).unwrap();
        }
        assert_eq!(
            budget.check(Some("session.create"), start).unwrap_err(),
            BudgetExceeded::Writes
        );
        assert!(
            budget
                .check(Some("session.create"), start + Duration::from_millis(199))
                .is_err()
        );
        let refilled = start + Duration::from_millis(200);
        budget.check(Some("session.create"), refilled).unwrap();
        assert!(budget.check(Some("session.create"), refilled).is_err());
        let idle = start + Duration::from_millis(5200);
        for _ in 0..10 {
            budget.check(Some("session.create"), idle).unwrap();
        }
        assert!(budget.check(Some("session.create"), idle).is_err());
    }

    #[test]
    fn reads_preserve_write_credit_and_mixed_requests_reset_at_1000ms() {
        let start = Instant::now();
        let mut budget = RequestBudget::new(start);
        for _ in 0..10 {
            budget.check(Some("command.read"), start).unwrap();
        }
        for _ in 0..10 {
            budget.check(Some("session.create"), start).unwrap();
        }
        assert_eq!(
            budget.check(Some("command.read"), start).unwrap_err(),
            BudgetExceeded::Requests
        );
        assert!(
            budget
                .check(Some("command.read"), start + Duration::from_millis(999))
                .is_err()
        );
        let next_window = start + Duration::from_millis(1000);
        for _ in 0..20 {
            budget.check(Some("command.read"), next_window).unwrap();
        }
        assert!(budget.check(Some("command.read"), next_window).is_err());
    }

    #[test]
    fn all_write_methods_share_credit_while_receipt_reads_remain_available() {
        let start = Instant::now();
        let mut budget = RequestBudget::new(start);
        for _ in 0..10 {
            budget.check(Some("session.create"), start).unwrap();
        }
        for method in [
            "session.create",
            "session.send",
            "session.control",
            "turn.stop",
            "interaction.respond",
            "task.question.reply",
            "task.pause",
            "device.push.register",
            "device.push.unregister",
        ] {
            assert!(budget.check(Some(method), start).is_err(), "{method}");
        }
        budget.check(Some("command.read"), start).unwrap();
    }

    #[test]
    fn each_connection_and_reconnect_starts_with_independent_credit() {
        let start = Instant::now();
        let mut first = RequestBudget::new(start);
        for _ in 0..10 {
            first.check(Some("session.create"), start).unwrap();
        }
        assert!(first.check(Some("session.create"), start).is_err());
        let mut second = RequestBudget::new(start);
        let mut reconnected = RequestBudget::new(start);
        for _ in 0..10 {
            second.check(Some("session.create"), start).unwrap();
            reconnected.check(Some("session.create"), start).unwrap();
        }
        assert!(first.check(Some("session.create"), start).is_err());
        assert!(second.check(Some("session.create"), start).is_err());
        assert!(reconnected.check(Some("session.create"), start).is_err());
    }
}

#[test]
fn native_control_methods_are_not_remote_gateway_methods() {
    for method in [
        "plugins.importArchive",
        "web.nativeNshTicket",
        "web.nativeNshRevoke",
        "web.nativeRevoke",
        "web.ticket",
        "providers.revealKey",
        "terminals.settle",
        "host.shellSettings.read",
        "host.sessionEnv.replace",
        "workspace.resolve",
        "side.openOwned",
        "local_terminal.attach",
        "local_terminal.processStart",
        "local_terminal.processRead",
        "local_terminal.processSubscribe",
        "local_terminal.processAck",
        "local_terminal.processWrite",
        "local_terminal.processResize",
        "local_terminal.processTerminate",
        "local_terminal.processSubmission",
        "browser.native.register",
        "browser.native.focusChanged",
        "browser.native.exec",
        "browser.native.result",
    ] {
        assert!(!Session::known_method(method));
    }
}

#[test]
fn all_session_control_translations_target_core_requests() {
    let host: Value = serde_json::from_str(include_str!(
        "../../../../schemas/areal-host-protocol-v1.json"
    ))
    .unwrap();
    let core: Value =
        serde_json::from_str(include_str!("../../../../schemas/areal-core-v1.json")).unwrap();
    for variant in host["$defs"]["RemoteSessionControlParams"]["oneOf"]
        .as_array()
        .unwrap()
    {
        let op = variant["properties"]["operation"]["const"]
            .as_str()
            .unwrap();
        let method = controls::method(op).unwrap_or_else(|| panic!("missing session.control {op}"));
        assert!(core["requests"][method].is_object(), "{op} -> {method}");
    }
}
