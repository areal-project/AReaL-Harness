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
#[path = "controls.rs"]
pub(super) mod controls;
#[path = "create.rs"]
mod create;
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
use crate::server::{Host, gateway_owner, workbench_route};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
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

impl gateway_owner::LocalSession {
    pub(crate) fn annotate_create_rejection(
        &self,
        request: &Value,
        error: &anyhow::Error,
        reply: &mut Value,
    ) {
        if request["method"] != "session.create" {
            return;
        }
        let (Some(project), Some(command)) = (
            request["context"]["projectId"].as_str(),
            request["commandId"].as_str(),
        ) else {
            return;
        };
        // 项目未就绪的专用错误已查过日志。其他拒绝也可能来自同 ID 的重复请求。
        if error.is::<ProjectUnavailableBeforeAdmission>()
            || (matches!(reply["code"].as_str(), Some("FORBIDDEN" | "INVALID_PARAMS"))
                && uuid::Uuid::parse_str(command).is_ok()
                && matches!(self.0.command_record(project, command), Ok(None)))
        {
            reply["commandId"] = json!(command);
            reply["submissionUnknown"] = json!(false);
        }
    }
}

fn submission_unknown(code: &str, error: &anyhow::Error) -> bool {
    matches!(
        code,
        "CORE_UNAVAILABLE" | "SUBMISSION_UNKNOWN" | "admissionUnknown" | "readError"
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
        ) {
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
        | "SUBMISSION_UNKNOWN" => message,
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
    gui_write: bool,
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
            admission,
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
        admission: gateway_owner::Admission,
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
        let mut config = host.remote.snapshot(&host.migration)?;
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
                config = host.remote.snapshot(&host.migration)?;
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
        loop {
            enum Incoming {
                Request(Option<RequestMessage>),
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
                event = session.next_event() => Incoming::Event(event),
                _ = shell_tick.tick(), if session.shell.is_some() => Incoming::Shell,
                opened = async { (&mut pending_open.as_mut().unwrap().2).await }, if pending_open.is_some() => Incoming::Opened(Box::new(opened)),
            };
            let bytes = match incoming {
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
                let response = session.format_error_response(&request, &error.into());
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
            let result = session.request(&request).await;
            let response = match result {
                Ok(result) => json!({"id":request["id"],"result":result}),
                Err(error) => session.format_error_response(&request, &error),
            };
            wire::write_json(&mut writer, &serde_json::to_vec(&response)?, limits).await?;
        }
    }

    fn known_method(method: &str) -> bool {
        BROWSER_METHODS.contains(&method)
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
            value["negotiatedCapabilities"] = json!(negotiated);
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
            value["readLimits"] = json!({"historyPageBytes":131072,"mediaChunkBytes":65536});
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
            gui_write: true,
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
        let snapshot = self.host.remote.snapshot(&self.host.migration)?;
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
    fn seal(&mut self, scope: String, offset: usize) -> Result<String> {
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
    async fn interaction(&self, project: &str, generation: &str, params: &Value) -> Result<Value> {
        let thread = text(params, "threadId")?;
        text(params, "turnId")?;
        text(params, "interactionId")?;
        let result = match self
            .rpc(
                project,
                generation,
                "areal/interaction/list",
                json!({"threadId":thread}),
            )
            .await
        {
            Ok(result) => result,
            Err(error) => {
                let missing = error
                    .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                    .is_some_and(|failure| failure.0["code"] == -32004);
                if !missing {
                    return Err(error);
                }
                self.authorize(Some(project), "observe")?;
                ensure!(self.project(project)?.1 == generation, "RESYNC_REQUIRED");
                return Err(fail("TARGET_CHANGED"));
            }
        };
        result["data"]
            .as_array()
            .and_then(|items| {
                items.iter().find(|item| {
                    item["threadId"] == params["threadId"]
                        && item["turnId"] == params["turnId"]
                        && item["requestId"] == params["interactionId"]
                })
            })
            .cloned()
            .context("TARGET_CHANGED")
    }
    async fn interaction_page(
        &self,
        project: &str,
        generation: &str,
        params: &Value,
        offset: usize,
        max_bytes: usize,
    ) -> Result<(Value, String, usize, String, usize)> {
        let (id, _) = self.project(project)?;
        let thread = text(params, "threadId")?;
        let turn = text(params, "turnId")?;
        let interaction_id = text(params, "interactionId")?;
        if self
            .host
            .schedules
            .connections
            .supports_interaction_read(&self.host, &id)
        {
            match self
                .rpc(
                    project,
                    generation,
                    "areal/interaction/read",
                    json!({
                        "threadId": thread,
                        "turnId": turn,
                        "requestId": interaction_id,
                        "offset": offset,
                        "maxBytes": max_bytes,
                    }),
                )
                .await
            {
                Ok(result) => {
                    let item = result
                        .get("interaction")
                        .filter(|v| {
                            v.is_object()
                                && v["threadId"] == thread
                                && v["turnId"] == turn
                                && v["requestId"] == interaction_id
                        })
                        .cloned()
                        .context("CORE_INCOMPATIBLE")?;
                    let body_version = result["bodyVersion"]
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .context("CORE_INCOMPATIBLE")?
                        .to_owned();
                    let total_bytes =
                        result["totalBytes"].as_u64().context("CORE_INCOMPATIBLE")? as usize;
                    let returned_offset =
                        result["offsetUtf8"].as_u64().context("CORE_INCOMPATIBLE")? as usize;
                    let chunk = result["chunk"]
                        .as_str()
                        .context("CORE_INCOMPATIBLE")?
                        .to_owned();
                    let next_offset = result["nextOffsetUtf8"]
                        .as_u64()
                        .context("CORE_INCOMPATIBLE")?
                        as usize;
                    let complete = result["complete"].as_bool().context("CORE_INCOMPATIBLE")?;
                    ensure!(
                        returned_offset == offset
                            && next_offset == offset.saturating_add(chunk.len())
                            && next_offset <= total_bytes
                            && chunk.len() <= max_bytes
                            && (max_bytes == 0 || offset >= total_bytes || next_offset > offset)
                            && complete == (next_offset == total_bytes),
                        "CORE_INCOMPATIBLE"
                    );
                    return Ok((item, body_version, total_bytes, chunk, next_offset));
                }
                Err(error) => {
                    let rpc_code = error
                        .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                        .and_then(|failure| failure.0["code"].as_i64());
                    if rpc_code == Some(-32004) {
                        self.authorize(Some(project), "observe")?;
                        ensure!(self.project(project)?.1 == generation, "RESYNC_REQUIRED");
                        return Err(fail("TARGET_CHANGED"));
                    }
                    if rpc_code != Some(-32601) {
                        return Err(error);
                    }
                    // 能力声明异常回退整表 `areal/interaction/list`。
                }
            }
        }
        let item = self.interaction(project, generation, params).await?;
        let review = Self::interaction_body(&item);
        let body = serde_json::to_string(&review)?;
        let body_version = areal_local_service::storage::digest(body.as_bytes());
        let total_bytes = body.len();
        ensure!(
            (offset < total_bytes || offset == 0) && body.is_char_boundary(offset),
            "INVALID_PARAMS"
        );
        let mut end = offset.saturating_add(max_bytes).min(total_bytes);
        while end > offset && !body.is_char_boundary(end) {
            end -= 1;
        }
        Ok((
            item,
            body_version,
            total_bytes,
            body[offset..end].to_owned(),
            end,
        ))
    }
    fn interaction_body(item: &Value) -> Value {
        let permissions = match &item["effectivePermissions"] {
            Value::Object(obj) => {
                let mut filtered = obj.clone();
                filtered.remove("grant");
                filtered.remove("runtime");
                Value::Object(filtered)
            }
            other => other.clone(),
        };
        json!({"tool":item["tool"],"generation":item["generation"],"effectiveArguments":item["effectiveArguments"],"effectivePermissions":permissions,"questions":item.get("questions").cloned().unwrap_or(json!([]))})
    }
    // 领域执行状态放在堆上，避免通用网关 future 内联携带创建、管理与模型准备的整棵状态机。
    async fn request(&mut self, request: &Value) -> Result<Value> {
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
        // 来源解析仅供本机父连接使用，配对浏览器即使有管理权限也不能跳转。
        if matches!(
            (method, params["operation"].as_str()),
            ("manage.read", Some("resolveTaskRunThread"))
                | ("bots.read", Some("resolveWatchTarget"))
        ) {
            ensure!(self.local && self.browser_device.is_none(), "FORBIDDEN");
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
                return Box::pin(workbench_route::backend_read(
                    &self.host, &self.peer, &request,
                ))
                .await;
            }
            return Box::pin(workbench_route::backend_command(
                &self.host, &self.peer, &request,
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
            if let Some(mut receipt) = workbench_route::backend_receipt(
                &self.host,
                &self.peer,
                text(params, "commandId")?,
            )? {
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
            self.bindings()?
                .into_iter()
                .find(|(id, alias)| id == supplied || alias == supplied)
                .map(|(_, alias)| alias)
                .context("FORBIDDEN")?
        } else {
            text(&request["context"], "projectId")?.to_owned()
        };
        self.authorize(Some(&project), "observe")?;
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
        if method == "subscription.close" {
            return self.close_session(&project, params);
        }
        if method == "turn.stop" {
            let generation = text(&request["context"], "serviceGeneration")?;
            return self.stop_turn(&project, generation, request).await;
        }
        if method == "session.control" {
            let generation = text(&request["context"], "serviceGeneration")?;
            return self.control_session(&project, generation, request).await;
        }
        if matches!(method, "task.pause" | "task.question.reply") {
            let generation = text(&request["context"], "serviceGeneration")?;
            return self.task_command(&project, generation, request).await;
        }
        if method == "session.open"
            && self.gui_read
            && params["view"] == "conversation"
            && params["mode"] == "auto"
        {
            return self.open_session_auto(&project, params).await;
        }
        if method == "project.models" && self.project(&project).is_err() {
            let result = self.persisted_model_catalog(&project, request).await?;
            ensure!(self.project(&project).is_err(), "RESYNC_REQUIRED");
            return Ok(result);
        }
        // 服务离线时仍须按原命令身份、权限与摘要恢复，不能先把旧请求判为未准入。
        if matches!(method, "session.send" | "session.create")
            && let Some(command) = request["commandId"]
                .as_str()
                .filter(|c| uuid::Uuid::parse_str(c).is_ok())
        {
            if self.command_record(&project, command)?.is_some() {
                let generation = text(&request["context"], "serviceGeneration")?;
                return if method == "session.create" {
                    Box::pin(self.create_session(&project, generation, request)).await
                } else {
                    Box::pin(self.send_session(&project, generation, request)).await
                };
            }
            self.host
                .check_send_recovery(&self.project_id(&project)?)
                .await?;
        }
        let (_, generation) = self.project(&project).map_err(|error| {
            if matches!(method, "session.create" | "session.send")
                && error.to_string() == "CORE_UNAVAILABLE"
                && let Some(command) = request["commandId"].as_str()
                && uuid::Uuid::parse_str(command).is_ok()
                && matches!(self.command_record(&project, command), Ok(None))
            {
                return ProjectUnavailableBeforeAdmission.into();
            }
            error
        })?;
        match method {
            "project.models" => Box::pin(self.project_models(&project, &generation, request)).await,
            "work.list" | "attention.list" => {
                self.overview(&project, &generation, method, params).await
            }
            "session.open" => self.open_session(&project, &generation, params).await,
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
            "session.create" | "session.send" => {
                let result = if method == "session.create" {
                    Box::pin(self.create_session(&project, &generation, request)).await
                } else {
                    Box::pin(self.send_session(&project, &generation, request)).await
                };
                let Err(error) = result else { return result };
                if error.to_string() == "RESYNC_REQUIRED"
                    && let Some(command) = request["commandId"].as_str()
                    && uuid::Uuid::parse_str(command).is_ok()
                {
                    if !matches!(self.command_record(&project, command), Ok(None)) {
                        return Err(fail("SUBMISSION_UNKNOWN"));
                    }
                    return Ok(json!({
                        "commandId": command,
                        "admissionState": "rejected",
                        "submissionUnknown": false,
                        "error": {"code": "RESYNC_REQUIRED", "message": "项目状态已变化，请刷新后重试"}
                    }));
                }
                Err(error)
            }
            "interaction.respond" => self.respond(&project, &generation, request).await,
            "review.read" => self.review(&project, &generation, params).await,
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
        let (item, body_version, total_bytes, chunk, end) = match self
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
    fn command_record(&self, project: &str, command: &str) -> Result<Option<Value>> {
        let id = self.project_id(project)?;
        // 新工作台创建命令与原生受理日志分离；旧记录仍按原 scope 只读恢复。
        for scope in [self.creation_command_scope(&id), id] {
            let (_, snapshot) = self.host.journal.native_snapshot(&scope)?;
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
        if matches!(
            record["remote"]["method"].as_str(),
            Some(
                "session.create"
                    | "session.send"
                    | "session.control"
                    | "task.pause"
                    | "task.question.reply"
            )
        ) && record["method"] != "turn/steer"
        {
            result["nativeRequestId"] = record["operationId"].clone();
        }
        for key in ["threadId", "turnId", "receipt", "browserResult"] {
            if let Some(value) = record.get(key) {
                result[key] = value.clone();
            }
        }
        if let Some(error) = record.get("error") {
            let core = error["coreCode"]
                .as_i64()
                .or_else(|| error["code"].as_i64());
            let code = if matches!(
                error["data"]["reason"].as_str(),
                Some("CREDENTIAL_UNAVAILABLE" | "MODEL_CREDENTIAL_UNAVAILABLE")
            ) {
                "PROVIDER_CREDENTIAL_REQUIRED"
            } else if error["data"]["reason"] == "EXECUTION_CONFIGURATION_UNAVAILABLE" {
                "EXECUTION_CONFIGURATION_UNAVAILABLE"
            } else if error["data"]["reason"] == "INPUT_LIMIT_EXCEEDED" {
                "INPUT_LIMIT_EXCEEDED"
            } else if error["data"]["reason"] == "MODEL_REASONING_EFFORT_UNSUPPORTED" {
                "MODEL_REASONING_EFFORT_UNSUPPORTED"
            } else if error["data"]["reason"] == "TOOL_HOST_UNAVAILABLE" {
                "CAPABILITY_UNAVAILABLE"
            } else if matches!(
                record["remote"]["method"].as_str(),
                Some("session.send" | "session.create")
            ) && error["code"] == "UNSUPPORTED_PROFILE"
            {
                "UNSUPPORTED_PROFILE"
            } else {
                match core {
                    Some(-32009) => "TARGET_CHANGED",
                    Some(-32001) => "CAPACITY_EXCEEDED",
                    Some(-32602) => "INVALID_PARAMS",
                    _ => "CORE_UNAVAILABLE",
                }
            };
            let message = match code {
                "CAPABILITY_UNAVAILABLE" => "桌面工具宿主不可用，请重新打开提供工具的桌面端",
                "PROVIDER_CREDENTIAL_REQUIRED" => "模型服务凭据不可用，请检查模型服务设置后重试",
                "EXECUTION_CONFIGURATION_UNAVAILABLE" => {
                    "历史仍可读取，请修复会话的执行配置后再发送"
                }
                "MODEL_REASONING_EFFORT_UNSUPPORTED" => {
                    "当前模型不支持所选思考强度，请改选支持的档位或默认配置"
                }
                "INPUT_LIMIT_EXCEEDED" => "输入内容超出上限，请精简后重试",
                _ => "命令未受理，请刷新状态后检查草稿",
            };
            result["error"] = json!({"code":code,"message":message});
            if let Some(core) = core {
                result["error"]["coreCode"] = json!(core);
            }
        }
        result
    }
    async fn command_read(&self, project: &str, params: &Value) -> Result<Value> {
        ensure!(exact(params, &["commandId"]), "INVALID_PARAMS");
        let command = text(params, "commandId")?;
        uuid::Uuid::parse_str(command).map_err(|_| fail("INVALID_PARAMS"))?;
        let record = self.command_record(project, command)?;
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
        self.command_result(project, record.as_ref(), command).await
    }
    async fn command_result(
        &self,
        project: &str,
        record: Option<&Value>,
        command: &str,
    ) -> Result<Value> {
        let recovered;
        let record = if let Some(record) =
            record.filter(|record| record["remote"]["method"] == "session.create")
        {
            recovered = self.reconcile_creation(project, record).await?;
            Some(&recovered)
        } else {
            record
        };
        let sent;
        let record = if let Some(record) = record.filter(|record| {
            matches!(
                record["remote"]["method"].as_str(),
                Some("session.send" | "session.control" | "task.pause" | "task.question.reply")
            )
        }) {
            sent = self.reconcile_submission(project, record).await?;
            Some(&sent)
        } else {
            record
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
                        let observed = self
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
    async fn respond(&mut self, project: &str, generation: &str, request: &Value) -> Result<Value> {
        let params = &request["params"];
        ensure!(
            exact(
                params,
                &[
                    "threadId",
                    "turnId",
                    "interactionId",
                    "argumentsDigest",
                    "decision",
                    "answers",
                    "reviewToken"
                ]
            ) && exact(
                &request["context"],
                &[
                    "projectId",
                    "gatewayGeneration",
                    "grantRevision",
                    "serviceGeneration"
                ]
            ),
            "INVALID_PARAMS"
        );
        let command = text(request, "commandId")?.to_ascii_lowercase();
        uuid::Uuid::parse_str(&command).map_err(|_| fail("INVALID_PARAMS"))?;
        text(params, "threadId")?;
        text(params, "turnId")?;
        text(params, "interactionId")?;
        let capability = "answer";
        self.authorize(Some(project), capability)?;
        if let Some(decision) = params.get("decision") {
            ensure!(
                (matches!(decision.as_str(), Some("allowOnce" | "deny"))
                    || (self.gui_write
                        && matches!(decision.as_str(), Some("allowSession" | "allowProject"))))
                    && params.get("answers").is_none()
                    && params["argumentsDigest"].as_str().is_some_and(|digest| {
                        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
                    }),
                "INVALID_PARAMS"
            );
        } else {
            ensure!(
                params.get("argumentsDigest").is_none()
                    && params["answers"].as_object().is_some_and(|answers| {
                        !answers.is_empty()
                            && answers.len() <= 8
                            && answers.values().all(|answer| {
                                answer.as_str().is_some_and(|answer| answer.len() <= 4096)
                            })
                    }),
                "INVALID_PARAMS"
            );
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Semantic<'a> {
            method: &'a str,
            thread_id: &'a Value,
            turn_id: &'a Value,
            interaction_id: &'a Value,
            #[serde(skip_serializing_if = "Option::is_none")]
            arguments_digest: Option<&'a Value>,
            #[serde(skip_serializing_if = "Option::is_none")]
            decision: Option<&'a Value>,
            #[serde(skip_serializing_if = "Option::is_none")]
            answers: Option<&'a Value>,
        }
        let semantic = Semantic {
            method: "interaction.respond",
            thread_id: &params["threadId"],
            turn_id: &params["turnId"],
            interaction_id: &params["interactionId"],
            arguments_digest: params.get("argumentsDigest"),
            decision: params.get("decision"),
            answers: params.get("answers"),
        };
        let digest = areal_local_service::storage::digest(&serde_json::to_vec(&semantic)?);
        if let Some(record) = self.command_record(project, &command)? {
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), &command).await;
        }
        ensure!(
            request["context"]["gatewayGeneration"] == self.generation
                && request["context"]["grantRevision"] == self.grant["revision"]
                && request["context"]["serviceGeneration"] == generation,
            "RESYNC_REQUIRED"
        );
        if params["decision"] != "deny" {
            let page0 = self
                .interaction_page(project, generation, params, 0, 0)
                .await;
            if let Some(record) = self.command_record(project, &command)? {
                self.authorize(Some(project), capability)?;
                ensure!(
                    record["remote"]["semanticDigest"] == digest,
                    "COMMAND_CONFLICT"
                );
                return self.command_result(project, Some(&record), &command).await;
            }
            let (item, body_version, total_bytes, _, _) = page0?;
            ensure!(
                item["status"] == "pending"
                    && item["expiresAt"].as_i64().is_some_and(|at| at
                        > std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs() as i64),
                "TARGET_CHANGED"
            );
            if item["kind"] == "approval" {
                // 记住授权只对声明 gui-write-v1 的客户端开放，且以 Core 给出的 rememberAllowed 为准。
                ensure!(
                    params["decision"] == "allowOnce"
                        || item["effectivePermissions"]["rememberAllowed"] == true,
                    "INVALID_PARAMS"
                );
                ensure!(
                    params["argumentsDigest"] == item["argumentsDigest"],
                    "TARGET_CHANGED"
                );
            } else {
                ensure!(
                    item["kind"] == "question" && params.get("decision").is_none(),
                    "INVALID_PARAMS"
                );
                let answers = params["answers"].as_object().context("INVALID_PARAMS")?;
                let owned_questions;
                let questions = if let Some(inline) = item["questions"]
                    .as_array()
                    .filter(|questions| !questions.is_empty())
                {
                    inline
                } else {
                    // `areal/interaction/read` 会剥离元数据中的 `questions` 避免超 128 KiB；
                    // 此处按分片读取规范审阅正文并在写入 journal 前完成答案校验。
                    ensure!(total_bytes <= 2 * 1024 * 1024, "RESOURCE_UNAVAILABLE");
                    let mut offset = 0usize;
                    let mut assembled = String::new();
                    while offset < total_bytes {
                        let chunk_res = self
                            .interaction_page(project, generation, params, offset, 65_536)
                            .await;
                        // 每次分片异步返回后优先核对原命令回执（保留授权校验），
                        // 防止并发同 commandId 已落盘后此处按旧令牌或漂移返回矛盾的 TARGET_CHANGED。
                        if let Some(record) = self.command_record(project, &command)? {
                            self.authorize(Some(project), capability)?;
                            ensure!(
                                record["remote"]["semanticDigest"] == digest,
                                "COMMAND_CONFLICT"
                            );
                            return self.command_result(project, Some(&record), &command).await;
                        }
                        let (_, chunk_version, chunk_total, chunk, next_offset) = chunk_res?;
                        ensure!(
                            chunk_version == body_version
                                && chunk_total == total_bytes
                                && next_offset > offset,
                            "TARGET_CHANGED"
                        );
                        assembled.push_str(&chunk);
                        offset = next_offset;
                    }
                    let parsed: Value =
                        serde_json::from_str(&assembled).context("CORE_INCOMPATIBLE")?;
                    owned_questions = parsed
                        .get("questions")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    &owned_questions
                };
                ensure!(
                    !questions.is_empty()
                        && questions.len() <= 8
                        && answers.len() == questions.len()
                        && questions.iter().all(|question| {
                            question["id"].as_str().is_some_and(|id| {
                                answers.get(id).is_some_and(|answer| {
                                    question["allowFreeText"] == true
                                        || question["options"]
                                            .as_array()
                                            .is_some_and(|options| options.contains(answer))
                                })
                            })
                        }),
                    "INVALID_PARAMS"
                );
            }
            let target = json!({"threadId":params["threadId"],"turnId":params["turnId"],"interactionId":params["interactionId"],"kind":item["kind"],"argumentsDigest":item["argumentsDigest"],"expiresAt":item["expiresAt"]});
            let scope = self.scope(project, generation, &target, &body_version);
            ensure!(
                params.get("reviewToken").is_some()
                    && self.offset(params.get("reviewToken"), &scope)? == total_bytes,
                "REVIEW_INCOMPLETE"
            );
        }
        // 所有异步点查结束后、journal 写入前无 `.await` 再做最终查重，防止并发同 commandId 重复准入。
        if let Some(record) = self.command_record(project, &command)? {
            self.authorize(Some(project), capability)?;
            ensure!(
                record["remote"]["semanticDigest"] == digest,
                "COMMAND_CONFLICT"
            );
            return self.command_result(project, Some(&record), &command).await;
        }
        let mut native = json!({"threadId":params["threadId"],"turnId":params["turnId"],"requestId":params["interactionId"]});
        if let Some(decision) = params.get("decision") {
            native["decision"] = decision.clone();
            native["argumentsDigest"] = params["argumentsDigest"].clone();
        } else {
            native["answers"] = params["answers"].clone();
        }
        let (id, _) = self.project(project)?;
        let (revision, mut snapshot) = self.host.journal.native_snapshot(&id)?;
        ensure!(
            crate::journal::has_capacity(&snapshot),
            "RESOURCE_UNAVAILABLE"
        );
        let operation = uuid::Uuid::new_v4().to_string();
        let mut target = json!({"threadId":params["threadId"],"turnId":params["turnId"],"interactionId":params["interactionId"]});
        if let Some(value) = params.get("argumentsDigest") {
            target["argumentsDigest"] = value.clone();
        }
        let record = json!({"method":"areal/interaction/respond","operationId":operation,"params":native,"threadId":params["threadId"],"turnId":params["turnId"],"remote":{"hostId":self.host_peer,"devicePeerId":self.peer,"projectId":project,"commandId":command,"method":"interaction.respond","capability":capability,"admittedGrantRevision":self.grant["revision"],"semanticDigest":digest,"target":target}});
        self.authorize(Some(project), capability)?;
        ensure!(self.project(project)?.1 == generation, "RESYNC_REQUIRED");
        snapshot["pending"]
            .as_array_mut()
            .unwrap()
            .push(record.clone());
        self.host.journal.native_replace(&id, revision, snapshot)?;
        let (service_id, current, connection_id) = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)?;
        self.authorize(Some(project), capability)?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        let result = self
            .host
            .schedules
            .connections
            .remote_request(
                &self.host,
                &id,
                (&service_id, generation, &connection_id),
                "areal/interaction/respond",
                native,
            )
            .await;
        // 未得到权威回应时保留原 pending；查询只能返回原关联，不能再次派发。
        let mut settled = record.clone();
        match result {
            Ok(receipt) => {
                settled["admissionState"] = json!("accepted");
                settled["receipt"] = receipt;
            }
            Err(error) => {
                let definitive = error
                    .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                    .filter(|failure| {
                        failure.0["code"]
                            .as_i64()
                            .is_some_and(|code| code != -32603)
                    });
                let Some(failure) = definitive else {
                    return self.command_result(project, Some(&record), &command).await;
                };
                settled["admissionState"] = json!("rejected");
                settled["error"] = failure.0.clone();
            }
        }
        settled["accepted"] = json!(settled["admissionState"] == "accepted");
        settled.as_object_mut().unwrap().remove("params");
        let (revision, mut snapshot) = self.host.journal.native_snapshot(&id)?;
        snapshot["pending"]
            .as_array_mut()
            .unwrap()
            .retain(|entry| entry["operationId"] != operation);
        snapshot["outcomes"][&operation] = settled.clone();
        self.host.journal.native_replace(&id, revision, snapshot)?;
        self.authorize(Some(project), capability)?;
        self.command_result(project, Some(&settled), &command).await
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
        "web.nativeNshTicket",
        "web.nativeNshRevoke",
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
