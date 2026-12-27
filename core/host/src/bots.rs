//! Personal Agent（Bot）Host 领域入口：托管 `bot-gateway` 配置与凭据，并提供受控 HTTP/WS 薄代理。
//! 对外统一经 `bots.read` / `bots.command` 与 `bots.event` 提供给桌面 GUI 与共享网页端。
#[path = "bots/client.rs"]
mod client;
#[path = "bots/store.rs"]
pub(crate) mod store;
#[path = "bots/stream.rs"]
mod stream;
#[cfg(test)]
#[path = "bots/tests.rs"]
mod tests;

use super::Host;
use anyhow::{Context, Result, ensure};
use client::GatewayHttpClient;
use reqwest::Method;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::Duration,
};
use store::{
    GatewayConfigStore, GatewayCredentials, validate_api_path, validate_gateway_url, validate_token,
};
use stream::{GatewayStreamController, StreamTarget};
use tokio::sync::broadcast;

pub(super) const METHODS: &[&str] = &["bots.read", "bots.command"];

const READS: &[&str] = &["status", "probe", "request"];
const WRITES: &[&str] = &[
    "configureGateway",
    "login",
    "register",
    "logout",
    "request",
    "reconnectStream",
];
const EVENT_CHANNEL_CAPACITY: usize = 512;
const MAX_COMMAND_RECEIPTS: usize = 256;

fn allowed_fields(operation: &str) -> Option<&'static [&'static str]> {
    Some(match operation {
        "status" | "logout" | "reconnectStream" => &[],
        "probe" => &["gatewayUrl", "apiToken"],
        "configureGateway" => &["gatewayUrl", "apiToken", "clearApiToken"],
        "login" => &[
            "username",
            "password",
            "clientType",
            "deviceName",
            "timezone",
        ],
        "register" => &[
            "username",
            "password",
            "displayName",
            "clientType",
            "deviceName",
            "timezone",
        ],
        "request" => &["method", "path", "body", "expectedAuthEpoch"],
        _ => return None,
    })
}

#[derive(Clone)]
enum CommandEntry {
    InFlight,
    Settled(Value),
}

#[derive(Default)]
struct CommandLedger {
    entries: HashMap<String, CommandEntry>,
    order: VecDeque<String>,
}

impl CommandLedger {
    fn admit(&mut self, command_id: &str) -> Result<Option<Value>> {
        if let Some(existing) = self.entries.get(command_id) {
            return match existing {
                CommandEntry::InFlight => Ok(Some(command_envelope(
                    command_id,
                    unknown_transport_receipt(
                        "相同 commandId 的变更仍在执行中，请勿重复提交".into(),
                        Some("command_in_flight"),
                    ),
                ))),
                CommandEntry::Settled(envelope) => Ok(Some(envelope.clone())),
            };
        }
        self.entries
            .insert(command_id.to_owned(), CommandEntry::InFlight);
        self.order.push_back(command_id.to_owned());
        while self.order.len() > MAX_COMMAND_RECEIPTS {
            if let Some(oldest) = self.order.pop_front()
                && !matches!(self.entries.get(&oldest), Some(CommandEntry::InFlight))
            {
                self.entries.remove(&oldest);
            }
        }
        Ok(None)
    }

    fn settle(&mut self, command_id: &str, envelope: Value) {
        self.entries
            .insert(command_id.to_owned(), CommandEntry::Settled(envelope));
    }

    fn cancel_before_side_effect(&mut self, command_id: &str) {
        if matches!(self.entries.get(command_id), Some(CommandEntry::InFlight)) {
            self.entries.remove(command_id);
        }
    }
}

struct InFlightCommandGuard(Arc<AtomicUsize>);
impl Drop for InFlightCommandGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// 命令准入 RAII 守卫：若异步任务被取消或异常提前 drop，
/// 未派发前自动释放 `InFlight` 槽位；一旦进入远端派发阶段则强制落定 `UNKNOWN`，杜绝永久卡死或盲目重放。
struct CommandAdmissionGuard {
    ledger: Arc<Mutex<CommandLedger>>,
    command_id: String,
    dispatched: Arc<AtomicBool>,
    settled: bool,
}

impl CommandAdmissionGuard {
    fn new(ledger: Arc<Mutex<CommandLedger>>, command_id: String) -> Self {
        Self {
            ledger,
            command_id,
            dispatched: Arc::new(AtomicBool::new(false)),
            settled: false,
        }
    }

    fn settle(mut self, envelope: Value) {
        self.settled = true;
        self.ledger
            .lock()
            .unwrap()
            .settle(&self.command_id, envelope);
    }

    fn interrupted_receipt(&self) -> Value {
        unknown_transport_receipt(
            "命令已开始执行，未取得完整回执，请核对当前状态".into(),
            Some("command_interrupted"),
        )
    }
}

impl Drop for CommandAdmissionGuard {
    fn drop(&mut self) {
        if self.settled {
            return;
        }
        if let Ok(mut ledger) = self.ledger.lock() {
            if self.dispatched.load(Ordering::Acquire) {
                let envelope = command_envelope(&self.command_id, self.interrupted_receipt());
                ledger.settle(&self.command_id, envelope);
            } else {
                ledger.cancel_before_side_effect(&self.command_id);
            }
        }
    }
}

#[derive(Clone)]
pub(crate) struct AuthEpochFence {
    state_lock: Arc<Mutex<()>>,
    session_epoch: Arc<AtomicU64>,
    expected_epoch: u64,
}

impl AuthEpochFence {
    /// 在持有 `state_lock` 的原子临界区内校验认证代际并执行持久化回调，
    /// 彻底杜绝凭据工作线程等待 Keychain 期间发生登出/切号后仍提交旧账号房间的竞态。
    pub(crate) fn run<T>(&self, f: impl FnOnce() -> Result<T>) -> Result<T> {
        let _guard = self.state_lock.lock().unwrap();
        ensure!(
            self.session_epoch.load(Ordering::SeqCst) == self.expected_epoch,
            crate::wire::error("stale-auth", "Bot 登录状态已变化，请重新开启中继")
        );
        f()
    }
}

#[derive(Clone)]
pub(crate) struct BotGatewayService {
    store: GatewayConfigStore,
    http: Option<GatewayHttpClient>,
    stream: GatewayStreamController,
    events: broadcast::Sender<Value>,
    session_epoch: Arc<AtomicU64>,
    state_lock: Arc<Mutex<()>>,
    command_ledger: Arc<Mutex<CommandLedger>>,
    in_flight_commands: Arc<AtomicUsize>,
}

impl BotGatewayService {
    pub(crate) fn load(store: GatewayConfigStore) -> Result<Self> {
        let http = GatewayHttpClient::new()
            .inspect_err(|_| {
                crate::fault_events::record_and_log(
                    "botsUnavailable",
                    "host.bots",
                    "httpClient",
                    "gateway",
                    false,
                );
            })
            .ok();
        let (events, _) = broadcast::channel(EVENT_CHANNEL_CAPACITY);
        let stream = GatewayStreamController::new(events.clone());
        let service = Self {
            store,
            http,
            stream,
            events,
            session_epoch: Arc::new(AtomicU64::new(1)),
            state_lock: Arc::new(Mutex::new(())),
            command_ledger: Arc::new(Mutex::new(CommandLedger::default())),
            in_flight_commands: Arc::new(AtomicUsize::new(0)),
        };
        service.ensure_stream_synced();
        Ok(service)
    }

    fn http(&self) -> Result<&GatewayHttpClient> {
        self.http
            .as_ref()
            .ok_or_else(|| super::error("botsUnavailable", "Bot HTTP client unavailable"))
    }
    fn begin_command(&self) -> InFlightCommandGuard {
        self.in_flight_commands.fetch_add(1, Ordering::AcqRel);
        InFlightCommandGuard(self.in_flight_commands.clone())
    }

    pub(crate) fn in_flight_commands(&self) -> usize {
        self.in_flight_commands.load(Ordering::Acquire)
    }

    pub(crate) fn settled_command(&self, command_id: &str) -> Option<Value> {
        match self.command_ledger.lock().unwrap().entries.get(command_id) {
            Some(CommandEntry::Settled(envelope)) => Some(envelope.clone()),
            _ => None,
        }
    }

    pub(crate) fn subscribe_events(&self) -> broadcast::Receiver<Value> {
        self.ensure_stream_synced();
        self.events.subscribe()
    }

    /// Returns `(gateway_url, session_token, user_id, auth_epoch)` when signed into a Bot gateway.
    /// Kept strictly inside the Rust Host process so Bearer tokens are never sent to the renderer.
    pub(crate) fn active_session_with_owner(
        &self,
    ) -> Result<Option<(String, String, String, u64)>> {
        self.http()?;
        let _guard = self.state_lock.lock().unwrap();
        let resolved = self.store.resolve()?;
        let epoch = self.current_epoch();
        let user_id = resolved
            .user
            .as_ref()
            .and_then(|u| u.get("id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_owned();
        match (resolved.gateway_url, resolved.session_token) {
            (Some(url), Some(tok)) if !url.trim().is_empty() && !tok.trim().is_empty() => {
                Ok(Some((url, tok, user_id, epoch)))
            }
            _ => Ok(None),
        }
    }

    pub(crate) fn active_session(&self) -> Result<Option<(String, String)>> {
        Ok(self
            .active_session_with_owner()?
            .map(|(url, tok, _, _)| (url, tok)))
    }

    pub(crate) fn current_auth_epoch(&self) -> u64 {
        self.current_epoch()
    }

    pub(crate) fn auth_epoch_fence(&self, expected_epoch: u64) -> AuthEpochFence {
        AuthEpochFence {
            state_lock: self.state_lock.clone(),
            session_epoch: self.session_epoch.clone(),
            expected_epoch,
        }
    }

    /// Returns `(effective_gateway_url, source, signed_in)` for hosted Relay discovery and registry.
    pub(crate) fn relay_gateway_info(&self) -> Result<(Option<String>, &'static str, bool)> {
        self.http()?;
        let resolved = self.store.resolve()?;
        let signed_in = resolved.gateway_url.is_some() && resolved.session_token.is_some();
        Ok((resolved.gateway_url, resolved.gateway_url_source, signed_in))
    }

    fn emit(&self, payload: Value) {
        let _ = self.events.send(payload);
    }

    fn current_epoch(&self) -> u64 {
        self.session_epoch.load(Ordering::SeqCst)
    }

    fn ensure_stream_synced(&self) {
        if self.http.is_none() {
            return;
        }
        let Ok(resolved) = self.store.resolve() else {
            return;
        };
        let (Some(gateway_url), Some(session_token)) =
            (resolved.gateway_url, resolved.session_token)
        else {
            return;
        };
        let target = StreamTarget {
            gateway_url,
            api_token: resolved.api_token,
            session_token,
            session_epoch: self.current_epoch(),
        };
        if self.stream.is_running_for(&target) {
            return;
        }
        let service = self.clone();
        self.stream.connect(
            target,
            Arc::new(move |expired_epoch| {
                service.handle_session_expired(expired_epoch);
            }),
        );
    }

    fn restart_stream(&self) {
        let Ok(resolved) = self.store.resolve() else {
            self.stream.stop();
            return;
        };
        let (Some(gateway_url), Some(session_token)) =
            (resolved.gateway_url, resolved.session_token)
        else {
            self.stream.stop();
            return;
        };
        let target = StreamTarget {
            gateway_url,
            api_token: resolved.api_token,
            session_token,
            session_epoch: self.current_epoch(),
        };
        let service = self.clone();
        self.stream.connect(
            target,
            Arc::new(move |expired_epoch| {
                service.handle_session_expired(expired_epoch);
            }),
        );
    }

    fn handle_session_expired(&self, expired_epoch: u64) {
        let expired_next_epoch = {
            let _guard = self.state_lock.lock().unwrap();
            if self.current_epoch() != expired_epoch {
                return;
            }
            let resolved = self.store.resolve().ok();
            let next_epoch = self.session_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            let (mut creds, _) = self
                .store
                .credentials_for_target(resolved.as_ref().and_then(|r| r.gateway_url.as_deref()))
                .unwrap_or_else(|_| (GatewayCredentials::default(), false));
            let had_session = creds.session_token.take().is_some();
            let mut state = self.store.load_state().unwrap_or_default();
            state.user = None;
            let _ = self.store.commit(&state, &creds);
            if had_session { Some(next_epoch) } else { None }
        };
        self.stream.stop();
        if let Some(auth_epoch) = expired_next_epoch {
            self.emit(json!({
                "kind": "authChanged",
                "signedIn": false,
                "user": Value::Null,
                "reason": "sessionExpired",
                "authEpoch": auth_epoch,
            }));
        }
    }

    pub(crate) fn status(&self) -> Result<Value> {
        self.ensure_stream_synced();
        let resolved = match self.store.resolve() {
            Ok(resolved) => resolved,
            Err(_) => {
                // 配置文件损坏时不在只读查询里删除原文件，而是返回可定位的降级状态以便用户触发保存修复或退出登录。
                crate::fault_events::record(
                    "botConfigCorrupt",
                    "host.bots",
                    "botConfig",
                    "gateway.json",
                    true,
                );
                return Ok(json!({
                    "gatewayUrl": "",
                    "gatewayUrlSource": "unconfigured",
                    "hasApiToken": false,
                    "signedIn": false,
                    "user": Value::Null,
                    "configCorrupt": true,
                    "streamState": {
                        "phase": "error",
                        "error": "本地 Bot 配置已损坏，请重新保存配置或退出登录以修复"
                    },
                    "authEpoch": self.current_epoch(),
                }));
            }
        };
        let signed_in = resolved.gateway_url.is_some() && resolved.session_token.is_some();
        Ok(json!({
            "gatewayUrl": resolved.gateway_url.unwrap_or_default(),
            "gatewayUrlSource": resolved.gateway_url_source,
            "hasApiToken": resolved.api_token.is_some(),
            "signedIn": signed_in,
            "user": if signed_in { resolved.user.unwrap_or(Value::Null) } else { Value::Null },
            "streamState": self.stream.state(),
            "authEpoch": self.current_epoch(),
        }))
    }

    pub(crate) async fn probe(
        &self,
        gateway_url_override: Option<&str>,
        api_token_override: Option<&str>,
    ) -> Result<Value> {
        let resolved = self.store.resolve()?;
        let override_url = match gateway_url_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw) => Some(validate_gateway_url(raw)?),
            None => None,
        };
        let effective_url = match &override_url {
            Some(url) => url.clone(),
            None => resolved
                .gateway_url
                .clone()
                .context("BOT_GATEWAY_NOT_CONFIGURED")?,
        };
        // 同源保护：探测其他 Gateway 地址时绝不回退携带当前已保存的 apiToken。
        let same_origin_as_saved = resolved.gateway_url.as_deref() == Some(effective_url.as_str());
        let effective_token = match api_token_override.map(str::trim).filter(|s| !s.is_empty()) {
            Some(tok) => {
                validate_token(tok)?;
                Some(tok.to_owned())
            }
            None if same_origin_as_saved => resolved.api_token,
            None => None,
        };
        Ok(self
            .http()?
            .probe(&effective_url, effective_token.as_deref())
            .await)
    }

    pub(crate) fn configure_gateway(
        &self,
        gateway_url: Option<Option<String>>,
        api_token: Option<String>,
        clear_api_token: bool,
    ) -> Result<Value> {
        let (server_changed, token_changed, auth_epoch) = {
            let _guard = self.state_lock.lock().unwrap();
            let prev_resolved = match self.store.resolve() {
                Ok(resolved) => resolved,
                Err(_) => {
                    // 本地 Bot 配置损坏时在显式保存修复路径上先原子备份损坏文件，允许用户重新保存恢复。
                    self.store.quarantine_corrupt_files();
                    self.store.resolve()?
                }
            };
            let mut state = self.store.load_state()?;

            if let Some(url_opt) = gateway_url {
                state.gateway_url = match url_opt {
                    Some(raw) if !raw.trim().is_empty() => Some(validate_gateway_url(&raw)?),
                    _ => None,
                };
            }

            let (next_effective_url, _) = self.store.effective_gateway_url(&state);
            let server_changed = prev_resolved.gateway_url != next_effective_url;
            // 按凭据文件自身绑定的 URL 校验同源，防止升级默认网关后同址保存把旧源凭据重新绑定到新源。
            let (mut creds, creds_matched) = self
                .store
                .credentials_for_target(next_effective_url.as_deref())?;
            if server_changed || !creds_matched || creds.gateway_url.is_none() {
                creds.api_token = None;
                creds.session_token = None;
                state.user = None;
            }

            let mut token_changed = false;
            if let Some(tok) = api_token {
                let trimmed = tok.trim();
                if !trimmed.is_empty() {
                    validate_token(trimmed)?;
                    if next_effective_url.is_some() {
                        creds.api_token = Some(trimmed.to_owned());
                        token_changed = true;
                    }
                }
            } else if clear_api_token {
                creds.api_token = None;
                token_changed = true;
            }

            let next_epoch = if server_changed {
                self.session_epoch.fetch_add(1, Ordering::SeqCst) + 1
            } else {
                self.current_epoch()
            };

            self.store.commit(&state, &creds)?;
            (server_changed, token_changed, next_epoch)
        };

        if server_changed {
            self.stream.stop();
            self.emit(json!({
                "kind": "authChanged",
                "signedIn": false,
                "user": Value::Null,
                "reason": "gatewayChanged",
                "authEpoch": auth_epoch,
            }));
        } else if token_changed {
            self.restart_stream();
        }

        let status = self.status()?;
        self.emit(json!({
            "kind": "configChanged",
            "status": status,
        }));
        Ok(json!({ "status": status }))
    }

    async fn auth_tracked(
        &self,
        is_register: bool,
        payload: Value,
        dispatched: Option<&AtomicBool>,
    ) -> Result<Value> {
        let (start_epoch, base_url, api_token) = {
            let _guard = self.state_lock.lock().unwrap();
            let resolved = self.store.resolve()?;
            let url = resolved.gateway_url.context("BOT_GATEWAY_NOT_CONFIGURED")?;
            (self.current_epoch(), url, resolved.api_token)
        };
        let path = if is_register {
            "/api/v1/auth/register"
        } else {
            "/api/v1/auth/login"
        };

        // 请求头构造可能因凭据含换行而失败；在真正开始发送前，同一命令仍可安全重试。
        let built = self.http()?.build_request(
            Method::POST,
            &base_url,
            path,
            api_token.as_deref(),
            None,
            Some(&payload),
            None,
        )?;
        if let Some(flag) = dispatched {
            flag.store(true, Ordering::Release);
        }
        let resp = match self.http()?.execute(built).await {
            Ok(resp) => resp,
            Err(err) => return Ok(unknown_transport_receipt(err.0, None)),
        };

        if !resp.ok {
            return Ok(json!({
                "ok": false,
                "status": resp.status,
                "error": resp.error.unwrap_or_else(|| format!("HTTP {}", resp.status)),
                "code": resp.code,
            }));
        }

        let token = resp
            .body
            .get("token")
            .and_then(Value::as_str)
            .filter(|t| !t.is_empty())
            .context("INVALID_RESPONSE")?
            .to_owned();
        validate_token(&token)?;
        let user = resp
            .body
            .get("user")
            .cloned()
            .filter(Value::is_object)
            .context("INVALID_RESPONSE")?;
        let claimed = resp
            .body
            .get("claimed")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let committed_epoch = {
            let _guard = self.state_lock.lock().unwrap();
            let current_resolved = self.store.resolve()?;
            // 若登录期间网关地址或认证代际已变更，绝不将旧目标签发的 token 覆盖到新目标/新会话下。
            if self.current_epoch() != start_epoch
                || current_resolved.gateway_url.as_deref() != Some(base_url.as_str())
            {
                return Ok(json!({
                    "ok": false,
                    "status": 409,
                    "code": "stale_auth_response",
                    "error": "网关配置或登录状态已变化，请重新提交",
                }));
            }
            let next_epoch = self.session_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            let (mut creds, _) = self.store.credentials_for_target(Some(&base_url))?;
            creds.session_token = Some(token);
            let mut state = self.store.load_state()?;
            state.user = Some(user.clone());
            self.store.commit(&state, &creds)?;
            next_epoch
        };

        self.restart_stream();
        let status = self.status()?;
        self.emit(json!({
            "kind": "authChanged",
            "signedIn": true,
            "user": user,
            "reason": if is_register { "register" } else { "login" },
            "authEpoch": committed_epoch,
        }));

        Ok(json!({
            "ok": true,
            "status": resp.status,
            "user": user,
            "claimed": claimed,
            "gatewayStatus": status,
        }))
    }

    #[cfg(test)]
    pub(crate) async fn logout(&self) -> Result<Value> {
        self.logout_tracked(None).await
    }

    async fn logout_tracked(&self, dispatched: Option<&AtomicBool>) -> Result<Value> {
        let (base_url, api_token, old_session, logout_epoch) = {
            let _guard = self.state_lock.lock().unwrap();
            let resolved = match self.store.resolve() {
                Ok(resolved) => resolved,
                Err(_) => {
                    // 即使本地 Bot 配置文件损坏也允许显式退出登录：先原子备份损坏文件再清空状态。
                    self.store.quarantine_corrupt_files();
                    self.store.resolve()?
                }
            };
            let next_epoch = self.session_epoch.fetch_add(1, Ordering::SeqCst) + 1;
            let (mut creds, _) = self
                .store
                .credentials_for_target(resolved.gateway_url.as_deref())?;
            let old = creds.session_token.take();
            let mut state = self.store.load_state()?;
            state.user = None;
            if let Some(flag) = dispatched {
                flag.store(true, Ordering::Release);
            }
            self.store.commit(&state, &creds)?;
            (resolved.gateway_url, resolved.api_token, old, next_epoch)
        };

        self.stream.stop();
        // 先本地落盘并立即广播登出事件，避免远端注销耗时期间被后续新登录穿插并误发迟到登出事件。
        self.emit(json!({
            "kind": "authChanged",
            "signedIn": false,
            "user": Value::Null,
            "reason": "logout",
            "authEpoch": logout_epoch,
        }));

        if let (Some(url), Some(tok)) = (base_url, old_session) {
            let _ = self
                .http()?
                .request(
                    Method::POST,
                    &url,
                    "/api/v1/auth/logout",
                    api_token.as_deref(),
                    Some(&tok),
                    None,
                    Some(Duration::from_secs(5)),
                )
                .await;
        }

        let status = self.status()?;
        Ok(json!({
            "ok": true,
            "status": status,
        }))
    }

    pub(crate) async fn proxy_read(&self, raw_path: &str) -> Result<Value> {
        let path = validate_api_path("GET", raw_path)?;
        let (req_epoch, base_url, api_token, session_token) = {
            let _guard = self.state_lock.lock().unwrap();
            let resolved = self.store.resolve()?;
            let url = resolved.gateway_url.context("BOT_GATEWAY_NOT_CONFIGURED")?;
            (
                self.current_epoch(),
                url,
                resolved.api_token,
                resolved.session_token,
            )
        };
        let is_public_check = path.starts_with("/api/v1/auth/check");
        if !is_public_check && session_token.is_none() {
            return Ok(json!({
                "ok": false,
                "status": 401,
                "code": "unauthorized",
                "error": "请先登录账号",
                "body": Value::Null,
            }));
        }
        match self
            .http()?
            .request(
                Method::GET,
                &base_url,
                &path,
                api_token.as_deref(),
                if is_public_check {
                    None
                } else {
                    session_token.as_deref()
                },
                None,
                None,
            )
            .await
        {
            Ok(resp) => {
                // 仅当 Gateway 明确返回用户会话失效码 `unauthorized` 时才清态；Gateway API Token 401 不擦除用户登录态。
                if resp.status == 401
                    && !is_public_check
                    && resp.code.as_deref() == Some("unauthorized")
                {
                    self.handle_session_expired(req_epoch);
                } else if resp.ok
                    && path == "/api/v1/me"
                    && let Some(user) = resp.body.get("user").filter(|v| v.is_object())
                {
                    let _ = self.cache_user_if_current(req_epoch, &base_url, user.clone());
                }
                Ok(json!({
                    "ok": resp.ok,
                    "status": resp.status,
                    "body": resp.body,
                    "error": resp.error,
                    "code": resp.code,
                }))
            }
            Err(err) => Ok(json!({
                "ok": false,
                "status": 0,
                "body": Value::Null,
                "error": err.0,
                "code": "transport_error",
            })),
        }
    }

    async fn proxy_command_tracked(
        &self,
        method_str: &str,
        raw_path: &str,
        body: Option<&Value>,
        expected_auth_epoch: Option<u64>,
        dispatched: Option<&AtomicBool>,
    ) -> Result<Value> {
        let method = match method_str {
            "POST" => Method::POST,
            "PUT" => Method::PUT,
            "PATCH" => Method::PATCH,
            "DELETE" => Method::DELETE,
            _ => anyhow::bail!("INVALID_PARAMS"),
        };
        let path = validate_api_path(method_str, raw_path)?;
        let submitted_secrets = extract_submitted_secrets(&path, body);
        let (req_epoch, base_url, api_token, session_token) = {
            let _guard = self.state_lock.lock().unwrap();
            let current_epoch = self.current_epoch();
            if expected_auth_epoch.is_some_and(|expected| expected != current_epoch) {
                return Ok(json!({
                    "ok": false,
                    "status": 409,
                    "code": "auth_epoch_mismatch",
                    "error": "账号状态已变化，请确认当前账号后重试",
                    "body": Value::Null,
                    "authEpoch": current_epoch,
                }));
            }
            let resolved = self.store.resolve()?;
            let url = resolved.gateway_url.context("BOT_GATEWAY_NOT_CONFIGURED")?;
            (
                current_epoch,
                url,
                resolved.api_token,
                resolved.session_token,
            )
        };
        let Some(session_token) = session_token else {
            return Ok(json!({
                "ok": false,
                "status": 401,
                "code": "unauthorized",
                "error": "请先登录账号",
                "body": Value::Null,
            }));
        };
        let built = self.http()?.build_request(
            method.clone(),
            &base_url,
            &path,
            api_token.as_deref(),
            Some(&session_token),
            body,
            None,
        )?;
        if let Some(flag) = dispatched {
            flag.store(true, Ordering::Release);
        }
        match self.http()?.execute(built).await {
            Ok(resp) => {
                if resp.status == 401 && resp.code.as_deref() == Some("unauthorized") {
                    self.handle_session_expired(req_epoch);
                } else if resp.ok
                    && method == Method::PATCH
                    && path == "/api/v1/me"
                    && let Some(user) = resp.body.get("user").filter(|v| v.is_object())
                    && self.cache_user_if_current(req_epoch, &base_url, user.clone())
                {
                    self.emit(json!({
                        "kind": "authChanged",
                        "signedIn": true,
                        "user": user,
                        "reason": "profileUpdated",
                        "authEpoch": req_epoch,
                    }));
                }
                let (safe_body, safe_error) = if submitted_secrets.is_empty() {
                    (resp.body, resp.error)
                } else {
                    sanitize_credential_response(resp.ok, resp.body, resp.error, &submitted_secrets)
                };
                Ok(json!({
                    "ok": resp.ok,
                    "status": resp.status,
                    "body": safe_body,
                    "error": safe_error,
                    "code": resp.code,
                }))
            }
            Err(err) => {
                let safe_err = if submitted_secrets.is_empty() {
                    err.0
                } else {
                    redact_secrets_in_str(&err.0, &submitted_secrets)
                };
                Ok(unknown_transport_receipt(safe_err, Some("transport_error")))
            }
        }
    }

    pub(crate) fn reconnect_stream(&self) -> Result<Value> {
        self.restart_stream();
        Ok(json!({
            "ok": true,
            "streamState": self.stream.state(),
        }))
    }

    fn cache_user_if_current(&self, expected_epoch: u64, expected_url: &str, user: Value) -> bool {
        let _guard = self.state_lock.lock().unwrap();
        if self.current_epoch() != expected_epoch {
            return false;
        }
        let Ok(resolved) = self.store.resolve() else {
            return false;
        };
        if resolved.gateway_url.as_deref() != Some(expected_url) || resolved.session_token.is_none()
        {
            return false;
        }
        if let Ok(mut state) = self.store.load_state() {
            state.user = Some(user);
            let _ = self.store.save_state(&state);
            return true;
        }
        false
    }

    /// 绑定 `commandId` 的写入去重入口：相同 `commandId` 的重试直接返回原受理回执，不会重复执行远端副作用。
    pub(crate) async fn execute_command_with_id(
        &self,
        command_id: &str,
        params: &Value,
    ) -> Result<Value> {
        if let Some(existing) = self.command_ledger.lock().unwrap().admit(command_id)? {
            return Ok(existing);
        }
        let _in_flight = self.begin_command();
        let admission =
            CommandAdmissionGuard::new(self.command_ledger.clone(), command_id.to_owned());
        let dispatched = admission.dispatched.clone();
        let receipt = match dispatch_tracked(self, "bots.command", params, Some(&dispatched)).await
        {
            Ok(receipt) => receipt,
            Err(_) if dispatched.load(Ordering::Acquire) => admission.interrupted_receipt(),
            Err(error) => return Err(error),
        };
        let envelope = command_envelope(command_id, receipt);
        admission.settle(envelope.clone());
        Ok(envelope)
    }
}

fn unknown_transport_receipt(error: String, code: Option<&str>) -> Value {
    json!({
        "ok": false,
        "status": 0,
        "body": Value::Null,
        "error": error,
        "code": code,
        "submissionUnknown": true,
    })
}

/// 从凭据类接口（如 PAT 绑定）请求体中提取提交的敏感明文，用于脱敏可能回显凭据的上游响应与缓存回执。
fn extract_submitted_secrets(path: &str, body: Option<&Value>) -> Vec<String> {
    let base = path.split('?').next().unwrap_or(path);
    if !base.starts_with("/api/v1/oauth-connectors/") || !base.ends_with("/connect") {
        return Vec::new();
    }
    let Some(token) = body
        .and_then(|v| v.get("token"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        return Vec::new();
    };
    let mut out = vec![token.to_owned()];
    let trimmed = token.trim();
    if trimmed != token {
        out.push(trimmed.to_owned());
    }
    out
}

fn redact_secrets_in_str(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_owned();
    for secret in secrets {
        if secret.len() >= 4 && out.contains(secret.as_str()) {
            out = out.replace(secret.as_str(), "[REDACTED]");
        }
    }
    out
}

fn redact_secrets_in_value(value: Value, secrets: &[String]) -> Value {
    match value {
        Value::String(s) => Value::String(redact_secrets_in_str(&s, secrets)),
        Value::Array(items) => Value::Array(
            items
                .into_iter()
                .map(|item| redact_secrets_in_value(item, secrets))
                .collect(),
        ),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .filter(|(k, _)| {
                    !matches!(
                        k.as_str(),
                        "token" | "accessToken" | "refreshToken" | "privateToken"
                    )
                })
                .map(|(k, v)| (k, redact_secrets_in_value(v, secrets)))
                .collect(),
        ),
        other => other,
    }
}

fn sanitize_credential_response(
    ok: bool,
    body: Value,
    error: Option<String>,
    secrets: &[String],
) -> (Value, Option<String>) {
    let safe_error = error.map(|raw| {
        let redacted = redact_secrets_in_str(&raw, secrets);
        if redacted != raw || redacted.trim().is_empty() {
            "访问令牌验证失败，请确认令牌有效且具备对应权限".to_owned()
        } else {
            redacted
        }
    });
    if !ok {
        // 凭据提交失败时丢弃原始上游响应体，防止反射令牌或敏感响应头进入缓存回执与技术详情。
        return (Value::Null, safe_error);
    }
    (redact_secrets_in_value(body, secrets), safe_error)
}

fn command_envelope(command_id: &str, receipt: Value) -> Value {
    let is_unknown = receipt["submissionUnknown"].as_bool().unwrap_or(false);
    let admission_state = if is_unknown { "unknown" } else { "accepted" };
    json!({
        "commandId": command_id,
        "method": "bots.command",
        "admissionState": admission_state,
        "submissionUnknown": is_unknown,
        "receipt": receipt,
    })
}

pub(crate) struct Bots {
    service: BotGatewayService,
}

impl Bots {
    pub(super) fn unavailable(&self) -> bool {
        self.service.http.is_none()
    }
    #[cfg(test)]
    pub(crate) fn hold_command(&self) -> impl Drop + use<> {
        self.service.begin_command()
    }

    pub(crate) fn load(host_home: &Path) -> Result<Self> {
        let store = GatewayConfigStore::new(host_home);
        let service = BotGatewayService::load(store)?;
        Ok(Self { service })
    }

    pub(crate) fn subscribe_events(&self) -> broadcast::Receiver<Value> {
        self.service.subscribe_events()
    }

    pub(crate) fn in_flight_commands(&self) -> usize {
        self.service.in_flight_commands()
    }

    pub(crate) fn active_session(&self) -> Result<Option<(String, String)>> {
        self.service.active_session()
    }

    pub(crate) fn active_session_with_owner(
        &self,
    ) -> Result<Option<(String, String, String, u64)>> {
        self.service.active_session_with_owner()
    }

    pub(crate) fn current_auth_epoch(&self) -> u64 {
        self.service.current_auth_epoch()
    }

    pub(crate) fn auth_epoch_fence(&self, expected_epoch: u64) -> AuthEpochFence {
        self.service.auth_epoch_fence(expected_epoch)
    }

    pub(crate) fn relay_gateway_info(&self) -> Result<(Option<String>, &'static str, bool)> {
        self.service.relay_gateway_info()
    }
}

/// Host 网关入口（Loopback / Web / GUI）：读直接返回，写按 `commandId` 幂等受理并返回标准回执信封；远端传输中断时透出未知态。
pub(super) async fn gateway(host: &Host, method: &str, request: &Value) -> Result<Value> {
    host.bots.service.http()?;
    let params = &request["params"];
    if method == "bots.read" {
        ensure!(request.get("commandId").is_none(), "INVALID_PARAMS");
        return self::request(host, method, params).await;
    }
    let command = request["commandId"]
        .as_str()
        .filter(|id| !id.is_empty() && id.len() <= 128)
        .context("INVALID_PARAMS")?;
    if let Some(existing) = host.bots.service.settled_command(command) {
        return Ok(existing);
    }
    // Host 进入停止流程后，在写入账本前拒绝新的 bots.command 变更。
    host.admission()?;
    host.bots
        .service
        .execute_command_with_id(command, params)
        .await
}

pub(super) async fn request(host: &Host, method: &str, params: &Value) -> Result<Value> {
    host.bots.service.http()?;
    dispatch(&host.bots.service, method, params).await
}

pub(crate) async fn dispatch(
    service: &BotGatewayService,
    method: &str,
    params: &Value,
) -> Result<Value> {
    dispatch_tracked(service, method, params, None).await
}

async fn dispatch_tracked(
    service: &BotGatewayService,
    method: &str,
    params: &Value,
    dispatched: Option<&AtomicBool>,
) -> Result<Value> {
    let obj = params.as_object().context("INVALID_PARAMS")?;
    let operation = obj
        .get("operation")
        .and_then(Value::as_str)
        .context("INVALID_PARAMS")?;
    let allowed = allowed_fields(operation).context("INVALID_PARAMS")?;
    ensure!(
        if method == "bots.read" {
            READS.contains(&operation)
        } else {
            WRITES.contains(&operation)
        },
        "INVALID_PARAMS"
    );
    ensure!(
        obj.keys()
            .all(|key| key == "operation" || allowed.contains(&key.as_str())),
        "INVALID_PARAMS"
    );

    match operation {
        "status" => service.status(),
        "probe" => {
            service
                .probe(opt_str(params, "gatewayUrl")?, opt_str(params, "apiToken")?)
                .await
        }
        "configureGateway" => {
            let gateway_url = opt_nullable_str(params, "gatewayUrl")?;
            let api_token = opt_str(params, "apiToken")?.map(str::to_owned);
            let clear_api_token = params
                .get("clearApiToken")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            service.configure_gateway(gateway_url, api_token, clear_api_token)
        }
        "login" | "register" => {
            let username = req_str(params, "username")?;
            let password = req_str(params, "password")?;
            let mut payload = json!({
                "username": username.trim(),
                "password": password,
                "clientType": opt_str(params, "clientType")?.unwrap_or("desktop"),
                "deviceName": opt_str(params, "deviceName")?.unwrap_or("AReaL GUI"),
            });
            if operation == "register"
                && let Some(display_name) = opt_str(params, "displayName")?
            {
                payload["displayName"] = json!(display_name.trim());
            }
            if let Some(tz) = opt_str(params, "timezone")?.filter(|s| !s.trim().is_empty()) {
                payload["timezone"] = json!(tz.trim());
            }
            service
                .auth_tracked(operation == "register", payload, dispatched)
                .await
        }
        "logout" => service.logout_tracked(dispatched).await,
        "reconnectStream" => service.reconnect_stream(),
        "request" if method == "bots.read" => {
            let path = req_str(params, "path")?;
            ensure!(
                params.get("method").is_none() && params.get("body").is_none(),
                "INVALID_PARAMS"
            );
            service.proxy_read(path).await
        }
        "request" => {
            let http_method = req_str(params, "method")?;
            let path = req_str(params, "path")?;
            let body = params.get("body");
            let expected_auth_epoch = match params.get("expectedAuthEpoch") {
                None | Some(Value::Null) => None,
                Some(v) => Some(v.as_u64().context("INVALID_PARAMS")?),
            };
            service
                .proxy_command_tracked(http_method, path, body, expected_auth_epoch, dispatched)
                .await
        }
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
}

fn req_str<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 16384 && !s.contains('\0'))
        .context("INVALID_PARAMS")
}

fn opt_str<'a>(params: &'a Value, key: &str) -> Result<Option<&'a str>> {
    match params.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if !s.contains('\0') => Ok(Some(s.as_str())),
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
}

fn opt_nullable_str(params: &Value, key: &str) -> Result<Option<Option<String>>> {
    match params.get(key) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(Value::String(s)) if !s.contains('\0') => Ok(Some(Some(s.clone()))),
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
}
