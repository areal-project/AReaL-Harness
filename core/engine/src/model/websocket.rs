//! 显式启用的 Responses WebSocket：只复用已完整结束的同 Turn 连接。
use super::*;
use futures_util::SinkExt;
use std::{collections::HashMap, sync::Arc, time::Instant};
use tokio_tungstenite::{WebSocketStream, tungstenite::Message as WsMessage};
mod handshake;

type Socket = WebSocketStream<reqwest::Upgraded>;
type Owner = (String, String);
const MAX_SESSIONS: usize = 16;
const MAX_POOL_BYTES: usize = 32 * 1024 * 1024;
const IDLE: Duration = Duration::from_secs(120);

pub(super) struct Cached {
    socket: Socket,
    request: Value,
    output: Vec<Value>,
    response_id: String,
    touched: Instant,
    bytes: usize,
}
#[derive(Default)]
pub(super) struct Pool {
    entries: HashMap<Owner, Cached>,
}
impl Pool {
    fn insert(&mut self, key: Owner, cached: Cached) {
        self.entries.retain(|_, v| v.touched.elapsed() < IDLE);
        if cached.bytes > MAX_POOL_BYTES {
            return;
        }
        self.entries.insert(key, cached);
        while self.entries.len() > MAX_SESSIONS
            || self.entries.values().map(|v| v.bytes).sum::<usize>() > MAX_POOL_BYTES
        {
            let key = self
                .entries
                .iter()
                .min_by_key(|(_, v)| v.touched)
                .map(|(k, _)| k.clone());
            if let Some(key) = key {
                self.entries.remove(&key);
            } else {
                break;
            }
        }
    }
}

fn comparable(item: &Value) -> Value {
    let mut item = item.clone();
    if item["role"] == "assistant" && item.get("content").is_some() {
        if let Some(object) = item.as_object_mut() {
            object.remove("id");
            object.remove("status");
            if object.get("type").is_some_and(|v| v == "message") {
                object.remove("type");
            }
        }
        if let Some(parts) = item["content"].as_array_mut() {
            for part in parts {
                if part["annotations"].as_array().is_some_and(Vec::is_empty) {
                    part.as_object_mut().unwrap().remove("annotations");
                }
            }
        }
    }
    item
}

fn continuation(previous: &Value, output: &[Value], current: &Value) -> Option<Vec<Value>> {
    let mut old = previous.clone();
    let mut new = current.clone();
    old.as_object_mut()?.remove("input");
    new.as_object_mut()?.remove("input");
    if old != new {
        return None;
    }
    let old_input = previous["input"].as_array()?;
    let current_input = current["input"].as_array()?;
    let length = old_input.len().checked_add(output.len())?;
    if length > current_input.len() {
        return None;
    }
    if !old_input
        .iter()
        .chain(output)
        .zip(current_input)
        .all(|(a, b)| comparable(a) == comparable(b))
    {
        return None;
    }
    Some(current_input[length..].to_vec())
}

struct Inflight {
    socket: Option<Socket>,
    request: Value,
    output: Vec<Value>,
    response_id: Option<String>,
    decoder: Decoder,
    queue: VecDeque<ModelEvent>,
    complete: bool,
    failed: bool,
    owner: Option<Owner>,
    pool: Arc<tokio::sync::Mutex<Pool>>,
    audit: audit::Audit,
}

impl HttpModel {
    pub(super) fn uses_websocket(&self) -> bool {
        self.options.responses_websocket && self.network_route != Some("proxy")
    }

    pub(super) async fn has_cached_response(&self, thread_id: &str, turn_id: &str) -> bool {
        self.websocket_pool
            .lock()
            .await
            .entries
            .get(&(thread_id.to_owned(), turn_id.to_owned()))
            .is_some_and(|entry| entry.touched.elapsed() < IDLE)
    }

    pub(super) async fn websocket_stream(
        &self,
        body: Value,
        purpose: RequestPurpose,
        limits: ToolCallLimits,
        response_limit: usize,
    ) -> Result<ModelStream> {
        let owner = REQUEST_OWNER.try_with(Clone::clone).ok();
        // 摘要不共享求解连接；池只属于此模型实例，凭据变更会重建模型。
        // omit 不能引用服务端旧响应，即使其 output 没显式返回 reasoning。
        let reuse_owner = owner.clone().filter(|_| {
            purpose == RequestPurpose::Solve
                && self.options.history_thinking == HistoryThinking::Preserve
        });
        let cached = if let Some(key) = &reuse_owner {
            let mut pool = self.websocket_pool.lock().await;
            pool.entries.retain(|_, v| v.touched.elapsed() < IDLE);
            pool.entries.remove(key)
        } else {
            None
        };
        // 不同网关对无 previous_response_id 的同连接请求有隐式追加行为。
        // 不能续接或对端已在空闲期关闭连接时，丢弃旧连接并用新连接发送完整输入。
        let cached = cached.and_then(|mut cached| {
            let delta = continuation(&cached.request, &cached.output, &body)?;
            use futures_util::FutureExt;
            while let Some(event) = cached.socket.next().now_or_never() {
                match event {
                    Some(Ok(WsMessage::Ping(_))) | Some(Ok(WsMessage::Pong(_))) => {}
                    _ => return None,
                }
            }
            Some((cached, delta))
        });
        let mut wire = body.clone();
        wire.as_object_mut().unwrap().remove("stream");
        wire["type"] = json!("response.create");
        let cached_socket = cached.map(|(cached, delta)| {
            wire["input"] = json!(delta);
            wire["previous_response_id"] = json!(cached.response_id);
            cached.socket
        });
        // 先检查实际发送封套；超限时连握手请求也不发出。
        let encoded = self.encode_request(&wire, purpose)?;
        let mut audit = audit::Audit::new(self.audit_directory.as_deref(), &body, purpose);
        audit.value["historyThinking"] = json!(self.options.history_thinking);
        audit.endpoint(&self.endpoint);
        audit.value["transport"] = json!("responses-websocket");
        audit.value["networkRoute"] = json!("direct");
        audit.value["incremental"] = json!(wire.get("previous_response_id").is_some());
        audit.value["wireInputItems"] = json!(wire["input"].as_array().map_or(0, Vec::len));
        use sha2::{Digest, Sha256};
        audit.value["wireBodySha256"] = json!(format!("{:x}", Sha256::digest(&encoded)));
        audit.value["wireBodyBytes"] = json!(encoded.len());
        let socket = if let Some(socket) = cached_socket {
            socket
        } else {
            self.websocket_handshake(owner.as_ref(), purpose, &mut audit)
                .await
                .inspect_err(|error| {
                    audit_http_error(&mut audit, error);
                })?
        };
        let mut socket = socket;
        // 发送失败也可能已被接收；不在此处降级 HTTP 或重放。
        let frame = WsMessage::Text(String::from_utf8(encoded)?.into());
        RequestCapacity::check_dispatch(&mut audit, audit::DispatchStage::WebsocketResponseCreate)?;
        audit.value["httpAttempts"] = json!(1);
        let sent = socket.send(frame).await;
        crate::record_trajectory_json(&tracing::Span::current(), "areal.model.request.wire", &wire);
        if sent.is_err() {
            audit.value["outcome"] = json!("failed");
            audit.value["error"] = json!("websocket send failed");
            return Err(ModelFailure::Transport.into());
        }
        let state = Inflight {
            socket: Some(socket),
            request: body,
            output: Vec::new(),
            response_id: None,
            decoder: Decoder::Responses(ResponsesDecoder::with_retain_limit(
                limits,
                response_limit,
            ))
            .for_purpose(purpose),
            queue: VecDeque::new(),
            complete: false,
            failed: false,
            owner: reuse_owner,
            pool: self.websocket_pool.clone(),
            audit,
        };
        Ok(Box::pin(futures_util::stream::unfold(
            state,
            |mut state| async move {
                loop {
                    if let Some(event) = state.queue.pop_front() {
                        if let ModelEvent::Usage(usage) = &event {
                            let mut total: ModelUsage =
                                serde_json::from_value(state.audit.value["usage"].clone())
                                    .unwrap_or_default();
                            total.add_assign(usage);
                            state.audit.value["usage"] = json!(total);
                            state.audit.value["usageObserved"] = json!(true);
                        }
                        if matches!(&event,ModelEvent::TextDelta(t) if !t.is_empty()) {
                            state.audit.mark_first("timeToFirstTextDeltaMs");
                        }
                        if matches!(&event,ModelEvent::ReasoningDelta{delta,..} if !delta.is_empty())
                        {
                            state.audit.mark_first("timeToFirstReasoningDeltaMs");
                        }
                        return Some((Ok(event), state));
                    }
                    if state.failed {
                        return None;
                    }
                    if let Some(mut error) = state.decoder.take_pending_error() {
                        state.audit.bind_stream_error(&mut error);
                        state.failed = true;
                        state.socket.take();
                        state.audit.value["outcome"] = json!("failed");
                        state.audit.value["terminalOutcome"] = json!(terminal_outcome(&error));
                        state.audit.value["finalUsageConfirmed"] =
                            json!(error.is::<FinalUsageError>());
                        return Some((Err(error), state));
                    }
                    if state.complete {
                        state.audit.value["outcome"] = json!("completed");
                        if let (Some(owner), Some(response_id), Some(socket)) = (
                            state.owner.take(),
                            state.response_id.take(),
                            state.socket.take(),
                        ) {
                            let bytes = response_output::json_bytes(&state.request)
                                .unwrap_or(usize::MAX)
                                .saturating_add(
                                    response_output::json_bytes(&state.output)
                                        .unwrap_or(usize::MAX),
                                );
                            // 无后续请求时也释放空闲连接；定时器只持有弱引用。
                            let weak_pool = Arc::downgrade(&state.pool);
                            let expire_owner = owner.clone();
                            tokio::spawn(async move {
                                tokio::time::sleep(IDLE).await;
                                if let Some(pool) = weak_pool.upgrade() {
                                    let mut pool = pool.lock().await;
                                    if pool
                                        .entries
                                        .get(&expire_owner)
                                        .is_some_and(|entry| entry.touched.elapsed() >= IDLE)
                                    {
                                        pool.entries.remove(&expire_owner);
                                    }
                                }
                            });
                            state.pool.lock().await.insert(
                                owner,
                                Cached {
                                    socket,
                                    request: std::mem::take(&mut state.request),
                                    output: std::mem::take(&mut state.output),
                                    response_id,
                                    touched: Instant::now(),
                                    bytes,
                                },
                            );
                        }
                        return None;
                    }
                    let result: Result<Vec<ModelEvent>> = async {
                        let message = state
                            .socket
                            .as_mut()
                            .unwrap()
                            .next()
                            .await
                            .ok_or(ModelFailure::Incomplete)?
                            .map_err(|_| ModelFailure::Transport)?;
                        let text = match message {
                            WsMessage::Text(text) => text.to_string(),
                            WsMessage::Ping(_) => {
                                // 静默思考期间只轮询接收端不会自动把 tungstenite 排队的 Pong 刷入套接字。
                                state
                                    .socket
                                    .as_mut()
                                    .unwrap()
                                    .flush()
                                    .await
                                    .map_err(|_| ModelFailure::Transport)?;
                                return Ok(vec![ModelEvent::Activity]);
                            }
                            WsMessage::Pong(_) => {
                                return Ok(vec![ModelEvent::Activity]);
                            }
                            WsMessage::Close(_) => return Err(ModelFailure::Incomplete.into()),
                            _ => bail!("unexpected Responses WebSocket frame"),
                        };
                        state.audit.mark_first("timeToFirstResponseBytesMs");
                        anyhow::ensure!(
                            text.len() <= MAX_SSE_BYTES,
                            "WebSocket frame exceeds budget"
                        );
                        let event: Value = serde_json::from_str(&text).map_err(|_| {
                            anyhow::Error::new(super::ProviderProtocolError {
                                message: "invalid Responses WebSocket JSON",
                                reason: "invalid_websocket_json",
                            })
                        })?;
                        let is_complete = event["type"] == "response.completed";
                        // 续接只信终态完整 output；逐项缓存一份随即被替换的副本会反复扫描历史。
                        let events = state.decoder.feed(format!("data: {text}\n\n").as_bytes());
                        state.audit.value["usageDetails"] = state.decoder.usage_details();
                        telemetry::usage(&state.audit.value["usageDetails"]);
                        let mut events = events?;
                        // 解码器在终态校验失败时先交付同帧已知的 usage，再报告错误。
                        if is_complete && state.decoder.done() {
                            state.response_id = event["response"]["id"]
                                .as_str()
                                .filter(|id| {
                                    !id.is_empty()
                                        && id.len() <= 256
                                        && id.bytes().all(|b| {
                                            b.is_ascii_alphanumeric() || b == b'_' || b == b'-'
                                        })
                                })
                                .map(str::to_owned);
                            if let Some(output) = event["response"]["output"]
                                .as_array()
                                .filter(|items| !items.is_empty())
                            {
                                if state.owner.is_some() && state.response_id.is_some() {
                                    // 缓存与历史回放一致的合并后 ProviderContext 项，避免终态 summary/密文为 null 时同轮续接比对失配。
                                    let merged = events.iter().find_map(|ev| match ev {
                                        ModelEvent::ProviderContext(ctx)
                                            if ctx["type"] == "areal_response_output" =>
                                        {
                                            ctx["items"].as_array().cloned()
                                        }
                                        _ => None,
                                    });
                                    state.output = merged.unwrap_or_else(|| output.clone());
                                }
                            } else {
                                // 没有完整输出基线时不能发送 delta，否则会重复回放已生成文本。
                                state.response_id = None;
                            }
                            state.complete = true;
                        }
                        if state.decoder.take_progress() {
                            events.push(ModelEvent::Progress);
                        } else if events.is_empty() {
                            events.push(ModelEvent::Activity);
                        }
                        Ok(events)
                    }
                    .await;
                    match result {
                        Ok(events) => state.queue.extend(events),
                        Err(mut error) => {
                            state.audit.bind_stream_error(&mut error);
                            state.failed = true;
                            state.socket.take();
                            state.audit.value["outcome"] = json!("failed");
                            state.audit.value["error"] = json!("responses websocket failed");
                            state.audit.value["terminalOutcome"] = json!(terminal_outcome(&error));
                            return Some((Err(error), state));
                        }
                    }
                }
            },
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, extract::ws::WebSocketUpgrade, routing::get};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn continuation_requires_output_prefix_and_all_request_properties() {
        let old = json!({"model":"fixture","input":[{"role":"user","content":"task"}],"tools":[{"name":"write"}],"reasoning":{"effort":"low"}});
        let output = vec![
            json!({"type":"message","id":"msg_1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"done","annotations":[]}]}),
        ];
        let mut new = old.clone();
        new["input"].as_array_mut().unwrap().extend([
            json!({"role":"assistant","content":[{"type":"output_text","text":"done"}]}),
            json!({"role":"user","content":"next"}),
        ]);
        assert_eq!(continuation(&old, &output, &new).unwrap().len(), 1);
        for key in ["model", "tools", "reasoning", "new_parameter"] {
            let mut changed = new.clone();
            changed[key] = json!("different");
            assert!(continuation(&old, &output, &changed).is_none());
        }
        new["input"][1]["content"][0]["text"] = json!("rewritten");
        assert!(continuation(&old, &output, &new).is_none());
    }

    async fn fixture() -> (
        String,
        tokio::sync::mpsc::UnboundedReceiver<Value>,
        Arc<AtomicUsize>,
        tokio::task::JoinHandle<()>,
    ) {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let connections = Arc::new(AtomicUsize::new(0));
        let counter = connections.clone();
        let app=Router::new().route("/responses",get(move |headers: axum::http::HeaderMap, ws:WebSocketUpgrade| {
            let tx=tx.clone();let counter=counter.clone();
            async move { ws.on_upgrade(move |mut socket| async move {
                let connection=counter.fetch_add(1,Ordering::SeqCst);
                while let Some(Ok(axum::extract::ws::Message::Text(text)))=socket.recv().await {
                    let mut request:Value=serde_json::from_str(&text).unwrap();request["connection"]=json!(connection);request["sessionHeader"]=json!(headers.get("session-id").and_then(|h|h.to_str().ok()));tx.send(request.clone()).unwrap();
                    if request["model"]=="hang" { while socket.recv().await.is_some() {} return; }
                    if request["model"]=="disconnect" { return; }
                    if request["model"]=="review-fixture" && request["input"].to_string().contains("inspect fixture") {
                        let item = json!({"type":"function_call","id":"item","call_id":"unused","name":"unused","arguments":"{}"});
                        for event in [json!({"type":"response.output_item.done","item":item}),json!({"type":"response.completed","response":{"status":"completed","output":[item],"usage":{"input_tokens":7,"output_tokens":3}}})] {
                            socket.send(axum::extract::ws::Message::Text(event.to_string().into())).await.unwrap();
                        }
                        continue;
                    }
                    if request["model"]=="incomplete" {
                        socket.send(axum::extract::ws::Message::Text(json!({"type":"response.incomplete","response":{"id":"resp_partial","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":9,"output_tokens":2}}}).to_string().into())).await.unwrap();continue;
                    }
                    if matches!(request["model"].as_str(), Some("failed-no-usage" | "incomplete-no-usage")) {
                        let status = if request["model"]=="failed-no-usage" {"failed"} else {"incomplete"};
                        socket.send(axum::extract::ws::Message::Text(json!({"type":format!("response.{status}"),"response":{"status":status,"service_tier":"default","error":{"code":"server_error"},"incomplete_details":{"reason":"max_output_tokens"}}}).to_string().into())).await.unwrap();continue;
                    }
                    let output=json!({"type":"message","id":"msg_fixture","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[]}]});
                    for event in [json!({"type":"response.output_text.delta","delta":"ok"}),json!({"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":if request["model"]=="missing-output" {json!(null)} else {json!([output])},"usage":{"input_tokens":10,"input_tokens_details":{"cached_tokens":8},"output_tokens":1}}})] {
                        socket.send(axum::extract::ws::Message::Text(event.to_string().into())).await.unwrap();
                    }
                }
            }) }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (format!("http://{address}/responses"), rx, connections, task)
    }
    async fn run(
        model: &HttpModel,
        owner: (&str, &str),
        messages: Vec<Message>,
    ) -> Vec<Result<ModelEvent>> {
        REQUEST_OWNER
            .scope((owner.0.into(), owner.1.into()), async {
                model
                    .chat(messages, vec![])
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            })
            .await
    }
    fn model(endpoint: String, name: &str) -> HttpModel {
        HttpModel::with_protocol(endpoint, name.into(), None, ModelProtocol::Responses)
            .unwrap()
            .with_options(ModelOptions {
                responses_websocket: true,
                ..Default::default()
            })
            .unwrap()
    }

    #[tokio::test]
    async fn rejected_review_websocket_settles_usage_without_creating_a_solve_continuation() {
        let (endpoint, mut requests, connections, server) = fixture().await;
        let model = model(endpoint, "review-fixture");
        let owner = ("thread", "turn");
        let events = REQUEST_OWNER
            .scope((owner.0.into(), owner.1.into()), async {
                model
                    .chat_for(
                        vec![Message::text("user", "inspect fixture")],
                        vec![],
                        RequestPurpose::PermissionReview,
                    )
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            })
            .await;
        assert!(
            events
                .last()
                .unwrap()
                .as_ref()
                .unwrap_err()
                .is::<FinalUsageError>()
        );
        assert_eq!(events.iter().filter(|e| matches!(e, Ok(ModelEvent::Usage(u)) if (u.input_tokens, u.output_tokens) == (7, 3))).count(), 1);
        assert!(!events.iter().any(|e| matches!(
            e,
            Ok(ModelEvent::ToolCall(_) | ModelEvent::ProviderContext(_))
        )));
        assert!(requests.recv().await.unwrap().get("tools").is_none());
        assert!(!model.has_cached_response(owner.0, owner.1).await);
        let solve = run(&model, owner, vec![Message::text("user", "next task")]).await;
        assert!(solve.iter().all(Result::is_ok));
        assert!(
            requests
                .recv()
                .await
                .unwrap()
                .get("previous_response_id")
                .is_none()
        );
        assert_eq!(connections.load(Ordering::SeqCst), 2);
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn responses_transports_keep_request_buffer_limit_and_failure_usage_across_tasks() {
        let (ws_endpoint, _rx, _, ws_server) = fixture().await;
        let app = Router::new().route("/responses", axum::routing::post(|| async {
            let item = json!({"type":"message","id":"msg_fixture","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[]}]});
            let frame = json!({"type":"response.completed","response":{"id":"resp_fixture","status":"completed","output":[item],"usage":{"input_tokens":10,"output_tokens":1}}});
            ([("content-type","text/event-stream")], format!("data: {frame}\n\n"))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let http_endpoint = format!("http://{}/responses", listener.local_addr().unwrap());
        let http_server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        for (endpoint, ws) in [(ws_endpoint, true), (http_endpoint, false)] {
            let model = HttpModel::with_protocol(
                endpoint,
                "fixture".into(),
                None,
                ModelProtocol::Responses,
            )
            .unwrap()
            .with_options(ModelOptions {
                responses_websocket: ws,
                ..Default::default()
            })
            .unwrap();
            for limit in [16, 1024] {
                let stream = RESPONSE_BUFFER_LIMIT
                    .scope(
                        limit,
                        model.chat(vec![Message::text("user", "hello")], vec![]),
                    )
                    .await
                    .unwrap();
                let events = tokio::spawn(async move { stream.collect::<Vec<_>>().await })
                    .await
                    .unwrap();
                let counts=events.iter().filter(|e| matches!(e,Ok(ModelEvent::Usage(u)) if u.input_tokens==10 && u.output_tokens==1)).count();
                assert_eq!(counts, 1, "limit={limit}, ws={ws}");
                if limit == 16 {
                    let error = events.last().and_then(|e| e.as_ref().err()).unwrap();
                    assert!(
                        error.is::<FinalUsageError>()
                            && format!("{error:#}").contains("response byte limit"),
                        "{error:#}"
                    );
                    assert!(!events.iter().any(|e| matches!(
                        e,
                        Ok(ModelEvent::ProviderContext(_) | ModelEvent::ToolCall(_))
                    )));
                } else {
                    assert!(events.iter().all(Result::is_ok));
                    assert!(events.iter().any(|e| matches!(e,Ok(ModelEvent::ProviderContext(v)) if v["items"][0]["id"]=="msg_fixture")));
                }
            }
        }
        http_server.abort();
        ws_server.abort();
        let _ = tokio::join!(http_server, ws_server);
    }

    #[tokio::test]
    async fn same_turn_uses_delta_other_turns_and_parameter_changes_use_full_input() {
        let (endpoint, mut rx, connections, server) = fixture().await;
        let data = tempfile::tempdir().unwrap();
        let model = model(endpoint, "fixture")
            .with_options(ModelOptions {
                responses_websocket: true,
                responses_prompt_cache: true,
                service_tier: Some("fast".into()),
                ..Default::default()
            })
            .unwrap()
            .with_audit_directory(data.path().into());
        let mut history = vec![Message::text("user", "first")];
        assert!(
            run(&model, ("thread", "turn"), history.clone())
                .await
                .iter()
                .all(Result::is_ok)
        );
        let first = rx.recv().await.unwrap();
        assert!(first.get("previous_response_id").is_none());
        assert_eq!(first["service_tier"], "fast");
        assert_eq!(first["sessionHeader"], "thread");
        assert!(first["prompt_cache_key"].is_string());
        history.extend([
            Message::text("assistant", "ok"),
            Message::text("user", "next"),
        ]);
        assert!(
            run(&model, ("thread", "turn"), history.clone())
                .await
                .iter()
                .all(Result::is_ok)
        );
        let second = rx.recv().await.unwrap();
        assert_eq!(first["prompt_cache_key"], second["prompt_cache_key"]);
        assert_eq!(second["previous_response_id"], "resp_fixture");
        assert_eq!(second["service_tier"], "fast");
        assert_eq!(second["input"].as_array().unwrap().len(), 1);
        assert_eq!(first["connection"], second["connection"]);
        let changed = model
            .clone()
            .with_options(ModelOptions {
                service_tier: Some("default".into()),
                ..model.options.clone()
            })
            .unwrap();
        history.extend([
            Message::text("assistant", "ok"),
            Message::text("user", "third"),
        ]);
        assert!(
            run(&changed, ("thread", "turn"), history.clone())
                .await
                .iter()
                .all(Result::is_ok)
        );
        let third = rx.recv().await.unwrap();
        assert!(third.get("previous_response_id").is_none());
        assert_eq!(third["service_tier"], "default");
        assert_eq!(third["input"].as_array().unwrap().len(), 5);
        assert_ne!(third["connection"], second["connection"]);
        assert!(
            run(&model, ("thread", "other-turn"), history)
                .await
                .iter()
                .all(Result::is_ok)
        );
        let fourth = rx.recv().await.unwrap();
        assert!(fourth.get("previous_response_id").is_none());
        assert_ne!(fourth["connection"], first["connection"]);
        assert_eq!(connections.load(Ordering::SeqCst), 3);
        let rows: Vec<Value> = std::fs::read_to_string(data.path().join("requests.jsonl"))
            .unwrap()
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(rows[1]["incremental"], true);
        assert!(rows.iter().all(|v| v["usageObserved"] == true));
        server.abort();
    }

    #[tokio::test]
    async fn omit_uses_full_input_on_new_connections_even_without_visible_reasoning() {
        let (endpoint, mut rx, connections, server) = fixture().await;
        let model = model(endpoint, "fixture")
            .with_options(ModelOptions {
                history_thinking: HistoryThinking::Omit,
                responses_websocket: true,
                ..Default::default()
            })
            .unwrap();
        let mut history = vec![Message::text("user", "first")];
        for turn in 0..2 {
            assert!(
                run(&model, ("thread", "turn"), history.clone())
                    .await
                    .iter()
                    .all(Result::is_ok)
            );
            let wire = rx.recv().await.unwrap();
            assert!(wire.get("previous_response_id").is_none());
            assert_eq!(wire["input"].as_array().unwrap().len(), 1 + turn * 2);
            assert_eq!(wire["sessionHeader"], "thread");
            assert!(model.websocket_pool.lock().await.entries.is_empty());
            history.extend([
                Message::text("assistant", "ok"),
                Message::text("user", "next"),
            ]);
        }
        assert_eq!(connections.load(Ordering::SeqCst), 2);
        server.abort();
    }

    #[tokio::test]
    async fn failed_terminal_without_usage_keeps_actual_service_tier_in_audit() {
        let (endpoint, mut rx, _, server) = fixture().await;
        for name in ["failed-no-usage", "incomplete-no-usage"] {
            let data = tempfile::tempdir().unwrap();
            let model = model(endpoint.clone(), name)
                .with_options(ModelOptions {
                    responses_websocket: true,
                    service_tier: Some("fast".into()),
                    ..Default::default()
                })
                .unwrap()
                .with_audit_directory(data.path().into());
            let events = run(&model, (name, "turn"), vec![Message::text("user", "first")]).await;
            assert!(events.iter().any(Result::is_err));
            assert!(
                !events
                    .iter()
                    .any(|event| matches!(event, Ok(ModelEvent::Usage(_))))
            );
            assert_eq!(rx.recv().await.unwrap()["service_tier"], "fast");
            let audit_text = std::fs::read_to_string(data.path().join("requests.jsonl")).unwrap();
            let audit: Value = serde_json::from_str(audit_text.trim()).unwrap();
            assert_eq!(audit["outcome"], "failed");
            assert_eq!(audit["usageObserved"], false);
            assert_eq!(audit["parameters"]["service_tier"], "fast");
            assert_eq!(audit["usageDetails"]["serviceTier"], "default", "{name}");
        }
        server.abort();
        let _ = server.await;
    }

    #[tokio::test]
    async fn byte_budget_checks_delta_and_rejects_full_fallback_before_connecting() {
        let (endpoint, mut rx, connections, server) = fixture().await;
        let model = model(endpoint, "fixture")
            .with_options(ModelOptions {
                responses_websocket: true,
                max_request_bytes: 1024,
                ..Default::default()
            })
            .unwrap();
        let mut history = vec![Message::text("user", "x".repeat(600))];
        assert!(
            run(&model, ("thread", "turn"), history.clone())
                .await
                .iter()
                .all(Result::is_ok)
        );
        rx.recv().await.unwrap();
        history.extend([
            Message::text("assistant", "ok"),
            Message::text("user", "y".repeat(600)),
        ]);
        assert!(
            run(&model, ("thread", "turn"), history.clone())
                .await
                .iter()
                .all(Result::is_ok)
        );
        let delta = rx.recv().await.unwrap();
        assert_eq!(delta["previous_response_id"], "resp_fixture");
        assert_eq!(delta["input"].as_array().unwrap().len(), 1);
        let result = REQUEST_OWNER
            .scope(
                ("thread".into(), "other-turn".into()),
                model.chat(history, vec![]),
            )
            .await;
        let error = match result {
            Err(error) => error,
            Ok(_) => panic!("oversized fallback was sent"),
        };
        let outcome = terminal_outcome(&error).unwrap();
        assert_eq!(outcome.code, "MODEL_REQUEST_TOO_LARGE");
        assert_eq!(
            outcome.details.as_ref().unwrap()["stage"],
            "serialized_request"
        );
        assert_eq!(outcome.details.unwrap()["requestSent"], false);
        assert_eq!(connections.load(Ordering::SeqCst), 1);
        assert!(rx.try_recv().is_err());
        server.abort();
    }

    #[tokio::test]
    async fn incomplete_disconnect_and_cancel_never_reuse_or_implicitly_replay() {
        let (endpoint, mut rx, connections, server) = fixture().await;
        for name in ["incomplete", "disconnect"] {
            let model = model(endpoint.clone(), name);
            let events = run(&model, (name, "turn"), vec![Message::text("user", "first")]).await;
            assert!(events.iter().any(Result::is_err));
            if name == "incomplete" {
                assert!(events.iter().any(|e| matches!(e, Ok(ModelEvent::Usage(_)))));
            }
            assert!(model.websocket_pool.lock().await.entries.is_empty());
            rx.recv().await.unwrap();
            assert!(rx.try_recv().is_err());
        }
        let missing = model(endpoint.clone(), "missing-output");
        assert!(
            run(
                &missing,
                ("missing", "turn"),
                vec![Message::text("user", "first")]
            )
            .await
            .iter()
            .all(Result::is_ok)
        );
        rx.recv().await.unwrap();
        assert!(missing.websocket_pool.lock().await.entries.is_empty());
        let hanging = model(endpoint.clone(), "hang");
        let stream = REQUEST_OWNER
            .scope(
                ("cancel".into(), "turn".into()),
                hanging.chat(vec![Message::text("user", "first")], vec![]),
            )
            .await
            .unwrap();
        rx.recv().await.unwrap();
        drop(stream);
        assert!(hanging.websocket_pool.lock().await.entries.is_empty());
        let fresh = model(endpoint, "fixture");
        assert!(
            run(
                &fresh,
                ("cancel", "turn"),
                vec![Message::text("user", "new")]
            )
            .await
            .iter()
            .all(Result::is_ok)
        );
        assert!(
            rx.recv()
                .await
                .unwrap()
                .get("previous_response_id")
                .is_none()
        );
        assert_eq!(connections.load(Ordering::SeqCst), 5);
        server.abort();
    }
}

#[cfg(test)]
mod rejection_tests {
    use super::*;
    use axum::{Router, routing::get};
    #[tokio::test]
    async fn authentication_rejection_is_not_retried_as_transport_failure() {
        let app = Router::new().route("/", get(|| async { axum::http::StatusCode::UNAUTHORIZED }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let model = HttpModel::with_protocol(
            format!("http://{addr}/"),
            "fixture".into(),
            Some("private-test-key".into()),
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(ModelOptions {
            responses_websocket: true,
            ..Default::default()
        })
        .unwrap();
        let error = model
            .chat(vec![Message::text("user", "private prompt")], vec![])
            .await
            .err()
            .expect("must reject");
        assert!(!is_network_error(&error));
        assert_eq!(
            terminal_outcome(&error).unwrap().details.unwrap()["httpStatus"],
            401
        );
        assert!(!error.to_string().contains("private"));
        server.abort();
    }

    #[tokio::test]
    async fn permanent_quota_429_does_not_retry_across_http_retries_or_websocket_handshake() {
        use axum::http::StatusCode;
        use std::sync::atomic::{AtomicUsize, Ordering};
        let post_calls = Arc::new(AtomicUsize::new(0));
        let seen_posts = post_calls.clone();
        let app = Router::new().route(
            "/",
            get(|| async {
                (
                    StatusCode::TOO_MANY_REQUESTS,
                    json!({"error":{"code":"insufficient_quota","message":"private-balance-detail"}})
                        .to_string(),
                )
            })
            .post(move || {
                let seen_posts = seen_posts.clone();
                async move {
                    seen_posts.fetch_add(1, Ordering::SeqCst);
                    (
                        StatusCode::TOO_MANY_REQUESTS,
                        json!({"error":{"code":"insufficient_quota","message":"private-balance-detail"}})
                            .to_string(),
                    )
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        // 1) HTTP max_retries=2 下遇到 429 insufficient_quota 只允许发送 1 次 POST，且不归类为可重试网络错误。
        let mut http_model = HttpModel::with_protocol(
            format!("http://{addr}/"),
            "fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(ModelOptions {
            max_retries: 2,
            ..Default::default()
        })
        .unwrap();
        http_model.client = reqwest::Client::builder().no_proxy().build().unwrap();
        let http_err = http_model
            .chat(vec![Message::text("user", "hello")], vec![])
            .await
            .err()
            .expect("must reject HTTP 429 insufficient_quota");
        assert_eq!(
            post_calls.load(Ordering::SeqCst),
            1,
            "permanent 429 insufficient_quota must not be retried by HttpModel max_retries"
        );
        assert!(!is_network_error(&http_err));
        assert_eq!(
            terminal_outcome(&http_err).unwrap().code,
            "LLM_RESPONSE_FAILED"
        );

        // 2) WebSocket 握手遇到 429 insufficient_quota 同样不得分类为可重试网络错误。
        let ws_model = HttpModel::with_protocol(
            format!("http://{addr}/"),
            "fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(ModelOptions {
            responses_websocket: true,
            ..Default::default()
        })
        .unwrap();
        let ws_err = ws_model
            .chat(vec![Message::text("user", "hello")], vec![])
            .await
            .err()
            .expect("must reject WS 429 insufficient_quota");
        assert!(
            !is_network_error(&ws_err),
            "WS 429 insufficient_quota must not be classified as retryable network error"
        );
        assert_eq!(
            terminal_outcome(&ws_err).unwrap().code,
            "LLM_RESPONSE_FAILED"
        );
        assert!(!ws_err.to_string().contains("private-balance-detail"));
        server.abort();
    }
}

#[cfg(test)]
mod expiry_tests {
    use super::*;
    use axum::{Router, extract::ws::WebSocketUpgrade, routing::get};
    #[tokio::test]
    async fn inherited_connections_are_evicted_after_idle_timeout() {
        let app = Router::new().route(
            "/",
            get(|ws: WebSocketUpgrade| async {
                ws.on_upgrade(|mut socket| async move { while socket.recv().await.is_some() {} })
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let model = HttpModel::with_protocol(
            format!("http://{addr}/"),
            "fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap();
        let mut audit = audit::Audit::new(None, &json!({}), RequestPurpose::Solve);
        let socket = model
            .websocket_handshake(None, RequestPurpose::Solve, &mut audit)
            .await
            .unwrap();
        let mut pool = Pool::default();
        pool.entries.insert(
            ("old".into(), "turn".into()),
            Cached {
                socket,
                request: json!({}),
                output: vec![],
                response_id: "resp_old".into(),
                touched: Instant::now() - IDLE - Duration::from_secs(1),
                bytes: 2,
            },
        );
        let socket = model
            .websocket_handshake(None, RequestPurpose::Solve, &mut audit)
            .await
            .unwrap();
        pool.insert(
            ("new".into(), "turn".into()),
            Cached {
                socket,
                request: json!({}),
                output: vec![],
                response_id: "resp_new".into(),
                touched: Instant::now(),
                bytes: 2,
            },
        );
        assert_eq!(pool.entries.len(), 1);
        assert!(pool.entries.contains_key(&("new".into(), "turn".into())));
        drop(pool);
        server.abort();
    }

    #[tokio::test]
    async fn ping_flushes_pong_during_silent_stream_and_idle_ping_close_falls_back_cleanly() {
        let (pong_tx, pong_rx) = tokio::sync::oneshot::channel::<Vec<u8>>();
        let pong_tx = Arc::new(std::sync::Mutex::new(Some(pong_tx)));
        let connections = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen_connections = connections.clone();
        let app = Router::new().route(
            "/responses",
            get(move |ws: WebSocketUpgrade| {
                let pong_tx = pong_tx.clone();
                let seen_connections = seen_connections.clone();
                async move {
                    ws.on_upgrade(move |mut socket| async move {
                        let conn_idx =
                            seen_connections.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        let Some(Ok(axum::extract::ws::Message::Text(_))) = socket.recv().await
                        else {
                            return;
                        };
                        if conn_idx == 0 {
                            socket
                                .send(axum::extract::ws::Message::Ping(b"keepalive".to_vec().into()))
                                .await
                                .unwrap();
                            // 服务端在发出 completed 之前必须先收到客户端 flush 出来的 Pong。
                            if let Ok(Some(Ok(axum::extract::ws::Message::Pong(bytes)))) =
                                tokio::time::timeout(Duration::from_secs(2), socket.recv()).await
                                && let Some(tx) = pong_tx.lock().unwrap().take()
                            {
                                let _ = tx.send(bytes.to_vec());
                            }
                            let output = json!({"type":"message","id":"msg_1","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[]}]});
                            let completed = json!({"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[output],"usage":{"input_tokens":4,"output_tokens":1}}});
                            socket
                                .send(axum::extract::ws::Message::Text(completed.to_string().into()))
                                .await
                                .unwrap();
                            // 空闲期连续发送 Ping 与 Close，验证连接池借出时会排空多帧并感知对端关闭。
                            let _ = socket
                                .send(axum::extract::ws::Message::Ping(b"idle".to_vec().into()))
                                .await;
                            let _ = socket.send(axum::extract::ws::Message::Close(None)).await;
                        } else {
                            let output = json!({"type":"message","id":"msg_2","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok2","annotations":[]}]});
                            let completed = json!({"type":"response.completed","response":{"id":"resp_2","status":"completed","output":[output],"usage":{"input_tokens":6,"output_tokens":1}}});
                            socket
                                .send(axum::extract::ws::Message::Text(completed.to_string().into()))
                                .await
                                .unwrap();
                        }
                    })
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let model = HttpModel::with_protocol(
            format!("http://{addr}/responses"),
            "fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(ModelOptions {
            responses_websocket: true,
            ..Default::default()
        })
        .unwrap();

        let mut history = vec![Message::text("user", "first")];
        let first_events = REQUEST_OWNER
            .scope(("thread".into(), "turn".into()), async {
                model
                    .chat(history.clone(), vec![])
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            })
            .await;
        assert!(first_events.iter().all(Result::is_ok));
        assert_eq!(pong_rx.await.unwrap(), b"keepalive");

        // 等待空闲帧到达本地缓冲区后发起续轮，应自动丢弃已关闭旧连接并重连成功。
        tokio::time::sleep(Duration::from_millis(30)).await;
        history.extend([
            Message::text("assistant", "ok"),
            Message::text("user", "second"),
        ]);
        let second_events = REQUEST_OWNER
            .scope(("thread".into(), "turn".into()), async {
                model
                    .chat(history, vec![])
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            })
            .await;
        assert!(second_events.iter().all(Result::is_ok));
        assert_eq!(connections.load(std::sync::atomic::Ordering::SeqCst), 2);
        server.abort();
    }

    #[tokio::test]
    async fn websocket_handshake_forwards_hierarchical_affinity_and_custom_headers_without_override()
     {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/responses",
            get(move |headers: axum::http::HeaderMap, ws: WebSocketUpgrade| {
                let tx = tx.clone();
                async move {
                    tx.send(headers).unwrap();
                    ws.on_upgrade(|mut socket| async move {
                        if socket.recv().await.is_some() {
                            let output = json!({"type":"message","id":"msg_ws","status":"completed","role":"assistant","content":[{"type":"output_text","text":"ok","annotations":[]}]});
                            for event in [
                                json!({"type":"response.output_text.delta","delta":"ok"}),
                                json!({"type":"response.completed","response":{"id":"resp_ws","status":"completed","output":[output],"usage":{"input_tokens":5,"output_tokens":1}}}),
                            ] {
                                socket
                                    .send(axum::extract::ws::Message::Text(event.to_string().into()))
                                    .await
                                    .unwrap();
                            }
                        }
                    })
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/responses", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let ws_model = HttpModel::with_protocol(
            endpoint,
            "fixture".into(),
            Some("ws-trusted-token".into()),
            ModelProtocol::Responses,
        )
        .unwrap()
        .with_options(ModelOptions {
            responses_websocket: true,
            session_id: Some("ws-job-7".into()),
            session_id_header: Some("X-Ws-Affinity".into()),
            extra_headers: vec![
                ("X-Pool".into(), "dp-pool".into()),
                ("X-Dynamic".into(), "{session_id}".into()),
                ("Authorization".into(), "Bearer spoof".into()),
                ("Upgrade".into(), "h2c".into()),
                ("Connection".into(), "close".into()),
                ("Sec-WebSocket-Version".into(), "99".into()),
                ("OpenAI-Beta".into(), "spoof".into()),
            ],
            ..Default::default()
        })
        .unwrap();

        let events =
            crate::model::scope_request_owner("child-ws".into(), "turn-ws".into(), true, async {
                ws_model
                    .chat(vec![Message::text("user", "ws-subagent")], vec![])
                    .await
                    .unwrap()
                    .collect::<Vec<_>>()
                    .await
            })
            .await;
        assert!(events.iter().all(Result::is_ok));
        let headers = rx.recv().await.unwrap();
        assert_eq!(headers["x-session-id"], "ws-job-7:child-ws");
        assert_eq!(headers["session-id"], "ws-job-7:child-ws");
        assert_eq!(headers["x-ws-affinity"], "ws-job-7:child-ws");
        assert_eq!(headers["thread-id"], "child-ws");
        assert_eq!(headers["x-pool"], "dp-pool");
        assert_eq!(headers["x-dynamic"], "ws-job-7:child-ws");
        assert_eq!(headers["authorization"], "Bearer ws-trusted-token");
        assert_eq!(headers["openai-beta"], "responses_websockets=2026-02-06");
        server.abort();
    }
}
