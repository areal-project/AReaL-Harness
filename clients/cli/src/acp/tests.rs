//! ACP v1 协议一致性与 Round 1 对抗审查回归测试套件（真实双工管道 + 本地 WebSocket Core 夹具）。
use super::{
    Options,
    backend::{Backend, BoxFuture, ConnectedCore, WorkspaceConnector},
    protocol::{self, CorePermissionCapabilities},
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
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream},
    sync::Mutex,
};
use tokio_tungstenite::tungstenite::Message as Wire;

#[derive(Clone)]
enum TurnBehavior {
    FullTurnWithTools,
    ApprovalThenComplete {
        tool: String,
        remember_allowed: bool,
    },
    QuestionThenComplete,
    SlowStreamForCancel,
    DelayedStartWithForeignEvents,
    WatchdogRetryLoop,
    RateLimited429 {
        retry_after_ms: u64,
    },
    InsufficientQuota,
    AuthFailed401,
    MaxTurnsExceeded,
    MaxOutputTokens,
}

#[derive(Clone)]
struct FakeCoreState {
    catalog: Arc<Mutex<Value>>,
    perm_caps: CorePermissionCapabilities,
    bounded_retry_enforced: bool,
    threads: Arc<Mutex<HashMap<String, Value>>>,
    inherited_history: Arc<Mutex<HashMap<String, Vec<Value>>>>,
    next_behavior: Arc<Mutex<TurnBehavior>>,
    reject_archive: Arc<AtomicBool>,
    reject_interaction_respond: Arc<AtomicBool>,
    emit_compacted_event: Arc<AtomicBool>,
    delay_start_ms: Arc<AtomicU64>,
    broadcast_tx: tokio::sync::broadcast::Sender<Value>,
    recorded_configures: Arc<Mutex<Vec<Value>>>,
    recorded_interactions: Arc<Mutex<Vec<Value>>>,
    recorded_interrupts: Arc<Mutex<Vec<Value>>>,
    recorded_forks: Arc<Mutex<Vec<Value>>>,
    recorded_compacts: Arc<Mutex<Vec<Value>>>,
    recorded_closes: Arc<Mutex<Vec<Value>>>,
    recorded_archives: Arc<Mutex<Vec<Value>>>,
    seq: Arc<AtomicU64>,
    shutdown_called: Arc<AtomicBool>,
}

impl FakeCoreState {
    fn new(catalog: Value) -> Self {
        let (broadcast_tx, _) = tokio::sync::broadcast::channel(64);
        Self {
            catalog: Arc::new(Mutex::new(catalog)),
            perm_caps: CorePermissionCapabilities {
                permission_presets: true,
                permission_full_access: true,
            },
            bounded_retry_enforced: true,
            threads: Arc::new(Mutex::new(HashMap::new())),
            inherited_history: Arc::new(Mutex::new(HashMap::new())),
            next_behavior: Arc::new(Mutex::new(TurnBehavior::FullTurnWithTools)),
            reject_archive: Arc::new(AtomicBool::new(false)),
            reject_interaction_respond: Arc::new(AtomicBool::new(false)),
            emit_compacted_event: Arc::new(AtomicBool::new(true)),
            delay_start_ms: Arc::new(AtomicU64::new(0)),
            broadcast_tx,
            recorded_configures: Arc::new(Mutex::new(Vec::new())),
            recorded_interactions: Arc::new(Mutex::new(Vec::new())),
            recorded_interrupts: Arc::new(Mutex::new(Vec::new())),
            recorded_forks: Arc::new(Mutex::new(Vec::new())),
            recorded_compacts: Arc::new(Mutex::new(Vec::new())),
            recorded_closes: Arc::new(Mutex::new(Vec::new())),
            recorded_archives: Arc::new(Mutex::new(Vec::new())),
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
                    "capabilities": {"tools": true, "vision": true, "reasoning": true},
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
                    "capabilities": {"tools": true, "vision": false, "reasoning": true},
                    "reasoningEffortOptions": ["low", "high", "max"],
                    "input": ["text"],
                    "output": ["text"]
                },
                {
                    "providerId": "local",
                    "providerRevision": 1,
                    "modelId": "plain-c",
                    "displayName": "Plain C",
                    "isDefault": false,
                    "available": true,
                    "capabilities": {"tools": true, "vision": false, "reasoning": false},
                    "reasoningEffortOptions": [],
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
        _mcp_servers: &'a [Value],
        explicit_data_dir: Option<PathBuf>,
    ) -> BoxFuture<'a, Result<ConnectedCore>> {
        let state = self.state.clone();
        let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
        let data_dir = explicit_data_dir.unwrap_or_else(|| cwd.join(".state"));
        Box::pin(async move {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let endpoint = format!("ws://{}", listener.local_addr()?);
            let cwd_str = cwd.to_string_lossy().into_owned();
            let server_state = state.clone();
            let mut broadcast_rx = state.broadcast_tx.subscribe();
            tokio::spawn(async move {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                    return;
                };
                let mut pending_turn_after_interaction: Option<(String, String)> = None;
                let mut waiting_cancel_turn: Option<(String, String)> = None;
                loop {
                    tokio::select! {
                        biased;
                        bcast = broadcast_rx.recv() => {
                            if let Ok(ev) = bcast {
                                let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                            }
                        }
                        msg = ws.next() => {
                            let Some(Ok(Wire::Text(text))) = msg else {
                                break;
                            };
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
                                "areal/capabilities" => {
                                    let caps = json!({
                                        "features": {
                                            "permissionPresets": server_state.perm_caps.permission_presets,
                                            "permissionFullAccess": server_state.perm_caps.permission_full_access,
                                        }
                                    });
                                    if let Some(frame) = reply(id, caps) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                }
                                "areal/model/list" => {
                                    let cat = server_state.catalog.lock().await.clone();
                                    if let Some(frame) = reply(id, cat) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                }
                                "areal/thread/start" => {
                                    let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                                    let tid = format!("thread-{n}");
                                    let model = params.get("model").cloned().unwrap_or(Value::Null);
                                    // 模拟真实 Core 对不可用凭据返回 CREDENTIAL_UNAVAILABLE。
                                    if let Some(m_id) = model["modelId"].as_str() {
                                        let cat = server_state.catalog.lock().await;
                                        let is_unavail = cat["data"].as_array().is_some_and(|arr| {
                                            arr.iter().any(|e| e["modelId"] == m_id && e["available"] == false)
                                        });
                                        if is_unavail && let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {
                                                    "code": -32602,
                                                    "message": "CREDENTIAL_UNAVAILABLE: missing provider API key",
                                                    "data": {"reason": "CREDENTIAL_UNAVAILABLE"}
                                                }
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                            continue;
                                        }
                                    }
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
                                "areal/conversation/history" => {
                                    let tid = params["threadId"].as_str().unwrap_or("");
                                    let entries = server_state
                                        .inherited_history
                                        .lock()
                                        .await
                                        .get(tid)
                                        .cloned()
                                        .unwrap_or_default();
                                    if let Some(frame) = reply(
                                        id,
                                        json!({
                                            "snapshotId": if entries.is_empty() { Value::Null } else { json!("snap-1") },
                                            "data": entries,
                                            "complete": true,
                                            "nextCursor": Value::Null,
                                        }),
                                    ) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                }
                                "areal/thread/configure" => {
                                    server_state.recorded_configures.lock().await.push(params.clone());
                                    let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                                    // 校验真实 Core 约束：模型不兼容 reasoningEffort 时拒绝。
                                    let requested_effort = params.pointer("/parameters/reasoningEffort").and_then(Value::as_str);
                                    if let Some(eff) = requested_effort {
                                        let target_model = params
                                            .pointer("/model/modelId")
                                            .and_then(Value::as_str)
                                            .map(str::to_owned)
                                            .or_else(|| {
                                                server_state
                                                    .threads
                                                    .try_lock()
                                                    .ok()
                                                    .and_then(|t| t.get(&tid)?.pointer("/desktop/configuration/model/modelId")?.as_str().map(str::to_owned))
                                            });
                                        if target_model.as_deref() == Some("model-b")
                                            && eff == "medium"
                                            && let Some(id) = id
                                        {
                                            let err = json!({
                                                "id": id,
                                                "error": {
                                                    "code": -32602,
                                                    "message": "MODEL_REASONING_EFFORT_UNSUPPORTED: medium not supported by model-b",
                                                    "data": {"reason": "MODEL_REASONING_EFFORT_UNSUPPORTED"}
                                                }
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                            continue;
                                        }
                                    }
                                    let mut threads = server_state.threads.lock().await;
                                    let next_rev = params["expectedRevision"].as_u64().unwrap_or(1) + 1;
                                    let prev_params = threads
                                        .get(&tid)
                                        .and_then(|t| t.pointer("/desktop/configuration/parameters"))
                                        .cloned()
                                        .unwrap_or_else(|| json!({}));
                                    let merged_params = if params.get("parameters").is_some_and(Value::is_object) {
                                        params["parameters"].clone()
                                    } else {
                                        prev_params
                                    };
                                    let mut effective = json!({
                                        "revision": next_rev,
                                        "options": params.get("options").cloned().unwrap_or_else(|| json!({})),
                                        "parameters": merged_params,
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
                                    server_state.recorded_forks.lock().await.push(params.clone());
                                    let source_id = params["sourceThreadId"].as_str().unwrap_or("");
                                    let anchor_tid = params["anchor"]["turnId"].as_str().unwrap_or("").to_owned();
                                    let source = server_state.threads.lock().await.get(source_id).cloned();
                                    let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                                    let new_id = format!("thread-fork-{n}");
                                    // 严格模拟真实 Core：fork 线程本地 turns 为空，历史在 conversation.historySeed + inherited_history 中！
                                    let source_cfg = source
                                        .as_ref()
                                        .and_then(|s| s.pointer("/desktop/configuration"))
                                        .cloned()
                                        .unwrap_or_else(|| json!({"revision": 1, "options": {}, "parameters": {}}));
                                    let mut inherited = server_state
                                        .inherited_history
                                        .lock()
                                        .await
                                        .get(source_id)
                                        .cloned()
                                        .unwrap_or_default();
                                    if let Some(src_turns) = source.as_ref().and_then(|s| s["turns"].as_array()) {
                                        for t in src_turns {
                                            inherited.push(json!({
                                                "sourceThreadId": source_id,
                                                "sourceTurnId": t["id"],
                                                "sourceTurnStatus": t["status"],
                                            }));
                                        }
                                    }
                                    let turn_count = inherited.len().max(1);
                                    server_state
                                        .inherited_history
                                        .lock()
                                        .await
                                        .insert(new_id.clone(), inherited);
                                    let forked = json!({
                                        "id": new_id,
                                        "cwd": cwd_str,
                                        "turns": [],
                                        "conversation": {
                                            "kind": "fork",
                                            "version": 1,
                                            "origin": {
                                                "sourceThreadId": source_id,
                                                "sourceTurnId": anchor_tid,
                                                "boundary": "after",
                                                "snapshotId": "snap-1"
                                            },
                                            "historySeed": {
                                                "snapshotId": "snap-1",
                                                "turnCount": turn_count,
                                                "itemCount": turn_count,
                                                "logicalBytes": 256
                                            }
                                        },
                                        "desktop": {"configuration": source_cfg}
                                    });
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
                                    server_state.recorded_closes.lock().await.push(params.clone());
                                    if let Some(frame) = reply(id, json!({})) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                }
                                "areal/thread/archive" => {
                                    server_state.recorded_archives.lock().await.push(params.clone());
                                    if server_state.reject_archive.load(Ordering::SeqCst) {
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32004, "message": "conflict: turn is settling"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        continue;
                                    }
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
                                    server_state.recorded_compacts.lock().await.push(params.clone());
                                    let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                                    // 模拟真实 Core：先广播权威通知 `areal/context/compacted`，再返回 `context_read` 快照！
                                    if server_state.emit_compacted_event.load(Ordering::SeqCst) {
                                        let ev = json!({
                                            "method": "areal/context/compacted",
                                            "params": {
                                                "threadId": tid,
                                                "beforeBytes": 4096,
                                                "afterBytes": 1024,
                                                "durationMs": 12
                                            }
                                        });
                                        let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                    }
                                    if let Some(frame) = reply(
                                        id,
                                        json!({
                                            "budget": {"estimatedInputTokens": 120, "windowTokens": 128000},
                                            "view": []
                                        }),
                                    ) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                }
                                "areal/turn/start" => {
                                    let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                                    let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                                    let turn_id = format!("turn-{n}");
                                    let behavior = server_state.next_behavior.lock().await.clone();
                                    let delay = server_state.delay_start_ms.load(Ordering::SeqCst);

                                    if matches!(behavior, TurnBehavior::DelayedStartWithForeignEvents) {
                                        // 先推送属于外部客户端轮次的事件 + 本轮提前到达的事件，再延迟返回 turn/start 回执！
                                        let foreign_int = json!({
                                            "method": "areal/interaction/requested",
                                            "params": {
                                                "revision": 1,
                                                "interaction": {
                                                    "requestId": "foreign-req",
                                                    "threadId": tid,
                                                    "turnId": "foreign-turn-999",
                                                    "callId": "foreign-call",
                                                    "kind": "question",
                                                    "status": "pending",
                                                    "expiresAt": 9999999999_i64,
                                                    "questions": [{"id": "q", "title": "foreign?"}]
                                                }
                                            }
                                        });
                                        let own_early_delta = json!({
                                            "method": "item/agentMessage/delta",
                                            "params": {"threadId": tid, "turnId": turn_id, "itemId": "m1", "delta": "buffered-ok"}
                                        });
                                        let own_early_done = json!({
                                            "method": "turn/completed",
                                            "params": {"threadId": tid, "turnId": turn_id, "turn": {"id": turn_id, "status": "completed", "items": []}}
                                        });
                                        let _ = ws.send(Wire::Text(foreign_int.to_string().into())).await;
                                        let _ = ws.send(Wire::Text(own_early_delta.to_string().into())).await;
                                        let _ = ws.send(Wire::Text(own_early_done.to_string().into())).await;
                                        tokio::time::sleep(Duration::from_millis(50)).await;
                                        if let Some(frame) = reply(id, json!({"turn": {"id": turn_id}})) {
                                            let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                        }
                                        continue;
                                    }

                                    if delay > 0 {
                                        tokio::time::sleep(Duration::from_millis(delay)).await;
                                    }
                                    if let Some(t) = server_state.threads.lock().await.get_mut(&tid) {
                                        t["turns"].as_array_mut().unwrap().push(json!({"id": turn_id, "status": "inProgress"}));
                                    }
                                    if let Some(frame) = reply(id, json!({"turn": {"id": turn_id}})) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }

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
                                                && let Some(last) = t["turns"].as_array_mut().unwrap().last_mut()
                                            {
                                                last["status"] = json!("completed");
                                            }
                                        }
                                        TurnBehavior::ApprovalThenComplete { tool, remember_allowed } => {
                                            let req_ev = json!({
                                                "method": "areal/interaction/requested",
                                                "params": {
                                                    "revision": 1,
                                                    "interaction": {
                                                        "requestId": format!("int-{n}"),
                                                        "threadId": tid,
                                                        "turnId": turn_id,
                                                        "callId": format!("call-approve-{n}"),
                                                        "kind": "approval",
                                                        "status": "pending",
                                                        "expiresAt": 9999999999_i64,
                                                        "tool": tool,
                                                        "effectiveArguments": {"command": format!("cmd-{n}")},
                                                        "argumentsDigest": format!("sha256:digest-{n}"),
                                                        "effectivePermissions": {"rememberAllowed": remember_allowed},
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
                                        TurnBehavior::WatchdogRetryLoop => {
                                            waiting_cancel_turn = Some((tid.clone(), turn_id.clone()));
                                            for retry in 1..=5 {
                                                let ev = json!({
                                                    "method": "areal/model/watchdogRetry",
                                                    "params": {"threadId": tid, "turnId": turn_id, "purpose": "solve", "retry": retry, "delayMs": 250}
                                                });
                                                let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                            }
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
                                        TurnBehavior::DelayedStartWithForeignEvents => unreachable!(),
                                    }
                                }
                                "areal/interaction/respond" => {
                                    server_state.recorded_interactions.lock().await.push(params.clone());
                                    if server_state.reject_interaction_respond.load(Ordering::SeqCst) {
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32602, "message": "answers do not match the questions (>4096 bytes)"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        continue;
                                    }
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
                                    server_state.recorded_interrupts.lock().await.push(params.clone());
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
                perm_caps: state.perm_caps,
                bounded_retry_enforced: state.bounded_retry_enforced,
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
        let n = tokio::time::timeout(Duration::from_secs(5), self.reader.read_line(&mut line))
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
        let res = tokio::time::timeout(Duration::from_secs(5), self.server)
            .await
            .expect("server did not shut down cleanly")
            .unwrap();
        res.unwrap();
    }
}

#[tokio::test]
async fn handshake_streaming_tools_diff_single_compact_and_effort_model_switches() {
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

    let (init, _) = client
        .call_collecting(
            1,
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {"elicitation": {"form": {}}}}),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], 1);
    assert_eq!(init["result"]["agentInfo"]["name"], "areal");

    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let session_id = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await; // available_commands_update

    // 1. Full turn with tools, diffs, usage
    let (prompt_res, updates) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "go"}]}),
        )
        .await;
    assert_eq!(prompt_res["result"]["stopReason"], "end_turn");
    assert!(
        updates
            .iter()
            .any(|u| u["params"]["update"]["sessionUpdate"] == "plan")
    );
    assert!(
        updates
            .iter()
            .any(|u| u["params"]["update"]["sessionUpdate"] == "usage_update")
    );

    // 2. Finding 12: /compact emits EXACTLY ONE compaction_update with stable string compactionId
    let (compact_res, compact_updates) = client
        .call_collecting(
            4,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "/compact"}]}),
        )
        .await;
    assert_eq!(compact_res["result"]["stopReason"], "end_turn");
    let compactions: Vec<&Value> = compact_updates
        .iter()
        .filter(|u| u["params"]["update"]["sessionUpdate"] == "compaction_update")
        .collect();
    assert_eq!(
        compactions.len(),
        1,
        "manual /compact must emit exactly one compaction_update"
    );
    assert!(
        compactions[0]["params"]["update"]["compactionId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
    );
    assert_eq!(compactions[0]["params"]["update"]["beforeBytes"], 4096);

    // 3. Finding 13: set alpha to medium -> switch to beta (which only allows low/high/max) resets effort cleanly
    let (set_med, _) = client
        .call_collecting(
            5,
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": "reasoning_effort", "value": "medium"}),
        )
        .await;
    assert_eq!(
        set_med["result"]["configOptions"][1]["currentValue"],
        "medium"
    );
    let _ = client.recv().await;

    let (switch_beta, _) = client
        .call_collecting(
            6,
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": "model", "value": "local:model-b"}),
        )
        .await;
    assert!(
        switch_beta.get("result").is_some(),
        "switching medium->beta must reset incompatible effort instead of failing: {switch_beta}"
    );
    assert_eq!(
        switch_beta["result"]["configOptions"][0]["currentValue"],
        "local:model-b"
    );
    assert_eq!(
        switch_beta["result"]["configOptions"][1]["currentValue"],
        "default"
    );
    let _ = client.recv().await;

    // 4. Finding 13: switching to non-reasoning model plain-c omits reasoning_effort picker
    let (switch_plain, _) = client
        .call_collecting(
            7,
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": "model", "value": "local:plain-c"}),
        )
        .await;
    let plain_opts = switch_plain["result"]["configOptions"].as_array().unwrap();
    assert!(
        !plain_opts.iter().any(|o| o["id"] == "reasoning_effort"),
        "non-reasoning model must omit reasoning_effort selector"
    );
    let _ = client.recv().await;

    client.close().await;
}

#[tokio::test]
async fn finding1_mandatory_one_time_approval_never_becomes_blanket_grant_and_respond_failure_surfaces()
 {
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
    let _ = client.recv().await;

    // Command 1: rememberAllowed=false must NOT offer allow_always
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: false,
    };
    client
        .send(json!({"jsonrpc": "2.0", "id": 10, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "cmd1"}]}}))
        .await;
    let perm1 = client.recv().await;
    assert_eq!(perm1["method"], "session/request_permission");
    let opt_ids: Vec<&str> = perm1["params"]["options"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|o| o["optionId"].as_str())
        .collect();
    assert_eq!(opt_ids, vec!["allow_once", "reject_once"]);
    // Even if a buggy client sends allow_always anyway, ACP sends deny (never grants blanket tool allow!)
    client
        .send(json!({"jsonrpc": "2.0", "id": perm1["id"], "result": {"outcome": {"outcome": "selected", "optionId": "allow_always"}}}))
        .await;
    loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(10)) {
            break;
        }
    }
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["decision"],
        "deny"
    );

    // Command 2 with different arguments still prompts (no local blanket tool grant!)
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: true,
    };
    client
        .send(json!({"jsonrpc": "2.0", "id": 11, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "cmd2"}]}}))
        .await;
    let perm2 = client.recv().await;
    assert_eq!(perm2["method"], "session/request_permission");
    let opt_ids2: Vec<&str> = perm2["params"]["options"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|o| o["optionId"].as_str())
        .collect();
    assert_eq!(opt_ids2, vec!["allow_once", "allow_always", "reject_once"]);
    client
        .send(json!({"jsonrpc": "2.0", "id": perm2["id"], "result": {"outcome": {"outcome": "selected", "optionId": "allow_always"}}}))
        .await;
    loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(11)) {
            break;
        }
    }
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["decision"],
        "allowSession"
    );

    // Additional note: rejected interaction respond (e.g. >4096B form) surfaces error cleanly without hanging!
    state
        .reject_interaction_respond
        .store(true, Ordering::SeqCst);
    *state.next_behavior.lock().await = TurnBehavior::QuestionThenComplete;
    client
        .send(json!({"jsonrpc": "2.0", "id": 12, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "ask big"}]}}))
        .await;
    let q = client.recv().await;
    assert_eq!(q["method"], "elicitation/create");
    client
        .send(json!({"jsonrpc": "2.0", "id": q["id"], "result": {"action": "accept", "content": {"env": "x".repeat(5000)}}}))
        .await;
    let err_frame = client.recv().await;
    assert_eq!(err_frame["id"], 12);
    assert_eq!(err_frame["error"]["code"], protocol::ERR_INVALID_PARAMS);
    assert_eq!(
        err_frame["error"]["data"]["code"],
        "interaction_response_rejected"
    );

    client.close().await;
}

#[tokio::test]
async fn finding3_idle_observer_ignores_foreign_interaction_and_buffers_until_start_receipt() {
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
    // Initialize WITHOUT elicitation.form capability!
    let _ = client
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let session_id = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    // Broadcast a foreign client's question interaction while ACP is IDLE
    let _ = state.broadcast_tx.send(json!({
        "method": "areal/interaction/requested",
        "params": {
            "revision": 1,
            "interaction": {
                "requestId": "foreign-idle-q",
                "threadId": session_id,
                "turnId": "other-client-turn",
                "callId": "foreign-call",
                "kind": "question",
                "status": "pending",
                "expiresAt": 9999999999_i64,
                "questions": [{"id": "q", "title": "other client?"}]
            }
        }
    }));
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        state.recorded_interrupts.lock().await.is_empty(),
        "idle ACP observer must NEVER interrupt another client's turn"
    );

    // Delayed start receipt with foreign + early own events: buffers own events and ignores foreign turn!
    *state.next_behavior.lock().await = TurnBehavior::DelayedStartWithForeignEvents;
    let (res, updates) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "own turn"}]}),
        )
        .await;
    assert_eq!(res["result"]["stopReason"], "end_turn");
    assert!(
        updates
            .iter()
            .any(|u| u["params"]["update"]["content"]["text"] == "buffered-ok")
    );
    assert!(
        state.recorded_interrupts.lock().await.is_empty(),
        "foreign turn interaction during start admission must be ignored"
    );
    client.close().await;
}

#[tokio::test]
async fn finding4_and_5_close_settles_prompt_once_rejects_busy_resume_and_delete_confirms_archive()
{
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
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let session_id = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    // 1. Start slow turn, attempt overlapping session/resume -> must reject as session_busy without aborting turn!
    *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
    client
        .send(json!({"jsonrpc": "2.0", "id": 10, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "slow"}]}}))
        .await;
    let chunk = client.recv().await;
    assert_eq!(
        chunk["params"]["update"]["sessionUpdate"],
        "agent_message_chunk"
    );

    client
        .send(json!({"jsonrpc": "2.0", "id": 11, "method": "session/resume", "params": {"sessionId": session_id, "cwd": workspace}}))
        .await;
    let busy_res = client.recv().await;
    assert_eq!(busy_res["id"], 11);
    assert_eq!(busy_res["error"]["data"]["code"], "session_busy");

    // 2. Send session/close while prompt 10 is active -> prompt 10 settles ONCE (cancelled) BEFORE close 12 replies!
    client
        .send(json!({"jsonrpc": "2.0", "id": 12, "method": "session/close", "params": {"sessionId": session_id}}))
        .await;
    let mut got_prompt = None;
    let mut got_close = None;
    while got_prompt.is_none() || got_close.is_none() {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(10)) {
            got_prompt = Some(f);
        } else if f.get("id") == Some(&json!(12)) {
            got_close = Some(f);
        }
    }
    assert_eq!(got_prompt.unwrap()["result"]["stopReason"], "cancelled");
    assert!(got_close.unwrap()["result"].is_object());

    // 3. Finding 5: close -> delete resolves indexed session; archive refusal returns error & keeps index!
    state.reject_archive.store(true, Ordering::SeqCst);
    let (del_err, _) = client
        .call_collecting(13, "session/delete", json!({"sessionId": session_id}))
        .await;
    assert!(
        del_err.get("error").is_some(),
        "failed archive must return error"
    );
    assert!(del_err["error"]["data"]["requestId"].is_string());
    assert!(state.threads.lock().await.contains_key(&session_id));

    // Allow archive -> retry delete succeeds and removes thread + index
    state.reject_archive.store(false, Ordering::SeqCst);
    let (del_ok, _) = client
        .call_collecting(14, "session/delete", json!({"sessionId": session_id}))
        .await;
    assert!(del_ok["result"].is_object());
    assert!(!state.threads.lock().await.contains_key(&session_id));

    // Deleting again now returns session_not_found
    let (del_missing, _) = client
        .call_collecting(15, "session/delete", json!({"sessionId": session_id}))
        .await;
    assert_eq!(del_missing["error"]["data"]["code"], "session_not_found");

    client.close().await;
}

#[tokio::test]
async fn finding7_and_11_cold_fork_preserves_plan_mode_double_fork_resolves_inherited_anchor_and_append_clears()
 {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&workspace).unwrap();
    let file_a = dir.path().join("a.txt");
    let file_empty = dir.path().join("empty.txt");
    let file_missing = dir.path().join("does-not-exist.txt");
    std::fs::write(&file_a, "INSTRUCTION_A").unwrap();
    std::fs::write(&file_empty, "").unwrap();

    let state = FakeCoreState::new(FakeCoreState::default_catalog());

    // Process 1: create A in plan mode with INSTRUCTION_A and complete 1 turn
    let mut c1 = AcpTestHarness::start(
        Options {
            append_system_prompt_file: Some(file_a),
            data_dir: Some(data_dir.clone()),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = c1
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created, _) = c1
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let id_a = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = c1.recv().await;
    let _ = c1
        .call_collecting(
            3,
            "session/set_config_option",
            json!({"sessionId": id_a, "configId": "mode", "value": "plan"}),
        )
        .await;
    let _ = c1.recv().await;
    let (turn_a, _) = c1
        .call_collecting(
            4,
            "session/prompt",
            json!({"sessionId": id_a, "prompt": [{"type": "text", "text": "plan step"}]}),
        )
        .await;
    assert_eq!(turn_a["result"]["stopReason"], "end_turn");
    c1.close().await;

    // Process 2 (fresh process, no --append-system-prompt-file): cold fork A -> B must preserve plan mode!
    let mut c2 = AcpTestHarness::start(
        Options {
            data_dir: Some(data_dir.clone()),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = c2
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (fork_b, _) = c2
        .call_collecting(
            2,
            "session/fork",
            json!({"sessionId": id_a, "cwd": workspace}),
        )
        .await;
    let id_b = fork_b["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = c2.recv().await;
    assert_eq!(
        fork_b["result"]["configOptions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|o| o["id"] == "mode")
            .unwrap()["currentValue"],
        "plan",
        "cold fork must preserve plan mode rather than broadening to full-access"
    );

    // Double fork B -> C before B has any local turns: must resolve inherited anchor and call areal/thread/fork!
    let forks_before = state.recorded_forks.lock().await.len();
    let (fork_c, _) = c2
        .call_collecting(
            3,
            "session/fork",
            json!({"sessionId": id_b, "cwd": workspace}),
        )
        .await;
    let id_c = fork_c["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = c2.recv().await;
    assert_ne!(id_c, id_b);
    assert_eq!(
        state.recorded_forks.lock().await.len(),
        forks_before + 1,
        "double-fork must use Core areal/thread/fork with inherited anchor"
    );
    c2.close().await;

    // Process 3: missing --append-system-prompt-file on resume/cold fork must fail (not silently continue!)
    let mut c3 = AcpTestHarness::start(
        Options {
            append_system_prompt_file: Some(file_missing),
            data_dir: Some(data_dir.clone()),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = c3
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (res_err, _) = c3
        .call_collecting(
            2,
            "session/resume",
            json!({"sessionId": id_a, "cwd": workspace}),
        )
        .await;
    assert!(
        res_err.get("error").is_some(),
        "missing prompt file must fail resume"
    );
    let (fork_err, _) = c3
        .call_collecting(
            3,
            "session/fork",
            json!({"sessionId": id_a, "cwd": workspace}),
        )
        .await;
    assert!(
        fork_err.get("error").is_some(),
        "missing prompt file must fail cold fork"
    );
    c3.close().await;

    // Process 4: explicit empty --append-system-prompt-file clears INSTRUCTION_A to ""!
    let mut c4 = AcpTestHarness::start(
        Options {
            append_system_prompt_file: Some(file_empty),
            data_dir: Some(data_dir.clone()),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = c4
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (res_ok, _) = c4
        .call_collecting(
            2,
            "session/resume",
            json!({"sessionId": id_a, "cwd": workspace}),
        )
        .await;
    assert_eq!(res_ok["result"]["sessionId"], id_a);
    let _ = c4.recv().await;
    assert_eq!(
        state.recorded_configures.lock().await.last().unwrap()["options"]["appendInstructions"],
        "",
        "explicit empty file must clear prior appendInstructions"
    );
    c4.close().await;
}

#[tokio::test]
async fn finding8_9_10_capability_gating_persistent_watchdog_bound_and_auth_refresh() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    // Setup: no permission presets, persistent shared service, plus one unavailable provider model
    let mut state = FakeCoreState::new(json!({
        "data": [
            {"providerId": "p1", "modelId": "ok-model", "displayName": "OK", "isDefault": true, "available": true},
            {"providerId": "p2", "modelId": "missing-key", "displayName": "Missing", "isDefault": false, "available": false}
        ]
    }));
    state.perm_caps = CorePermissionCapabilities {
        permission_presets: false,
        permission_full_access: false,
    };
    state.bounded_retry_enforced = false;

    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data")),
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

    // Finding 8: selecting unsupported 'auto' fails without issuing any configure call!
    let before_cfgs = state.recorded_configures.lock().await.len();
    let (auto_err, _) = client
        .call_collecting(
            3,
            "session/set_config_option",
            json!({"sessionId": sid, "configId": "mode", "value": "auto"}),
        )
        .await;
    assert_eq!(auto_err["error"]["code"], protocol::ERR_INVALID_PARAMS);
    assert_eq!(state.recorded_configures.lock().await.len(), before_cfgs);

    // Finding 10: selecting unavailable provider model returns -32000 Authentication required!
    let (unavail_err, _) = client
        .call_collecting(
            4,
            "session/set_config_option",
            json!({"sessionId": sid, "configId": "model", "value": "p2:missing-key"}),
        )
        .await;
    assert_eq!(unavail_err["error"]["code"], protocol::ERR_AUTH_REQUIRED);
    assert_eq!(
        unavail_err["error"]["data"]["code"],
        "authentication_required"
    );

    // Finding 10: authenticate refreshes open session models when credentials become available!
    *state.catalog.lock().await = json!({
        "data": [
            {"providerId": "p1", "modelId": "ok-model", "displayName": "OK", "isDefault": true, "available": true},
            {"providerId": "p2", "modelId": "missing-key", "displayName": "Now Ready", "isDefault": false, "available": true}
        ]
    });
    let (auth_ok, auth_updates) = client.call_collecting(5, "authenticate", json!({})).await;
    assert!(auth_ok["result"].is_object());
    assert!(
        auth_updates
            .iter()
            .any(|u| u["params"]["update"]["sessionUpdate"] == "config_option_update")
    );
    let (now_ok, _) = client
        .call_collecting(
            6,
            "session/set_config_option",
            json!({"sessionId": sid, "configId": "model", "value": "p2:missing-key"}),
        )
        .await;
    assert!(now_ok["result"].is_object());
    let _ = client.recv().await;

    // Finding 9: persistent shared Core emitting watchdogRetry >= 5 is bounded by ACP and returns rate_limit_exceeded!
    *state.next_behavior.lock().await = TurnBehavior::WatchdogRetryLoop;
    let (rl_err, _) = client
        .call_collecting(
            7,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "loop 429"}]}),
        )
        .await;
    assert_eq!(rl_err["error"]["code"], protocol::ERR_INTERNAL);
    assert_eq!(rl_err["error"]["data"]["code"], "rate_limit_exceeded");
    assert_eq!(rl_err["error"]["data"]["permanent"], false);

    client.close().await;
}

#[tokio::test]
async fn error_classification_auth_rate_limit_quota_and_stop_reasons() {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    // Case 1: unavailable credentials on session/new -> Core CREDENTIAL_UNAVAILABLE maps to -32000!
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
    let (created_err, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    assert_eq!(created_err["error"]["code"], protocol::ERR_AUTH_REQUIRED);
    assert_eq!(
        created_err["error"]["data"]["code"],
        "authentication_required"
    );
    client.close().await;

    // Case 2: runtime errors on live session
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
