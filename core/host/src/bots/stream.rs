//! `bot-gateway` `/api/v1/stream` 断线重连 WebSocket 桥接：单连接复用给本机所有 GUI 与共享网页客户端。
use super::store::to_ws_stream_url;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::broadcast;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BotStreamState {
    pub phase: String,
    pub error: String,
}

impl Default for BotStreamState {
    fn default() -> Self {
        Self {
            phase: "disconnected".into(),
            error: String::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StreamTarget {
    pub gateway_url: String,
    pub api_token: Option<String>,
    pub session_token: String,
    pub session_epoch: u64,
}

#[derive(Clone)]
pub(crate) struct GatewayStreamController {
    state: Arc<Mutex<BotStreamState>>,
    generation: Arc<AtomicU64>,
    active_target: Arc<Mutex<Option<StreamTarget>>>,
    task: Arc<Mutex<Option<tokio::task::JoinHandle<()>>>>,
    events: broadcast::Sender<Value>,
}

impl GatewayStreamController {
    pub(crate) fn new(events: broadcast::Sender<Value>) -> Self {
        Self {
            state: Arc::new(Mutex::new(BotStreamState::default())),
            generation: Arc::new(AtomicU64::new(0)),
            active_target: Arc::new(Mutex::new(None)),
            task: Arc::new(Mutex::new(None)),
            events,
        }
    }

    pub(crate) fn state(&self) -> BotStreamState {
        self.state.lock().unwrap().clone()
    }

    pub(crate) fn is_running_for(&self, target: &StreamTarget) -> bool {
        let current = self.active_target.lock().unwrap();
        let has_task = self
            .task
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|h| !h.is_finished());
        has_task && current.as_ref() == Some(target)
    }

    pub(crate) fn stop(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
        *self.active_target.lock().unwrap() = None;
        if let Some(handle) = self.task.lock().unwrap().take() {
            handle.abort();
        }
        self.set_state_unconditional(BotStreamState::default());
    }

    pub(crate) fn connect(
        &self,
        target: StreamTarget,
        on_session_expired: Arc<dyn Fn(u64) + Send + Sync>,
    ) {
        let my_gen = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
        if let Some(handle) = self.task.lock().unwrap().take() {
            handle.abort();
        }
        *self.active_target.lock().unwrap() = Some(target.clone());

        let Ok(rt) = tokio::runtime::Handle::try_current() else {
            return;
        };

        let ws_url = match to_ws_stream_url(&target.gateway_url) {
            Ok(url) => url,
            Err(_) => {
                self.set_state_if_current(
                    my_gen,
                    BotStreamState {
                        phase: "error".into(),
                        error: "Bot 服务地址无效".into(),
                    },
                );
                return;
            }
        };

        let controller = self.clone();
        let handle = rt.spawn(async move {
            let mut backoff = INITIAL_BACKOFF;
            loop {
                if controller.generation.load(Ordering::SeqCst) != my_gen {
                    break;
                }
                controller.set_state_if_current(
                    my_gen,
                    BotStreamState {
                        phase: "connecting".into(),
                        error: String::new(),
                    },
                );

                match connect_once(&ws_url, &target).await {
                    Ok(mut socket) => {
                        backoff = INITIAL_BACKOFF;
                        if controller.generation.load(Ordering::SeqCst) != my_gen {
                            let _ = socket.close(None).await;
                            break;
                        }
                        controller.set_state_if_current(
                            my_gen,
                            BotStreamState {
                                phase: "connected".into(),
                                error: String::new(),
                            },
                        );

                        let (mut writer, mut reader) = socket.split();
                        let disconnect_reason: String = loop {
                            if controller.generation.load(Ordering::SeqCst) != my_gen {
                                let _ = writer.send(Message::Close(None)).await;
                                break String::new();
                            }
                            match reader.next().await {
                                Some(Ok(Message::Text(text))) => {
                                    if controller.generation.load(Ordering::SeqCst) != my_gen {
                                        break String::new();
                                    }
                                    if let Ok(parsed) = serde_json::from_str::<Value>(&text) {
                                        let _ = controller.events.send(json!({
                                            "kind": "gatewayEvent",
                                            "event": parsed,
                                        }));
                                    }
                                }
                                Some(Ok(Message::Ping(payload))) => {
                                    if writer.send(Message::Pong(payload)).await.is_err() {
                                        break "实时连接写入失败".into();
                                    }
                                }
                                Some(Ok(Message::Close(_))) => {
                                    break "实时连接已断开".into();
                                }
                                Some(Ok(_)) => {}
                                Some(Err(err)) => {
                                    break format!("实时连接中断：{err}");
                                }
                                None => {
                                    break "实时连接已关闭".into();
                                }
                            }
                        };

                        if controller.generation.load(Ordering::SeqCst) != my_gen {
                            break;
                        }
                        controller.set_state_if_current(
                            my_gen,
                            BotStreamState {
                                phase: "error".into(),
                                error: disconnect_reason,
                            },
                        );
                    }
                    Err(ConnectOutcome::SessionExpired) => {
                        if controller.generation.load(Ordering::SeqCst) == my_gen {
                            on_session_expired(target.session_epoch);
                        }
                        break;
                    }
                    Err(ConnectOutcome::GatewayTokenInvalid(reason)) => {
                        if controller.generation.load(Ordering::SeqCst) != my_gen {
                            break;
                        }
                        // Gateway API Token 被拒时只报流错误，不擦除用户 session，修正配置后即可恢复。
                        controller.set_state_if_current(
                            my_gen,
                            BotStreamState {
                                phase: "error".into(),
                                error: reason,
                            },
                        );
                        break;
                    }
                    Err(ConnectOutcome::Transient(reason)) => {
                        if controller.generation.load(Ordering::SeqCst) != my_gen {
                            break;
                        }
                        controller.set_state_if_current(
                            my_gen,
                            BotStreamState {
                                phase: "error".into(),
                                error: reason,
                            },
                        );
                    }
                }

                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(MAX_BACKOFF);
            }
        });
        *self.task.lock().unwrap() = Some(handle);
    }

    fn set_state_if_current(&self, expected_gen: u64, next: BotStreamState) {
        if self.generation.load(Ordering::SeqCst) != expected_gen {
            return;
        }
        self.set_state_unconditional(next);
    }

    fn set_state_unconditional(&self, next: BotStreamState) {
        let mut guard = self.state.lock().unwrap();
        if *guard == next {
            return;
        }
        *guard = next.clone();
        drop(guard);
        let _ = self.events.send(json!({
            "kind": "streamStateChanged",
            "state": next,
        }));
    }
}

enum ConnectOutcome {
    SessionExpired,
    GatewayTokenInvalid(String),
    Transient(String),
}

fn cached_tls_client_config() -> Result<Arc<rustls::ClientConfig>, String> {
    static CONFIG: std::sync::OnceLock<Result<Arc<rustls::ClientConfig>, String>> =
        std::sync::OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let certificates = rustls_native_certs::load_native_certs();
            let mut roots = rustls::RootCertStore::empty();
            roots.add_parsable_certificates(certificates.certs);
            if roots.is_empty() {
                return Err("系统未提供可用 TLS 根证书".into());
            }
            let config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .map_err(|err| format!("TLS 配置失败：{err}"))?
            .with_root_certificates(roots)
            .with_no_client_auth();
            Ok(Arc::new(config))
        })
        .clone()
}

async fn connect_once(
    ws_url: &str,
    target: &StreamTarget,
) -> Result<
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>,
    ConnectOutcome,
> {
    // 完整二进制同时链接 ring 和 aws-lc，wss:// 必须显式指定 Rustls ring provider，并缓存系统根证书避免每次重连重扫钥匙串。
    let connector = if ws_url.starts_with("wss://") {
        let config = cached_tls_client_config().map_err(ConnectOutcome::Transient)?;
        Some(tokio_tungstenite::Connector::Rustls(config))
    } else {
        None
    };

    let mut request = ws_url
        .into_client_request()
        .map_err(|err| ConnectOutcome::Transient(format!("无效的流地址：{err}")))?;
    let auth_header = format!("Bearer {}", target.session_token)
        .parse()
        .map_err(|_| ConnectOutcome::SessionExpired)?;
    request.headers_mut().insert("authorization", auth_header);
    if let Some(api_token) = target.api_token.as_deref().filter(|v| !v.is_empty())
        && let Ok(val) = api_token.parse()
    {
        request.headers_mut().insert("x-gateway-token", val);
    }

    let attempt = tokio::time::timeout(
        Duration::from_secs(15),
        tokio_tungstenite::connect_async_tls_with_config(request, None, false, connector),
    )
    .await
    .map_err(|_| ConnectOutcome::Transient("连接 Bot 实时流超时".into()))?;

    match attempt {
        Ok((socket, _)) => Ok(socket),
        Err(tokio_tungstenite::tungstenite::Error::Http(resp)) => {
            if resp.status().as_u16() == 401 {
                let parsed = resp
                    .body()
                    .as_deref()
                    .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok());
                let code = parsed
                    .as_ref()
                    .and_then(|v| v.get("code"))
                    .and_then(Value::as_str);
                // 仅当 Gateway 明确返回用户会话失效码 `unauthorized` 时才清态；
                // `X-Gateway-Token` 被拒时返回无 code 的 401（"invalid gateway token"），绝不误删用户登录态。
                if code == Some("unauthorized") {
                    return Err(ConnectOutcome::SessionExpired);
                }
                let msg = parsed
                    .as_ref()
                    .and_then(|v| v.get("error"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| format!("Bot 服务访问密钥校验失败：{s}"))
                    .unwrap_or_else(|| "Bot 服务访问密钥无效，请检查网关配置".into());
                return Err(ConnectOutcome::GatewayTokenInvalid(msg));
            }
            Err(ConnectOutcome::Transient(format!(
                "实时流握手失败（HTTP {}）",
                resp.status().as_u16()
            )))
        }
        Err(err) => Err(ConnectOutcome::Transient(format!("实时流连接失败：{err}"))),
    }
}
