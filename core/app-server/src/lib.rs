pub mod auth;
mod codex_plugins;
mod connection_transport;
use connection_transport::{ConnectionStop, Disconnect, WireError};
pub mod configuration;
mod delegations;
mod desktop;
mod dynamic_tools;
mod plugin_runtime;
mod processes;
mod rpc_error;
use rpc_error::{map_error, rejected};
mod workgroups;
use areal_engine::{Engine, Error};
mod task_mode;
use areal_protocol::{Input, MAX_FRAME_BYTES, MAX_RESPONSE_BYTES, RpcError, response};
use axum::{
    Router,
    body::Body,
    extract::{
        DefaultBodyLimit, Extension, Path, Query, State, WebSocketUpgrade,
        ws::{Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    sync::Arc,
    time::Duration,
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, broadcast},
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tracing::{Instrument, info_span};

pub fn router(engine: Arc<Engine>) -> Router {
    configured_router(engine, None, None, None, SocketLifetime::default())
}
#[derive(Clone, Default)]
struct SocketLifetime {
    stop: CancellationToken,
    handlers: TaskTracker,
}
fn configured_router(
    engine: Arc<Engine>,
    authentication: Option<auth::Authentication>,
    service: Option<areal_protocol::service::Identity>,
    configuration: Option<Arc<dyn configuration::ModelConfigurationControl>>,
    sockets: SocketLifetime,
) -> Router {
    engine.start_task_scheduler();
    Router::new()
        .route("/", get(upgrade))
        .route("/healthz", get(|| async { "ok" }))
        .route("/areal/service", get(service_identity))
        .route("/areal/blobs/{id}", get(read_blob))
        .route(
            "/areal/blobs",
            axum::routing::post(upload_blob).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route(
            "/readyz",
            get(|State(engine): State<Arc<Engine>>| async move {
                if engine.is_closed() {
                    StatusCode::SERVICE_UNAVAILABLE
                } else {
                    StatusCode::OK
                }
            }),
        )
        .layer(Extension(authentication))
        .layer(Extension(service))
        .layer(Extension(configuration))
        .layer(Extension(sockets))
        .with_state(engine)
}

/// Core 只服务本机进程；浏览器经 Host 发布的网页访问，带 Origin 的请求一律拒绝。
fn from_browser(headers: &HeaderMap) -> bool {
    headers.contains_key(header::ORIGIN)
}

async fn service_identity(
    Extension(authentication): Extension<Option<auth::Authentication>>,
    Extension(service): Extension<Option<areal_protocol::service::Identity>>,
    headers: HeaderMap,
) -> Response {
    if from_browser(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(principal) = authentication.and_then(|auth| auth.authenticate_bearer(&headers)) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !principal.allows(auth::Permission::Observe) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match service {
        Some(identity) => axum::Json(identity).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BlobQuery {
    thread_id: Option<String>,
    call_id: Option<String>,
    item_id: Option<String>,
    turn_id: Option<String>,
    host_generation: Option<String>,
}
async fn read_blob(
    State(engine): State<Arc<Engine>>,
    Extension(authentication): Extension<Option<auth::Authentication>>,
    headers: HeaderMap,
    Query(query): Query<BlobQuery>,
    Path(id): Path<String>,
) -> Response {
    if from_browser(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if query.item_id.is_some() || query.turn_id.is_some() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let bytes = if let Some(authentication) = authentication {
        let Some(principal) = authentication.authenticate_bearer(&headers) else {
            return StatusCode::UNAUTHORIZED.into_response();
        };
        let Some(thread_id) = query.thread_id else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        if !principal.allows(auth::Permission::Observe) || !principal.sees(&thread_id) {
            return StatusCode::FORBIDDEN.into_response();
        }
        engine.thread_blob(&thread_id, &id).await
    } else {
        engine.read_blob(&id).await
    };
    match bytes {
        Ok(bytes) => Response::builder()
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CACHE_CONTROL, "private, immutable")
            .header("x-content-type-options", "nosniff")
            .body(Body::from(bytes))
            .unwrap(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}
async fn upload_blob(
    State(engine): State<Arc<Engine>>,
    Extension(authentication): Extension<Option<auth::Authentication>>,
    headers: HeaderMap,
    Query(query): Query<BlobQuery>,
    bytes: axum::body::Bytes,
) -> Response {
    if from_browser(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let principal = match authentication {
        Some(auth) => match auth.authenticate_bearer(&headers) {
            Some(p) => p,
            None => return StatusCode::UNAUTHORIZED.into_response(),
        },
        None => auth::Principal::embedded(),
    };
    let Some(thread_id) = query.thread_id else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    use areal_protocol::blob::ToolBlobOwner;
    let short = |v: &str| !v.is_empty() && v.len() <= 512;
    let call = match (
        query.call_id,
        query.turn_id,
        query.item_id,
        query.host_generation,
    ) {
        (Some(call_id), None, None, Some(generation)) => Some(ToolBlobOwner::ByCallId {
            call_id,
            generation,
        }),
        (None, Some(turn_id), Some(item_id), Some(generation))
            if short(&turn_id) && short(&item_id) && short(&generation) =>
        {
            Some(ToolBlobOwner::ByItem {
                turn_id,
                item_id,
                generation,
            })
        }
        (None, None, None, None) => None,
        _ => return StatusCode::BAD_REQUEST.into_response(),
    };
    if !principal.sees(&thread_id)
        || !principal.allows(if call.is_some() {
            auth::Permission::Tools
        } else {
            auth::Permission::Interact
        })
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(mime) = headers
        .get(header::CONTENT_TYPE)
        .and_then(|s| s.to_str().ok())
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    match engine
        .upload_blob(
            thread_id,
            principal.id.clone(),
            call,
            mime.into(),
            bytes.to_vec(),
        )
        .await
    {
        Ok(media) => (StatusCode::CREATED, axum::Json(media)).into_response(),
        Err(error) => (
            StatusCode::BAD_REQUEST,
            axum::Json(json!({"error":map_error(error)})),
        )
            .into_response(),
    }
}

pub async fn serve(
    listener: TcpListener,
    engine: Arc<Engine>,
    stop: CancellationToken,
) -> anyhow::Result<()> {
    serve_authenticated(listener, engine, stop, None).await
}

/// 嵌入式调用方须显式选择认证；产品 server 总是传入启动器身份。
pub async fn serve_authenticated(
    listener: TcpListener,
    engine: Arc<Engine>,
    stop: CancellationToken,
    authentication: Option<auth::Authentication>,
) -> anyhow::Result<()> {
    serve_service(listener, engine, stop, authentication, None).await
}

pub async fn serve_service(
    listener: TcpListener,
    engine: Arc<Engine>,
    stop: CancellationToken,
    authentication: Option<auth::Authentication>,
    identity: Option<areal_protocol::service::Identity>,
) -> anyhow::Result<()> {
    serve_service_with_configuration(listener, engine, stop, authentication, identity, None).await
}

pub async fn serve_service_with_configuration(
    listener: TcpListener,
    engine: Arc<Engine>,
    stop: CancellationToken,
    authentication: Option<auth::Authentication>,
    identity: Option<areal_protocol::service::Identity>,
    configuration: Option<Arc<dyn configuration::ModelConfigurationControl>>,
) -> anyhow::Result<()> {
    anyhow::ensure!(
        listener.local_addr()?.ip().is_loopback(),
        "Core listener must bind to loopback"
    );
    let sockets = SocketLifetime {
        stop: stop.child_token(),
        handlers: TaskTracker::new(),
    };
    let result = axum::serve(
        listener,
        configured_router(
            engine,
            authentication,
            identity,
            configuration,
            sockets.clone(),
        ),
    )
    .with_graceful_shutdown(stop.cancelled_owned())
    .await;
    // HTTP 升级之后的连接由独立任务持有 Core。已有连接须实际退出，才能交接目录锁。
    sockets.stop.cancel();
    sockets.handlers.close();
    tokio::time::timeout(Duration::from_secs(2), sockets.handlers.wait())
        .await
        .map_err(|_| anyhow::anyhow!("WebSocket cleanup unconfirmed at shutdown deadline"))?;
    result?;
    Ok(())
}

async fn upgrade(
    State(engine): State<Arc<Engine>>,
    Extension(sockets): Extension<SocketLifetime>,
    Extension(configuration): Extension<Option<Arc<dyn configuration::ModelConfigurationControl>>>,
    Extension(authentication): Extension<Option<auth::Authentication>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    if sockets.stop.is_cancelled() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    if from_browser(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let principal = match authentication {
        Some(authentication) => match authentication.authenticate_bearer(&headers) {
            Some(principal) => principal,
            None => return StatusCode::UNAUTHORIZED.into_response(),
        },
        None => auth::Principal::embedded(),
    };
    // 在 HTTP 返回 101 前登记；若升级失败，Axum 丢弃回调也会释放该凭证。
    let registered = sockets.handlers.token();
    let stop = sockets.stop.child_token();
    ws.max_message_size(MAX_FRAME_BYTES)
        .max_frame_size(MAX_FRAME_BYTES)
        .on_upgrade(move |socket| async move {
            let _registered = registered;
            connection(socket, engine, principal, configuration, stop).await;
        })
        .into_response()
}

struct Connection {
    configuration: Option<Arc<dyn configuration::ModelConfigurationControl>>,
    principal: Arc<auth::Principal>,
    tool_host: Arc<dynamic_tools::ToolHost>,
    initialized: bool,
    experimental_api: bool,
    ready: bool,
    subscriptions: HashMap<String, Subscription>,
    owner_subscription: Option<CancellationToken>,
    suppressed: HashSet<String>,
    tx: connection_transport::OutboundSender,
    stop: ConnectionStop,
    process_connection: areal_engine::desktop::ProcessConnection,
    tasks: TaskTracker,
    delivery: Arc<Mutex<()>>,
    rpc_permits: Arc<tokio::sync::Semaphore>,
}

fn next_delivery_id() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

#[derive(Clone)]
struct Subscription {
    receiver: CancellationToken,
    delivery: CancellationToken,
    delivery_id: u64,
}
impl Subscription {
    fn cancel(&self) {
        self.receiver.cancel();
        self.delivery.cancel();
    }
}

enum Outbound {
    Message(Value),
    Observation {
        value: Value,
        subscription: Subscription,
    },
    Event {
        value: Value,
        subscription: CancellationToken,
        delivery_id: u64,
    },
}

#[derive(Default)]
struct BoundedJson {
    bytes: Vec<u8>,
}

impl std::io::Write for BoundedJson {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > MAX_RESPONSE_BYTES - self.bytes.len() {
            return Err(std::io::Error::other("response exceeds byte limit"));
        }
        let length = self.bytes.len() + bytes.len();
        if length > self.bytes.capacity() {
            let capacity = length
                .max(self.bytes.capacity().saturating_mul(2))
                .min(MAX_RESPONSE_BYTES);
            self.bytes.reserve_exact(capacity - self.bytes.len());
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn encode_outbound(value: &Value) -> Option<String> {
    let mut output = BoundedJson::default();
    serde_json::to_writer(&mut output, value).ok()?;
    String::from_utf8(output.bytes).ok()
}

async fn connection(
    socket: WebSocket,
    engine: Arc<Engine>,
    principal: Arc<auth::Principal>,
    configuration: Option<Arc<dyn configuration::ModelConfigurationControl>>,
    stop: CancellationToken,
) {
    let (sink, mut stream) = socket.split();
    let (tx, rx) = connection_transport::outbound_channel(256);
    let stop = ConnectionStop::with_parent(stop);
    let writer = tokio::spawn(connection_transport::write_connection(
        sink,
        rx,
        stop.clone(),
    ));
    let mut conn = Connection {
        configuration,
        tool_host: dynamic_tools::ToolHost::authenticated(
            tx.clone(),
            stop.clone(),
            principal.id.clone(),
        ),
        principal,
        initialized: false,
        experimental_api: false,
        ready: false,
        owner_subscription: None,
        subscriptions: HashMap::new(),
        suppressed: HashSet::new(),
        tx,
        stop: stop.clone(),
        process_connection: areal_engine::desktop::ProcessConnection::new(stop.token.clone()),
        tasks: TaskTracker::new(),
        delivery: Arc::new(Mutex::new(())),
        rpc_permits: Arc::new(tokio::sync::Semaphore::new(16)),
    };
    loop {
        let message = tokio::select! { biased; _ = stop.token.cancelled() => break, message = stream.next() => message };
        let text = match message {
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Close(frame))) => {
                stop.end(Disconnect::PeerClose(frame.map(|f| f.code)));
                break;
            }
            Some(Ok(_)) => continue,
            Some(Err(e)) => {
                stop.end(Disconnect::Read(WireError::from_axum(e)));
                break;
            }
            None => {
                stop.end(Disconnect::StreamEnded);
                break;
            }
        };
        let request: Value = match serde_json::from_str(&text) {
            Ok(request) => request,
            Err(_) => {
                conn.send(response(
                    Value::Null,
                    Err(RpcError {
                        code: -32700,
                        message: "Parse error".into(),
                        data: Some(json!({"reason":"REQUEST_REJECTED","outcome":{"kind":"rejected"},"recovery":{"kind":"none"}})),
                    }),
                ));
                continue;
            }
        };
        let id = request.get("id").cloned();
        if request.is_object() && request.get("method").is_none() && id.is_some() {
            conn.tool_host.respond(request);
            continue;
        }
        if !request.is_object()
            || request["method"].as_str().is_none()
            || id
                .as_ref()
                .is_some_and(|id| !(id.is_string() || id.is_i64() || id.is_u64()))
        {
            conn.send(response(
                Value::Null,
                Err(RpcError {
                    code: -32600,
                    message: "Invalid request".into(),
                    data: Some(json!({"reason":"REQUEST_REJECTED","outcome":{"kind":"rejected"},"recovery":{"kind":"none"}})),
                }),
            ));
            continue;
        }
        let method = request["method"].as_str().unwrap();
        if id.is_none() {
            if method == "initialized" && conn.initialized && !conn.ready {
                if request["params"]["toolCallbackItemId"] == true {
                    conn.tool_host.enable_callback_item_id();
                }
                if conn.principal.thread_ids.is_none()
                    && conn.principal.allows(auth::Permission::Observe)
                {
                    conn.forward("model-catalog", engine.subscribe_model_catalog());
                }
                conn.ready = true;
            }
            continue;
        }
        let params = request
            .get("params")
            .filter(|p| !p.is_null())
            .cloned()
            .unwrap_or(json!({}));
        if !conn.principal.token.is_empty()
            && params
                .get("input")
                .and_then(Value::as_array)
                .is_some_and(|input| {
                    input
                        .iter()
                        .any(|v| matches!(v["type"].as_str(), Some("localImage" | "localAudio")))
                })
        {
            conn.send(response(id.unwrap(),Err(RpcError::invalid("authenticated clients must upload media; host filesystem paths are not accepted"))));
            continue;
        }
        // Native selection imports require the authenticated desktop host.
        if matches!(
            method,
            "areal/mcp/form/resource/prepare" | "areal/mcp/form/resource/stage"
        ) && (conn.principal.id != "desktop-owner" || conn.principal.token.is_empty())
        {
            conn.send(response(
                id.unwrap(),
                Err(RpcError {
                    code: -32003,
                    message: "authenticated native selection host required".into(),
                    data: Some(json!({"reason":"REQUEST_REJECTED","outcome":{"kind":"rejected"},"recovery":{"kind":"none"}})),
                }),
            ));
            continue;
        }
        let project_permission = (method == "areal/interaction/respond"
            && params["decision"] == "allowProject")
            || method.starts_with("areal/permissions/")
            || method.starts_with("areal/plugin/")
            || codex_plugins::METHODS.contains(&method)
            || plugin_runtime::METHODS.contains(&method);
        if (method == "areal/thread/tools/set" && !conn.principal.allows(auth::Permission::Tools))
            || (project_permission
                && (!conn.principal.allows(auth::Permission::Manage)
                    || conn.principal.thread_ids.is_some()))
            || !conn.principal.allows(auth::permission(method))
            || ["threadId", "parentThreadId", "sourceThreadId"]
                .iter()
                .any(|key| {
                    params
                        .get(key)
                        .and_then(Value::as_str)
                        .is_some_and(|thread| !conn.principal.sees(thread))
                })
        {
            conn.send(response(
                id.unwrap(),
                Err(RpcError {
                    code: -32003,
                    message: "permission denied".into(),
                    data: Some(json!({"reason":"REQUEST_REJECTED","outcome":{"kind":"rejected"},"recovery":{"kind":"none"}})),
                }),
            ));
            continue;
        }
        if method == "plugin/search" && !conn.experimental_api {
            conn.send(response(
                id.unwrap(),
                Err(RpcError {
                    code: -32600,
                    message: "plugin/search requires experimentalApi capability".into(),
                    data: Some(json!({"reason":"REQUEST_REJECTED","outcome":{"kind":"rejected"},"recovery":{"kind":"none"}})),
                }),
            ));
            continue;
        }
        if conn.principal.thread_ids.is_some()
            && (method == "thread/start"
                || method == "areal/thread/start"
                || method == "areal/thread/fork"
                || method == "areal/side/start"
                || method == "areal/side/create"
                || method.starts_with("areal/workgroup/")
                || method.starts_with("areal/workflow/start"))
        {
            conn.send(response(
                id.unwrap(),
                Err(RpcError {
                    code: -32010,
                    message: "scoped principals cannot create conversations".into(),
                    data: Some(json!({"reason":"SCOPED_PRINCIPAL_UNSUPPORTED","retryable":false,"outcome":{"kind":"rejected"},"recovery":{"kind":"none"}})),
                }),
            ));
            continue;
        }
        // Long waits and snapshot creation must not block cancellation/steering
        // on this same WebSocket. Bound independently from subscriptions.
        if conn.ready
            && (method.starts_with("areal/execution/")
                || method == "areal/agent/delegate"
                || method.starts_with("areal/workgroup/")
                || processes::METHODS.contains(&method)
                || method == "areal/provider/probe"
                || method.starts_with("areal/workflow/")
                || codex_plugins::METHODS.contains(&method)
                || plugin_runtime::METHODS.contains(&method)
                || method.starts_with("areal/plugin/")
                || method.starts_with("areal/mcp/")
                || method.starts_with("areal/server/")
                || method == "areal/host/status"
                || method == "areal/agent/wait"
                || method == "areal/context/compact"
                || matches!(
                    method,
                    "areal/thread/fork"
                        | "areal/side/start"
                        | "areal/side/create"
                        | "areal/side/close"
                        | "areal/conversation/history"
                        | "areal/side/context/read"
                        | "areal/task/create"
                        | "areal/task/draft"
                        | "turn/interrupt"
                        | "turn/steer"
                        | "areal/queue/steer"
                ))
        {
            let control = matches!(
                method,
                "areal/execution/cancel"
                    | "areal/execution/read"
                    | "areal/execution/trace"
                    | "areal/execution/traceResult"
                    | "areal/execution/list"
                    | "areal/workgroup/cancel"
                    | "areal/workgroup/read"
                    | "areal/workgroup/list"
                    | "areal/workgroup/policy"
                    | "areal/process/terminate"
                    | "areal/process/get"
                    | "areal/process/list"
                    | "areal/server/status"
                    | "areal/host/status"
                    | "areal/server/modelConfiguration/read"
                    | "turn/interrupt"
                    | "areal/side/close"
                    | "areal/mcp/forms/list"
                    | "areal/mcp/form/respond"
                    | "areal/mcp/form/resource/prepare"
                    | "areal/mcp/form/resource/stage"
                    | "areal/mcp/form/resource/release"
                    | "areal/plugin/hooks/configure"
            );
            if !control && conn.rpc_permits.available_permits() <= 4 {
                conn.send(response(
                    id.unwrap(),
                    Err(RpcError::invalid(
                        "workgroup execution/wait capacity reached; control slots are reserved",
                    )),
                ));
                continue;
            }
            let Ok(permit) = conn.rpc_permits.clone().try_acquire_owned() else {
                conn.send(response(
                    id.unwrap(),
                    Err(RpcError::invalid("too many in-flight workgroup requests")),
                ));
                continue;
            };
            let method = method.to_owned();
            let identity = conn.principal.id.clone();
            let principal = conn.principal.clone();
            let configuration = conn.configuration.clone();
            let engine = engine.clone();
            let tx = conn.tx.clone();
            let stop = conn.stop.clone();
            let process_connection = conn.process_connection.clone();
            let id = id.unwrap();
            conn.tasks.spawn(async move {
                let _permit = permit;
                let durable_write = matches!(
                    method.as_str(),
                    "areal/thread/fork"
                        | "areal/side/start"
                        | "areal/side/create"
                        | "areal/side/close"
                        | "areal/task/create"
                        | "areal/task/draft"
                );
                // 装箱各分发分支，避免 2 MiB Linux 调试栈上单个连接任务帧过大。
                let dispatch = async {
                    check_side_policy(&engine, &method, &params).await?;
                    if matches!(method.as_str(), "areal/task/create" | "areal/task/draft") {
                        Box::pin(task_mode::dispatch(&engine, &principal, &method, params)).await
                    } else if configuration::METHODS.contains(&method.as_str()) {
                        Box::pin(configuration::dispatch(
                            configuration,
                            &principal,
                            &method,
                            params,
                        ))
                        .await
                    } else if method == "areal/host/status" {
                        Box::pin(read_host_status(&engine, &principal, params)).await
                    } else if method == "turn/interrupt" {
                        Box::pin(interrupt(&engine, params)).await
                    } else if method == "turn/steer" {
                        Box::pin(steer_request(&engine, &identity, params)).await
                    } else if method == "areal/side/create" {
                        let can_inherit_browser = principal.id == "desktop-owner"
                            && principal.allows(auth::Permission::Interact)
                            && principal.allows(auth::Permission::Tools)
                            && principal.thread_ids.is_none();
                        Box::pin(desktop::create_side(
                            &engine,
                            &identity,
                            params,
                            can_inherit_browser,
                        ))
                        .await
                    } else if plugin_runtime::METHODS.contains(&method.as_str()) {
                        Box::pin(plugin_runtime::dispatch(
                            &engine, &identity, &method, params,
                        ))
                        .await
                    } else if codex_plugins::METHODS.contains(&method.as_str()) {
                        Box::pin(codex_plugins::dispatch(&engine, &identity, &method, params)).await
                    } else if delegations::METHODS.contains(&method.as_str()) {
                        Box::pin(delegations::dispatch(&engine, &method, params)).await
                    } else if processes::METHODS.contains(&method.as_str()) {
                        Box::pin(processes::dispatch(
                            &engine,
                            &identity,
                            process_connection,
                            &method,
                            params,
                        ))
                        .await
                    } else if desktop::METHODS.contains(&method.as_str()) {
                        Box::pin(desktop::dispatch_with_budget(
                            &engine,
                            &identity,
                            &method,
                            params,
                            response_overhead(&id),
                        ))
                        .await
                    } else {
                        Box::pin(workgroups::dispatch(engine, &identity, &method, params)).await
                    }
                };
                // 已通过容量检查的持久写入必须进入 Core 的受理门；响应丢失不撤销它。
                let result = if durable_write {
                    dispatch.await
                } else {
                    tokio::select! { biased; _=stop.token.cancelled()=>return, value=dispatch=>value }
                };
                stop.enqueue(&tx, Outbound::Message(response(id, result)));
            });
            continue;
        }
        if let Err(error) = check_side_policy(&engine, method, &params).await {
            conn.send(response(id.unwrap(), Err(error)));
            continue;
        }
        let delivery = conn.delivery.clone();
        let _delivery = delivery.lock().await;
        // 装箱分发 future，避免真实连接循环与单元测试在 2 MiB 调试栈上溢出。
        let result = Box::pin(conn.dispatch_response(
            &engine,
            method,
            params,
            response_overhead(id.as_ref().unwrap()),
        ))
        .instrument(info_span!(
            "rpc.request",
            rpc.system = "jsonrpc",
            rpc.method = method
        ))
        .await;
        let observation = if matches!(method, "thread/resume" | "areal/thread/observe") {
            result
                .as_ref()
                .ok()
                .and_then(|result| result["thread"]["id"].as_str())
                .and_then(|id| conn.subscriptions.get(id))
                .cloned()
        } else {
            None
        };
        let value = response(id.unwrap(), result);
        if let Some(subscription) = observation {
            conn.stop.enqueue(
                &conn.tx,
                Outbound::Observation {
                    value,
                    subscription,
                },
            );
        } else {
            conn.send(value);
        }
    }
    conn.tasks.close();
    conn.tasks.wait().await;
    if let Err(error) = engine
        .close_connection_processes(conn.process_connection)
        .await
    {
        tracing::warn!(%error, "connection process cleanup remains unconfirmed");
    }
    let _ = writer.await;
}

// Side 策略仍在调用 Core 前验证；已允许的方法无需读取目标状态锁。
async fn check_side_policy(engine: &Engine, method: &str, params: &Value) -> Result<(), RpcError> {
    if !matches!(
        method,
        "thread/read"
            | "thread/resume"
            | "areal/thread/observe"
            | "turn/start"
            | "areal/turn/start"
            | "turn/interrupt"
            | "areal/side/context/read"
            | "areal/conversation/history"
            | "areal/tool/acknowledge"
            | "areal/context/read"
            | "areal/thread/configure"
            | "areal/thread/prediction"
            | "areal/thread/archive"
            | "areal/conversation/unarchive"
            | "areal/request/read"
    ) && let Some(thread_id) = params
        .get("threadId")
        .or_else(|| params.get("parentThreadId"))
        .and_then(Value::as_str)
        && engine
            .read(thread_id, false)
            .await
            .is_ok_and(|thread| thread.is_read_only_side())
    {
        return Err(RpcError {
            code: -32010,
            message: "Side conversations cannot use this method".into(),
            data: Some(
                json!({"reason":"SIDE_POLICY_VIOLATION","retryable":false,"outcome":{"kind":"rejected"},"recovery":{"kind":"none"}}),
            ),
        });
    }
    Ok(())
}
async fn interrupt(engine: &Arc<Engine>, params: Value) -> Result<Value, RpcError> {
    let p: areal_protocol::desktop::TurnInterrupt = parse(params)?;
    engine
        .interrupt_guarded(&p.thread_id, &p.turn_id, p.admission_guard)
        .await
        .map_err(control_mutation_error)
        .map_err(map_error)?;
    Ok(json!({}))
}

impl Connection {
    async fn conversation_list(&self, engine: &Engine, params: Value) -> Result<Value, RpcError> {
        let p: ConversationList = parse(params)?;
        let view = p.view.as_deref().unwrap_or("main");
        if !matches!(view, "main" | "side" | "all") {
            return Err(RpcError::invalid("view must be main, side or all"));
        }
        let limit = p.limit.unwrap_or(30);
        if !(1..=100).contains(&limit) {
            return Err(RpcError::invalid("limit must be 1..100"));
        }
        if p.source_thread_id.is_some() && view == "main" {
            return Err(RpcError::invalid(
                "sourceThreadId requires side or all view",
            ));
        }
        if let Some(source) = &p.source_thread_id
            && !self.principal.sees(source)
        {
            return Err(RpcError {
                code: -32003,
                message: "permission denied".into(),
                data: None,
            });
        }
        let filter = format!(
            "{}\0{}\0{}\0{}",
            self.principal.id,
            view,
            p.source_thread_id.as_deref().unwrap_or(""),
            p.include_archived.unwrap_or(false)
        );
        let digest = format!("{:x}", Sha256::digest(filter.as_bytes()));
        let after: Option<(i64, String)> = p
            .cursor
            .as_deref()
            .map(|cursor| {
                let bytes = URL_SAFE_NO_PAD
                    .decode(cursor)
                    .map_err(|_| RpcError::invalid("invalid conversation cursor"))?;
                let saved: ConversationCursor = serde_json::from_slice(&bytes)
                    .map_err(|_| RpcError::invalid("invalid conversation cursor"))?;
                if saved.filter != digest {
                    return Err(RpcError::invalid(
                        "conversation cursor does not match filter or identity",
                    ));
                }
                Ok((saved.created_at, saved.id))
            })
            .transpose()?;
        let filter = areal_engine::ConversationFilter {
            view: match view {
                "main" => areal_engine::ConversationView::Main,
                "side" => areal_engine::ConversationView::Side,
                _ => areal_engine::ConversationView::All,
            },
            include_archived: p.include_archived.unwrap_or(false),
            source_thread_id: p.source_thread_id.clone(),
        };
        let (data, next) = engine
            .list_conversations(
                after.as_ref(),
                limit,
                self.principal.thread_ids.as_ref(),
                &filter,
            )
            .await
            .map_err(map_error)?;
        let next_cursor = next.map(|(created_at, id)| {
            URL_SAFE_NO_PAD.encode(
                serde_json::to_vec(&ConversationCursor {
                    filter: digest,
                    created_at,
                    id,
                })
                .expect("cursor serializes"),
            )
        });
        Ok(json!({"data":data,"nextCursor":next_cursor}))
    }
    fn send(&self, value: Value) {
        if value["method"]
            .as_str()
            .is_some_and(|m| self.suppressed.contains(m))
        {
            return;
        }
        // 丢失协议消息后不能继续伪装为完整流；关闭连接，由客户端重新读取历史。
        self.stop.enqueue(&self.tx, Outbound::Message(value));
    }
    async fn subscribe(&mut self, engine: &Engine, id: &str) -> Result<(), RpcError> {
        if self.subscriptions.contains_key(id) {
            return Ok(());
        }
        if self.subscriptions.len() >= 128 {
            return Err(RpcError {
                code: -32001,
                message: "subscription limit reached; use areal/subscription/remove".into(),
                data: None,
            });
        }
        let events = engine.subscribe(id).await.map_err(map_error)?;
        self.forward(id, events);
        Ok(())
    }
    fn forward(&mut self, id: &str, events: broadcast::Receiver<Value>) {
        self.forward_authorized(id, events, None);
    }
    fn forward_authorized(
        &mut self,
        id: &str,
        mut events: broadcast::Receiver<Value>,
        task_engine: Option<std::sync::Weak<Engine>>,
    ) {
        let task_filter = id.strip_prefix("task:").map(str::to_owned);
        let principal = self.principal.clone();
        let subscription = self.stop.token.child_token();
        let (queued_delivery, delivery_id) = self
            .subscriptions
            .get(id)
            .filter(|old| !old.delivery.is_cancelled())
            .map(|old| (old.delivery.clone(), old.delivery_id))
            .unwrap_or_else(|| (self.stop.token.child_token(), next_delivery_id()));
        if let Some(old) = self.subscriptions.insert(
            id.to_owned(),
            Subscription {
                receiver: subscription.clone(),
                delivery: queued_delivery.clone(),
                delivery_id,
            },
        ) {
            // 已入发送FIFO的旧事件先于新快照；替换只停止接收，显式remove才撤销交付。
            old.receiver.cancel();
        }
        let tx = self.tx.clone();
        let stop = self.stop.clone();
        let suppressed = self.suppressed.clone();
        let delivery = self.delivery.clone();
        self.tasks.spawn(async move {
            loop {
                let event = tokio::select! { biased; _ = subscription.cancelled() => break, event = events.recv() => event };
                match event {
                    Ok(event) => {
                        if task_filter.as_ref().is_some_and(|id| event["params"]["taskId"].as_str()!=Some(id)) { continue; }
                        if let Some(task_id)=&task_filter {
                            let Some(engine)=task_engine.as_ref().and_then(|weak|weak.upgrade()) else {queued_delivery.cancel();subscription.cancel();break;};
                            if !engine.task_visible(task_id,principal.thread_ids.as_ref()).await.unwrap_or(false) {queued_delivery.cancel();subscription.cancel();break;}
                        }
                        if event["method"].as_str().is_some_and(|m| suppressed.contains(m)) { continue; }
                        let _delivery = delivery.lock().await;
                        if subscription.is_cancelled() { break; }
                        if !stop.enqueue(&tx, Outbound::Event { value: event, subscription: queued_delivery.clone(), delivery_id }) { break; }
                    }
                    Err(e) => { stop.end(e.into()); break; }
                }
            }
        });
    }
    fn forward_owner(
        &mut self,
        generation: String,
        mut events: broadcast::Receiver<Arc<areal_protocol::tasks::OwnerInvalidation>>,
    ) {
        let subscription = self.stop.token.child_token();
        let delivery_id = next_delivery_id();
        if let Some(old) = self.owner_subscription.replace(subscription.clone()) {
            old.cancel();
        }
        let tx = self.tx.clone();
        let stop = self.stop.clone();
        let delivery = self.delivery.clone();
        self.tasks.spawn(async move {
            loop {
                let event = tokio::select! { biased; _ = subscription.cancelled() => break, event = events.recv() => event };
                let _delivery = delivery.lock().await;
                if subscription.is_cancelled() { break; }
                let value = match event {
                    Ok(event) => json!({"jsonrpc":"2.0","method":"areal/owner/invalidated","params":event.as_ref()}),
                    Err(_) => {
                        stop.enqueue(&tx, Outbound::Message(json!({"jsonrpc":"2.0","method":"areal/owner/resetRequired","params":{"generation":generation}})));
                        subscription.cancel();
                        break;
                    }
                };
                if !stop.enqueue(&tx, Outbound::Event { value, subscription: subscription.clone(), delivery_id }) { break; }
            }
        });
    }
    #[cfg(test)]
    async fn dispatch(
        &mut self,
        engine: &Arc<Engine>,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcError> {
        Box::pin(self.dispatch_response(engine, method, params, 0)).await // 装箱：future 很大，连着 await 会撑爆测试线程栈
    }
    async fn dispatch_response(
        &mut self,
        engine: &Arc<Engine>,
        method: &str,
        mut params: Value,
        response_overhead: usize,
    ) -> Result<Value, RpcError> {
        if method == "initialize" {
            if self.initialized {
                return Err(RpcError::invalid("Already initialized"));
            }
            let p: Initialize = parse(params)?;
            if p.client_info.name.is_empty() || p.client_info.version.is_empty() {
                return Err(RpcError::invalid("client name and version required"));
            }
            if let Some(c) = p.capabilities {
                self.experimental_api = c.experimental_api;
                self.suppressed = c
                    .opt_out_notification_methods
                    .unwrap_or_default()
                    .into_iter()
                    .collect();
            }
            self.initialized = true;
            return Ok(
                json!({"userAgent": "areal-core/0.1.0", "platformFamily": std::env::consts::FAMILY,
                "platformOs": std::env::consts::OS, "codexHome": engine.data_dir(), "toolCallbackItemId":true, "interactionRead":true}),
            );
        }
        if !self.ready {
            return Err(rejected(
                RpcError::invalid("Not initialized"),
                "NOT_INITIALIZED",
            ));
        }
        if method == "areal/work/overview" {
            return engine
                .work_overview(self.principal.thread_ids.as_ref(), parse(params)?)
                .await
                .map(|page| json!(page))
                .map_err(map_error);
        }
        if method == "areal/task/tools/ready" {
            let request: areal_protocol::tasks::TaskToolsReady = parse(params)?;
            if self.principal.thread_ids.is_some()
                || !self.principal.allows(auth::Permission::Manage)
                || !self.principal.allows(auth::Permission::Tools)
            {
                return Err(RpcError {
                    code: -32003,
                    message: "unrestricted desktop host permission required".into(),
                    data: None,
                });
            }
            engine
                .register_schedule_tools(request, self.tool_host.clone())
                .await
                .map_err(map_error)?;
            return Ok(json!({"ready":true}));
        }
        if method == "areal/task/host/ready" {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Ready {
                #[serde(default)]
                prepare_create: bool,
                #[serde(default)]
                recovered_at: u64,
            }
            let ready: Ready = parse(params)?;
            let cutoff = i64::try_from(ready.recovered_at)
                .map_err(|_| RpcError::invalid("invalid recovery timestamp"))?;
            if self.principal.thread_ids.is_some()
                || !self.principal.allows(auth::Permission::Manage)
                || !self.principal.allows(auth::Permission::Tools)
            {
                return Err(RpcError {
                    code: -32003,
                    message: "unrestricted desktop host permission required".into(),
                    data: None,
                });
            }
            engine
                .register_schedule_host_session(
                    self.tool_host.clone(),
                    ready.prepare_create,
                    cutoff,
                )
                .await
                .map_err(map_error)?;
            return Ok(json!({"ready":true}));
        }
        if method == "areal/host/status" {
            return read_host_status(engine, &self.principal, params).await;
        }
        if task_mode::METHODS.contains(&method) {
            if matches!(method, "areal/owner/watch" | "areal/owner/unwatch") {
                task_mode::authorize_owner(&self.principal)?;
                if params.as_object().is_none_or(|p| !p.is_empty()) {
                    return Err(RpcError::invalid("owner watch accepts an empty object"));
                }
                if method == "areal/owner/unwatch" {
                    if let Some(old) = self.owner_subscription.take() {
                        old.cancel();
                    }
                    return Ok(json!({"removed":true}));
                }
                let (snapshot, events) = engine.owner_watch();
                self.forward_owner(snapshot.generation.clone(), events);
                return Ok(json!(snapshot));
            }
            if matches!(method, "areal/task/subscribe" | "areal/task/unsubscribe") {
                let p: areal_protocol::tasks::TaskTarget = parse(params)?;
                task_mode::authorize(engine, &self.principal, &p.task_id).await?;
                let key = format!("task:{}", p.task_id);
                if method == "areal/task/unsubscribe" {
                    if let Some(token) = self.subscriptions.remove(&key) {
                        token.cancel();
                    }
                    return Ok(json!({"removed":true}));
                }
                if !self.subscriptions.contains_key(&key) && self.subscriptions.len() >= 128 {
                    return Err(RpcError::invalid("subscription limit reached"));
                }
                let (snapshot, events) = engine
                    .task_snapshot_and_subscribe_for_threads(
                        &p.task_id,
                        self.principal.thread_ids.as_ref(),
                    )
                    .await
                    .map_err(map_error)?;
                if !engine
                    .task_visible(&p.task_id, self.principal.thread_ids.as_ref())
                    .await
                    .map_err(map_error)?
                {
                    return Err(RpcError {
                        code: -32003,
                        message: "task permission changed".into(),
                        data: None,
                    });
                }
                self.forward_authorized(&key, events, Some(Arc::downgrade(engine)));
                return Ok(snapshot);
            }
            return task_mode::dispatch(engine, &self.principal, method, params).await;
        }
        if configuration::METHODS.contains(&method) {
            return configuration::dispatch(
                self.configuration.clone(),
                &self.principal,
                method,
                params,
            )
            .await;
        }
        if method == "areal/conversation/list" {
            return self.conversation_list(engine, params).await;
        }
        if plugin_runtime::METHODS.contains(&method) {
            return plugin_runtime::dispatch(engine, &self.principal.id, method, params).await;
        }
        if codex_plugins::METHODS.contains(&method) {
            return codex_plugins::dispatch(engine, &self.principal.id, method, params).await;
        }
        if method == "areal/request/read" && params.get("taskId").is_some() {
            return engine
                .task_run_now_receipt_for_threads(
                    &self.principal.id,
                    parse(params)?,
                    self.principal.thread_ids.as_ref(),
                )
                .await
                .map_err(map_error);
        }
        if desktop::METHODS.contains(&method) && method != "areal/thread/start" {
            if matches!(method, "areal/turn/start" | "areal/turn/enqueue") {
                let p: areal_protocol::desktop::TurnStart = parse(params.clone())?;
                self.subscribe(engine, &p.thread_id).await?;
            }
            if method == "areal/turn/submit" {
                let p: areal_protocol::desktop::TurnSubmitParams = parse(params.clone())?;
                self.subscribe(engine, &p.submission.thread_id).await?;
            }
            let scoped_request_search =
                method == "areal/request/read" && self.principal.thread_ids.is_some();
            let mut result = desktop::dispatch_with_budget(
                engine,
                &self.principal.id,
                method,
                params,
                response_overhead,
            )
            .await?;
            if scoped_request_search {
                // 项目级受理证明不能绕过现有 Thread 可见范围。
                result.as_object_mut().unwrap().remove("creationAdmission");
            }
            if scoped_request_search
                && let Some(data) = result.get_mut("data").and_then(Value::as_array_mut)
            {
                let visible_tasks: std::collections::HashSet<String> = engine
                    .task_list_for_threads(self.principal.thread_ids.as_ref())
                    .await
                    .map_err(map_error)?
                    .into_iter()
                    .map(|task| task.id)
                    .collect();
                data.retain(|entry| {
                    if let Some(task_id) = entry["taskId"].as_str() {
                        visible_tasks.contains(task_id)
                    } else {
                        entry["threadId"]
                            .as_str()
                            .is_some_and(|id| self.principal.sees(id))
                    }
                });
            }
            return Ok(result);
        }
        // Ephemerality belongs to the stream-owned store. A durable service must
        // never accept this promise, even when the caller asks for it.
        let ephemeral =
            matches!(method, "thread/start" | "areal/thread/start") && params["ephemeral"] == true;
        if ephemeral {
            if std::env::var_os("AREAL_EPHEMERAL_DATA_DIR").as_deref()
                != Some(engine.data_dir().as_os_str())
            {
                return Err(RpcError::invalid(
                    "ephemeral thread requires an ephemeral project stream",
                ));
            }
            params.as_object_mut().unwrap().remove("ephemeral");
        }
        match method {
            "areal/thread/tools/set" => {
                let request = parse(params)?;
                let result = engine
                    .set_thread_tools(request, self.tool_host.clone())
                    .await
                    .map_err(control_mutation_error)
                    .map_err(map_error)?;
                Ok(json!(result))
            }
            "areal/thread/tools/attach"
            | "areal/thread/swarm/attach"
            | "areal/thread/swarm/detach" => {
                if self.principal.id != "desktop-owner"
                    || !self.principal.allows(auth::Permission::Interact)
                    || !self.principal.allows(auth::Permission::Tools)
                    || self.principal.thread_ids.is_some()
                {
                    return Err(RpcError {
                        code: -32003,
                        message: "trusted desktop tool host required".into(),
                        data: None,
                    });
                }
                // 仅供 Host 专用连接绑定，不向桌面客户端发布 Swarm 能力。
                if method != "areal/thread/tools/attach" {
                    #[derive(Deserialize)]
                    #[serde(rename_all = "camelCase", deny_unknown_fields)]
                    struct AttachSwarm {
                        thread_id: String,
                        tools: Vec<areal_protocol::ToolDefinition>,
                    }
                    let (id, tools) = if method == "areal/thread/swarm/attach" {
                        let p: AttachSwarm = parse(params)?;
                        (p.thread_id, Some(p.tools))
                    } else {
                        (parse::<ThreadId>(params)?.thread_id, None)
                    };
                    return engine
                        .bind_swarm_host(
                            &id,
                            self.tool_host.clone(),
                            self.tool_host.sequence,
                            tools,
                        )
                        .await
                        .map_err(map_error);
                }
                let request: areal_protocol::desktop::AttachBrowserTools = parse(params)?;
                engine
                    .attach_browser_tools(
                        self.principal.id.clone(),
                        request,
                        self.tool_host.clone(),
                    )
                    .await
                    .map_err(|error| map_error(atomic_mutation_error(error)))
            }
            "areal/thread/start" => {
                let p: areal_protocol::desktop::ThreadStart = parse(params)?;
                if self.subscriptions.len() >= 128 {
                    return Err(RpcError {
                        code: -32001,
                        message:
                            "subscription limit reached; unsubscribe before creating another thread"
                                .into(),
                        data: None,
                    });
                }
                if !p.dynamic_tools.is_empty() && !self.principal.allows(auth::Permission::Tools) {
                    return Err(RpcError {
                        code: -32003,
                        message: "tool host permission required".into(),
                        data: None,
                    });
                }
                let request_id = p.request_id.clone();
                let first_input = p.first_input.is_some();
                let mut thread = engine
                    .create_configured(self.principal.id.clone(), p, self.tool_host.clone())
                    .await
                    .map_err(map_error)?;
                thread.ephemeral = ephemeral;
                self.subscribe(engine, &thread.id).await?;
                self.send(areal_protocol::notification(
                    "thread/started",
                    json!({"thread":thread}),
                ));
                let turn = first_input
                    .then(|| {
                        thread
                            .desktop
                            .as_ref()
                            .and_then(|data| {
                                data.receipts.iter().find(|receipt| {
                                    receipt.identity == self.principal.id
                                        && receipt.request_id == request_id
                                        && receipt.method == "areal/thread/start"
                                })
                            })
                            .and_then(|receipt| receipt.result["turnId"].as_str())
                            .and_then(|turn_id| thread.turns.iter().find(|turn| turn.id == turn_id))
                            .cloned()
                    })
                    .flatten();
                let mut result = thread_result(engine, thread);
                if let Some(turn) = turn {
                    result["turn"] = json!(turn);
                }
                Ok(result)
            }
            "areal/capabilities" => {
                use areal_protocol::desktop::{
                    API_VERSION, METHODS, NOTIFICATIONS, SERVER_REQUESTS,
                };
                let p: areal_protocol::desktop::CapabilitiesRequest = parse(params)?;
                if p.api_version
                    .as_deref()
                    .is_some_and(|version| version != API_VERSION)
                {
                    return Err(RpcError::invalid("unsupported AReaL API version"));
                }
                let mut methods = METHODS.to_vec();
                if !self.principal.allows(auth::Permission::Interact)
                    || !self.principal.allows(auth::Permission::Tools)
                {
                    methods.retain(|method| *method != "areal/thread/tools/set");
                }
                let can_attach_browser = self.principal.id == "desktop-owner"
                    && self.principal.allows(auth::Permission::Interact)
                    && self.principal.allows(auth::Permission::Tools)
                    && self.principal.thread_ids.is_none();
                if !can_attach_browser {
                    methods.retain(|method| *method != "areal/thread/tools/attach");
                }
                if self.configuration.is_some() && configuration::authorized(&self.principal) {
                    methods.extend_from_slice(configuration::METHODS);
                }
                methods.extend_from_slice(desktop::METHODS);
                methods.extend_from_slice(codex_plugins::METHODS);
                methods.extend_from_slice(plugin_runtime::METHODS);
                methods.extend_from_slice(task_mode::METHODS);
                methods.extend_from_slice(&additional_methods::METHODS[..2]);
                if !engine.runtime_capabilities().is_null() {
                    methods.extend_from_slice(processes::METHODS);
                }
                if engine.workgroups().is_ok() {
                    methods.extend_from_slice(&additional_methods::METHODS[2..]);
                }
                let semantics = methods
                    .iter()
                    .map(|method| {
                        method_semantics(method)
                            .map(|semantics| ((*method).to_owned(), semantics))
                            .ok_or_else(|| RpcError {
                                code: -32603,
                                message: format!("Missing method semantics for {method}"),
                                data: None,
                            })
                    })
                    .collect::<Result<std::collections::BTreeMap<_, _>, _>>()?;
                let notifications = NOTIFICATIONS.to_vec();
                let mut capabilities = json!({"apiVersion": API_VERSION, "methods": methods, "methodSemantics":semantics,
                    "notifications": notifications, "serverRequests":SERVER_REQUESTS,
                    "browserToolBundles":if can_attach_browser {json!([{"bundleId":areal_protocol::desktop::BROWSER_V1_BUNDLE,
                        "definition":areal_protocol::desktop::browser_v1_tool()}])} else {json!([])},
                    "features":json!({"operationOutcomes":true,"taskRequestReceipts":true,"atomicConfigureReceipt":true,"conversationDerivationV1":json!({"preview":false,"methods":["areal/thread/fork","areal/side/start","areal/conversation/list","areal/conversation/history","areal/conversation/unarchive","areal/side/context/read"],"limits":engine.conversation_derivation_limits(),"forkBoundaries":["after","before"],"workspaceModes":["sharedCurrent"],"sideWorkspaceAccess":if engine.side_workspace_read_available() {json!(["none","readOnly"])} else {json!(["none"])},"historyBytes":engine.fork_snapshot_limit()}),"subscriptionRemoval":true,"atomicResume":true,"atomicObserve":true,"atomicObserveOwnership":true,"browserToolAttachment":can_attach_browser,
                        "ordinaryTurnSubmit":true,"editLastMessage":true,"turnStartAdmissionGuard":true,"turnEnqueueAdmissionGuard":true,"turnInterruptAdmissionGuard":true,"threadStartAdmissionGuard":true,"taskPauseRunGuard":true,"taskModes":true,"taskChannels":true,"asyncQuestions":true,"headlessInteractions":true,"goals":true,"dynamicTools":true,"mediaOutput":true,"durableSubmissionDeduplication":true,"profiles":true,"skills":true,"plans":true,"interactions":true,"queue":true,"providerConfiguration":true,"modelReset":true,"toolMedia":true,"blobUpload":true}),
                    "limits":{"frameBytes":MAX_FRAME_BYTES,"responseBytes":MAX_RESPONSE_BYTES,"subscriptions":128,"sendQueue":256,"threadEventWindow":areal_engine::THREAD_EVENT_WINDOW},
                    "runtime":engine.runtime_capabilities()});
                capabilities["features"]["atomicTurnSubmitConfig"] = json!(true);
                capabilities["features"]["idleQueueSteer"] = json!(true);
                capabilities["features"]["submissionReceiptReconciliation"] = json!(true);
                capabilities["features"]["taskDirectoryPreparation"] = json!(true);
                capabilities["features"]["taskPrepareCreate"] = json!(true);
                capabilities["features"]["threadStartFirstInput"] = json!(true);
                capabilities["features"]["threadCreationJournal"] = json!({"version":1,"binding":engine.creation_admission(&self.principal.id).await});
                capabilities["features"]["sideExecutableV2"] = json!(true);
                capabilities["features"]["hostUpdateStatus"] = json!(true);
                capabilities["features"]["connectionProcesses"] = json!(true);
                capabilities["features"]["permissionPresets"] =
                    json!(engine.permission_presets_available());
                capabilities["features"]["permissionFullAccess"] =
                    json!(engine.permission_full_access_available());
                capabilities["features"]["taskRunHistory"] = json!(true);
                capabilities["features"]["automaticSessionName"] = json!(true);
                capabilities["features"]["boundedObservation"] = json!(true);
                capabilities["features"]["conversationObservation"] = json!(true);
                capabilities["features"]["boundedResume"] = json!(true);
                capabilities["features"]["boundedHistory"] = json!(true);
                capabilities["features"]["interactionRead"] = json!(true);
                Ok(capabilities)
            }
            "areal/subscription/remove" => {
                let p: areal_protocol::desktop::RemoveSubscriptions = parse(params)?;
                if p.thread_ids.len() > areal_protocol::desktop::MAX_SUBSCRIPTIONS {
                    return Err(RpcError::invalid("at most 128 thread IDs per removal"));
                }
                for id in p.thread_ids {
                    if let Some(subscription) = self.subscriptions.remove(&id) {
                        subscription.cancel();
                    }
                }
                Ok(json!({"subscriptionCount":self.subscriptions.len()}))
            }
            "model/list" => {
                let _: ModelList = parse(params)?;
                let catalog = engine.model_catalog().await;
                let data:Vec<_>=catalog["data"].as_array().unwrap().iter().map(|model|{
                    let name=model["modelId"].as_str().unwrap();let default=model["providerId"].is_null();
                    let mut value=json!({"id":if default{name.into()}else{format!("{}:{name}",model["providerId"].as_str().unwrap())},"model":name,"displayName":name,"description":"Configured API model","hidden":false,"isDefault":default,"defaultReasoningEffort":"none","supportedReasoningEfforts":[],"inputModalities":model["input"].as_array().unwrap().iter().filter(|v|**v!="file").collect::<Vec<_>>(),"arealCapabilities":{"providerId":model["providerId"],"providerRevision":model["providerRevision"],"inputModalities":model["input"],"outputModalities":model["output"]}});
                    if default{let caps=value["arealCapabilities"].as_object_mut().unwrap();caps.remove("providerId");caps.remove("providerRevision");}value
                }).collect();
                Ok(json!({"data":data,"nextCursor":null}))
            }
            "thread/start" => {
                let p: ThreadStart = parse(params)?;
                if self.subscriptions.len() >= 128 {
                    return Err(RpcError {
                        code: -32001,
                        message: "subscription limit reached; use areal/subscription/remove".into(),
                        data: None,
                    });
                }
                if !p.dynamic_tools.is_empty() && !self.principal.allows(auth::Permission::Tools) {
                    return Err(RpcError {
                        code: -32003,
                        message: "tool host permission required".into(),
                        data: None,
                    });
                }
                validate_model(engine, p.model.as_deref())?;
                let cwd = p.cwd.unwrap_or_else(|| engine.default_cwd());
                let mut thread = engine
                    .create_with_tools(cwd, p.dynamic_tools, self.tool_host.clone())
                    .await
                    .map_err(map_error)?;
                thread.ephemeral = ephemeral;
                self.subscribe(engine, &thread.id).await?;
                self.send(areal_protocol::notification(
                    "thread/started",
                    json!({"thread": thread}),
                ));
                Ok(thread_result(engine, thread))
            }
            "thread/resume" => {
                let p: areal_protocol::desktop::ObserveThread = parse(params)?;
                let budget = match p.mode {
                    Some(
                        areal_protocol::desktop::ObservationMode::Bounded
                        | areal_protocol::desktop::ObservationMode::Conversation,
                    ) => Some(bounded_history_budget(p.max_bytes, response_overhead)?),
                    None if p.max_bytes.is_some() => {
                        return Err(RpcError::invalid("maxBytes requires mode bounded"));
                    }
                    None => None,
                };
                if !self.subscriptions.contains_key(&p.thread_id) && self.subscriptions.len() >= 128
                {
                    return Err(RpcError {
                        code: -32001,
                        message: "subscription limit reached".into(),
                        data: None,
                    });
                }
                if self.principal.allows(auth::Permission::Tools) {
                    engine
                        .bind_tool_host(&p.thread_id, self.tool_host.clone())
                        .await
                        .map_err(map_error)?;
                }
                if let Some(budget) = budget {
                    let (result, events) = engine
                        .snapshot_and_subscribe_bounded(
                            &p.thread_id,
                            &self.principal.id,
                            self.principal.thread_ids.as_ref(),
                            budget,
                            thread_metadata(engine, ""),
                            p.mode == Some(areal_protocol::desktop::ObservationMode::Conversation),
                        )
                        .await
                        .map_err(map_error)?;
                    self.forward(&p.thread_id, events);
                    return Ok(result);
                }
                let (thread, events) = engine
                    .snapshot_and_subscribe(&p.thread_id)
                    .await
                    .map_err(map_error)?;
                self.forward(&p.thread_id, events);
                Ok(thread_result(engine, thread))
            }
            "areal/thread/observe" => {
                let p: areal_protocol::desktop::ObserveThread = parse(params)?;
                if !self.subscriptions.contains_key(&p.thread_id) && self.subscriptions.len() >= 128
                {
                    return Err(RpcError {
                        code: -32001,
                        message: "subscription limit reached".into(),
                        data: None,
                    });
                }
                if p.mode.is_some() {
                    let budget = bounded_history_budget(p.max_bytes, response_overhead)?;
                    let (result, events) = engine
                        .snapshot_and_subscribe_bounded(
                            &p.thread_id,
                            &self.principal.id,
                            self.principal.thread_ids.as_ref(),
                            budget,
                            thread_metadata(engine, ""),
                            p.mode == Some(areal_protocol::desktop::ObservationMode::Conversation),
                        )
                        .await
                        .map_err(map_error)?;
                    self.forward(&p.thread_id, events);
                    return Ok(result);
                }
                if p.mode.is_some() || p.max_bytes.is_some() {
                    return Err(RpcError::invalid("maxBytes requires mode bounded"));
                }
                let (thread, ownership, events) = engine
                    .snapshot_and_subscribe_with_ownership(
                        &p.thread_id,
                        self.principal.thread_ids.as_ref(),
                    )
                    .await
                    .map_err(map_error)?;
                self.forward(&p.thread_id, events);
                let mut result = thread_result(engine, thread);
                result["ownership"] = json!(ownership);
                Ok(result)
            }
            "thread/read" => {
                let p: ThreadRead = parse(params)?;
                Ok(
                    json!({"thread":engine.read(&p.thread_id, p.include_turns).await.map_err(map_error)?}),
                )
            }
            "thread/list" | "areal/agent/list" => {
                let p: ThreadList = parse(params)?;
                if method == "thread/list" && p.parent_thread_id.is_some() {
                    return Err(RpcError::invalid(
                        "use areal/agent/list for parent filtering",
                    ));
                }
                let (data, cursor) = engine
                    .list_authorized(
                        p.cursor.as_deref(),
                        p.limit.unwrap_or(30),
                        self.principal.thread_ids.as_ref(),
                        |thread| {
                            self.principal.sees(&thread.id)
                                && !thread.is_side()
                                && p.parent_thread_id.as_deref().is_none_or(|parent| {
                                    thread.parent_thread_id.as_deref() == Some(parent)
                                })
                        },
                    )
                    .await
                    .map_err(map_error)?;
                Ok(json!({"data":data,"nextCursor":cursor}))
            }
            "turn/start" => {
                let p: TurnStart = parse(params)?;
                self.subscribe(engine, &p.thread_id).await?;
                Ok(json!({"turn":engine.start(&p.thread_id,p.input).await.map_err(map_error)?}))
            }
            "turn/steer" => steer_request(engine, &self.principal.id, params).await,
            "turn/interrupt" => interrupt(engine, params).await,
            "areal/agent/spawn" => {
                let p: areal_protocol::desktop::AgentSpawn = parse(params)?;
                engine.spawn_agent(p).await.map_err(map_error)
            }
            "areal/tool/acknowledge" => {
                #[derive(serde::Deserialize)]
                #[serde(rename_all = "camelCase", deny_unknown_fields)]
                struct Acknowledge {
                    thread_id: String,
                    item_id: String,
                    inspection: String,
                }
                let p: Acknowledge = parse(params)?;
                engine
                    .acknowledge_tool(p.thread_id, p.item_id, p.inspection)
                    .await
                    .map_err(map_error)?;
                Ok(json!({}))
            }
            _ => Err(RpcError::method()),
        }
    }
}

async fn read_host_status(
    engine: &Engine,
    principal: &auth::Principal,
    params: Value,
) -> Result<Value, RpcError> {
    if !params.as_object().is_some_and(|p| p.is_empty()) {
        return Err(RpcError::invalid("expected empty Host status request"));
    }
    Ok(json!(engine.host_update_status(&principal.id).await))
}

fn validate_model(engine: &Engine, model: Option<&str>) -> Result<(), RpcError> {
    if model.is_some_and(|m| m != engine.model_name()) {
        return Err(RpcError::invalid("unknown model"));
    }
    Ok(())
}
fn response_overhead(id: &Value) -> usize {
    serde_json::to_vec(&response(id.clone(), Ok(Value::Null)))
        .unwrap()
        .len()
        - 4
}
fn bounded_history_budget(max_bytes: Option<usize>, overhead: usize) -> Result<usize, RpcError> {
    let requested = max_bytes.unwrap_or(areal_protocol::desktop::DEFAULT_HISTORY_PAGE_BYTES);
    if !(1..=areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES).contains(&requested) {
        return Err(RpcError::invalid("maxBytes must be 1..1048576"));
    }
    requested.checked_sub(overhead).ok_or_else(|| RpcError {
        code: -32012, message: "History page budget too small".into(),
        data: Some(json!({"reason":"HISTORY_BUDGET_TOO_SMALL","retryable":false,"outcome":{"kind":"noMutation"},"recovery":{"kind":"none"}})),
    })
}
fn thread_metadata(engine: &Engine, cwd: &str) -> Value {
    json!({"cwd":cwd,"model":engine.model_name(),"modelProvider":engine.model_provider(),
        "approvalPolicy":if engine.permission_config().mode.requires_approval() { "on-request" } else { "never" },"permissionMode":engine.permission_config().mode,"approvalsReviewer":"user","sandbox":engine.sandbox(),"reasoningEffort":null})
}
fn thread_result(engine: &Engine, thread: areal_protocol::Thread) -> Value {
    let mut result = thread_metadata(engine, &thread.cwd);
    result["thread"] = json!(thread);
    result
}
fn parse<T: serde::de::DeserializeOwned>(value: Value) -> Result<T, RpcError> {
    serde_json::from_value(value)
        .map_err(|e| rejected(RpcError::invalid(e.to_string()), "INVALID_REQUEST"))
}

mod additional_methods {
    areal_protocol::method_catalog! {
        "areal/work/overview" => Read;
        "areal/task/host/ready" => Subscription;
        "areal/task/tools/ready" => Subscription;
        "areal/workgroup/policy" => Read;
        "areal/workgroup/start" => Mutation;
        "areal/workgroup/list" => Read;
        "areal/workgroup/read" => Read;
        "areal/workgroup/wait" => Read;
        "areal/workgroup/cancel" => Mutation;
        "areal/workgroup/revise" => Mutation;
        "areal/workgroup/artifact" => Read;
    }
}

fn method_semantics(method: &str) -> Option<areal_protocol::desktop::MethodSemantics> {
    areal_protocol::desktop::method_semantics(method)
        .or_else(|| desktop::method_semantics(method))
        .or_else(|| configuration::method_semantics(method))
        .or_else(|| task_mode::method_semantics(method))
        .or_else(|| processes::method_semantics(method))
        .or_else(|| codex_plugins::method_semantics(method))
        .or_else(|| plugin_runtime::method_semantics(method))
        .or_else(|| additional_methods::method_semantics(method))
}

fn atomic_mutation_error(error: Error) -> Error {
    match error {
        Error::Storage(_) | Error::OperationOutcome(_) | Error::Rejected(_) => error,
        error => Error::Rejected(Box::new(error)),
    }
}

// These controls validate under their owner lock before persisting. Capacity or
// storage failure can follow a partial write (or cancellation), so keep it unknown.
fn control_mutation_error(error: Error) -> Error {
    match error {
        Error::Conflict
        | Error::NotFound
        | Error::Invalid(_)
        | Error::ToolHostUnavailable
        | Error::Closed => Error::Rejected(Box::new(error)),
        error => error,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Initialize {
    client_info: ClientInfo,
    capabilities: Option<Capabilities>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClientInfo {
    name: String,
    version: String,
    #[serde(rename = "title")]
    _title: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Capabilities {
    opt_out_notification_methods: Option<Vec<String>>,
    #[serde(default, rename = "experimentalApi")]
    experimental_api: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadStart {
    #[serde(default)]
    dynamic_tools: Vec<areal_protocol::ToolDefinition>,
    cwd: Option<String>,
    model: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadId {
    thread_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadRead {
    thread_id: String,
    #[serde(default)]
    include_turns: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ThreadList {
    cursor: Option<String>,
    limit: Option<usize>,
    parent_thread_id: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConversationList {
    view: Option<String>,
    source_thread_id: Option<String>,
    include_archived: Option<bool>,
    limit: Option<usize>,
    cursor: Option<String>,
}
#[derive(serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConversationCursor {
    filter: String,
    created_at: i64,
    id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ModelList {}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TurnStart {
    thread_id: String,
    input: Vec<Input>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Steer {
    request_id: Option<String>,
    thread_id: String,
    expected_turn_id: String,
    input: Vec<Input>,
}
pub fn local_address(value: &str) -> anyhow::Result<SocketAddr> {
    let address: SocketAddr = value.parse()?;
    anyhow::ensure!(address.ip().is_loopback(), "listener must bind to loopback");
    Ok(address)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn desktop_registered_methods_have_dispatch_routes() {
        let dir = tempfile::tempdir().unwrap();
        let model =
            areal_engine::model::ChatModel::new("http://127.0.0.1:9".into(), "unused".into(), None)
                .unwrap();
        let engine =
            Engine::open(dir.path(), Arc::new(model), areal_engine::Limits::default()).unwrap();
        let (tx, _rx) = connection_transport::outbound_channel(1);
        let stop = ConnectionStop::new();
        let mut conn = Connection {
            configuration: None,
            principal: auth::Principal::embedded(),
            tool_host: dynamic_tools::ToolHost::new(tx.clone(), stop.clone()),
            initialized: true,
            experimental_api: false,
            ready: true,
            owner_subscription: None,
            subscriptions: HashMap::new(),
            suppressed: HashSet::new(),
            tx,
            process_connection: areal_engine::desktop::ProcessConnection::new(stop.token.clone()),
            stop,
            tasks: TaskTracker::new(),
            delivery: Arc::new(Mutex::new(())),
            rpc_permits: Arc::new(tokio::sync::Semaphore::new(16)),
        };
        let mut seen = HashSet::new();
        for &method in desktop::METHODS {
            assert!(seen.insert(method), "duplicate registered method: {method}");
            // 非对象参数在读取或变更状态前被拒绝；缺失路由则返回 -32601。
            // 经连接层调用，同时覆盖由该层单独接管的 areal/thread/start。
            let error = conn
                .dispatch(&engine, method, Value::Null)
                .await
                .unwrap_err();
            assert_eq!(
                error.code, -32602,
                "registered method has no parameter route: {method}"
            );
        }
        let capabilities = conn
            .dispatch(
                &engine,
                "areal/capabilities",
                json!({"apiVersion":"areal.core.v1"}),
            )
            .await
            .unwrap();
        assert!(
            !capabilities["methods"]
                .as_array()
                .unwrap()
                .iter()
                .any(|method| method == "areal/genUi/source")
        );
        assert_eq!(
            conn.dispatch(&engine, "areal/genUi/source", json!({}))
                .await
                .unwrap_err()
                .code,
            -32601
        );
        assert!(capabilities["features"].get("mcpPageToolsV1").is_none());
        for method in [
            "areal/mcp/apps/list",
            "areal/mcp/app/open",
            "areal/mcp/app/openFromResult",
            "areal/mcp/app/request",
            "areal/mcp/app/close",
            "areal/mcp/app/tools/register",
            "areal/mcp/app/tools/revoke",
            "areal/mcp/app/tools/claim",
            "areal/mcp/app/tools/resolve",
        ] {
            assert!(
                !capabilities["methods"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| entry == method),
                "retired MCP App method advertised: {method}"
            );
            assert_eq!(
                conn.dispatch(&engine, method, json!({}))
                    .await
                    .unwrap_err()
                    .code,
                -32601,
                "retired method is still callable: {method}"
            );
        }
        assert!(
            !capabilities["notifications"]
                .as_array()
                .unwrap()
                .iter()
                .any(|notice| notice
                    .as_str()
                    .is_some_and(|notice| notice.starts_with("areal/mcp/app/")))
        );
        for method in [
            "areal/plugin/mcp/list",
            "areal/mcp/tool/result",
            "areal/mcp/extension/call",
            "areal/mcp/forms/list",
            "areal/mcp/form/respond",
            "areal/mcp/form/preview",
        ] {
            assert!(
                capabilities["methods"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|entry| entry == method),
                "ordinary MCP method missing: {method}"
            );
        }
        assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn replacing_observation_preserves_already_queued_terminal_until_explicit_remove() {
        let (tx, mut queued) = connection_transport::outbound_channel(8);
        let stop = ConnectionStop::new();
        let mut conn = Connection {
            configuration: None,
            principal: auth::Principal::embedded(),
            tool_host: dynamic_tools::ToolHost::new(tx.clone(), stop.clone()),
            initialized: true,
            experimental_api: false,
            ready: true,
            owner_subscription: None,
            subscriptions: HashMap::new(),
            suppressed: HashSet::new(),
            tx,
            stop: stop.clone(),
            process_connection: areal_engine::desktop::ProcessConnection::new(stop.token.clone()),
            tasks: TaskTracker::new(),
            delivery: Arc::new(Mutex::new(())),
            rpc_permits: Arc::new(tokio::sync::Semaphore::new(16)),
        };
        let (events, receiver) = broadcast::channel(8);
        conn.forward("thread", receiver);
        events.send(json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn","status":"interrupted"}}})).unwrap();
        let terminal = tokio::time::timeout(Duration::from_secs(1), queued.recv())
            .await
            .unwrap()
            .unwrap();
        let Outbound::Event {
            value,
            subscription,
            ..
        } = terminal
        else {
            panic!("expected queued event");
        };
        assert_eq!(value["method"], "turn/completed");
        // 旧终态已在FIFO中，新观察响应排在它之后；替换接收器不能撤回已入队事实。
        conn.forward("thread", events.subscribe());
        assert!(
            !subscription.is_cancelled(),
            "replacing an observation must not discard its queued terminal event"
        );
        conn.subscriptions.remove("thread").unwrap().cancel();
        assert!(
            subscription.is_cancelled(),
            "explicit removal must still revoke queued delivery"
        );
        stop.token.cancel();
        conn.tasks.close();
        conn.tasks.wait().await;
    }

    #[tokio::test]
    async fn slow_subscription_closes_connection_instead_of_dropping_events() {
        let (tx, _unread) = connection_transport::outbound_channel(1);
        let stop = ConnectionStop::new();
        let mut conn = Connection {
            configuration: None,
            principal: auth::Principal::embedded(),
            tool_host: dynamic_tools::ToolHost::new(tx.clone(), stop.clone()),
            initialized: true,
            experimental_api: false,
            ready: true,
            owner_subscription: None,
            subscriptions: HashMap::new(),
            suppressed: HashSet::new(),
            tx,
            stop: stop.clone(),
            process_connection: areal_engine::desktop::ProcessConnection::new(stop.token.clone()),
            tasks: TaskTracker::new(),
            delivery: Arc::new(Mutex::new(())),
            rpc_permits: Arc::new(tokio::sync::Semaphore::new(16)),
        };
        let (events, receiver) = broadcast::channel(8);
        conn.forward("test", receiver);
        events
            .send(json!({"method":"item/agentMessage/delta","params":{"delta":"first"}}))
            .unwrap();
        events
            .send(json!({"method":"item/agentMessage/delta","params":{"delta":"second"}}))
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), stop.token.cancelled())
            .await
            .unwrap();
        let frame = stop
            .close_frame()
            .expect("overflow must tell the peer what Core observed");
        assert_eq!(
            (frame.code, frame.reason.as_str()),
            (1013, "CORE_SEND_QUEUE_FULL")
        );
        conn.tasks.close();
        conn.tasks.wait().await;
    }

    #[tokio::test]
    async fn lagged_and_closed_subscription_report_distinct_close_frames() {
        for (lag, expected) in [
            (true, (1013, "SUBSCRIPTION_LAGGED")),
            (false, (1011, "SUBSCRIPTION_CLOSED")),
        ] {
            let mut conn = catalog_tests::connection(auth::Principal::embedded());
            let (events, receiver) = broadcast::channel(1);
            if lag {
                events.send(json!({})).unwrap();
                events.send(json!({})).unwrap();
            }
            drop(events);
            conn.forward("test", receiver);
            tokio::time::timeout(Duration::from_secs(1), conn.stop.token.cancelled())
                .await
                .unwrap();
            let frame = conn.stop.close_frame().unwrap();
            assert_eq!((frame.code, frame.reason.as_str()), expected);
            conn.tasks.close();
            conn.tasks.wait().await;
        }
    }

    #[tokio::test]
    async fn subscription_limit_rejection_does_not_create_an_orphan_thread() {
        let dir = tempfile::tempdir().unwrap();
        let model =
            areal_engine::model::ChatModel::new("http://127.0.0.1:9".into(), "unused".into(), None)
                .unwrap();
        let engine =
            Engine::open(dir.path(), Arc::new(model), areal_engine::Limits::default()).unwrap();
        let (tx, _rx) = connection_transport::outbound_channel(1);
        let stop = ConnectionStop::new();
        let mut conn = Connection {
            configuration: None,
            principal: auth::Principal::embedded(),
            tool_host: dynamic_tools::ToolHost::new(tx.clone(), stop.clone()),
            initialized: true,
            experimental_api: false,
            ready: true,
            owner_subscription: None,
            subscriptions: (0..128)
                .map(|n| {
                    (
                        n.to_string(),
                        Subscription {
                            receiver: CancellationToken::new(),
                            delivery: CancellationToken::new(),
                            delivery_id: n as u64 + 1,
                        },
                    )
                })
                .collect(),
            suppressed: HashSet::new(),
            tx,
            process_connection: areal_engine::desktop::ProcessConnection::new(stop.token.clone()),
            stop,
            tasks: TaskTracker::new(),
            delivery: Arc::new(Mutex::new(())),
            rpc_permits: Arc::new(tokio::sync::Semaphore::new(16)),
        };
        assert_eq!(
            conn.dispatch(&engine, "thread/start", json!({}))
                .await
                .unwrap_err()
                .code,
            -32001
        );
        assert!(engine.list(None, 100, None).await.unwrap().0.is_empty());
        engine.shutdown().await;
    }
}

#[cfg(test)]
mod rpc_isolation_tests;

#[cfg(test)]
mod catalog_tests;

// Steer can wait for hook elicitation; it needs no mutable Connection state.
async fn steer_request(
    engine: &Arc<Engine>,
    identity: &str,
    params: Value,
) -> Result<Value, RpcError> {
    let p: Steer = parse(params)?;
    if let Some(request) = p.request_id {
        let parameters =
            json!({"threadId":p.thread_id,"expectedTurnId":p.expected_turn_id,"input":p.input});
        let reply = engine
            .management_submission(
                identity.to_owned(),
                request,
                "turn/steer".into(),
                parameters,
                move |engine| async move {
                    match engine
                        .steer_with_item_id(&p.thread_id, &p.expected_turn_id, p.input)
                        .await
                    {
                        Ok(item_id) => {
                            json!({"result":{"turnId":p.expected_turn_id,"itemId":item_id}})
                        }
                        Err(error) => json!({"error":map_error(error)}),
                    }
                },
            )
            .await
            .map_err(map_error)?;
        if let Some(error) = reply.get("error") {
            return Err(RpcError {
                code: error["code"].as_i64().unwrap_or(-32602),
                message: error["message"].as_str().unwrap_or("steer rejected").into(),
                data: error.get("data").cloned(),
            });
        }
        return Ok(reply["result"].clone());
    }
    let item_id = engine
        .steer_with_item_id(&p.thread_id, &p.expected_turn_id, p.input)
        .await
        .map_err(map_error)?;
    Ok(json!({"turnId":p.expected_turn_id,"itemId":item_id}))
}

#[cfg(test)]
mod catalog_lazy_tests;
