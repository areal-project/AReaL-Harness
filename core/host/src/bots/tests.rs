use super::{
    BotGatewayService, dispatch,
    store::{GatewayConfigStore, validate_api_path, validate_gateway_url},
};
use axum::{
    Json, Router,
    extract::{
        State,
        ws::{Message as AxumWsMessage, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, patch, post},
};
use serde_json::{Value, json};
use std::{
    net::SocketAddr,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::sync::broadcast;

type WsAuthHeaderRecord = (Option<String>, Option<String>, String);

#[derive(Clone)]
struct MockGatewayState {
    expected_api_token: Option<String>,
    valid_session_token: Arc<Mutex<String>>,
    force_401: Arc<AtomicBool>,
    ws_tx: broadcast::Sender<String>,
    ws_auth_headers: Arc<Mutex<Vec<WsAuthHeaderRecord>>>,
    logout_called: Arc<AtomicBool>,
}

impl MockGatewayState {
    fn new(api_token: Option<&str>) -> Self {
        let (ws_tx, _) = broadcast::channel(64);
        Self {
            expected_api_token: api_token.map(str::to_owned),
            valid_session_token: Arc::new(Mutex::new("sess-token-1".into())),
            force_401: Arc::new(AtomicBool::new(false)),
            ws_tx,
            ws_auth_headers: Arc::new(Mutex::new(Vec::new())),
            logout_called: Arc::new(AtomicBool::new(false)),
        }
    }

    fn check_gateway_token(&self, headers: &HeaderMap) -> bool {
        let Some(ref expected) = self.expected_api_token else {
            return true;
        };
        headers
            .get("x-gateway-token")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v == expected)
    }

    fn check_session(&self, headers: &HeaderMap) -> bool {
        if self.force_401.load(Ordering::SeqCst) {
            return false;
        }
        let expected = self.valid_session_token.lock().unwrap().clone();
        headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v == format!("Bearer {expected}"))
    }
}

async fn start_mock_gateway(state: MockGatewayState) -> (String, tokio::task::JoinHandle<()>) {
    let app = Router::new()
        .route(
            "/healthz",
            get(
                |State(st): State<MockGatewayState>, headers: HeaderMap| async move {
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "ok": true,
                            "version": "0.3.0-test",
                            "arenaEnabled": true,
                            "modelEnabled": true,
                            "mcpEnabled": true,
                            "pushEnabled": false,
                            "keepAliveMode": "smart"
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/auth/check",
            get(
                |State(st): State<MockGatewayState>, headers: HeaderMap| async move {
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "username": "alice",
                            "exists": true,
                            "unclaimed": true,
                            "botCount": 2
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/auth/login",
            post(
                |State(st): State<MockGatewayState>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        );
                    }
                    let username = body["username"].as_str().unwrap_or("");
                    if username == "migrated_user" {
                        return (
                            StatusCode::CONFLICT,
                            Json(json!({
                                "error": "检测到历史迁移账号，请认领",
                                "code": "account_unclaimed"
                            })),
                        );
                    }
                    if body["password"].as_str() != Some("secret123") {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({
                                "error": "用户名或密码错误",
                                "code": "invalid_credentials"
                            })),
                        );
                    }
                    let tok = st.valid_session_token.lock().unwrap().clone();
                    (
                        StatusCode::OK,
                        Json(json!({
                            "token": tok,
                            "user": {
                                "id": "u_alice",
                                "username": username,
                                "displayName": "Alice",
                                "avatarColor": "#FF6B1A",
                                "status": "active"
                            }
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/auth/register",
            post(
                |State(st): State<MockGatewayState>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        );
                    }
                    let tok = st.valid_session_token.lock().unwrap().clone();
                    (
                        StatusCode::CREATED,
                        Json(json!({
                            "token": tok,
                            "claimed": body["username"] == "migrated_user",
                            "user": {
                                "id": "u_reg",
                                "username": body["username"],
                                "displayName": body["displayName"].as_str().unwrap_or("New User"),
                                "avatarColor": "#0A84FF",
                                "status": "active"
                            }
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/auth/logout",
            post(|State(st): State<MockGatewayState>| async move {
                st.logout_called.store(true, Ordering::SeqCst);
                (StatusCode::OK, Json(json!({"ok": true})))
            }),
        )
        .route(
            "/api/v1/bots",
            get(
                |State(st): State<MockGatewayState>, headers: HeaderMap| async move {
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        );
                    }
                    if !st.check_session(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "请先登录账号", "code": "unauthorized"})),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "bots": [
                                {
                                    "id": "bot_1",
                                    "name": "调研助手",
                                    "avatarShape": "cloud",
                                    "avatarColor": "#FF6B1A"
                                }
                            ]
                        })),
                    )
                },
            )
            .post(
                |State(st): State<MockGatewayState>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        );
                    }
                    if !st.check_session(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "请先登录账号", "code": "unauthorized"})),
                        );
                    }
                    (
                        StatusCode::CREATED,
                        Json(json!({
                            "bot": {
                                "id": "bot_created",
                                "name": body["name"].as_str().unwrap_or("新 Bot"),
                                "avatarShape": body["avatarShape"].as_str().unwrap_or("cloud"),
                                "avatarColor": body["avatarColor"].as_str().unwrap_or("#FF6B1A")
                            }
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/me",
            patch(
                |State(st): State<MockGatewayState>,
                 headers: HeaderMap,
                 Json(body): Json<Value>| async move {
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        );
                    }
                    if !st.check_session(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "请先登录账号", "code": "unauthorized"})),
                        );
                    }
                    (
                        StatusCode::OK,
                        Json(json!({
                            "user": {
                                "id": "u_alice",
                                "username": "alice",
                                "displayName": body["displayName"].as_str().unwrap_or("Alice"),
                                "avatarColor": "#10B981",
                                "status": "active",
                                "timezone": body["timezone"].as_str().unwrap_or("Asia/Shanghai")
                            }
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/stream",
            get(
                |ws: WebSocketUpgrade,
                 State(st): State<MockGatewayState>,
                 headers: HeaderMap,
                 uri: axum::http::Uri| async move {
                    st.ws_auth_headers.lock().unwrap().push((
                        headers
                            .get("authorization")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned),
                        headers
                            .get("x-gateway-token")
                            .and_then(|v| v.to_str().ok())
                            .map(str::to_owned),
                        uri.to_string(),
                    ));
                    if !st.check_gateway_token(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "invalid gateway token"})),
                        )
                            .into_response();
                    }
                    if !st.check_session(&headers) {
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(json!({"error": "请先登录账号", "code": "unauthorized"})),
                        )
                            .into_response();
                    }
                    let mut rx = st.ws_tx.subscribe();
                    ws.on_upgrade(move |mut socket| async move {
                        let _ = socket
                            .send(AxumWsMessage::Text(
                                json!({"type": "connected", "payload": {"version": "0.3.0-test"}})
                                    .to_string()
                                    .into(),
                            ))
                            .await;
                        while let Ok(msg) = rx.recv().await {
                            if socket.send(AxumWsMessage::Text(msg.into())).await.is_err() {
                                break;
                            }
                        }
                    })
                    .into_response()
                },
            ),
        )
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), handle)
}

#[test]
fn validates_gateway_urls_and_api_paths_strictly() {
    assert_eq!(
        validate_gateway_url("https://PA.EXAMPLE.COM:443/").unwrap(),
        "https://pa.example.com"
    );
    assert!(validate_gateway_url("ws://pa.example.com").is_err());
    assert!(validate_gateway_url("https://user:pass@pa.example.com").is_err());
    assert!(validate_gateway_url("https://pa.example.com?token=abc").is_err());

    assert_eq!(
        validate_api_path("GET", "/api/v1/bots?limit=20").unwrap(),
        "/api/v1/bots?limit=20"
    );
    assert!(validate_api_path("GET", "/api/v1/auth/check?username=alice").is_ok());
    assert!(validate_api_path("POST", "/api/v1/auth/check?username=alice").is_err());
    // 禁止通过原始或百分号编码变体绕过专用认证处理器
    assert!(validate_api_path("POST", "/api/v1/auth/login").is_err());
    assert!(validate_api_path("POST", "/api/v1/%61uth/login").is_err());
    assert!(validate_api_path("POST", "/api/v1/auth/%6cogin").is_err());
    assert!(validate_api_path("POST", "/api/v1/auth/register").is_err());
    assert!(validate_api_path("POST", "/api/v1/%61uth/register").is_err());
    assert!(validate_api_path("GET", "/api/v1/%61uth/check?username=alice").is_err());
    assert!(validate_api_path("GET", "/api/v1/bots/../secret").is_err());
    assert!(validate_api_path("GET", "/api/v1/bots/%2e%2e/secret").is_err());
    assert!(validate_api_path("GET", "/api/v1/bots/foo%2fbar").is_err());
    assert!(validate_api_path("GET", "/healthz").is_err());
    assert!(validate_api_path("POST", "/api/v1/unknown/route").is_err());

    // 统一连接器清单、单连接器与 0-Token 监听路由放行
    assert!(validate_api_path("GET", "/api/v1/oauth-connectors").is_ok());
    assert!(validate_api_path("GET", "/api/v1/oauth-connectors?verify=1").is_ok());
    assert!(validate_api_path("POST", "/api/v1/oauth-connectors").is_err());
    for provider in ["chat-hub", "git-host", "eval-suite", "deploy-hub"] {
        assert!(validate_api_path("GET", &format!("/api/v1/oauth-connectors/{provider}")).is_ok());
        assert!(
            validate_api_path(
                "GET",
                &format!("/api/v1/oauth-connectors/{provider}?verify=1")
            )
            .is_ok()
        );
        assert!(
            validate_api_path(
                "POST",
                &format!("/api/v1/oauth-connectors/{provider}/connect")
            )
            .is_ok()
        );
        assert!(
            validate_api_path(
                "PATCH",
                &format!("/api/v1/oauth-connectors/{provider}/scopes")
            )
            .is_ok()
        );
        assert!(
            validate_api_path("DELETE", &format!("/api/v1/oauth-connectors/{provider}")).is_ok()
        );
    }
    assert!(validate_api_path("GET", "/api/v1/bots/bot_1/tool-ops").is_ok());
    assert!(validate_api_path("GET", "/api/v1/bots/bot_1/tool-ops?provider=deploy-hub").is_ok());
    assert!(validate_api_path("POST", "/api/v1/bots/bot_1/tool-ops/watches/w_1/check").is_ok());
    assert!(validate_api_path("DELETE", "/api/v1/bots/bot_1/tool-ops/watches/w_1").is_ok());

    // 非法 provider 段与已退役旧路由必须拒绝
    assert!(validate_api_path("GET", "/api/v1/oauth-connectors/GitHost").is_err());
    assert!(validate_api_path("GET", "/api/v1/oauth-connectors/git.host").is_err());
    assert!(validate_api_path("GET", "/api/v1/oauth-connectors/git%2fhost").is_err());
    assert!(validate_api_path("POST", "/api/v1/oauth-connectors/chat-hub/unknown").is_err());
    assert!(validate_api_path("GET", "/api/v1/connectors/chat-hub").is_err());
    assert!(validate_api_path("POST", "/api/v1/connectors/chat-hub/connect").is_err());
    assert!(validate_api_path("PATCH", "/api/v1/connectors/chat-hub/scopes").is_err());
    assert!(validate_api_path("GET", "/api/v1/connectors/chat-hub/threads").is_err());
    assert!(validate_api_path("GET", "/api/v1/bots/bot_1/threads").is_err());
    assert!(validate_api_path("POST", "/api/v1/bots/bot_1/threads/th_1/check").is_err());
    assert!(validate_api_path("POST", "/api/v1/bots/bot_1/threads/th_1/close").is_err());
}

#[tokio::test]
async fn gateway_config_probe_login_proxy_stream_and_logout_lifecycle() {
    let dir = tempfile::tempdir().unwrap();
    let mock_state = MockGatewayState::new(Some("gw-secret-key"));
    let (base_url, server_task) = start_mock_gateway(mock_state.clone()).await;

    let store = GatewayConfigStore::with_env_gateway_url(dir.path(), None);
    let service = BotGatewayService::load(store).unwrap();
    let mut events = service.subscribe_events();

    // 1. 初始状态未配置
    let initial = dispatch(&service, "bots.read", &json!({"operation": "status"}))
        .await
        .unwrap();
    assert_eq!(initial["gatewayUrlSource"], "unconfigured");
    assert_eq!(initial["signedIn"], false);
    assert_eq!(initial["hasApiToken"], false);

    // 2. 保存前先 probe 验证
    let probe = dispatch(
        &service,
        "bots.read",
        &json!({
            "operation": "probe",
            "gatewayUrl": base_url,
            "apiToken": "gw-secret-key"
        }),
    )
    .await
    .unwrap();
    assert_eq!(probe["ok"], true);
    assert_eq!(probe["arenaEnabled"], true);

    // 3. 保存配置：明文 token 不出现在 status 响应里
    let configured = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "gatewayUrl": base_url,
            "apiToken": "gw-secret-key"
        }),
    )
    .await
    .unwrap();
    assert_eq!(configured["status"]["gatewayUrlSource"], "saved");
    assert_eq!(configured["status"]["hasApiToken"], true);
    assert!(!configured.to_string().contains("gw-secret-key"));

    // 4. 公开检查用户名
    let checked = dispatch(
        &service,
        "bots.read",
        &json!({
            "operation": "request",
            "path": "/api/v1/auth/check?username=alice"
        }),
    )
    .await
    .unwrap();
    assert_eq!(checked["ok"], true);
    assert_eq!(checked["body"]["unclaimed"], true);

    // 5. 历史未认领账号返回 409 account_unclaimed 且不标为 UNKNOWN
    let unclaimed = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "migrated_user",
            "password": "secret123"
        }),
    )
    .await
    .unwrap();
    assert_eq!(unclaimed["ok"], false);
    assert_eq!(unclaimed["status"], 409);
    assert_eq!(unclaimed["code"], "account_unclaimed");
    assert!(!unclaimed["submissionUnknown"].as_bool().unwrap_or(false));

    // 6. 正常登录：Host 截留 token 落盘、剥离返回、建立 WS 流（使用 Header 而非 Query）
    let logged_in = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "alice",
            "password": "secret123",
            "clientType": "desktop",
            "deviceName": "AReaL GUI"
        }),
    )
    .await
    .unwrap();
    assert_eq!(logged_in["ok"], true);
    assert_eq!(logged_in["user"]["username"], "alice");
    assert!(!logged_in.to_string().contains("sess-token-1"));

    // 等待 WS 连接成功并收到推送事件
    let mut saw_connected = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(300), events.recv()).await
            && ev["kind"] == "streamStateChanged"
            && ev["state"]["phase"] == "connected"
        {
            saw_connected = true;
            break;
        }
    }
    assert!(saw_connected, "expected WS stream to reach connected phase");

    // 核验 WS 鉴权全部通过 HTTP Header，URL 中不含 token
    {
        let headers = mock_state.ws_auth_headers.lock().unwrap();
        assert!(!headers.is_empty());
        let (auth, gw, uri) = &headers[0];
        assert_eq!(auth.as_deref(), Some("Bearer sess-token-1"));
        assert_eq!(gw.as_deref(), Some("gw-secret-key"));
        assert!(!uri.contains("sess-token-1"));
    }

    // 推送自定义事件并验证透传为 bots.event gatewayEvent
    let _ = mock_state.ws_tx.send(
        json!({
            "type": "message.delta",
            "botId": "bot_1",
            "payload": {"messageId": "m1", "delta": "你好"}
        })
        .to_string(),
    );
    let mut saw_delta = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(300), events.recv()).await
            && ev["kind"] == "gatewayEvent"
            && ev["event"]["type"] == "message.delta"
            && ev["event"]["payload"]["delta"] == "你好"
        {
            saw_delta = true;
            break;
        }
    }
    assert!(saw_delta, "expected gatewayEvent message.delta");

    // 7. 代理读取与写入 + PATCH /api/v1/me 同步更新本地缓存用户
    let bots_resp = dispatch(
        &service,
        "bots.read",
        &json!({
            "operation": "request",
            "path": "/api/v1/bots"
        }),
    )
    .await
    .unwrap();
    assert_eq!(bots_resp["ok"], true);
    assert_eq!(bots_resp["body"]["bots"][0]["name"], "调研助手");

    let created_bot = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "request",
            "method": "POST",
            "path": "/api/v1/bots",
            "body": {"name": "新助手", "avatarShape": "star", "avatarColor": "#10B981"}
        }),
    )
    .await
    .unwrap();
    assert_eq!(created_bot["ok"], true);
    assert_eq!(created_bot["body"]["bot"]["name"], "新助手");

    let updated_me = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "request",
            "method": "PATCH",
            "path": "/api/v1/me",
            "body": {"displayName": "Alice Chen", "timezone": "Asia/Shanghai"}
        }),
    )
    .await
    .unwrap();
    assert_eq!(updated_me["ok"], true);
    let st_after_patch = dispatch(&service, "bots.read", &json!({"operation": "status"}))
        .await
        .unwrap();
    assert_eq!(st_after_patch["user"]["displayName"], "Alice Chen");

    // 8. 退出登录清空凭据并通知远端
    let logged_out = dispatch(&service, "bots.command", &json!({"operation": "logout"}))
        .await
        .unwrap();
    assert_eq!(logged_out["ok"], true);
    assert!(mock_state.logout_called.load(Ordering::SeqCst));
    let st_after_logout = dispatch(&service, "bots.read", &json!({"operation": "status"}))
        .await
        .unwrap();
    assert_eq!(st_after_logout["signedIn"], false);

    server_task.abort();
}

#[tokio::test]
async fn session_401_clears_credentials_and_transport_error_marks_unknown() {
    let dir = tempfile::tempdir().unwrap();
    let mock_state = MockGatewayState::new(None);
    let (base_url, server_task) = start_mock_gateway(mock_state.clone()).await;

    let store = GatewayConfigStore::with_env_gateway_url(dir.path(), Some(base_url));
    let service = BotGatewayService::load(store).unwrap();
    let mut events = service.subscribe_events();

    // 环境变量回退生效
    let st = dispatch(&service, "bots.read", &json!({"operation": "status"}))
        .await
        .unwrap();
    assert_eq!(st["gatewayUrlSource"], "env");

    // 登录成功
    let login = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "alice",
            "password": "secret123"
        }),
    )
    .await
    .unwrap();
    assert_eq!(login["ok"], true);

    // 模拟服务端令 session 失效 -> 下一次请求收到 401 时自动清态并广播 sessionExpired
    mock_state.force_401.store(true, Ordering::SeqCst);
    let expired_resp = dispatch(
        &service,
        "bots.read",
        &json!({"operation": "request", "path": "/api/v1/bots"}),
    )
    .await
    .unwrap();
    assert_eq!(expired_resp["status"], 401);

    let mut saw_expired = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Ok(ev)) = tokio::time::timeout(Duration::from_millis(200), events.recv()).await
            && ev["kind"] == "authChanged"
            && ev["signedIn"] == false
            && ev["reason"] == "sessionExpired"
        {
            saw_expired = true;
            break;
        }
    }
    assert!(saw_expired);

    // 恢复登录，随后关闭服务器模拟写操作传输中断 -> submissionUnknown == true
    mock_state.force_401.store(false, Ordering::SeqCst);
    let relogin = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "alice",
            "password": "secret123"
        }),
    )
    .await
    .unwrap();
    assert_eq!(relogin["ok"], true);

    server_task.abort();
    // 指向本地未监听端口，确保必定触发传输错误
    let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);
    let _ = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "gatewayUrl": format!("http://{dead_addr}")
        }),
    )
    .await
    .unwrap();
    let failed_login = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "alice",
            "password": "secret123"
        }),
    )
    .await
    .unwrap();
    assert_eq!(failed_login["ok"], false);
    assert_eq!(failed_login["submissionUnknown"], true);
}

#[tokio::test]
async fn cross_origin_credentials_isolated_and_existing_arena_file_does_not_block() {
    let dir = tempfile::tempdir().unwrap();
    // 1. 写入旧 Arena 的 bots/credentials.json（含旧字段 token/providerKeys），新 Gateway 凭据文件不应被其阻塞
    let bots_dir = dir.path().join("bots");
    areal_local_service::storage::private_dir(&bots_dir).unwrap();
    std::fs::write(
        bots_dir.join("credentials.json"),
        r#"{"token":"old-arena-tok","providerKeys":{"openai":"sk-old"}}"#,
    )
    .unwrap();

    let state_a = MockGatewayState::new(Some("token-a"));
    let (url_a, task_a) = start_mock_gateway(state_a).await;

    // Gateway B 校验收到的 X-Gateway-Token，用于断言绝不会泄露 A 的 token
    let seen_b_tokens: Arc<Mutex<Vec<Option<String>>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_b_clone = seen_b_tokens.clone();
    let app_b = Router::new().route(
        "/healthz",
        get(move |headers: HeaderMap| {
            let seen = seen_b_clone.clone();
            async move {
                seen.lock().unwrap().push(
                    headers
                        .get("x-gateway-token")
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_owned),
                );
                (StatusCode::OK, Json(json!({"ok": true, "version": "b"})))
            }
        }),
    );
    let listener_b = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url_b = format!("http://{}", listener_b.local_addr().unwrap());
    let task_b = tokio::spawn(async move {
        let _ = axum::serve(listener_b, app_b).await;
    });

    let store = GatewayConfigStore::with_env_gateway_url(dir.path(), None);
    let service = BotGatewayService::load(store.clone()).unwrap();

    // 旧文件存在时 status 正常可用
    let initial = dispatch(&service, "bots.read", &json!({"operation": "status"}))
        .await
        .unwrap();
    assert_eq!(initial["gatewayUrlSource"], "unconfigured");

    // 保存 Gateway A + token-a
    dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "gatewayUrl": url_a,
            "apiToken": "token-a"
        }),
    )
    .await
    .unwrap();

    // 探测 Gateway B（不填 apiToken）时，绝对不能携带 Gateway A 的 token-a
    let probe_b = dispatch(
        &service,
        "bots.read",
        &json!({
            "operation": "probe",
            "gatewayUrl": url_b
        }),
    )
    .await
    .unwrap();
    assert_eq!(probe_b["ok"], true);
    assert_eq!(seen_b_tokens.lock().unwrap().as_slice(), &[None]);

    // 切换到 Gateway B（未传新 apiToken）必须清除 Gateway A 的 apiToken
    let switched = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "gatewayUrl": url_b
        }),
    )
    .await
    .unwrap();
    assert_eq!(switched["status"]["hasApiToken"], false);
    assert_eq!(switched["status"]["signedIn"], false);

    // 模拟崩溃导致 gateway.json 与 gateway-credentials.json 指向不同 Origin：resolve 不得泄露旧凭据
    let mut mismatched_creds = store.load_credentials().unwrap();
    mismatched_creds.gateway_url = Some(url_a.clone());
    mismatched_creds.api_token = Some("token-a".into());
    mismatched_creds.session_token = Some("sess-a".into());
    store.save_credentials(&mismatched_creds).unwrap();
    let resolved = store.resolve().unwrap();
    assert_eq!(resolved.api_token, None);
    assert_eq!(resolved.session_token, None);

    task_a.abort();
    task_b.abort();
}

#[tokio::test]
async fn gateway_api_token_401_preserves_session_and_command_id_deduplicates() {
    let dir = tempfile::tempdir().unwrap();
    let mock_state = MockGatewayState::new(Some("good-gw-token"));
    let (base_url, server_task) = start_mock_gateway(mock_state).await;

    let store = GatewayConfigStore::with_env_gateway_url(dir.path(), None);
    let service = BotGatewayService::load(store).unwrap();

    dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "gatewayUrl": base_url,
            "apiToken": "good-gw-token"
        }),
    )
    .await
    .unwrap();

    let login = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "alice",
            "password": "secret123"
        }),
    )
    .await
    .unwrap();
    assert_eq!(login["ok"], true);

    // 替换为错误的 Gateway API Token（同一地址）：HTTP 与 WS 收到 401 invalid gateway token 不得擦除用户登录态
    dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "apiToken": "wrong-gw-token"
        }),
    )
    .await
    .unwrap();

    let bad_gw_resp = dispatch(
        &service,
        "bots.read",
        &json!({"operation": "request", "path": "/api/v1/bots"}),
    )
    .await
    .unwrap();
    assert_eq!(bad_gw_resp["status"], 401);

    // 稍等 WS 握手收到 401 后，确认 signedIn 仍然为 true
    tokio::time::sleep(Duration::from_millis(150)).await;
    let st_after_bad_gw = dispatch(&service, "bots.read", &json!({"operation": "status"}))
        .await
        .unwrap();
    assert_eq!(st_after_bad_gw["signedIn"], true);

    // 恢复正确 API Token 后，无需重新登录即可直接访问
    dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "apiToken": "good-gw-token"
        }),
    )
    .await
    .unwrap();
    let ok_again = dispatch(
        &service,
        "bots.read",
        &json!({"operation": "request", "path": "/api/v1/bots"}),
    )
    .await
    .unwrap();
    assert_eq!(ok_again["ok"], true);

    // 同一 commandId 重试写入返回原缓存回执（幂等受理）
    let cmd_params = json!({
        "operation": "request",
        "method": "POST",
        "path": "/api/v1/bots",
        "body": {"name": "幂等助手"}
    });
    let first = service
        .execute_command_with_id("11111111-1111-4111-8111-111111111111", &cmd_params)
        .await
        .unwrap();
    let second = service
        .execute_command_with_id("11111111-1111-4111-8111-111111111111", &cmd_params)
        .await
        .unwrap();
    assert_eq!(first, second);
    assert_eq!(first["receipt"]["body"]["bot"]["name"], "幂等助手");

    server_task.abort();
}

#[tokio::test]
async fn connector_mutations_enforce_auth_epoch_and_redact_reflected_pat() {
    let dir = tempfile::tempdir().unwrap();
    let mock_state = MockGatewayState::new(Some("gw-secret"));
    let connect_hits = Arc::new(AtomicBool::new(false));
    let connect_hits_route = connect_hits.clone();

    let app = Router::new()
        .route(
            "/api/v1/auth/login",
            post(
                |State(st): State<MockGatewayState>, Json(body): Json<Value>| async move {
                    let tok = st.valid_session_token.lock().unwrap().clone();
                    (
                        StatusCode::OK,
                        Json(json!({
                            "token": tok,
                            "user": {
                                "id": format!("u_{}", body["username"].as_str().unwrap_or("x")),
                                "username": body["username"],
                                "displayName": "User",
                                "avatarColor": "#FF6B1A",
                                "status": "active"
                            }
                        })),
                    )
                },
            ),
        )
        .route(
            "/api/v1/oauth-connectors/git-host/connect",
            post(move |Json(body): Json<Value>| {
                let hits = connect_hits_route.clone();
                async move {
                    hits.store(true, Ordering::SeqCst);
                    let submitted = body["token"].as_str().unwrap_or("");
                    (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "code": "invalid_pat",
                            "error": format!("Git host rejected PRIVATE-TOKEN={submitted} from upstream"),
                            "echo": submitted,
                            "token": submitted
                        })),
                    )
                }
            }),
        )
        .with_state(mock_state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let server_task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let store = GatewayConfigStore::with_env_gateway_url(dir.path(), None);
    let service = BotGatewayService::load(store).unwrap();

    dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "configureGateway",
            "gatewayUrl": base_url,
            "apiToken": "gw-secret"
        }),
    )
    .await
    .unwrap();

    let login = dispatch(
        &service,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "alice",
            "password": "secret123"
        }),
    )
    .await
    .unwrap();
    assert_eq!(login["ok"], true);
    let current_epoch = login["gatewayStatus"]["authEpoch"].as_u64().unwrap();

    // 1. 过期 authEpoch 提交凭据必须在 Host 锁内直接拒绝，不得访问远端 Gateway
    let stale_res = service
        .execute_command_with_id(
            "22222222-2222-4222-8222-222222222222",
            &json!({
                "operation": "request",
                "method": "POST",
                "path": "/api/v1/oauth-connectors/git-host/connect",
                "body": { "token": "pat-never-sent-123456" },
                "expectedAuthEpoch": current_epoch.saturating_sub(1),
            }),
        )
        .await
        .unwrap();
    assert_eq!(stale_res["receipt"]["ok"], false);
    assert_eq!(stale_res["receipt"]["status"], 409);
    assert_eq!(stale_res["receipt"]["code"], "auth_epoch_mismatch");
    assert!(
        !connect_hits.load(Ordering::SeqCst),
        "stale expectedAuthEpoch must be rejected before dispatching upstream"
    );

    // 2. 匹配 authEpoch 提交 PAT 时，即使上游错误回显了明文 PAT，回执与 CommandLedger 缓存均不得包含该明文
    let sentinel_pat = "pat-sentinel-secret-998877";
    let pat_cmd = json!({
        "operation": "request",
        "method": "POST",
        "path": "/api/v1/oauth-connectors/git-host/connect",
        "body": { "token": sentinel_pat },
        "expectedAuthEpoch": current_epoch,
    });
    let first = service
        .execute_command_with_id("33333333-3333-4333-8333-333333333333", &pat_cmd)
        .await
        .unwrap();
    let replayed = service
        .execute_command_with_id("33333333-3333-4333-8333-333333333333", &pat_cmd)
        .await
        .unwrap();
    assert!(connect_hits.load(Ordering::SeqCst));
    assert_eq!(first, replayed);
    assert_eq!(first["receipt"]["ok"], false);
    assert_eq!(first["receipt"]["status"], 400);
    assert_eq!(first["receipt"]["code"], "invalid_pat");
    assert_eq!(first["receipt"]["body"], Value::Null);
    let serialized = serde_json::to_string(&first).unwrap();
    assert!(
        !serialized.contains(sentinel_pat),
        "reflected PAT leaked into Host receipt: {serialized}"
    );

    server_task.abort();
}

#[test]
fn gateway_store_resolves_saved_over_env_over_build_default() {
    let dir = tempfile::tempdir().unwrap();
    let store = GatewayConfigStore::with_gateway_urls(
        dir.path(),
        None,
        Some("https://default.example.org/bot/".to_owned()),
    );
    let resolved = store.resolve().unwrap();
    assert_eq!(
        resolved.gateway_url.as_deref(),
        Some("https://default.example.org/bot")
    );
    assert_eq!(resolved.gateway_url_source, "default");

    let env_store = GatewayConfigStore::with_gateway_urls(
        dir.path(),
        Some("https://env.example.org/bot".to_owned()),
        Some("https://default.example.org/bot".to_owned()),
    );
    let env_resolved = env_store.resolve().unwrap();
    assert_eq!(
        env_resolved.gateway_url.as_deref(),
        Some("https://env.example.org/bot")
    );
    assert_eq!(env_resolved.gateway_url_source, "env");
}

#[tokio::test]
async fn default_gateway_upgrade_never_rebinds_old_origin_credentials_on_login_or_save() {
    use super::store::{GatewayCredentials, GatewayState};

    let dir = tempfile::tempdir().unwrap();
    let app = Router::new().route(
        "/api/v1/auth/login",
        post(|| async {
            Json(json!({
                "token": "new-b-session-token",
                "user": { "id": "u-b", "username": "bob", "displayName": "Bob", "avatarColor": "#222", "status": "active" }
            }))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let gateway_b = format!("http://{addr}");
    let server_task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    // Seed old disk credentials bound to gateway A while state.gateway_url is None (used old default A).
    let seed_store = GatewayConfigStore::with_gateway_urls(dir.path(), None, None);
    seed_store
        .commit(
            &GatewayState {
                version: 2,
                gateway_url: None,
                user: Some(json!({"id": "u-a", "username": "alice"})),
            },
            &GatewayCredentials {
                version: 1,
                gateway_url: Some("https://old-gateway-a.example.org/bot".to_owned()),
                api_token: Some("secret-api-token-for-a".to_owned()),
                session_token: Some("secret-session-for-a".to_owned()),
            },
        )
        .unwrap();

    // Case 1: Upgrade to build default B and save same URL B via configureGateway -> A's tokens must be purged, never rebound to B.
    let upgraded_store =
        GatewayConfigStore::with_gateway_urls(dir.path(), None, Some(gateway_b.clone()));
    let service = BotGatewayService::load(upgraded_store.clone()).unwrap();
    let saved = dispatch(
        &service,
        "bots.command",
        &json!({ "operation": "configureGateway", "gatewayUrl": gateway_b }),
    )
    .await
    .unwrap();
    assert_eq!(saved["status"]["hasApiToken"], false);
    assert_eq!(saved["status"]["signedIn"], false);
    let after_save_creds = upgraded_store.load_credentials().unwrap();
    assert_eq!(after_save_creds.api_token, None);
    assert_eq!(after_save_creds.session_token, None);

    // Re-seed A's credentials and test Case 2: direct login against default B without configureGateway.
    seed_store
        .commit(
            &GatewayState {
                version: 2,
                gateway_url: None,
                user: Some(json!({"id": "u-a", "username": "alice"})),
            },
            &GatewayCredentials {
                version: 1,
                gateway_url: Some("https://old-gateway-a.example.org/bot".to_owned()),
                api_token: Some("secret-api-token-for-a".to_owned()),
                session_token: Some("secret-session-for-a".to_owned()),
            },
        )
        .unwrap();
    let service2 = BotGatewayService::load(upgraded_store.clone()).unwrap();
    let login = dispatch(
        &service2,
        "bots.command",
        &json!({
            "operation": "login",
            "username": "bob",
            "password": "password123"
        }),
    )
    .await
    .unwrap();
    assert_eq!(login["ok"], true);
    let after_login_creds = upgraded_store.load_credentials().unwrap();
    assert_eq!(
        after_login_creds.gateway_url.as_deref(),
        Some(gateway_b.as_str())
    );
    assert_eq!(
        after_login_creds.session_token.as_deref(),
        Some("new-b-session-token")
    );
    assert_eq!(
        after_login_creds.api_token, None,
        "gateway A api_token must never be rebound onto gateway B after login"
    );

    server_task.abort();
}

#[tokio::test]
async fn streaming_bounded_body_rejects_oversized_response_before_buffering() {
    let app = Router::new().route(
        "/huge",
        get(|| async {
            let stream = futures_util::stream::iter(
                (0..32).map(|_| Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b'a'; 1024]))),
            );
            (StatusCode::OK, axum::body::Body::from_stream(stream))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let resp = reqwest::Client::new()
        .get(format!("http://{addr}/huge"))
        .send()
        .await
        .unwrap();
    let err = super::client::read_bounded_body(resp, 4096)
        .await
        .unwrap_err();
    assert!(err.0.contains("超过上限"));
    task.abort();
}

#[test]
fn command_admission_guard_cancels_pre_dispatch_and_marks_post_dispatch_unknown() {
    let ledger = Arc::new(Mutex::new(super::CommandLedger::default()));
    // 未派发前 drop：自动解除 InFlight，允许重新提交同一 commandId。
    assert!(ledger.lock().unwrap().admit("cmd-pre").unwrap().is_none());
    {
        let _guard = super::CommandAdmissionGuard::new(ledger.clone(), "cmd-pre".into());
    }
    assert!(ledger.lock().unwrap().admit("cmd-pre").unwrap().is_none());
    ledger.lock().unwrap().cancel_before_side_effect("cmd-pre");

    // 派发后任务被取消，重试只能收到原回执。
    assert!(ledger.lock().unwrap().admit("cmd-post").unwrap().is_none());
    {
        let guard = super::CommandAdmissionGuard::new(ledger.clone(), "cmd-post".into());
        guard.dispatched.store(true, Ordering::Release);
    }
    let replay = ledger
        .lock()
        .unwrap()
        .admit("cmd-post")
        .unwrap()
        .expect("post-dispatch dropped command must be settled as UNKNOWN");
    assert_eq!(replay["receipt"]["submissionUnknown"], true);
    assert_eq!(replay["receipt"]["code"], "command_interrupted");
}

#[tokio::test]
async fn logout_and_configure_recover_from_corrupt_bot_config() {
    let root = tempfile::tempdir().unwrap();
    let bots_dir = root.path().join("bots");
    areal_local_service::storage::private_dir(&bots_dir).unwrap();
    std::fs::write(bots_dir.join("gateway.json"), b"{broken-gateway").unwrap();

    let store = GatewayConfigStore::with_gateway_urls(root.path(), None, None);
    let service = BotGatewayService::load(store).unwrap();
    let out = service.logout().await.unwrap();
    assert_eq!(out["ok"], true);
    let backups: Vec<_> = std::fs::read_dir(&bots_dir)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("gateway.json.corrupt.")
        })
        .collect();
    assert_eq!(backups.len(), 1);
    assert_eq!(
        std::fs::read(backups[0].path()).unwrap(),
        b"{broken-gateway"
    );
}

#[tokio::test]
async fn pre_dispatch_auth_config_failure_allows_same_command_id_retry() {
    let root = tempfile::tempdir().unwrap();
    let store = GatewayConfigStore::with_gateway_urls(root.path(), None, None);
    let service = BotGatewayService::load(store).unwrap();
    let params = json!({
        "operation": "login",
        "username": "alice",
        "password": "secret123"
    });
    // 网关未配置时请求尚未发送，修正配置后可继续使用同一命令 ID。
    let first_err = service
        .execute_command_with_id("cmd-login-retry", &params)
        .await
        .unwrap_err();
    assert!(first_err.to_string().contains("BOT_GATEWAY_NOT_CONFIGURED"));
    assert!(service.settled_command("cmd-login-retry").is_none());

    // 启动模拟网关并配置地址后，使用同一 commandId 重试必须正常派发并成功。
    let (base_url, server_task) = start_mock_gateway(MockGatewayState::new(None)).await;
    service
        .configure_gateway(Some(Some(base_url)), None, false)
        .unwrap();
    let retried = service
        .execute_command_with_id("cmd-login-retry", &params)
        .await
        .unwrap();
    assert_eq!(retried["commandId"], "cmd-login-retry");
    assert_eq!(retried["receipt"]["ok"], true);
    server_task.abort();
}

#[tokio::test]
async fn incomplete_login_response_returns_the_original_unknown_receipt_immediately() {
    let root = tempfile::tempdir().unwrap();
    let gateway = MockGatewayState::new(None);
    gateway.valid_session_token.lock().unwrap().clear();
    let (url, server) = start_mock_gateway(gateway).await;
    let store = GatewayConfigStore::with_gateway_urls(root.path(), Some(url), None);
    let service = BotGatewayService::load(store).unwrap();
    let params = json!({"operation":"login","username":"alice","password":"secret123"});
    let id = "cmd-incomplete-login";
    let first = service.execute_command_with_id(id, &params).await.unwrap();
    assert_eq!(first["admissionState"], "unknown");
    assert_eq!(service.settled_command(id), Some(first.clone()));
    server.abort();
    assert_eq!(
        service.execute_command_with_id(id, &params).await.unwrap(),
        first
    );
}

#[tokio::test]
async fn invalid_header_token_fails_before_dispatch_and_allows_same_command_id_retry() {
    let root = tempfile::tempdir().unwrap();
    let (base_url, server_task) =
        start_mock_gateway(MockGatewayState::new(Some("good-token"))).await;
    let store = GatewayConfigStore::with_gateway_urls(root.path(), None, None);
    // 模拟磁盘上存在含内部换行的异常 apiToken：请求头构造必须在标记已派发前失败。
    store
        .commit(
            &super::store::GatewayState {
                version: 2,
                gateway_url: Some(base_url.clone()),
                user: None,
            },
            &super::store::GatewayCredentials {
                version: 1,
                gateway_url: Some(base_url.clone()),
                api_token: Some("bad\ntoken".into()),
                session_token: None,
            },
        )
        .unwrap();
    let service = BotGatewayService::load(store.clone()).unwrap();
    let params = json!({
        "operation": "login",
        "username": "alice",
        "password": "secret123"
    });
    let err = service
        .execute_command_with_id("cmd-header-retry", &params)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("INVALID_PARAMS"));
    assert!(service.settled_command("cmd-header-retry").is_none());

    // 修正 token 后，同一 commandId 必须可重新派发并成功。
    service
        .configure_gateway(None, Some("good-token".into()), false)
        .unwrap();
    let ok = service
        .execute_command_with_id("cmd-header-retry", &params)
        .await
        .unwrap();
    assert_eq!(ok["commandId"], "cmd-header-retry");
    assert_eq!(ok["receipt"]["ok"], true);
    server_task.abort();
}
