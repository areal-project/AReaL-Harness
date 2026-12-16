//! ACP v1 协议一致性测试套件：通过真实异步双工管道与本地 WebSocket Core 夹具验证全部 9 项协议契约。
use super::{
    Options,
    backend::{Backend, BoxFuture, ConnectedCore, WorkspaceConnector},
    protocol,
    server::serve_io_with_backend,
};
use crate::rpc::Rpc;
use anyhow::Result;
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream},
    sync::Mutex,
};
use tokio_tungstenite::tungstenite::Message as Wire;

#[derive(Clone)]
enum TurnBehavior {
    FullTurnWithTools,
    ApprovalThenComplete { tool: String },
    QuestionThenComplete,
    SlowStreamForCancel,
    RateLimited429 { retry_after_ms: u64 },
    InsufficientQuota,
    AuthFailed401,
    MaxTurnsExceeded,
    MaxOutputTokens,
}

#[derive(Clone)]
struct FakeCoreState {
    catalog: Value,
    threads: Arc<Mutex<HashMap<String, Value>>>,
    next_behavior: Arc<Mutex<TurnBehavior>>,
    recorded_configures: Arc<Mutex<Vec<Value>>>,
    recorded_interactions: Arc<Mutex<Vec<Value>>>,
    recorded_interrupts: Arc<Mutex<Vec<Value>>>,
    recorded_forks: Arc<Mutex<Vec<Value>>>,
    recorded_compacts: Arc<Mutex<Vec<Value>>>,
    recorded_closes: Arc<Mutex<Vec<Value>>>,
    recorded_archives: Arc<Mutex<Vec<Value>>>,
    recorded_mcp_connects: Arc<Mutex<Vec<Vec<Value>>>>,
    seq: Arc<AtomicU64>,
    shutdown_called: Arc<AtomicBool>,
}

impl FakeCoreState {
    fn new(catalog: Value) -> Self {
        Self {
            catalog,
            threads: Arc::new(Mutex::new(HashMap::new())),
            next_behavior: Arc::new(Mutex::new(TurnBehavior::FullTurnWithTools)),
            recorded_configures: Arc::new(Mutex::new(Vec::new())),
            recorded_interactions: Arc::new(Mutex::new(Vec::new())),
            recorded_interrupts: Arc::new(Mutex::new(Vec::new())),
            recorded_forks: Arc::new(Mutex::new(Vec::new())),
            recorded_compacts: Arc::new(Mutex::new(Vec::new())),
            recorded_closes: Arc::new(Mutex::new(Vec::new())),
            recorded_archives: Arc::new(Mutex::new(Vec::new())),
            recorded_mcp_connects: Arc::new(Mutex::new(Vec::new())),
            seq: Arc::new(AtomicU64::new(1)),
            shutdown_called: Arc::new(AtomicBool::new(false)),
        }
    }

    fn default_catalog() -> Value {
        json!({
            "data": [
                {
                    "providerId": "local",
                    "providerRevision": 1,
                    "modelId": "model-a",
                    "displayName": "Model A",
                    "isDefault": true,
                    "available": true,
                    "reasoningEffortOptions": ["low", "medium", "high"],
                    "input": ["text", "image"],
                    "output": ["text"]
                },
                {
                    "providerId": "local",
                    "providerRevision": 1,
                    "modelId": "model-b",
                    "displayName": "Model B",
                    "isDefault": false,
                    "available": true,
                    "reasoningEffortOptions": ["low", "high", "max"],
                    "input": ["text"],
                    "output": ["text"]
                }
            ],
            "lastAcceptedModel": {"providerId": "local", "modelId": "model-a"}
        })
    }
}

struct LoopbackCoreConnector {
    state: FakeCoreState,
}

impl WorkspaceConnector for LoopbackCoreConnector {
    fn shutdown<'a>(&'a self) -> BoxFuture<'a, ()> {
        let called = self.state.shutdown_called.clone();
        Box::pin(async move {
            called.store(true, Ordering::SeqCst);
        })
    }

    fn connect_workspace<'a>(
        &'a self,
        cwd: &'a Path,
        mcp_servers: &'a [Value],
        explicit_data_dir: Option<PathBuf>,
    ) -> BoxFuture<'a, Result<ConnectedCore>> {
        let state = self.state.clone();
        let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
        let data_dir = explicit_data_dir.unwrap_or_else(|| cwd.join(".state"));
        let mcp = mcp_servers.to_vec();
        Box::pin(async move {
            state.recorded_mcp_connects.lock().await.push(mcp);
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let endpoint = format!("ws://{}", listener.local_addr()?);
            let cwd_str = cwd.to_string_lossy().into_owned();
            let server_state = state.clone();
            tokio::spawn(async move {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let mut pending_turn_after_interaction: Option<(String, String)> = None;
                let mut waiting_cancel_turn: Option<(String, String)> = None;
                while let Some(Ok(Wire::Text(text))) = ws.next().await {
                    let Ok(req) = serde_json::from_str::<Value>(&text) else {
                        break;
                    };
                    let Some(method) = req["method"].as_str() else {
                        continue;
                    };
                    let id = req.get("id").cloned();
                    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

                    let reply = |ws_id: Option<Value>, result: Value| -> Option<Value> {
                        ws_id.map(|id| json!({"id": id, "result": result}))
                    };

                    match method {
                        "initialize" => {
                            if let Some(frame) = reply(id, json!({"apiVersion": "areal.core.v1"})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "initialized" => {}
                        "areal/model/list" => {
                            if let Some(frame) = reply(id, server_state.catalog.clone()) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/thread/start" => {
                            let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                            let tid = format!("thread-{n}");
                            let model = params.get("model").cloned().unwrap_or(Value::Null);
                            let thread = json!({
                                "id": tid,
                                "cwd": cwd_str,
                                "turns": [],
                                "desktop": {
                                    "configuration": {
                                        "revision": 1,
                                        "model": model,
                                        "parameters": {},
                                        "options": {}
                                    }
                                }
                            });
                            server_state
                                .threads
                                .lock()
                                .await
                                .insert(tid.clone(), thread.clone());
                            if let Some(frame) = reply(id, json!({"thread": thread})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/thread/observe" | "thread/read" => {
                            let tid = params["threadId"].as_str().unwrap_or("");
                            let found = server_state.threads.lock().await.get(tid).cloned();
                            match found {
                                Some(thread) => {
                                    if let Some(frame) = reply(id, json!({"thread": thread})) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                }
                                None => {
                                    if let Some(id) = id {
                                        let err = json!({
                                            "id": id,
                                            "error": {"code": -32001, "message": "thread not found"}
                                        });
                                        let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                    }
                                }
                            }
                        }
                        "areal/thread/configure" => {
                            server_state
                                .recorded_configures
                                .lock()
                                .await
                                .push(params.clone());
                            let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                            let mut threads = server_state.threads.lock().await;
                            let next_rev = params["expectedRevision"].as_u64().unwrap_or(1) + 1;
                            let mut effective = json!({
                                "revision": next_rev,
                                "options": params.get("options").cloned().unwrap_or_else(|| json!({})),
                                "parameters": params.get("parameters").cloned().unwrap_or_else(|| json!({})),
                                "model": params.get("model").cloned().unwrap_or(Value::Null),
                            });
                            if let Some(thread) = threads.get_mut(&tid) {
                                if effective["model"].is_null() {
                                    effective["model"] =
                                        thread["desktop"]["configuration"]["model"].clone();
                                }
                                thread["desktop"]["configuration"] = effective.clone();
                            }
                            if let Some(frame) = reply(id, effective) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/thread/fork" => {
                            server_state
                                .recorded_forks
                                .lock()
                                .await
                                .push(params.clone());
                            let source_id = params["sourceThreadId"].as_str().unwrap_or("");
                            let source = server_state.threads.lock().await.get(source_id).cloned();
                            let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                            let new_id = format!("thread-fork-{n}");
                            let mut forked = source.unwrap_or_else(|| {
                                json!({
                                    "cwd": cwd_str,
                                    "turns": [],
                                    "desktop": {"configuration": {"revision": 1, "options": {}}}
                                })
                            });
                            forked["id"] = json!(new_id);
                            server_state
                                .threads
                                .lock()
                                .await
                                .insert(new_id.clone(), forked.clone());
                            if let Some(frame) = reply(id, json!({"thread": forked})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/thread/closeResources" => {
                            server_state
                                .recorded_closes
                                .lock()
                                .await
                                .push(params.clone());
                            if let Some(frame) = reply(id, json!({})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/thread/archive" => {
                            server_state
                                .recorded_archives
                                .lock()
                                .await
                                .push(params.clone());
                            let tid = params["threadId"].as_str().unwrap_or("");
                            server_state.threads.lock().await.remove(tid);
                            if let Some(frame) = reply(id, json!({})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/context/read" => {
                            if let Some(frame) = reply(
                                id,
                                json!({
                                    "budget": {
                                        "estimateScope": "historyWithRecordedInstructionsAndCurrentTools",
                                        "estimatedInputTokens": 420,
                                        "windowTokens": 128000
                                    }
                                }),
                            ) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/context/compact" => {
                            server_state
                                .recorded_compacts
                                .lock()
                                .await
                                .push(params.clone());
                            if let Some(frame) = reply(
                                id,
                                json!({
                                    "beforeBytes": 4096,
                                    "afterBytes": 1024,
                                    "durationMs": 12
                                }),
                            ) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                        "areal/turn/start" => {
                            let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                            let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                            let turn_id = format!("turn-{n}");
                            if let Some(frame) = reply(id, json!({"turn": {"id": turn_id}})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                            let behavior = server_state.next_behavior.lock().await.clone();
                            match behavior {
                                TurnBehavior::FullTurnWithTools => {
                                    let events = vec![
                                        json!({"method": "areal/plan/updated", "params": {"threadId": tid, "plan": {"revision": 1, "steps": [{"id": "s1", "text": "Inspect and edit", "status": "in_progress"}]}}}),
                                        json!({"method": "item/reasoning/textDelta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "r1", "contentIndex": 0, "delta": "Planning edits..."}}),
                                        json!({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "dynamicToolCall", "id": "tc1", "callId": "call-exec", "tool": "run_command", "arguments": {"command": "echo hello"}}}}),
                                        json!({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "dynamicToolCall", "id": "tc1", "callId": "call-exec", "tool": "run_command", "arguments": {"command": "echo hello"}, "success": true, "contentItems": [{"type": "inputText", "text": "{\"stdout\":\"hello\\n\",\"stderr\":\"\",\"exitCode\":0}"}]}}}),
                                        json!({"method": "item/started", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "dynamicToolCall", "id": "tc2", "callId": "call-create", "tool": "fs_create", "arguments": {"path": "note.txt", "text": "v1\n"}}}}),
                                        json!({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "dynamicToolCall", "id": "tc2", "callId": "call-create", "tool": "fs_create", "arguments": {"path": "note.txt", "text": "v1\n"}, "success": true, "contentItems": [{"type": "inputText", "text": "{\"created\":true}"}]}}}),
                                        json!({"method": "item/completed", "params": {"threadId": tid, "turnId": turn_id, "item": {"type": "dynamicToolCall", "id": "tc3", "callId": "call-patch", "tool": "fs_apply_patches", "arguments": {"path": "note.txt", "patches": [{"oldText": "v1", "newText": "v2"}]}, "success": true, "contentItems": [{"type": "inputText", "text": "{\"applied\":1}"}]}}}),
                                        json!({"method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "m1", "delta": "All done."}}),
                                        json!({"method": "turn/completed", "params": {"threadId": tid, "turnId": turn_id, "turn": {"id": turn_id, "status": "completed", "items": [{"type": "agentMessage", "text": "All done."}], "usage": {"inputTokens": 100, "outputTokens": 20}}}}),
                                    ];
                                    for ev in events {
                                        let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                    }
                                    if let Some(t) = server_state.threads.lock().await.get_mut(&tid)
                                    {
                                        t["turns"]
                                            .as_array_mut()
                                            .unwrap()
                                            .push(json!({"id": turn_id, "status": "completed"}));
                                    }
                                }
                                TurnBehavior::ApprovalThenComplete { tool } => {
                                    let req_ev = json!({
                                        "method": "areal/interaction/requested",
                                        "params": {
                                            "revision": 1,
                                            "interaction": {
                                                "requestId": format!("int-{n}"),
                                                "threadId": tid,
                                                "turnId": turn_id,
                                                "callId": "call-approve-1",
                                                "kind": "approval",
                                                "status": "pending",
                                                "expiresAt": 9999999999_i64,
                                                "tool": tool,
                                                "effectiveArguments": {"command": "ls -la"},
                                                "argumentsDigest": "sha256:abc",
                                                "effectivePermissions": {"rememberAllowed": true},
                                                "questions": []
                                            }
                                        }
                                    });
                                    pending_turn_after_interaction = Some((tid, turn_id));
                                    let _ = ws.send(Wire::Text(req_ev.to_string().into())).await;
                                }
                                TurnBehavior::QuestionThenComplete => {
                                    let req_ev = json!({
                                        "method": "areal/interaction/requested",
                                        "params": {
                                            "revision": 1,
                                            "interaction": {
                                                "requestId": format!("q-{n}"),
                                                "threadId": tid,
                                                "turnId": turn_id,
                                                "callId": "call-question-1",
                                                "kind": "question",
                                                "status": "pending",
                                                "expiresAt": 9999999999_i64,
                                                "tool": "ask_user_question",
                                                "questions": [
                                                    {"id": "env", "title": "Target environment?", "options": ["staging", "prod"], "allowFreeText": false}
                                                ]
                                            }
                                        }
                                    });
                                    pending_turn_after_interaction = Some((tid, turn_id));
                                    let _ = ws.send(Wire::Text(req_ev.to_string().into())).await;
                                }
                                TurnBehavior::SlowStreamForCancel => {
                                    let delta = json!({"method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "m1", "delta": "Starting..."}});
                                    let _ = ws.send(Wire::Text(delta.to_string().into())).await;
                                    waiting_cancel_turn = Some((tid, turn_id));
                                }
                                TurnBehavior::RateLimited429 { retry_after_ms } => {
                                    let ev = json!({
                                        "method": "turn/completed",
                                        "params": {
                                            "threadId": tid,
                                            "turnId": turn_id,
                                            "turn": {
                                                "id": turn_id,
                                                "status": "failed",
                                                "items": [],
                                                "error": {
                                                    "message": "HTTP 429 rate limited",
                                                    "outcome": {
                                                        "code": "LLM_RESPONSE_FAILED",
                                                        "details": {"reason": "rate_limited", "httpStatus": 429, "retryAfterMs": retry_after_ms}
                                                    }
                                                }
                                            }
                                        }
                                    });
                                    let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                }
                                TurnBehavior::InsufficientQuota => {
                                    let ev = json!({
                                        "method": "turn/completed",
                                        "params": {
                                            "threadId": tid,
                                            "turnId": turn_id,
                                            "turn": {
                                                "id": turn_id,
                                                "status": "failed",
                                                "items": [],
                                                "error": {
                                                    "message": "Billing hard limit reached",
                                                    "outcome": {
                                                        "code": "LLM_RESPONSE_FAILED",
                                                        "details": {"code": "insufficient_quota", "httpStatus": 429}
                                                    }
                                                }
                                            }
                                        }
                                    });
                                    let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                }
                                TurnBehavior::AuthFailed401 => {
                                    let ev = json!({
                                        "method": "turn/completed",
                                        "params": {
                                            "threadId": tid,
                                            "turnId": turn_id,
                                            "turn": {
                                                "id": turn_id,
                                                "status": "failed",
                                                "items": [],
                                                "error": {
                                                    "message": "MODEL_CREDENTIAL_UNAVAILABLE: missing key",
                                                    "outcome": {"code": "MODEL_CREDENTIAL_UNAVAILABLE", "details": {"httpStatus": 401}}
                                                }
                                            }
                                        }
                                    });
                                    let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                }
                                TurnBehavior::MaxTurnsExceeded => {
                                    let ev = json!({
                                        "method": "turn/completed",
                                        "params": {
                                            "threadId": tid,
                                            "turnId": turn_id,
                                            "turn": {
                                                "id": turn_id,
                                                "status": "failed",
                                                "items": [],
                                                "error": {"message": "MAX_MODEL_ROUNDS", "outcome": {"code": "AGENT_MAX_TURNS_EXCEEDED"}}
                                            }
                                        }
                                    });
                                    let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                }
                                TurnBehavior::MaxOutputTokens => {
                                    let ev = json!({
                                        "method": "turn/completed",
                                        "params": {
                                            "threadId": tid,
                                            "turnId": turn_id,
                                            "turn": {
                                                "id": turn_id,
                                                "status": "failed",
                                                "items": [],
                                                "error": {"message": "truncated", "outcome": {"code": "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED"}}
                                            }
                                        }
                                    });
                                    let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                }
                            }
                        }
                        "areal/interaction/respond" => {
                            server_state
                                .recorded_interactions
                                .lock()
                                .await
                                .push(params.clone());
                            if let Some(frame) = reply(id, json!({})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                            if let Some((tid, turn_id)) = pending_turn_after_interaction.take() {
                                let done = json!({
                                    "method": "turn/completed",
                                    "params": {
                                        "threadId": tid,
                                        "turnId": turn_id,
                                        "turn": {"id": turn_id, "status": "completed", "items": []}
                                    }
                                });
                                let _ = ws.send(Wire::Text(done.to_string().into())).await;
                            }
                        }
                        "turn/interrupt" => {
                            server_state
                                .recorded_interrupts
                                .lock()
                                .await
                                .push(params.clone());
                            if let Some(frame) = reply(id, json!({})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                            if let Some((tid, turn_id)) = waiting_cancel_turn.take() {
                                let done = json!({
                                    "method": "turn/completed",
                                    "params": {
                                        "threadId": tid,
                                        "turnId": turn_id,
                                        "turn": {
                                            "id": turn_id,
                                            "status": "interrupted",
                                            "items": [],
                                            "error": {"message": "interrupted", "outcome": {"code": "HARNESS_INTERRUPTED"}}
                                        }
                                    }
                                });
                                let _ = ws.send(Wire::Text(done.to_string().into())).await;
                            }
                        }
                        _ => {
                            if let Some(frame) = reply(id, json!({})) {
                                let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                            }
                        }
                    }
                }
            });

            let rpc = Rpc::connect(&endpoint, "fixture-token").await?;
            rpc.call("initialize", json!({})).await?;
            rpc.send(json!({"method": "initialized", "params": {}}))
                .await?;
            let (client, events) = rpc.split();
            Ok(ConnectedCore {
                rpc: client,
                events,
                cwd,
                data_dir,
            })
        })
    }
}

struct AcpTestHarness {
    writer: tokio::io::WriteHalf<DuplexStream>,
    reader: BufReader<tokio::io::ReadHalf<DuplexStream>>,
    server: tokio::task::JoinHandle<Result<()>>,
}

impl AcpTestHarness {
    fn start(options: Options, state: FakeCoreState) -> Self {
        let (client_in, server_in) = tokio::io::duplex(64 * 1024);
        let (server_out, client_out) = tokio::io::duplex(64 * 1024);
        let backend = Backend::with_connector(options, Arc::new(LoopbackCoreConnector { state }));
        let server =
            tokio::spawn(
                async move { serve_io_with_backend(server_in, server_out, backend).await },
            );
        let (_, writer) = tokio::io::split(client_in);
        let (reader, _) = tokio::io::split(client_out);
        Self {
            writer,
            reader: BufReader::new(reader),
            server,
        }
    }

    async fn send(&mut self, value: Value) {
        let mut line = serde_json::to_string(&value).unwrap();
        line.push('\n');
        self.writer.write_all(line.as_bytes()).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn recv(&mut self) -> Value {
        let mut line = String::new();
        let n = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            self.reader.read_line(&mut line),
        )
        .await
        .expect("timed out waiting for ACP frame")
        .unwrap();
        assert!(n > 0, "unexpected EOF on ACP stdout");
        serde_json::from_str(line.trim()).expect("stdout must contain strictly valid JSON-RPC")
    }

    async fn call_collecting(
        &mut self,
        id: i64,
        method: &str,
        params: Value,
    ) -> (Value, Vec<Value>) {
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await;
        let mut notifications = Vec::new();
        loop {
            let frame = self.recv().await;
            if frame.get("id") == Some(&json!(id)) && frame.get("method").is_none() {
                return (frame, notifications);
            }
            notifications.push(frame);
        }
    }

    async fn close(self) {
        drop(self.writer);
        let res = tokio::time::timeout(std::time::Duration::from_secs(5), self.server)
            .await
            .expect("server did not shut down cleanly")
            .unwrap();
        res.unwrap();
    }
}

#[tokio::test]
async fn handshake_streaming_tools_diff_compact_and_config_options() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&workspace).unwrap();
    let prompt_file = dir.path().join("append.txt");
    std::fs::write(&prompt_file, "Always be concise.").unwrap();

    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(
        Options {
            append_system_prompt_file: Some(prompt_file),
            data_dir: Some(data_dir.clone()),
            config: None,
            permissions: None,
            no_session_name: true,
        },
        state.clone(),
    );

    // 1. Handshake
    let (init, _) = client
        .call_collecting(
            1,
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {"elicitation": {"form": {}}}}),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], 1);
    assert_eq!(init["result"]["agentInfo"]["name"], "areal");
    assert_eq!(
        init["result"]["agentInfo"]["version"],
        env!("CARGO_PKG_VERSION")
    );
    assert_eq!(init["result"]["agentCapabilities"]["loadSession"], false);
    assert!(init["result"]["agentCapabilities"]["sessionCapabilities"]["resume"].is_object());
    assert!(init["result"]["agentCapabilities"]["sessionCapabilities"]["fork"].is_object());
    assert!(init["result"]["agentCapabilities"]["sessionCapabilities"]["close"].is_object());
    assert_eq!(
        init["result"]["agentCapabilities"]["promptCapabilities"]["image"],
        true
    );
    assert_eq!(
        init["result"]["agentCapabilities"]["mcpCapabilities"]["http"],
        true
    );
    assert_eq!(
        init["result"]["agentCapabilities"]["mcpCapabilities"]["sse"],
        false
    );

    // 2. session/new + available_commands_update + auto-picked default model + append prompt
    let (created, _) = client
        .call_collecting(
            2,
            "session/new",
            json!({
                "cwd": workspace,
                "mcpServers": [{"name": "demo", "command": "echo", "args": ["ok"]}]
            }),
        )
        .await;
    let session_id = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let config_options = created["result"]["configOptions"].as_array().unwrap();
    assert_eq!(config_options[0]["id"], "model");
    assert_eq!(config_options[0]["currentValue"], "local:model-a");
    assert_eq!(config_options[1]["id"], "reasoning_effort");
    assert_eq!(config_options[1]["category"], "thought_level");
    assert_eq!(config_options[2]["id"], "mode");

    let commands_frame = client.recv().await;
    assert_eq!(
        commands_frame["params"]["update"]["sessionUpdate"],
        "available_commands_update"
    );
    assert_eq!(
        commands_frame["params"]["update"]["availableCommands"][0]["name"],
        "compact"
    );

    // Verify --append-system-prompt-file & --no-session-name reached Core without creating workspace files
    let configures = state.recorded_configures.lock().await.clone();
    assert_eq!(
        configures[0]["options"]["appendInstructions"],
        "Always be concise."
    );
    assert_eq!(configures[0]["options"]["automaticSessionName"], false);
    assert_eq!(std::fs::read_dir(&workspace).unwrap().count(), 0);

    // 3. Full turn + streaming + tools + diff + usage_update
    let (prompt_res, updates) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({
                "sessionId": session_id,
                "prompt": [{"type": "text", "text": "Run echo and edit note.txt"}]
            }),
        )
        .await;
    assert_eq!(prompt_res["result"]["stopReason"], "end_turn");
    let kinds: Vec<&str> = updates
        .iter()
        .filter_map(|u| u["params"]["update"]["sessionUpdate"].as_str())
        .collect();
    assert!(kinds.contains(&"plan"));
    assert!(kinds.contains(&"agent_thought_chunk"));
    assert!(kinds.contains(&"tool_call"));
    assert!(kinds.contains(&"tool_call_update"));
    assert!(kinds.contains(&"agent_message_chunk"));
    assert!(kinds.contains(&"usage_update"));

    let exec_update = updates
        .iter()
        .find(|u| {
            u["params"]["update"]["sessionUpdate"] == "tool_call_update"
                && u["params"]["update"]["toolCallId"] == "call-exec"
        })
        .unwrap();
    assert_eq!(exec_update["params"]["update"]["kind"], "execute");
    assert_eq!(exec_update["params"]["update"]["rawOutput"]["exitCode"], 0);

    let create_update = updates
        .iter()
        .find(|u| {
            u["params"]["update"]["toolCallId"] == "call-create"
                && u["params"]["update"]["sessionUpdate"] == "tool_call_update"
        })
        .unwrap();
    assert_eq!(create_update["params"]["update"]["kind"], "edit");
    assert!(create_update["params"]["update"]["content"][0]["oldText"].is_null());
    assert_eq!(
        create_update["params"]["update"]["content"][0]["newText"],
        "v1\n"
    );

    let patch_update = updates
        .iter()
        .find(|u| u["params"]["update"]["toolCallId"] == "call-patch")
        .unwrap();
    assert_eq!(
        patch_update["params"]["update"]["content"][0]["oldText"],
        "v1"
    );
    assert_eq!(
        patch_update["params"]["update"]["content"][0]["newText"],
        "v2"
    );

    let usage = updates
        .iter()
        .find(|u| u["params"]["update"]["sessionUpdate"] == "usage_update")
        .unwrap();
    assert_eq!(usage["params"]["update"]["used"], 420);
    assert_eq!(usage["params"]["update"]["size"], 128000);

    // 4. /compact command
    let (compact_res, compact_updates) = client
        .call_collecting(
            4,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "/compact"}]}),
        )
        .await;
    assert_eq!(compact_res["result"]["stopReason"], "end_turn");
    assert!(compact_updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "compaction_update"
            && u["params"]["update"]["beforeBytes"] == 4096
    }));

    // 5. session/set_config_option for model, reasoning_effort, mode
    let (set_model, _) = client
        .call_collecting(
            5,
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": "model", "value": "local:model-b"}),
        )
        .await;
    assert_eq!(
        set_model["result"]["configOptions"][0]["currentValue"],
        "local:model-b"
    );
    let _ = client.recv().await; // config_option_update

    let (set_effort, _) = client
        .call_collecting(
            6,
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": "reasoning_effort", "value": "high"}),
        )
        .await;
    assert_eq!(
        set_effort["result"]["configOptions"][1]["currentValue"],
        "high"
    );
    let _ = client.recv().await;

    let (set_mode, _) = client
        .call_collecting(
            7,
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": "mode", "value": "plan"}),
        )
        .await;
    assert_eq!(
        set_mode["result"]["configOptions"][2]["currentValue"],
        "plan"
    );
    let _ = client.recv().await;

    let (close_res, _) = client
        .call_collecting(8, "session/close", json!({"sessionId": session_id}))
        .await;
    assert!(close_res["result"].is_object());
    client.close().await;
    assert!(state.shutdown_called.load(Ordering::SeqCst));
}

#[tokio::test]
async fn reverse_requests_and_cancellation_do_not_deadlock_pump() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data")),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = client
        .call_collecting(
            1,
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {"elicitation": {"form": {}}}}),
        )
        .await;
    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let session_id = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await; // available_commands_update

    // 1. Permission request (allow_once)
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
    };
    client
        .send(json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "session/prompt",
            "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "run ls"}]}
        }))
        .await;
    let perm_req = client.recv().await;
    assert_eq!(perm_req["method"], "session/request_permission");
    assert_eq!(perm_req["params"]["options"][0]["optionId"], "allow_once");
    assert_eq!(perm_req["params"]["options"][1]["optionId"], "allow_always");
    assert_eq!(perm_req["params"]["options"][2]["optionId"], "reject_once");
    client
        .send(json!({
            "jsonrpc": "2.0",
            "id": perm_req["id"],
            "result": {"outcome": {"outcome": "selected", "optionId": "allow_once"}}
        }))
        .await;
    // Expect usage_update + prompt response
    let mut got_response = None;
    while got_response.is_none() {
        let frame = client.recv().await;
        if frame.get("id") == Some(&json!(10)) {
            got_response = Some(frame);
        }
    }
    assert_eq!(got_response.unwrap()["result"]["stopReason"], "end_turn");
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["decision"],
        "allowOnce"
    );

    // 2. Permission request (reject_once)
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
    };
    client
        .send(json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "session/prompt",
            "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "run rm"}]}
        }))
        .await;
    let perm_req = client.recv().await;
    assert_eq!(perm_req["method"], "session/request_permission");
    client
        .send(json!({
            "jsonrpc": "2.0",
            "id": perm_req["id"],
            "result": {"outcome": {"outcome": "selected", "optionId": "reject_once"}}
        }))
        .await;
    loop {
        let frame = client.recv().await;
        if frame.get("id") == Some(&json!(11)) {
            assert_eq!(frame["result"]["stopReason"], "end_turn");
            break;
        }
    }
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["decision"],
        "deny"
    );

    // 3. Elicitation form request
    *state.next_behavior.lock().await = TurnBehavior::QuestionThenComplete;
    client
        .send(json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "session/prompt",
            "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "deploy"}]}
        }))
        .await;
    let elicit_req = client.recv().await;
    assert_eq!(elicit_req["method"], "elicitation/create");
    assert_eq!(elicit_req["params"]["mode"], "form");
    assert_eq!(
        elicit_req["params"]["requestedSchema"]["properties"]["env"]["enum"],
        json!(["staging", "prod"])
    );
    client
        .send(json!({
            "jsonrpc": "2.0",
            "id": elicit_req["id"],
            "result": {"action": "accept", "content": {"env": "staging"}}
        }))
        .await;
    loop {
        let frame = client.recv().await;
        if frame.get("id") == Some(&json!(12)) {
            assert_eq!(frame["result"]["stopReason"], "end_turn");
            break;
        }
    }
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["answers"]["env"],
        "staging"
    );

    // 4. Cancellation mid-stream
    *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
    client
        .send(json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "session/prompt",
            "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "long task"}]}
        }))
        .await;
    let first_chunk = client.recv().await;
    assert_eq!(
        first_chunk["params"]["update"]["sessionUpdate"],
        "agent_message_chunk"
    );
    client
        .send(json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": {"sessionId": session_id}
        }))
        .await;
    loop {
        let frame = client.recv().await;
        if frame.get("id") == Some(&json!(13)) {
            assert_eq!(frame["result"]["stopReason"], "cancelled");
            break;
        }
    }
    assert!(!state.recorded_interrupts.lock().await.is_empty());
    client.close().await;
}

#[tokio::test]
async fn resume_across_restarts_cwd_mismatch_session_lost_and_fork() {
    let dir = tempfile::tempdir().unwrap();
    let workspace_a = dir.path().join("workspace-a");
    let workspace_b = dir.path().join("workspace-b");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&workspace_a).unwrap();
    std::fs::create_dir_all(&workspace_b).unwrap();

    let state = FakeCoreState::new(FakeCoreState::default_catalog());

    // Process 1: create session + complete a turn
    let mut client1 = AcpTestHarness::start(
        Options {
            data_dir: Some(data_dir.clone()),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = client1
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created, _) = client1
        .call_collecting(2, "session/new", json!({"cwd": workspace_a}))
        .await;
    let session_id = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client1.recv().await;
    let (prompt_res, _) = client1
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "hello"}]}),
        )
        .await;
    assert_eq!(prompt_res["result"]["stopReason"], "end_turn");
    client1.close().await;

    // Process 2: resume, unknown ID, wrong cwd, and fork
    let mut client2 = AcpTestHarness::start(
        Options {
            data_dir: Some(data_dir.clone()),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = client2
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;

    // Unknown session -> session_not_found
    let (lost, _) = client2
        .call_collecting(
            2,
            "session/resume",
            json!({"sessionId": "non-existent-id", "cwd": workspace_a}),
        )
        .await;
    assert_eq!(lost["error"]["code"], protocol::ERR_SESSION_ERROR);
    assert_eq!(lost["error"]["data"]["code"], "session_not_found");

    // Wrong cwd -> session_in_other_folder
    let (wrong_cwd, _) = client2
        .call_collecting(
            3,
            "session/resume",
            json!({"sessionId": session_id, "cwd": workspace_b}),
        )
        .await;
    assert_eq!(wrong_cwd["error"]["code"], protocol::ERR_SESSION_ERROR);
    assert_eq!(
        wrong_cwd["error"]["data"]["code"],
        "session_in_other_folder"
    );

    // Matching cwd -> succeeds
    let (resumed, _) = client2
        .call_collecting(
            4,
            "session/resume",
            json!({"sessionId": session_id, "cwd": workspace_a}),
        )
        .await;
    assert_eq!(resumed["result"]["sessionId"], session_id);
    let _ = client2.recv().await; // available_commands_update

    // Fork delegates to Core areal/thread/fork
    let (forked, _) = client2
        .call_collecting(
            5,
            "session/fork",
            json!({"sessionId": session_id, "cwd": workspace_a}),
        )
        .await;
    let forked_id = forked["result"]["sessionId"].as_str().unwrap().to_owned();
    assert_ne!(forked_id, session_id);
    assert_eq!(state.recorded_forks.lock().await.len(), 1);
    assert_eq!(
        state.recorded_forks.lock().await[0]["sourceThreadId"],
        session_id
    );
    let _ = client2.recv().await;

    // Delete archives thread and clears index
    let (deleted, _) = client2
        .call_collecting(6, "session/delete", json!({"sessionId": forked_id}))
        .await;
    assert!(deleted["result"].is_object());
    assert_eq!(state.recorded_archives.lock().await.len(), 1);

    client2.close().await;
}

#[tokio::test]
async fn error_classification_auth_rate_limit_quota_and_stop_reasons() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    // Case 1: unavailable credentials -> -32000 on prompt
    let no_creds_catalog = json!({
        "data": [{
            "providerId": "local",
            "providerRevision": 1,
            "modelId": "model-a",
            "isDefault": true,
            "available": false
        }]
    });
    let state_no_creds = FakeCoreState::new(no_creds_catalog);
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data-no-creds")),
            ..Options::default()
        },
        state_no_creds,
    );
    let _ = client
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;
    let (prompt_err, _) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "hi"}]}),
        )
        .await;
    assert_eq!(prompt_err["error"]["code"], protocol::ERR_AUTH_REQUIRED);
    assert_eq!(
        prompt_err["error"]["data"]["code"],
        "authentication_required"
    );
    client.close().await;

    // Case 2: runtime errors on live session (429 transient, insufficient_quota permanent, 401, max_turns, max_tokens)
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data-errors")),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = client
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    *state.next_behavior.lock().await = TurnBehavior::RateLimited429 {
        retry_after_ms: 2500,
    };
    let (rl, _) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "go"}]}),
        )
        .await;
    assert_eq!(rl["error"]["code"], protocol::ERR_INTERNAL);
    assert_eq!(rl["error"]["data"]["code"], "rate_limit_exceeded");
    assert_eq!(rl["error"]["data"]["permanent"], false);
    assert_eq!(rl["error"]["data"]["retryAfterMs"], 2500);

    *state.next_behavior.lock().await = TurnBehavior::InsufficientQuota;
    let (quota, _) = client
        .call_collecting(
            4,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "go"}]}),
        )
        .await;
    assert_eq!(quota["error"]["code"], protocol::ERR_INTERNAL);
    assert_eq!(quota["error"]["data"]["code"], "insufficient_quota");
    assert_eq!(quota["error"]["data"]["permanent"], true);

    *state.next_behavior.lock().await = TurnBehavior::AuthFailed401;
    let (auth, _) = client
        .call_collecting(
            5,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "go"}]}),
        )
        .await;
    assert_eq!(auth["error"]["code"], protocol::ERR_AUTH_REQUIRED);
    assert_eq!(auth["error"]["data"]["code"], "authentication_required");

    *state.next_behavior.lock().await = TurnBehavior::MaxTurnsExceeded;
    let (mt, _) = client
        .call_collecting(
            6,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "go"}]}),
        )
        .await;
    assert_eq!(mt["result"]["stopReason"], "max_turn_requests");

    *state.next_behavior.lock().await = TurnBehavior::MaxOutputTokens;
    let (tok, _) = client
        .call_collecting(
            7,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "go"}]}),
        )
        .await;
    assert_eq!(tok["result"]["stopReason"], "max_tokens");

    client.close().await;
}
