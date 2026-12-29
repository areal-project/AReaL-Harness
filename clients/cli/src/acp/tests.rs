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
    DelayedConflictWithForeignTurn,
    PersistThenDropSocketBeforeReply,
    StallBeforeCommitForEmptyRead,
    DisconnectMidTurn,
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
    observed: Arc<tokio::sync::Notify>,
    released: Arc<tokio::sync::Notify>,
    config_gate: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
    config_entered: Arc<tokio::sync::Notify>,
    history_entered: Arc<tokio::sync::Notify>,
    history_pages: Arc<Mutex<HashMap<String, Value>>>,
    inherited_history: Arc<Mutex<HashMap<String, Vec<Value>>>>,
    inherited_page_size: Arc<AtomicU64>,
    fail_history_on_page: Arc<AtomicU64>,
    fork_freezes_anchor_config: Arc<AtomicBool>,
    turn_frozen_configs: Arc<Mutex<HashMap<String, Value>>>,
    turn_start_calls: Arc<AtomicU64>,
    request_receipts: Arc<Mutex<HashMap<String, Value>>>,
    next_behavior: Arc<Mutex<TurnBehavior>>,
    reject_archive: Arc<AtomicBool>,
    reject_close_resources: Arc<AtomicBool>,
    reject_interrupt: Arc<AtomicBool>,
    reject_interaction_respond: Arc<AtomicBool>,
    reject_compact: Arc<AtomicBool>,
    compact_gate: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
    compact_entered: Arc<tokio::sync::Notify>,
    interrupt_replied: Arc<tokio::sync::Notify>,
    emit_compacted_event: Arc<AtomicBool>,
    compact_reply_first: Arc<AtomicBool>,
    context_read_disconnect_once: Arc<AtomicBool>,
    close_resources_gate: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
    close_resources_entered: Arc<tokio::sync::Notify>,
    approval_ttl: u64,
    approval_arguments: Option<Value>,
    delay_start_ms: Arc<AtomicU64>,
    last_admitted_turn_id: Arc<Mutex<Option<String>>>,
    broadcast_tx: tokio::sync::broadcast::Sender<Value>,
    recorded_configures: Arc<Mutex<Vec<Value>>>,
    recorded_interactions: Arc<Mutex<Vec<Value>>>,
    recorded_interrupts: Arc<Mutex<Vec<Value>>>,
    recorded_request_reads: Arc<Mutex<Vec<Value>>>,
    registered_store: Option<PathBuf>,
    recorded_routes: Arc<Mutex<Vec<Option<PathBuf>>>>,
    recorded_reattaches: Arc<Mutex<Vec<bool>>>,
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
            observed: Default::default(),
            released: Default::default(),
            config_gate: Default::default(),
            config_entered: Default::default(),
            history_entered: Default::default(),
            history_pages: Default::default(),
            inherited_history: Arc::new(Mutex::new(HashMap::new())),
            inherited_page_size: Arc::new(AtomicU64::new(0)),
            fail_history_on_page: Arc::new(AtomicU64::new(0)),
            fork_freezes_anchor_config: Arc::new(AtomicBool::new(false)),
            turn_frozen_configs: Arc::new(Mutex::new(HashMap::new())),
            turn_start_calls: Arc::new(AtomicU64::new(0)),
            request_receipts: Arc::new(Mutex::new(HashMap::new())),
            next_behavior: Arc::new(Mutex::new(TurnBehavior::FullTurnWithTools)),
            reject_archive: Arc::new(AtomicBool::new(false)),
            reject_close_resources: Arc::new(AtomicBool::new(false)),
            reject_interrupt: Arc::new(AtomicBool::new(false)),
            reject_interaction_respond: Arc::new(AtomicBool::new(false)),
            reject_compact: Arc::new(AtomicBool::new(false)),
            compact_gate: Arc::new(Mutex::new(None)),
            compact_entered: Arc::new(tokio::sync::Notify::new()),
            interrupt_replied: Arc::new(tokio::sync::Notify::new()),
            emit_compacted_event: Arc::new(AtomicBool::new(true)),
            compact_reply_first: Arc::new(AtomicBool::new(false)),
            context_read_disconnect_once: Arc::new(AtomicBool::new(false)),
            close_resources_gate: Arc::new(Mutex::new(None)),
            close_resources_entered: Arc::new(tokio::sync::Notify::new()),
            approval_ttl: 300,
            approval_arguments: None,
            delay_start_ms: Arc::new(AtomicU64::new(0)),
            last_admitted_turn_id: Arc::new(Mutex::new(None)),
            broadcast_tx,
            recorded_configures: Arc::new(Mutex::new(Vec::new())),
            recorded_interactions: Arc::new(Mutex::new(Vec::new())),
            recorded_interrupts: Arc::new(Mutex::new(Vec::new())),
            recorded_request_reads: Arc::new(Mutex::new(Vec::new())),
            registered_store: None,
            recorded_routes: Arc::new(Mutex::new(Vec::new())),
            recorded_reattaches: Arc::new(Mutex::new(Vec::new())),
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
    fn shutdown<'a>(&'a self, _deadline: tokio::time::Instant) -> BoxFuture<'a, Result<()>> {
        let called = self.state.shutdown_called.clone();
        Box::pin(async move {
            called.store(true, Ordering::SeqCst);
            Ok(())
        })
    }

    fn release_workspace_binding<'a>(&'a self, _data_dir: &'a Path) -> BoxFuture<'a, ()> {
        Box::pin(async { self.state.released.notify_one() })
    }

    fn connect_workspace<'a>(
        &'a self,
        cwd: &'a Path,
        _mcp_servers: &'a [Value],
        route: Option<&'a super::backend::SessionIndexEntry>,
        reattach_existing: bool,
    ) -> BoxFuture<'a, Result<ConnectedCore>> {
        let state = self.state.clone();
        let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_path_buf());
        let indexed = route.map(|r| r.data_dir.clone());
        let candidate = indexed.clone().unwrap_or_else(|| cwd.join(".state"));
        let data_dir = state.registered_store.clone().unwrap_or(candidate);
        Box::pin(async move {
            state.recorded_routes.lock().await.push(indexed);
            state
                .recorded_reattaches
                .lock()
                .await
                .push(reattach_existing);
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
                let (async_reply_tx, mut async_reply_rx) =
                    tokio::sync::mpsc::unbounded_channel::<Value>();
                loop {
                    tokio::select! {
                        biased;
                        Some(frame) = async_reply_rx.recv() => {
                            let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                        }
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
                                    server_state.observed.notify_one();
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
                                    server_state.history_entered.notify_one();
                                    let key=format!("{}:{}",params["view"].as_str().unwrap(),params["cursor"].as_str().unwrap_or_default());
                                    if let Some(page)=server_state.history_pages.lock().await.get(&key).cloned(){
                                        if let Some(frame)=reply(id,page){let _=ws.send(Wire::Text(frame.to_string().into())).await;}
                                        continue;
                                    }
                                    let tid = params["threadId"].as_str().unwrap_or("");
                                    let entries = server_state
                                        .inherited_history
                                        .lock()
                                        .await
                                        .get(tid)
                                        .cloned()
                                        .unwrap_or_default();
                                    let page_size = server_state.inherited_page_size.load(Ordering::SeqCst) as usize;
                                    let offset: usize = params["cursor"]
                                        .as_str()
                                        .and_then(|c| c.strip_prefix("page-"))
                                        .and_then(|n| n.parse().ok())
                                        .unwrap_or(0);
                                    let page_num = offset.checked_div(page_size).unwrap_or(0) + 1;
                                    let fail_on = server_state.fail_history_on_page.load(Ordering::SeqCst) as usize;
                                    if fail_on > 0 && page_num == fail_on {
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32603, "message": "simulated history read failure"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        continue;
                                    }
                                    let (slice, complete, next_cursor) = if page_size > 0 && offset < entries.len() {
                                        let end = (offset + page_size).min(entries.len());
                                        let done = end >= entries.len();
                                        let next = if done { Value::Null } else { json!(format!("page-{end}")) };
                                        (entries[offset..end].to_vec(), done, next)
                                    } else {
                                        (entries.clone(), true, Value::Null)
                                    };
                                    if let Some(frame) = reply(
                                        id,
                                        json!({
                                            "snapshotId": if entries.is_empty() { Value::Null } else { json!("snap-1") },
                                            "data": slice,
                                            "complete": complete,
                                            "nextCursor": next_cursor,
                                        }),
                                    ) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                }
                                "areal/request/read" => {
                                    server_state.recorded_request_reads.lock().await.push(params.clone());
                                    let req_id = params["requestId"].as_str().unwrap_or("");
                                    let found = server_state.request_receipts.lock().await.get(req_id).cloned();
                                    let data = match found {
                                        Some(entry) => vec![entry],
                                        None => Vec::new(),
                                    };
                                    if let Some(frame) = reply(id, json!({"data": data, "capacity": 1024})) {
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
                                        if effective["model"].is_null() && params["resetModel"]!=true {
                                            effective["model"] =
                                                thread["desktop"]["configuration"]["model"].clone();
                                        }
                                        thread["desktop"]["configuration"] = effective.clone();
                                    }
                                    drop(threads);
                                    if let Some(frame) = reply(id, effective) {
                                        if let Some(gate) = server_state.config_gate.lock().await.take() {
                                            server_state.config_entered.notify_one();
                                            let tx = async_reply_tx.clone();
                                            tokio::spawn(async move {
                                                gate.notified().await;
                                                let _ = tx.send(frame);
                                            });
                                        } else {
                                            let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                        }
                                    }
                                }
                                "areal/thread/fork" => {
                                    server_state.recorded_forks.lock().await.push(params.clone());
                                    let source_id = params["sourceThreadId"].as_str().unwrap_or("");
                                    let anchor_tid = params["anchor"]["turnId"].as_str().unwrap_or("").to_owned();
                                    let source = server_state.threads.lock().await.get(source_id).cloned();
                                    let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                                    let new_id = format!("thread-fork-{n}");
                                    // 可选模拟真实 Core：fork 冻结锚点 Turn 时的配置，即使源线程之后切了 mode！
                                    let frozen_cfg = if server_state.fork_freezes_anchor_config.load(Ordering::SeqCst) {
                                        server_state.turn_frozen_configs.lock().await.get(&anchor_tid).cloned()
                                    } else {
                                        None
                                    };
                                    let source_cfg = frozen_cfg
                                        .or_else(|| {
                                            source
                                                .as_ref()
                                                .and_then(|s| s.pointer("/desktop/configuration"))
                                                .cloned()
                                        })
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
                                    if let Some(gate) = server_state.close_resources_gate.lock().await.clone() {
                                        server_state.close_resources_entered.notify_waiters();
                                        gate.notified().await;
                                    }
                                    if server_state.reject_close_resources.load(Ordering::SeqCst) {
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32603, "message": "failed to close managed process from old runtime epoch"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        continue;
                                    }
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
                                    if server_state
                                        .context_read_disconnect_once
                                        .swap(false, Ordering::SeqCst)
                                    {
                                        // 模拟 turn/completed 之后、可选 usage 查询期间 WebSocket 立刻断开。
                                        let _ = ws.close(None).await;
                                        break;
                                    }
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
                                    if let Some(gate) = server_state.compact_gate.lock().await.clone() {
                                        // 后台等待门闩，保持 WebSocket 循环继续转发并行广播与心跳事件（对齐真实 Core）！
                                        let tx = async_reply_tx.clone();
                                        let st = server_state.clone();
                                        let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                                        let req_id = id.clone();
                                        tokio::spawn(async move {
                                            st.compact_entered.notify_waiters();
                                            gate.notified().await;
                                            if st.reject_compact.load(Ordering::SeqCst) {
                                                if let Some(id) = req_id {
                                                    let _ = tx.send(json!({
                                                        "id": id,
                                                        "error": {"code": -32009, "message": "CONFLICT: thread is busy"}
                                                    }));
                                                }
                                                return;
                                            }
                                            let ev = json!({
                                                "method": "areal/context/compacted",
                                                "params": {
                                                    "threadId": tid,
                                                    "beforeBytes": 4096,
                                                    "afterBytes": 1024,
                                                    "durationMs": 12
                                                }
                                            });
                                            let reply_frame = req_id.map(|id| {
                                                json!({
                                                    "id": id,
                                                    "result": {
                                                        "budget": {"estimatedInputTokens": 120, "windowTokens": 128000},
                                                        "view": []
                                                    }
                                                })
                                            });
                                            if st.compact_reply_first.load(Ordering::SeqCst) {
                                                if let Some(frame) = reply_frame {
                                                    let _ = tx.send(frame);
                                                }
                                                if st.emit_compacted_event.load(Ordering::SeqCst) {
                                                    let _ = tx.send(ev);
                                                }
                                            } else {
                                                if st.emit_compacted_event.load(Ordering::SeqCst) {
                                                    let _ = tx.send(ev);
                                                }
                                                if let Some(frame) = reply_frame {
                                                    let _ = tx.send(frame);
                                                }
                                            }
                                        });
                                        continue;
                                    }
                                    if server_state.reject_compact.load(Ordering::SeqCst) {
                                        // 模拟另一客户端占用线程时 Core 在发射压缩事件之前即返回冲突拒绝。
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32009, "message": "CONFLICT: thread is busy"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        continue;
                                    }
                                    let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                                    let ev = json!({
                                        "method": "areal/context/compacted",
                                        "params": {
                                            "threadId": tid,
                                            "beforeBytes": 4096,
                                            "afterBytes": 1024,
                                            "durationMs": 12
                                        }
                                    });
                                    let reply_frame = reply(
                                        id,
                                        json!({
                                            "budget": {"estimatedInputTokens": 120, "windowTokens": 128000},
                                            "view": []
                                        }),
                                    );
                                    if server_state.compact_reply_first.load(Ordering::SeqCst) {
                                        // 模拟回执先于广播事件到达的乱序场景！
                                        if let Some(frame) = reply_frame {
                                            let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                        }
                                        if server_state.emit_compacted_event.load(Ordering::SeqCst) {
                                            let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                        }
                                    } else {
                                        if server_state.emit_compacted_event.load(Ordering::SeqCst) {
                                            let _ = ws.send(Wire::Text(ev.to_string().into())).await;
                                        }
                                        if let Some(frame) = reply_frame {
                                            let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                        }
                                    }
                                }
                                "areal/turn/start" => {
                                    server_state.turn_start_calls.fetch_add(1, Ordering::Relaxed);
                                    let tid = params["threadId"].as_str().unwrap_or("").to_owned();
                                    let req_id = params["requestId"].as_str().unwrap_or("").to_owned();
                                    let n = server_state.seq.fetch_add(1, Ordering::Relaxed);
                                    let turn_id = format!("turn-{n}");
                                    let behavior = server_state.next_behavior.lock().await.clone();
                                    let delay = server_state.delay_start_ms.load(Ordering::SeqCst);

                                    if matches!(behavior, TurnBehavior::DelayedConflictWithForeignTurn) {
                                        // 模拟共享线程已有外部客户端运行中的 Turn；本连接 start 延迟后返回冲突，无回执落盘！
                                        if let Some(t) = server_state.threads.lock().await.get_mut(&tid) {
                                            t["turns"]
                                                .as_array_mut()
                                                .unwrap()
                                                .push(json!({"id": "foreign-active-turn", "status": "inProgress"}));
                                        }
                                        tokio::time::sleep(Duration::from_millis(delay.max(250))).await;
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32009, "message": "CONFLICT: another turn is active"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        continue;
                                    }

                                    if matches!(behavior, TurnBehavior::PersistThenDropSocketBeforeReply) {
                                        // 模拟 Core 已持久化受理回执并激活 Turn，但在发回执前断开了 WebSocket！
                                        if !req_id.is_empty() {
                                            server_state.request_receipts.lock().await.insert(
                                                req_id.clone(),
                                                json!({
                                                    "threadId": tid,
                                                    "requestId": req_id,
                                                    "method": "areal/turn/start",
                                                    "result": {"turn": {"id": turn_id}}
                                                }),
                                            );
                                        }
                                        if let Some(t) = server_state.threads.lock().await.get_mut(&tid) {
                                            t["turns"]
                                                .as_array_mut()
                                                .unwrap()
                                                .push(json!({"id": turn_id, "status": "inProgress"}));
                                        }
                                        let _ = ws.close(None).await;
                                        break;
                                    }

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

                                    if matches!(behavior, TurnBehavior::StallBeforeCommitForEmptyRead) {
                                        // 模拟 Core 插件刷新阻塞超过 2 秒且回执尚未落盘，令第二连接读到空 request/read（未确认）！
                                        let _ = ws.close(None).await;
                                        break;
                                    }

                                    if delay > 0 {
                                        tokio::time::sleep(Duration::from_millis(delay)).await;
                                    }
                                    *server_state.last_admitted_turn_id.lock().await = Some(turn_id.clone());
                                    if !req_id.is_empty() {
                                        server_state.request_receipts.lock().await.insert(
                                            req_id.clone(),
                                            json!({
                                                "threadId": tid,
                                                "requestId": req_id,
                                                "method": "areal/turn/start",
                                                "result": {"turn": {"id": turn_id}}
                                            }),
                                        );
                                    }
                                    if let Some(t) = server_state.threads.lock().await.get_mut(&tid) {
                                        let cfg_snapshot = t["desktop"]["configuration"].clone();
                                        server_state
                                            .turn_frozen_configs
                                            .lock()
                                            .await
                                            .insert(turn_id.clone(), cfg_snapshot);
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
                                                json!({"method": "turn/completed", "params": {"threadId": tid, "turnId": turn_id, "turn": {"id": turn_id, "status": "completed", "items": [{"type": "agentMessage", "text": "All done."}], "usage": {"inputTokens": 100, "outputTokens": 20, "cachedInputTokens": 30}}}}),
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
                                            let args = server_state.approval_arguments.clone()
                                                .unwrap_or_else(|| json!({"command": format!("cmd-{n}")}));
                                            let digest = areal_local_service::storage::digest(args.to_string().as_bytes());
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
                                                        "expiresAt": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() + server_state.approval_ttl,
                                                        "tool": tool,
                                                        "effectiveArguments": args,
                                                        "argumentsDigest": format!("sha256:{digest}"),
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
                                        TurnBehavior::DisconnectMidTurn => {
                                            let delta = json!({"method": "item/agentMessage/delta", "params": {"threadId": tid, "turnId": turn_id, "itemId": "m1", "delta": "Mid-turn..."}});
                                            let _ = ws.send(Wire::Text(delta.to_string().into())).await;
                                            let _ = ws.close(None).await;
                                            break;
                                        }
                                        TurnBehavior::DelayedStartWithForeignEvents
                                        | TurnBehavior::DelayedConflictWithForeignTurn
                                        | TurnBehavior::PersistThenDropSocketBeforeReply
                                        | TurnBehavior::StallBeforeCommitForEmptyRead => {
                                            unreachable!()
                                        }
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
                                    if server_state.reject_interrupt.load(Ordering::SeqCst) {
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32004, "message": "control permits exhausted"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        server_state.interrupt_replied.notify_waiters();
                                        continue;
                                    }
                                    let req_tid = params["threadId"].as_str().unwrap_or("");
                                    let req_turn_id = params["turnId"].as_str().unwrap_or("");
                                    // 严格对齐真实 Core (core/engine/src/turns.rs:613-620)：校验 turnId 精确匹配当前活跃 Turn。
                                    let active_pair = waiting_cancel_turn
                                        .as_ref()
                                        .or(pending_turn_after_interaction.as_ref());
                                    if let Some((exp_tid, exp_turn)) = active_pair
                                        && (exp_tid != req_tid || exp_turn != req_turn_id)
                                    {
                                        if let Some(id) = id {
                                            let err = json!({
                                                "id": id,
                                                "error": {"code": -32009, "message": "TURN_MISMATCH: turnId does not match active turn"}
                                            });
                                            let _ = ws.send(Wire::Text(err.to_string().into())).await;
                                        }
                                        continue;
                                    }
                                    if let Some(thread)=server_state.threads.lock().await.get_mut(req_tid)
                                        && let Some(turn)=thread["turns"].as_array_mut().unwrap().iter_mut().find(|t|t["id"]==req_turn_id){turn["status"]=json!("interrupted");}
                                    if let Some(frame) = reply(id, json!({})) {
                                        let _ = ws.send(Wire::Text(frame.to_string().into())).await;
                                    }
                                    if let Some((tid, turn_id)) = waiting_cancel_turn
                                        .take()
                                        .or_else(|| pending_turn_after_interaction.take())
                                    {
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
                binding: super::backend::ProjectBinding {
                    host_home: cwd.join("host"),
                    host_id: "host".into(),
                    project_id: "project".into(),
                    shared_config_fingerprint: Some("fixture".into()),
                },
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

    /// 确定性事件流屏障：通过同一 Core WebSocket 广播带唯一标记的 `areal/plan/updated`，
    /// 读取并收集到达屏障前的所有 ACP 帧，数学上保证事件泵已完整冲刷。
    async fn flush_event_stream_barrier(
        &mut self,
        state: &FakeCoreState,
        session_id: &str,
        marker: &str,
    ) -> Vec<Value> {
        let _ = state.broadcast_tx.send(json!({
            "method": "areal/plan/updated",
            "params": {
                "threadId": session_id,
                "plan": {
                    "revision": 999,
                    "steps": [{"id": marker, "text": marker, "status": "completed"}]
                }
            }
        }));
        let mut collected = Vec::new();
        loop {
            let frame = self.recv().await;
            let is_sentinel = frame.get("method").and_then(Value::as_str) == Some("session/update")
                && frame["params"]["sessionId"].as_str() == Some(session_id)
                && frame["params"]["update"]["sessionUpdate"].as_str() == Some("plan")
                && frame["params"]["update"]["entries"][0]["content"].as_str() == Some(marker);
            if is_sentinel {
                return collected;
            }
            collected.push(frame);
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

    async fn close_expect_err(self) -> anyhow::Error {
        drop(self.writer);
        let res = tokio::time::timeout(Duration::from_secs(10), self.server)
            .await
            .expect("server did not shut down cleanly")
            .unwrap();
        res.expect_err("expected shutdown to report unresolved cleanup error")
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
            no_session_name: true,
            ..Options::default()
        },
        state.clone(),
    );

    let (init, _) = client
        .call_collecting(
            1,
            "initialize",
            json!({"protocolVersion": 1, "clientCapabilities": {"auth":{"terminal":true},"elicitation": {"form": {}}}}),
        )
        .await;
    assert_eq!(init["result"]["protocolVersion"], 1);
    assert_eq!(init["result"]["agentInfo"]["name"], "areal");
    assert_eq!(init["result"]["authMethods"][0]["type"], "terminal");
    assert_eq!(init["result"]["authMethods"][0]["args"], json!(["--setup"]));

    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let session_id = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let avail_cmds = client.recv().await;
    assert_eq!(
        avail_cmds["params"]["update"]["sessionUpdate"],
        "available_commands_update"
    );
    assert!(
        avail_cmds["params"]["update"]["availableCommands"]
            .as_array()
            .is_some_and(|cmds| cmds.iter().any(|c| c["name"] == "compact")),
        "session/new must advertise /compact command: {avail_cmds}"
    );
    let init_opts = created["result"]["configOptions"].as_array().unwrap();
    let init_opt_pairs: Vec<(&str, &str)> = init_opts
        .iter()
        .map(|o| {
            (
                o["id"].as_str().unwrap_or(""),
                o["category"].as_str().unwrap_or(""),
            )
        })
        .collect();
    assert_eq!(
        init_opt_pairs,
        vec![
            ("model", "model"),
            ("reasoning_effort", "thought_level"),
            ("mode", "mode"),
        ],
        "initial configOptions must expose model, thought_level, and mode selectors"
    );
    {
        let cfgs = state.recorded_configures.lock().await;
        assert!(
            cfgs.iter().any(|c| {
                c["options"]["appendInstructions"] == "Always be concise."
                    && c["options"]["automaticSessionName"] == false
            }),
            "creation-time configure must apply appendInstructions and automaticSessionName=false: {cfgs:?}"
        );
    }
    assert_eq!(
        std::fs::read_dir(&workspace).unwrap().count(),
        0,
        "workspace directory must remain empty (no stray artifacts)"
    );

    // 1. Full turn with tools, diffs, thought, message, exit code, call-ID correlation, and usage values
    let (prompt_res, updates) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "go"}]}),
        )
        .await;
    assert_eq!(prompt_res["result"]["stopReason"], "end_turn");
    assert_eq!(
        prompt_res["result"]["usage"],
        json!({
            "inputTokens":100, "outputTokens":20, "totalTokens":120, "cachedReadTokens":30
        })
    );
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "plan"
            && u["params"]["update"]["entries"][0]["content"] == "Inspect and edit"
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "agent_thought_chunk"
            && u["params"]["update"]["content"]["text"] == "Planning edits..."
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
            && u["params"]["update"]["content"]["text"] == "All done."
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "tool_call"
            && u["params"]["update"]["toolCallId"] == "call-exec"
            && u["params"]["update"]["kind"] == "execute"
            && u["params"]["update"]["status"] == "in_progress"
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "tool_call_update"
            && u["params"]["update"]["toolCallId"] == "call-exec"
            && u["params"]["update"]["kind"] == "execute"
            && u["params"]["update"]["status"] == "completed"
            && u["params"]["update"]["rawOutput"]["exitCode"] == 0
            && u["params"]["update"]["rawOutput"]["stdout"] == "hello\n"
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "tool_call"
            && u["params"]["update"]["toolCallId"] == "call-create"
            && u["params"]["update"]["kind"] == "edit"
            && u["params"]["update"]["status"] == "in_progress"
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "tool_call_update"
            && u["params"]["update"]["toolCallId"] == "call-create"
            && u["params"]["update"]["kind"] == "edit"
            && u["params"]["update"]["content"][0]["type"] == "diff"
            && u["params"]["update"]["content"][0]["path"] == "note.txt"
            && u["params"]["update"]["content"][0]["oldText"].is_null()
            && u["params"]["update"]["content"][0]["newText"] == "v1\n"
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "tool_call_update"
            && u["params"]["update"]["toolCallId"] == "call-patch"
            && u["params"]["update"]["kind"] == "edit"
            && u["params"]["update"]["content"][0]["type"] == "diff"
            && u["params"]["update"]["content"][0]["oldText"] == "v1"
            && u["params"]["update"]["content"][0]["newText"] == "v2"
    }));
    assert!(updates.iter().any(|u| {
        u["params"]["update"]["sessionUpdate"] == "usage_update"
            && u["params"]["update"]["used"] == 420
            && u["params"]["update"]["size"] == 128000
    }));

    // 2. Blocker 9 + Finding 8: /compact emits EXACTLY ONE compaction_update in BOTH event-first AND reply-first orderings,
    // verified with a true WebSocket event-stream barrier inspecting EVERY trailing frame!
    let (compact_res, mut compact_updates) = client
        .call_collecting(
            4,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "/compact"}]}),
        )
        .await;
    assert_eq!(compact_res["result"]["stopReason"], "end_turn");
    let after_event_first = client
        .flush_event_stream_barrier(&state, &session_id, "barrier-compact-event-first")
        .await;
    compact_updates.extend(after_event_first);
    let compactions: Vec<&Value> = compact_updates
        .iter()
        .filter(|u| u["params"]["update"]["sessionUpdate"] == "compaction_update")
        .collect();
    assert_eq!(
        compactions.len(),
        1,
        "event-first /compact must emit exactly one compaction_update including trailing frames"
    );
    assert!(
        compactions[0]["params"]["update"]["compactionId"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
    );
    assert_eq!(compactions[0]["params"]["update"]["beforeBytes"], 4096);

    // Reply-first ordering: RPC reply arrives BEFORE delayed areal/context/compacted notification!
    state.compact_reply_first.store(true, Ordering::SeqCst);
    let (compact_res2, mut compact_updates2) = client
        .call_collecting(
            41,
            "session/prompt",
            json!({"sessionId": session_id, "prompt": [{"type": "text", "text": "/compact"}]}),
        )
        .await;
    assert_eq!(compact_res2["result"]["stopReason"], "end_turn");
    let after_reply_first = client
        .flush_event_stream_barrier(&state, &session_id, "barrier-compact-reply-first")
        .await;
    compact_updates2.extend(after_reply_first);
    let compactions2: Vec<&Value> = compact_updates2
        .iter()
        .filter(|u| u["params"]["update"]["sessionUpdate"] == "compaction_update")
        .collect();
    assert_eq!(
        compactions2.len(),
        1,
        "reply-first /compact must suppress late duplicate compaction_update: {compactions2:?}"
    );
    state.compact_reply_first.store(false, Ordering::SeqCst);

    // 2b. Blocker 11 + Finding 8: Real session/cancel test holding stream until Core receives turn/interrupt for exact admitted turnId!
    *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
    let interrupts_before = state.recorded_interrupts.lock().await.len();
    client
        .send(json!({"jsonrpc": "2.0", "id": 43, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "hold stream"}]}}))
        .await;
    let first_chunk = client.recv().await;
    assert_eq!(
        first_chunk["params"]["update"]["sessionUpdate"],
        "agent_message_chunk"
    );
    assert_eq!(
        first_chunk["params"]["update"]["content"]["text"],
        "Starting..."
    );
    let admitted_turn_id = state
        .last_admitted_turn_id
        .lock()
        .await
        .clone()
        .expect("admitted turnId must be recorded");
    assert_eq!(
        state.recorded_interrupts.lock().await.len(),
        interrupts_before,
        "stream must stay held until session/cancel triggers turn/interrupt"
    );
    client
        .send(json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": session_id}}))
        .await;
    let cancel_res = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(43)) {
            break f;
        }
    };
    assert_eq!(cancel_res["result"]["stopReason"], "cancelled");
    let interrupts_after = state.recorded_interrupts.lock().await.clone();
    assert_eq!(interrupts_after.len(), interrupts_before + 1);
    assert_eq!(
        interrupts_after.last().unwrap()["admissionGuard"]["ordinarySession"],
        true
    );
    assert_eq!(interrupts_after.last().unwrap()["threadId"], session_id);
    assert_eq!(
        interrupts_after.last().unwrap()["turnId"],
        admitted_turn_id,
        "turn/interrupt must target exact admitted turnId"
    );

    // 2c. Blocker 11 + Finding 8: Restored wrong-cwd and unknown session/resume assertions (including numeric error code)!
    let other_workspace = dir.path().join("other-workspace");
    std::fs::create_dir_all(&other_workspace).unwrap();
    let (unknown_res, _) = client
        .call_collecting(
            44,
            "session/resume",
            json!({"sessionId": "nonexistent-session", "cwd": workspace}),
        )
        .await;
    assert_eq!(unknown_res["error"]["code"], protocol::ERR_SESSION_ERROR);
    assert_eq!(unknown_res["error"]["data"]["code"], "session_not_found");
    let (wrong_cwd_res, _) = client
        .call_collecting(
            45,
            "session/resume",
            json!({"sessionId": session_id, "cwd": other_workspace}),
        )
        .await;
    assert_eq!(wrong_cwd_res["error"]["code"], protocol::ERR_SESSION_ERROR);
    assert_eq!(
        wrong_cwd_res["error"]["data"]["code"],
        "session_in_other_folder"
    );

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
    assert!(
        state.shutdown_called.load(Ordering::SeqCst),
        "backend shutdown hook must run on EOF"
    );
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

    // Blocker 11 restored: full allow_once, reject_once, and accepted elicitation round-trips!
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: false,
    };
    client
        .send(json!({"jsonrpc": "2.0", "id": 100, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "allow once"}]}}))
        .await;
    let p_once = client.recv().await;
    assert_eq!(p_once["method"], "session/request_permission");
    client
        .send(json!({"jsonrpc": "2.0", "id": p_once["id"], "result": {"outcome": {"outcome": "selected", "optionId": "allow_once"}}}))
        .await;
    let res_once = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(100)) {
            break f;
        }
    };
    assert_eq!(res_once["result"]["stopReason"], "end_turn");
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["decision"],
        "allowOnce"
    );

    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: false,
    };
    client
        .send(json!({"jsonrpc": "2.0", "id": 101, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "reject once"}]}}))
        .await;
    let p_rej = client.recv().await;
    assert_eq!(p_rej["method"], "session/request_permission");
    client
        .send(json!({"jsonrpc": "2.0", "id": p_rej["id"], "result": {"outcome": {"outcome": "selected", "optionId": "reject_once"}}}))
        .await;
    let res_rej = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(101)) {
            break f;
        }
    };
    assert_eq!(res_rej["result"]["stopReason"], "end_turn");
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["decision"],
        "deny"
    );

    *state.next_behavior.lock().await = TurnBehavior::QuestionThenComplete;
    client
        .send(json!({"jsonrpc": "2.0", "id": 102, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "accept elicit"}]}}))
        .await;
    let q_ok = client.recv().await;
    assert_eq!(q_ok["method"], "elicitation/create");
    assert_eq!(q_ok["params"]["mode"], "form");
    assert_eq!(
        q_ok["params"]["requestedSchema"]["properties"]["env"]["enum"],
        json!(["staging", "prod"]),
        "elicitation form schema must expose enum options: {q_ok}"
    );
    client
        .send(json!({"jsonrpc": "2.0", "id": q_ok["id"], "result": {"action": "accept", "content": {"env": "staging"}}}))
        .await;
    let res_q = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(102)) {
            break f;
        }
    };
    assert_eq!(res_q["result"]["stopReason"], "end_turn");
    assert_eq!(
        state.recorded_interactions.lock().await.last().unwrap()["answers"]["env"],
        "staging"
    );

    // Additional note + Blocker 5: rejected interaction respond (>4096B form) interrupts Core turn and waits for turn/completed before surfacing error!
    state
        .reject_interaction_respond
        .store(true, Ordering::SeqCst);
    let interrupts_before_reject = state.recorded_interrupts.lock().await.len();
    *state.next_behavior.lock().await = TurnBehavior::QuestionThenComplete;
    client
        .send(json!({"jsonrpc": "2.0", "id": 12, "method": "session/prompt", "params": {"sessionId": session_id, "prompt": [{"type": "text", "text": "ask big"}]}}))
        .await;
    let q = client.recv().await;
    assert_eq!(q["method"], "elicitation/create");
    client
        .send(json!({"jsonrpc": "2.0", "id": q["id"], "result": {"action": "accept", "content": {"env": "x".repeat(5000)}}}))
        .await;
    let err_frame = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(12)) {
            break f;
        }
    };
    assert_eq!(err_frame["error"]["code"], protocol::ERR_INVALID_PARAMS);
    assert_eq!(
        err_frame["error"]["data"]["code"],
        "interaction_response_rejected"
    );
    assert_eq!(
        state.recorded_interrupts.lock().await.len(),
        interrupts_before_reject + 1,
        "Core turn must be confirmed interrupted before settling interaction_response_rejected"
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
    // Deterministic event-stream barrier on the exact WebSocket so the event pump flushes!
    let idle_frames = client
        .flush_event_stream_barrier(&state, &session_id, "barrier-idle-observer")
        .await;
    assert!(
        !idle_frames
            .iter()
            .any(|f| f["method"] == "elicitation/create"
                || f["method"] == "session/request_permission"),
        "idle ACP observer must not emit reverse requests for foreign interaction: {idle_frames:?}"
    );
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

    // 2. Send session/close while prompt 10 is active -> prompt 10 settles ONCE (cancelled) STRICTLY BEFORE close 12 replies!
    client
        .send(json!({"jsonrpc": "2.0", "id": 12, "method": "session/close", "params": {"sessionId": session_id}}))
        .await;
    let mut replies = Vec::new();
    while !replies
        .iter()
        .any(|f: &Value| f.get("id") == Some(&json!(12)))
    {
        let f = client.recv().await;
        if f.get("method").is_none() {
            replies.push(f);
        }
    }
    // Barrier RPC to prove no late duplicate prompt/close reply was queued!
    let (_, trailing) = client
        .call_collecting(120, "initialize", json!({"protocolVersion": 1}))
        .await;
    for f in trailing {
        if f.get("method").is_none() {
            replies.push(f);
        }
    }
    let prompt_indices: Vec<usize> = replies
        .iter()
        .enumerate()
        .filter_map(|(i, f)| (f.get("id") == Some(&json!(10))).then_some(i))
        .collect();
    let close_indices: Vec<usize> = replies
        .iter()
        .enumerate()
        .filter_map(|(i, f)| (f.get("id") == Some(&json!(12))).then_some(i))
        .collect();
    assert_eq!(
        prompt_indices.len(),
        1,
        "prompt must settle exactly once: {replies:?}"
    );
    assert_eq!(
        close_indices.len(),
        1,
        "close must reply exactly once: {replies:?}"
    );
    assert!(
        prompt_indices[0] < close_indices[0],
        "prompt reply must precede close reply: {replies:?}"
    );
    assert_eq!(
        replies[prompt_indices[0]]["result"]["stopReason"],
        "cancelled"
    );
    assert!(replies[close_indices[0]]["result"].is_object());

    // 3. Finding 5: close -> delete resolves indexed session; archive refusal returns error & keeps index!
    state.reject_archive.store(true, Ordering::SeqCst);
    let archives_before = state.recorded_archives.lock().await.len();
    let (del_err, _) = client
        .call_collecting(13, "session/delete", json!({"sessionId": session_id}))
        .await;
    assert!(
        del_err.get("error").is_some(),
        "failed archive must return error"
    );
    assert!(del_err["error"]["data"]["requestId"].is_string());
    assert_eq!(
        state.recorded_archives.lock().await.len(),
        archives_before + 1
    );
    assert!(state.threads.lock().await.contains_key(&session_id));

    // Allow archive -> retry delete succeeds and removes thread + index
    state.reject_archive.store(false, Ordering::SeqCst);
    let (del_ok, _) = client
        .call_collecting(14, "session/delete", json!({"sessionId": session_id}))
        .await;
    assert!(del_ok["result"].is_object());
    assert_eq!(
        state.recorded_archives.lock().await.len(),
        archives_before + 2
    );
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
    let recorded_forks = state.recorded_forks.lock().await.clone();
    assert_eq!(
        recorded_forks.len(),
        forks_before + 1,
        "double-fork must use Core areal/thread/fork with inherited anchor"
    );
    assert_eq!(
        recorded_forks.last().unwrap()["sourceThreadId"],
        id_b,
        "double-fork must pass sourceThreadId == id_b"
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

    // Blocker 7: false/false capabilities must hide AND reject BOTH 'auto' and 'full-access' (defaulting to 'ask')!
    let mode_opt = created["result"]["configOptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "mode")
        .unwrap();
    assert_eq!(mode_opt["currentValue"], "ask");
    let offered_modes: Vec<&str> = mode_opt["options"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|o| o["value"].as_str())
        .collect();
    assert_eq!(offered_modes, vec!["ask", "plan"]);

    let before_cfgs = state.recorded_configures.lock().await.len();
    let (auto_err, _) = client
        .call_collecting(
            3,
            "session/set_config_option",
            json!({"sessionId": sid, "configId": "mode", "value": "auto"}),
        )
        .await;
    assert_eq!(auto_err["error"]["code"], protocol::ERR_INVALID_PARAMS);
    let (full_err, _) = client
        .call_collecting(
            30,
            "session/set_config_option",
            json!({"sessionId": sid, "configId": "mode", "value": "full-access"}),
        )
        .await;
    assert_eq!(full_err["error"]["code"], protocol::ERR_INVALID_PARAMS);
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
        unavail_err["error"]["data"]["methodId"],
        protocol::SETUP_METHOD
    );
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

    // Blocker 8: generic persistent watchdogRetry (transport/timeout without 429 evidence) must NOT be misclassified as rate_limit_exceeded!
    *state.next_behavior.lock().await = TurnBehavior::WatchdogRetryLoop;
    let (net_err, _) = client
        .call_collecting(
            7,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "loop transport failure"}]}),
        )
        .await;
    assert_eq!(net_err["error"]["code"], protocol::ERR_INTERNAL);
    assert_eq!(net_err["error"]["data"]["code"], "network_retry_exhausted");
    assert_eq!(net_err["error"]["data"]["permanent"], false);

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

#[tokio::test]
async fn blocker2_warm_mode_change_fork_cold_empty_plan_fork_and_long_or_failing_inherited_history()
{
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&workspace).unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    // 启用真实 Core 冻结锚点配置的行为：Turn 完成时记录 Full Access，后续切 Plan 后 fork 子线程初始仍冻结 Full Access。
    state
        .fork_freezes_anchor_config
        .store(true, Ordering::SeqCst);

    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(data_dir.clone()),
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
    let id_a = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    // 1. Complete Full Access turn in A, then switch A to Plan WITHOUT another turn, then warm-fork A -> B.
    let (t1, _) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": id_a, "prompt": [{"type": "text", "text": "writable turn"}]}),
        )
        .await;
    assert_eq!(t1["result"]["stopReason"], "end_turn");
    let (set_plan, _) = client
        .call_collecting(
            4,
            "session/set_config_option",
            json!({"sessionId": id_a, "configId": "mode", "value": "plan"}),
        )
        .await;
    assert!(set_plan["result"].is_object());
    let _ = client.recv().await;

    let (fork_b, _) = client
        .call_collecting(
            5,
            "session/fork",
            json!({"sessionId": id_a, "cwd": workspace}),
        )
        .await;
    let id_b = fork_b["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;
    // 子线程在 Core 上实际生效的配置必须同步为 readOnly=true（Plan），绝不允许表面报 Plan 实际跑 Full Access！
    let b_cfg = state.threads.lock().await[&id_b]["desktop"]["configuration"].clone();
    assert_eq!(
        b_cfg["options"]["readOnly"], true,
        "child B must be configured readOnly=true in Core: {b_cfg}"
    );
    let b_mode = fork_b["result"]["configOptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "mode")
        .unwrap()["currentValue"]
        .as_str()
        .unwrap();
    assert_eq!(b_mode, "plan");

    // 2. Cold-fork an EMPTY (0-turn) Plan session with custom effort & instructions -> child copies source options & params!
    let (created_empty, _) = client
        .call_collecting(6, "session/new", json!({"cwd": workspace}))
        .await;
    let id_empty = created_empty["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = client.recv().await;
    let _ = client
        .call_collecting(
            7,
            "session/set_config_option",
            json!({"sessionId": id_empty, "configId": "mode", "value": "plan"}),
        )
        .await;
    let _ = client.recv().await;
    let _ = client
        .call_collecting(
            8,
            "session/set_config_option",
            json!({"sessionId": id_empty, "configId": "reasoning_effort", "value": "high"}),
        )
        .await;
    let _ = client.recv().await;
    client.close().await;

    let mut cold = AcpTestHarness::start(
        Options {
            data_dir: Some(data_dir.clone()),
            ..Options::default()
        },
        state.clone(),
    );
    let _ = cold
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (cold_empty_fork, _) = cold
        .call_collecting(
            2,
            "session/fork",
            json!({"sessionId": id_empty, "cwd": workspace}),
        )
        .await;
    let id_empty_child = cold_empty_fork["result"]["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = cold.recv().await;
    let empty_child_cfg =
        state.threads.lock().await[&id_empty_child]["desktop"]["configuration"].clone();
    assert_eq!(empty_child_cfg["options"]["readOnly"], true);
    assert_eq!(empty_child_cfg["parameters"]["reasoningEffort"], "high");

    // 3. Long inherited history (>64 pages, non-"after" boundary) must paginate COMPLETELY without silent 64-page truncation,
    //    and a mid-pagination RPC error must fail explicitly!
    let long_id = "thread-long-inherited";
    seed_old_route(&data_dir, &workspace, long_id);
    let entries: Vec<Value> = (1..=70)
        .map(|i| {
            json!({
                "sourceThreadId": "root",
                "sourceTurnId": format!("turn-{i}"),
                "sourceTurnStatus": "completed"
            })
        })
        .collect();
    state
        .inherited_history
        .lock()
        .await
        .insert(long_id.into(), entries);
    state.inherited_page_size.store(1, Ordering::SeqCst);
    state.threads.lock().await.insert(
        long_id.into(),
        json!({
            "id": long_id,
            "cwd": workspace.canonicalize().unwrap().to_string_lossy(),
            "turns": [],
            "conversation": {
                "kind": "fork",
                "version": 1,
                "origin": {"sourceThreadId": "root", "sourceTurnId": "turn-70", "boundary": "before", "snapshotId": "s"},
                "historySeed": {"snapshotId": "s", "turnCount": 70, "itemCount": 70, "logicalBytes": 1000}
            },
            "desktop": {"configuration": {"revision": 1, "options": {"readOnly": true}, "parameters": {}}}
        }),
    );
    let (long_ok, _) = cold
        .call_collecting(
            3,
            "session/fork",
            json!({"sessionId": long_id, "cwd": workspace}),
        )
        .await;
    assert!(
        long_ok["result"].is_object(),
        "70-page fork must succeed: {long_ok}"
    );
    let _ = cold.recv().await;
    assert_eq!(
        state.recorded_forks.lock().await.last().unwrap()["anchor"]["turnId"],
        "turn-70",
        "must resolve turn-70 beyond page 64 without truncation"
    );

    // Mid-pagination error after a nonempty prefix must fail explicitly (never truncate to page 2)!
    state.fail_history_on_page.store(3, Ordering::SeqCst);
    let (long_err, _) = cold
        .call_collecting(
            4,
            "session/fork",
            json!({"sessionId": long_id, "cwd": workspace}),
        )
        .await;
    assert!(
        long_err.get("error").is_some(),
        "mid-pagination error must fail explicitly instead of silently truncating history"
    );
    cold.close().await;
}

#[tokio::test]
async fn blocker3_shutdown_reconciles_request_read_never_interrupts_foreign_turn_and_catches_lost_reply()
 {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    // Case A: Delayed conflict while a FOREIGN client has an inProgress turn -> shutdown MUST NOT interrupt the foreign turn!
    let state_a = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut c1 = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data-a")),
            ..Options::default()
        },
        state_a.clone(),
    );
    let _ = c1
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created, _) = c1
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = c1.recv().await;

    *state_a.next_behavior.lock().await = TurnBehavior::DelayedConflictWithForeignTurn;
    state_a.delay_start_ms.store(300, Ordering::SeqCst);
    c1.send(json!({"jsonrpc": "2.0", "id": 3, "method": "session/prompt", "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "conflicts"}]}}))
        .await;
    // Close stdin immediately while start_task is in flight!
    c1.close().await;
    assert!(
        state_a.recorded_interrupts.lock().await.is_empty(),
        "shutdown must NEVER guess thread/read and interrupt a foreign client's inProgress turn: {:?}",
        *state_a.recorded_interrupts.lock().await
    );

    // Case B: Lost reply AFTER Core persisted areal/turn/start receipt -> reconnects, calls areal/request/read, and interrupts proven turn!
    let state_b = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut c2 = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data-b")),
            ..Options::default()
        },
        state_b.clone(),
    );
    let _ = c2
        .call_collecting(1, "initialize", json!({"protocolVersion": 1}))
        .await;
    let (created2, _) = c2
        .call_collecting(2, "session/new", json!({"cwd": workspace}))
        .await;
    let sid2 = created2["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = c2.recv().await;

    *state_b.next_behavior.lock().await = TurnBehavior::PersistThenDropSocketBeforeReply;
    let (res2, _) = c2
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": sid2, "prompt": [{"type": "text", "text": "persist then drop"}]}),
        )
        .await;
    assert_eq!(res2["error"]["data"]["code"], "core_disconnected");
    assert!(res2["error"]["data"]["requestId"].is_string());
    let proven_turn = res2["error"]["data"]["turnId"]
        .as_str()
        .expect("reconciled disconnect must surface proven turnId")
        .to_owned();
    assert!(
        !state_b.recorded_request_reads.lock().await.is_empty(),
        "must reconcile via areal/request/read"
    );
    assert!(
        state_b
            .recorded_interrupts
            .lock()
            .await
            .iter()
            .any(|i| i["turnId"] == proven_turn),
        "must interrupt the proven persisted turn after reconnecting"
    );
    c2.close().await;
}

#[tokio::test]
async fn blocker4_disconnect_after_turn_completed_delivers_sole_reply_and_close_generation_is_fenced()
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
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    // 1. Disconnect immediately after turn/completed while optional areal/context/read is in flight -> prompt STILL gets sole end_turn reply!
    state
        .context_read_disconnect_once
        .store(true, Ordering::SeqCst);
    *state.next_behavior.lock().await = TurnBehavior::FullTurnWithTools;
    let (prompt_res, _) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "disconnect during usage"}]}),
        )
        .await;
    assert_eq!(
        prompt_res["result"]["stopReason"], "end_turn",
        "disconnect during optional usage fetch must never drop the sole terminal reply: {prompt_res}"
    );
    assert_eq!(prompt_res["result"]["usage"]["totalTokens"], 120);
    // Barrier to confirm no duplicate reply arrives for id=3
    let (_, trailing) = client
        .call_collecting(4, "initialize", json!({"protocolVersion": 1}))
        .await;
    assert!(!trailing.iter().any(|f| f.get("id") == Some(&json!(3))));

    // 2. Barrier around closeResources on a live connection: overlapping session/resume during close MUST be rejected as session_busy!
    let (created2, _) = client
        .call_collecting(40, "session/new", json!({"cwd": workspace}))
        .await;
    let sid2 = created2["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;
    let gate = Arc::new(tokio::sync::Notify::new());
    *state.close_resources_gate.lock().await = Some(gate.clone());
    client
        .send(json!({"jsonrpc": "2.0", "id": 5, "method": "session/close", "params": {"sessionId": sid2}}))
        .await;
    tokio::time::timeout(
        Duration::from_secs(3),
        state.close_resources_entered.notified(),
    )
    .await
    .expect("closeResources should enter barrier");
    let (busy_resume, _) = client
        .call_collecting(
            6,
            "session/resume",
            json!({"sessionId": sid2, "cwd": workspace}),
        )
        .await;
    assert_eq!(busy_resume["error"]["data"]["code"], "session_busy");
    gate.notify_waiters();
    *state.close_resources_gate.lock().await = None;
    let close_ok = client.recv().await;
    assert_eq!(close_ok["id"], 5);
    assert!(close_ok["result"].is_object());

    client.close().await;
}

#[tokio::test]
async fn blocker5_failed_interrupt_preserves_ownership_cancel_beats_rejected_respond_and_close_propagates_error()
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
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    // 1. Rejected turn/interrupt during session/close -> close returns interrupt_failed AND active turn ownership is retained!
    state.reject_interrupt.store(true, Ordering::SeqCst);
    *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
    client
        .send(json!({"jsonrpc": "2.0", "id": 10, "method": "session/prompt", "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "slow"}]}}))
        .await;
    let _ = client.recv().await; // first delta
    let (close_err, _) = client
        .call_collecting(11, "session/close", json!({"sessionId": sid}))
        .await;
    assert_eq!(close_err["error"]["data"]["code"], "interrupt_failed");
    // Now allow interrupt and retry cancel -> retained active_prompt settles cleanly as cancelled!
    state.reject_interrupt.store(false, Ordering::SeqCst);
    client
        .send(json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}}))
        .await;
    let prompt_cancelled = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(10)) {
            break f;
        }
    };
    assert_eq!(prompt_cancelled["result"]["stopReason"], "cancelled");

    // 2. Cancel racing with rejected in-flight interaction respond -> preserves stopReason: cancelled (never turns into -32602)!
    state
        .reject_interaction_respond
        .store(true, Ordering::SeqCst);
    *state.next_behavior.lock().await = TurnBehavior::QuestionThenComplete;
    client
        .send(json!({"jsonrpc": "2.0", "id": 12, "method": "session/prompt", "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "race cancel"}]}}))
        .await;
    let q = client.recv().await;
    assert_eq!(q["method"], "elicitation/create");
    // Send cancel first, then answer (simulating in-flight respond rejected after cancel won!)
    client
        .send(json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}}))
        .await;
    client
        .send(json!({"jsonrpc": "2.0", "id": q["id"], "result": {"action": "accept", "content": {"env": "staging"}}}))
        .await;
    let race_res = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(12)) {
            break f;
        }
    };
    assert_eq!(
        race_res["result"]["stopReason"], "cancelled",
        "cancellation must win over rejected in-flight answer: {race_res}"
    );
    state
        .reject_interaction_respond
        .store(false, Ordering::SeqCst);

    // 3. Ordinary session/close MUST propagate closeResources error (never claim success)!
    state.reject_close_resources.store(true, Ordering::SeqCst);
    let (close_fail, _) = client
        .call_collecting(13, "session/close", json!({"sessionId": sid}))
        .await;
    assert!(
        close_fail.get("error").is_some(),
        "ordinary session/close must propagate closeResources failure: {close_fail}"
    );
    // Once closeResources succeeds, retrying close works because session remained tracked!
    state.reject_close_resources.store(false, Ordering::SeqCst);
    let (close_ok, _) = client
        .call_collecting(14, "session/close", json!({"sessionId": sid}))
        .await;
    assert!(close_ok["result"].is_object());

    client.close().await;
}

#[tokio::test]
async fn r3_finding2_stale_warm_client_does_not_overwrite_newer_plan_effort_or_instructions_on_fork()
 {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&workspace).unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    state
        .fork_freezes_anchor_config
        .store(true, Ordering::SeqCst);

    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(data_dir.clone()),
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
    // 冻结第一轮的 Ask 配置。
    let (t1, _) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "turn1"}]}),
        )
        .await;
    assert_eq!(t1["result"]["stopReason"], "end_turn");

    // 1. Simulate Client B mutating thread in Core WITHOUT delivering areal/thread/configured to Client A (stale cache!)
    {
        let mut threads = state.threads.lock().await;
        let t = threads.get_mut(&sid).unwrap();
        t["desktop"]["configuration"] = json!({
            "revision": 9,
            "model": {"providerId": "local", "providerRevision": 1, "modelId": "model-b"},
            "parameters": {"reasoningEffort": "high"},
            "options": {"readOnly": true, "appendInstructions": "INSTR_FROM_CLIENT_B"}
        });
    }
    let reattaches_before = state.recorded_reattaches.lock().await.len();
    let (fork_res, _) = client
        .call_collecting(
            4,
            "session/fork",
            json!({"sessionId": sid, "cwd": workspace}),
        )
        .await;
    let child_id = fork_res["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;
    // Finding 1 check: empty-mcpServers fork uses reattach_existing=true!
    let reattaches = state.recorded_reattaches.lock().await.clone();
    assert_eq!(
        reattaches.last().copied(),
        Some(true),
        "empty-mcpServers fork must reattach existing workspace deployment: {reattaches:?}"
    );
    assert!(reattaches.len() > reattaches_before);

    // 子线程必须保留客户端 B 最新的计划、模型、推理强度和指令。
    let child_cfg = state.threads.lock().await[&child_id]["desktop"]["configuration"].clone();
    assert_eq!(
        child_cfg["options"]["readOnly"], true,
        "child must preserve Plan: {child_cfg}"
    );
    assert_eq!(
        child_cfg["options"]["appendInstructions"], "INSTR_FROM_CLIENT_B",
        "child must preserve newer instructions: {child_cfg}"
    );
    assert_eq!(child_cfg["parameters"]["reasoningEffort"], "high");
    assert_eq!(child_cfg["model"]["modelId"], "model-b");
    let child_opts = fork_res["result"]["configOptions"].as_array().unwrap();
    assert_eq!(
        child_opts.iter().find(|o| o["id"] == "mode").unwrap()["currentValue"],
        "plan"
    );
    assert_eq!(
        child_opts
            .iter()
            .find(|o| o["id"] == "reasoning_effort")
            .unwrap()["currentValue"],
        "high"
    );
    assert_eq!(
        child_opts.iter().find(|o| o["id"] == "model").unwrap()["currentValue"],
        "local:model-b"
    );

    // 2. Live areal/thread/configured broadcast updates Client A's live config_option_update immediately!
    let _ = state.broadcast_tx.send(json!({
        "method": "areal/thread/configured",
        "params": {
            "threadId": sid,
            "configuration": {
                "revision": 10,
                "model": {"providerId": "local", "providerRevision": 1, "modelId": "model-b"},
                "parameters": {"reasoningEffort": "high"},
                "options": {"readOnly": true, "appendInstructions": "INSTR_FROM_CLIENT_B"}
            }
        }
    }));
    let live_frames = client
        .flush_event_stream_barrier(&state, &sid, "barrier-thread-configured")
        .await;
    assert!(
        live_frames.iter().any(|f| {
            f["params"]["update"]["sessionUpdate"] == "config_option_update"
                && f["params"]["update"]["configOptions"]
                    .as_array()
                    .is_some_and(|opts| {
                        opts.iter()
                            .any(|o| o["id"] == "mode" && o["currentValue"] == "plan")
                    })
        }),
        "areal/thread/configured must emit live config_option_update: {live_frames:?}"
    );

    client.close().await;
}

#[tokio::test]
async fn r3_finding3_resume_installs_ask_approvals_on_unconfigured_thread_when_lacking_presets() {
    let defaults = serde_json::to_value(areal_protocol::desktop::ClientOptions::default()).unwrap();
    for options in [defaults, json!({})] {
        resume_unconfigured_thread(options).await;
    }
}

async fn resume_unconfigured_thread(options: Value) {
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();
    let mut state = FakeCoreState::new(FakeCoreState::default_catalog());
    state.perm_caps = CorePermissionCapabilities {
        permission_presets: false,
        permission_full_access: false,
    };

    let raw_tid = "thread-unconfigured-1".to_owned();
    state.threads.lock().await.insert(
        raw_tid.clone(),
        json!({
            "id": raw_tid,
            "cwd": workspace.canonicalize().unwrap().to_string_lossy(),
            "turns": [],
            "desktop": {
                "configuration": {
                    "revision": 1,
                    "model": {"providerId": "local", "providerRevision": 1, "modelId": "model-a"},
                    "parameters": {},
                    "options": options
                }
            }
        }),
    );

    seed_old_route(&dir.path().join("data"), &workspace, &raw_tid);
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
    let (resumed, _) = client
        .call_collecting(
            2,
            "session/resume",
            json!({"sessionId": raw_tid, "cwd": workspace}),
        )
        .await;
    assert_eq!(resumed["result"]["sessionId"], raw_tid, "{resumed}");
    let _ = client.recv().await; // available_commands_update

    // Must have invoked areal/thread/configure with expectedRevision=1 installing approvalTools=["*"]!
    let cfgs = state.recorded_configures.lock().await.clone();
    assert!(
        cfgs.iter().any(|c| {
            c["threadId"] == raw_tid
                && c["expectedRevision"] == 1
                && c["options"]["approvalTools"] == json!(["*"])
        }),
        "resuming unconfigured thread in Ask mode must install approvalTools=[\"*\"] in Core: {cfgs:?}"
    );
    let effective_opts =
        state.threads.lock().await[&raw_tid]["desktop"]["configuration"]["options"].clone();
    assert_eq!(effective_opts["approvalTools"], json!(["*"]));
    let mode_val = resumed["result"]["configOptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|o| o["id"] == "mode")
        .unwrap()["currentValue"]
        .as_str()
        .unwrap();
    assert_eq!(mode_val, "ask");

    // Prompt triggers approval and completes cleanly
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: false,
    };
    client
        .send(json!({"jsonrpc": "2.0", "id": 3, "method": "session/prompt", "params": {"sessionId": raw_tid, "prompt": [{"type": "text", "text": "run"}]}}))
        .await;
    let perm = client.recv().await;
    assert_eq!(perm["method"], "session/request_permission");
    client
        .send(json!({"jsonrpc": "2.0", "id": perm["id"], "result": {"outcome": {"outcome": "selected", "optionId": "allow_once"}}}))
        .await;
    let done = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(3)) {
            break f;
        }
    };
    assert_eq!(done["result"]["stopReason"], "end_turn");
    client.close().await;
}

#[tokio::test]
async fn r3_finding4_empty_request_read_stays_unknown_and_uncertain_core_errors_not_rejected() {
    // 1. Unit assertions on is_explicit_core_rejection (matching RpcClient `Core: <json>` format):
    //    uncertain Core errors must NEVER be classified as explicit rejections!
    assert!(!super::server::is_explicit_core_rejection(
        r#"Core: {"code":-32011,"message":"operation outcome unknown","data":{"outcome":{"kind":"unknown"},"recovery":{"kind":"pollRequestRead"}}}"#
    ));
    assert!(!super::server::is_explicit_core_rejection(
        r#"Core: {"code":-32006,"message":"storage flush timed out","data":{"outcome":{"kind":"unknown"},"recovery":{"kind":"retrySameRequest"}}}"#
    ));
    assert!(!super::server::is_explicit_core_rejection(
        r#"Core: {"code":-32004,"message":"uncertain","data":{"outcome":{"kind":"unknown"},"recovery":{"kind":"none"}}}"#
    ));
    assert!(!super::server::is_explicit_core_rejection(
        r#"Core: {"code":-32009,"message":"retryable","data":{"recovery":{"kind":"pollRequestRead"}}}"#
    ));
    assert!(!super::server::is_explicit_core_rejection(
        "Core RPC transport error: acceptance is UNKNOWN"
    ));
    assert!(super::server::is_explicit_core_rejection(
        r#"Core: {"code":-32009,"message":"CONFLICT: another turn is active","data":{"outcome":{"kind":"rejected"},"recovery":{"kind":"none"}}}"#
    ));
    assert!(super::server::is_explicit_core_rejection(
        r#"Core: {"code":-32602,"message":"invalid params"}"#
    ));

    // 2. Empty areal/request/read stays UNKNOWN (never NotAdmitted) and surfaces unresolved admission on shutdown!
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
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    *state.next_behavior.lock().await = TurnBehavior::StallBeforeCommitForEmptyRead;
    let (prompt_err, _) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "stall before commit"}]}),
        )
        .await;
    assert_eq!(prompt_err["error"]["code"], protocol::ERR_INTERNAL);
    assert_eq!(prompt_err["error"]["data"]["code"], "admission_unknown");
    assert_eq!(prompt_err["error"]["data"]["sessionId"], sid);
    assert!(prompt_err["error"]["data"]["requestId"].is_string());
    assert!(
        state.recorded_request_reads.lock().await.len() >= 3,
        "must poll areal/request/read multiple times before declaring unknown"
    );
    let shutdown_err = client.close_expect_err().await;
    assert!(
        shutdown_err.to_string().contains("unresolved"),
        "shutdown must surface unresolved admission instead of clean exit 0: {shutdown_err}"
    );
}

#[tokio::test]
async fn r3_finding5_rejected_interrupt_on_eof_recovery_mid_turn_disconnect_and_standalone_cancel()
{
    let dir = tempfile::tempdir().unwrap();
    let workspace = dir.path().join("workspace");
    std::fs::create_dir_all(&workspace).unwrap();

    // Case A: EOF with admitted turn + rejected turn/interrupt -> shutdown MUST return Err (never clean exit 0)!
    {
        let state = FakeCoreState::new(FakeCoreState::default_catalog());
        state.reject_interrupt.store(true, Ordering::SeqCst);
        let mut client = AcpTestHarness::start(
            Options {
                data_dir: Some(dir.path().join("data-a")),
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
        *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
        client
            .send(json!({"jsonrpc": "2.0", "id": 3, "method": "session/prompt", "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "hold"}]}}))
            .await;
        let _ = client.recv().await; // Starting...
        let err = client.close_expect_err().await;
        assert!(
            err.to_string().contains("unresolved"),
            "EOF with rejected turn/interrupt must fail shutdown: {err}"
        );
    }

    // Case B: PersistThenDropSocketBeforeReply + rejected turn/interrupt -> returns interrupt_failed AND fails shutdown!
    {
        let state = FakeCoreState::new(FakeCoreState::default_catalog());
        state.reject_interrupt.store(true, Ordering::SeqCst);
        let mut client = AcpTestHarness::start(
            Options {
                data_dir: Some(dir.path().join("data-b")),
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
        *state.next_behavior.lock().await = TurnBehavior::PersistThenDropSocketBeforeReply;
        let (res, _) = client
            .call_collecting(
                3,
                "session/prompt",
                json!({"sessionId": sid, "prompt": [{"type": "text", "text": "drop"}]}),
            )
            .await;
        assert_eq!(res["error"]["data"]["code"], "interrupt_failed");
        assert!(res["error"]["data"]["turnId"].is_string());
        let err = client.close_expect_err().await;
        assert!(err.to_string().contains("unresolved"));
    }

    // Case C: DisconnectMidTurn + rejected turn/interrupt -> surfaces core_disconnected with turnId AND fails shutdown on EOF!
    {
        let state = FakeCoreState::new(FakeCoreState::default_catalog());
        state.reject_interrupt.store(true, Ordering::SeqCst);
        let mut client = AcpTestHarness::start(
            Options {
                data_dir: Some(dir.path().join("data-c")),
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
        *state.next_behavior.lock().await = TurnBehavior::DisconnectMidTurn;
        let (res, _) = client
            .call_collecting(
                3,
                "session/prompt",
                json!({"sessionId": sid, "prompt": [{"type": "text", "text": "mid-turn drop"}]}),
            )
            .await;
        assert_eq!(res["error"]["data"]["code"], "core_disconnected");
        assert!(res["error"]["data"]["turnId"].is_string());
        let err = client.close_expect_err().await;
        assert!(
            err.to_string().contains("unresolved"),
            "unresolved mid-turn disconnect must fail shutdown if interrupt still fails: {err}"
        );
    }

    // Case D: Standalone session/cancel refused -> subsequent genuine failed turn MUST NOT be mislabeled stopReason="cancelled"!
    {
        let state = FakeCoreState::new(FakeCoreState::default_catalog());
        state.reject_interrupt.store(true, Ordering::SeqCst);
        let mut client = AcpTestHarness::start(
            Options {
                data_dir: Some(dir.path().join("data-d")),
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
        *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
        client
            .send(json!({"jsonrpc": "2.0", "id": 3, "method": "session/prompt", "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "hold"}]}}))
            .await;
        let _ = client.recv().await; // Starting...
        let turn_id = state.last_admitted_turn_id.lock().await.clone().unwrap();
        // Send standalone session/cancel which Core rejects!
        let interrupt_done = state.interrupt_replied.notified();
        client
            .send(
                json!({"jsonrpc": "2.0", "method": "session/cancel", "params": {"sessionId": sid}}),
            )
            .await;
        tokio::time::timeout(Duration::from_secs(3), interrupt_done)
            .await
            .expect("Core must receive and reject turn/interrupt");
        // Flush the same WebSocket stream so ACP's RpcClient & dispatcher process the rejection before turn/completed arrives!
        let _ = client
            .flush_event_stream_barrier(&state, &sid, "barrier-after-cancel-refusal")
            .await;
        assert!(!state.recorded_interrupts.lock().await.is_empty());
        // Now Core broadcasts genuine failure (InsufficientQuota) for this turn
        let _ = state.broadcast_tx.send(json!({
            "method": "turn/completed",
            "params": {
                "threadId": sid,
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
        }));
        let err_res = loop {
            let f = client.recv().await;
            if f.get("id") == Some(&json!(3)) {
                break f;
            }
        };
        assert_eq!(
            err_res["error"]["data"]["code"], "insufficient_quota",
            "rejected standalone cancel must NOT relabel subsequent genuine failure as cancelled: {err_res}"
        );
        assert_eq!(err_res["error"]["data"]["permanent"], true);
        client.close().await;
    }
}

#[tokio::test]
async fn r3_finding7_compaction_rejection_adjacent_ops_and_stalled_close() {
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
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    let _ = client.recv().await;

    // 1. Rejected /compact must NEVER swallow the next legitimate automatic areal/context/compacted!
    state.reject_compact.store(true, Ordering::SeqCst);
    let (rej_res, _) = client
        .call_collecting(
            3,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "/compact"}]}),
        )
        .await;
    assert!(
        rej_res.get("error").is_some(),
        "rejected /compact must return error"
    );
    state.reject_compact.store(false, Ordering::SeqCst);

    let _ = state.broadcast_tx.send(json!({
        "method": "areal/context/compacted",
        "params": {"threadId": sid, "beforeBytes": 8192, "afterBytes": 2048, "durationMs": 9}
    }));
    let auto_frames = client
        .flush_event_stream_barrier(&state, &sid, "barrier-auto-compact")
        .await;
    assert!(
        auto_frames.iter().any(|f| {
            f["params"]["update"]["sessionUpdate"] == "compaction_update"
                && f["params"]["update"]["beforeBytes"] == 8192
        }),
        "automatic compaction after rejected /compact must NOT be swallowed: {auto_frames:?}"
    );

    // 2. Adjacent compaction ops: Op A completes reply-first (event delayed), Op B starts & waits on gate,
    //    delayed Op A event arrives DURING Op B -> must be absorbed (NOT attributed to Op B!), then Op B emits its own single update!
    state.compact_reply_first.store(true, Ordering::SeqCst);
    state.emit_compacted_event.store(false, Ordering::SeqCst); // hold Op A's event
    let (op_a_res, op_a_updates) = client
        .call_collecting(
            4,
            "session/prompt",
            json!({"sessionId": sid, "prompt": [{"type": "text", "text": "/compact"}]}),
        )
        .await;
    assert_eq!(op_a_res["result"]["stopReason"], "end_turn");
    let op_a_id = op_a_updates
        .iter()
        .find(|u| u["params"]["update"]["sessionUpdate"] == "compaction_update")
        .unwrap()["params"]["update"]["compactionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // Start Op B with a gate so it stays active while Op A's delayed event arrives!
    state.compact_reply_first.store(false, Ordering::SeqCst);
    state.emit_compacted_event.store(true, Ordering::SeqCst);
    let gate_b = Arc::new(tokio::sync::Notify::new());
    *state.compact_gate.lock().await = Some(gate_b.clone());
    client
        .send(json!({"jsonrpc": "2.0", "id": 5, "method": "session/prompt", "params": {"sessionId": sid, "prompt": [{"type": "text", "text": "/compact"}]}}))
        .await;
    tokio::time::timeout(Duration::from_secs(3), state.compact_entered.notified())
        .await
        .expect("Op B should enter compact gate");

    // Deliver Op A's delayed areal/context/compacted while Op B is in flight!
    let _ = state.broadcast_tx.send(json!({
        "method": "areal/context/compacted",
        "params": {"threadId": sid, "beforeBytes": 9999, "afterBytes": 1111, "durationMs": 5}
    }));
    let during_b = client
        .flush_event_stream_barrier(&state, &sid, "barrier-during-op-b")
        .await;
    assert!(
        !during_b
            .iter()
            .any(|f| f["params"]["update"]["sessionUpdate"] == "compaction_update"),
        "Op A's delayed event must be absorbed instead of misattributed to active Op B: {during_b:?}"
    );

    // 3. Stalled /compact + session/close must fail fast with compaction_in_progress (never stall 65s)!
    let (close_during_compact, _) = client
        .call_collecting(6, "session/close", json!({"sessionId": sid}))
        .await;
    assert_eq!(
        close_during_compact["error"]["code"],
        protocol::ERR_INTERNAL
    );
    assert_eq!(
        close_during_compact["error"]["data"]["code"],
        "compaction_in_progress"
    );

    // Release Op B gate -> Op B completes cleanly and emits its own single compaction_update with distinct ID!
    gate_b.notify_waiters();
    *state.compact_gate.lock().await = None;
    let mut op_b_updates = Vec::new();
    let op_b_res = loop {
        let f = client.recv().await;
        if f.get("id") == Some(&json!(5)) {
            break f;
        }
        op_b_updates.push(f);
    };
    assert_eq!(op_b_res["result"]["stopReason"], "end_turn");
    op_b_updates.extend(
        client
            .flush_event_stream_barrier(&state, &sid, "barrier-after-op-b")
            .await,
    );
    let b_compactions: Vec<&Value> = op_b_updates
        .iter()
        .filter(|u| u["params"]["update"]["sessionUpdate"] == "compaction_update")
        .collect();
    assert_eq!(
        b_compactions.len(),
        1,
        "Op B must emit exactly one compaction_update: {b_compactions:?}"
    );
    let op_b_id = b_compactions[0]["params"]["update"]["compactionId"]
        .as_str()
        .unwrap();
    assert_ne!(op_b_id, op_a_id, "Op B must have a distinct compactionId");
    assert_eq!(b_compactions[0]["params"]["update"]["beforeBytes"], 4096);

    client.close().await;
}

#[tokio::test]
async fn session_new_validates_environment_model_against_the_full_catalog() {
    // 在独立进程设置环境，避免并发测试共享模型覆盖。
    if std::env::var_os("AREAL_TEST_ACP_MODEL").is_none() {
        let executable = std::env::current_exe().unwrap();
        #[cfg(target_os = "macos")]
        let mut child = {
            let mut child = std::process::Command::new("/usr/bin/python3");
            child
                .args([
                    "-c",
                    "import subprocess, sys; sys.exit(subprocess.call(sys.argv[1:]))",
                ])
                .arg(executable);
            child
        };
        #[cfg(not(target_os = "macos"))]
        let mut child = std::process::Command::new(executable);
        let output = child
            .args([
                "--exact",
                "acp::tests::session_new_validates_environment_model_against_the_full_catalog",
            ])
            .env("AREAL_TEST_ACP_MODEL", "1")
            .env("AREAL_HARNESS_MODEL", "temporary")
            .env("AREAL_HARNESS_MODEL_ENDPOINT", "http://127.0.0.1:1")
            .env_remove("AREAL_HARNESS_MODEL_PROVIDER")
            .output()
            .unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "{output:?}"
        );
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data")),
            ..Options::default()
        },
        state.clone(),
    );
    let (invalid, _) = client
        .call_collecting(1, "session/new", json!({"cwd":dir.path()}))
        .await;
    assert_eq!(invalid["error"]["code"], protocol::ERR_INVALID_PARAMS);
    assert!(state.threads.lock().await.is_empty());

    state.catalog.lock().await["data"]
        .as_array_mut()
        .unwrap()
        .push(json!({"providerId": null, "modelId":"temporary", "available":true}));
    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd":dir.path()}))
        .await;
    assert_eq!(
        created["result"]["models"]["currentModelId"], "default:temporary",
        "{created}"
    );
    client.close().await;
}

#[tokio::test]
async fn empty_model_catalog_reports_terminal_setup_before_thread_creation() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(json!({"data":[]}));
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data")),
            ..Options::default()
        },
        state.clone(),
    );
    let (created, _) = client
        .call_collecting(1, "session/new", json!({"cwd": dir.path()}))
        .await;
    assert_eq!(created["error"]["code"], protocol::ERR_AUTH_REQUIRED);
    assert_eq!(created["error"]["data"]["methodId"], protocol::SETUP_METHOD);
    assert!(
        created["error"]["message"]
            .as_str()
            .unwrap()
            .contains("--setup")
    );
    assert!(state.recorded_configures.lock().await.is_empty());
    client.close().await;
}

// 手工构造的历史线程也必须有路由，不能凭外部传入的 ID 修改其他客户端的线程。
fn seed_old_route(data_dir: &Path, workspace: &Path, id: &str) {
    let index = data_dir.join("sessions");
    std::fs::create_dir_all(&index).unwrap();
    let cwd = workspace.canonicalize().unwrap();
    std::fs::write(
        index.join(format!("{id}.json")),
        json!({"version":1,"cwd":cwd,"dataDir":cwd.join(".state")}).to_string(),
    )
    .unwrap();
}

async fn start_test_session(
    options: Options,
    state: &FakeCoreState,
    cwd: &Path,
) -> (AcpTestHarness, String) {
    let mut client = AcpTestHarness::start(options, state.clone());
    client
        .call_collecting(1, "initialize", json!({"protocolVersion":1}))
        .await;
    let (created, _) = client
        .call_collecting(2, "session/new", json!({"cwd":cwd}))
        .await;
    let sid = created["result"]["sessionId"].as_str().unwrap().to_owned();
    client.recv().await;
    (client, sid)
}

#[tokio::test]
async fn acp_route_resumes_registered_store_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().canonicalize().unwrap();
    let candidate = cwd.join(".state");
    let registered = cwd.join("registered");
    for path in [&candidate, &registered] {
        std::fs::create_dir(path).unwrap();
    }
    let mut state = FakeCoreState::new(FakeCoreState::default_catalog());
    state.registered_store = Some(registered.clone());
    let options = Options {
        data_dir: Some(cwd.clone()),
        ..Default::default()
    };
    let (client, sid) = start_test_session(options.clone(), &state, &cwd).await;
    client.close().await;
    let path = cwd.join(format!("sessions/{sid}.json"));
    let saved = std::fs::read(&path).unwrap();
    let entry: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(entry["dataDir"], json!(registered));
    assert_eq!(entry["threadId"], sid);

    // 重启后不再替换候选目录，必须由磁盘索引传入原登记目录。
    state.registered_store = None;
    let mut client = AcpTestHarness::start(options, state.clone());
    client
        .call_collecting(1, "initialize", json!({"protocolVersion":1}))
        .await;
    let (wrong, _) = client
        .call_collecting(
            2,
            "session/resume",
            json!({"sessionId":sid,"cwd":candidate}),
        )
        .await;
    assert_eq!(wrong["error"]["data"]["code"], "session_in_other_folder");
    let params = json!({"sessionId":sid,"cwd":cwd});
    std::fs::write(&path, "{").unwrap();
    let (corrupt, _) = client
        .call_collecting(3, "session/resume", params.clone())
        .await;
    assert!(
        corrupt["error"]["message"]
            .as_str()
            .unwrap()
            .contains("corrupt ACP session index")
    );
    assert_eq!(*state.recorded_routes.lock().await, [None]);

    std::fs::write(&path, saved).unwrap();
    let (resumed, _) = client.call_collecting(4, "session/resume", params).await;
    assert_eq!(resumed["result"]["sessionId"], sid, "{resumed}");
    assert_eq!(
        *state.recorded_routes.lock().await,
        [None, Some(registered)]
    );
    assert_eq!(state.threads.lock().await.len(), 1);
    assert_eq!(state.recorded_configures.lock().await.len(), 1);
    client.close().await;
}

#[tokio::test]
async fn acp_route_rejects_missing_corrupt_and_foreign_indices_before_open() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let options = Options {
        data_dir: Some(dir.path().into()),
        ..Default::default()
    };
    let (client, sid) = start_test_session(options.clone(), &state, dir.path()).await;
    client.close().await;
    let path = dir.path().join(format!("sessions/{sid}.json"));
    let mut entry: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let mut client = AcpTestHarness::start(options, state.clone());
    client
        .call_collecting(1, "initialize", json!({"protocolVersion":1}))
        .await;
    entry["threadId"] = json!("another-thread");
    for invalid in [Some(entry.to_string()), Some("{".into()), None] {
        if let Some(data) = invalid {
            std::fs::write(&path, data).unwrap();
        } else {
            std::fs::remove_file(&path).unwrap();
        }
        for method in [
            "session/resume",
            "session/load",
            "session/fork",
            "session/delete",
        ] {
            let (result, _) = client
                .call_collecting(3, method, json!({"sessionId":sid,"cwd":dir.path()}))
                .await;
            assert!(result["error"].is_object(), "{method}: {result}");
        }
    }
    assert_eq!(state.recorded_reattaches.lock().await.len(), 1);
    assert_eq!(state.threads.lock().await.len(), 1);
    client.close().await;
}

#[tokio::test]
async fn acp_policy_refuses_broader_stored_modes_and_external_revisions() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let options = Options {
        data_dir: Some(dir.path().into()),
        ..Default::default()
    };
    let (mut client, sid) = start_test_session(options, &state, dir.path()).await;
    let params = json!({"sessionId":sid,"cwd":dir.path()});
    for mode in ["auto", "full-access"] {
        let (result, _) = client
            .call_collecting(
                3,
                "session/set_config_option",
                json!({"sessionId":sid,"configId":"mode","value":mode}),
            )
            .await;
        assert_eq!(result["error"]["code"], protocol::ERR_INVALID_PARAMS);
    }
    let cfg = json!({"revision":3,"options":{"permissionPreset":"fullAccess"}});
    state.threads.lock().await.get_mut(&sid).unwrap()["desktop"]["configuration"] = cfg.clone();
    state.broadcast_tx.send(json!({"method":"areal/thread/configured","params":{"threadId":sid,"configuration":cfg}})).unwrap();
    client
        .flush_event_stream_barrier(&state, &sid, "after-config")
        .await;
    let (result, _) = client
        .call_collecting(
            4,
            "session/prompt",
            json!({"sessionId":sid,"prompt":[{"type":"text","text":"run"}]}),
        )
        .await;
    assert!(result["error"].is_object());
    assert!(state.last_admitted_turn_id.lock().await.is_none());
    for method in ["session/fork", "session/resume", "session/load"] {
        let (result, _) = client.call_collecting(5, method, params.clone()).await;
        assert!(result["error"].is_object(), "{result}");
    }
    assert_eq!(state.threads.lock().await.len(), 1);
    assert_eq!(state.recorded_configures.lock().await.len(), 1);
    client.close().await;
}

#[tokio::test]
async fn acp_policy_matrix_preserves_ceiling_and_write_counts_across_cold_routes() {
    use super::ApprovalMode::{Allow, Ask};
    let defaults = serde_json::to_value(areal_protocol::desktop::ClientOptions::default()).unwrap();
    for (method, initial_options) in [
        ("session/new", None),
        ("session/resume", Some(json!({}))),
        ("session/resume", Some(defaults)),
        ("session/fork", None),
    ] {
        for mode in [Ask, Allow] {
            let dir = tempfile::tempdir().unwrap();
            let cwd = dir.path().canonicalize().unwrap();
            let mut state = FakeCoreState::new(FakeCoreState::default_catalog());
            state.approval_arguments =
                Some(json!({"command":"run","permissionRequest":{"network":true}}));
            *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
                tool: "run_command".into(),
                remember_allowed: false,
            };
            let options = Options {
                approval_mode: mode,
                data_dir: Some(cwd.clone()),
                ..Default::default()
            };
            let (mut client, mut sid) = start_test_session(options.clone(), &state, &cwd).await;
            let fork = method == "session/fork";
            if method != "session/new" {
                client.close().await;
                if let Some(raw) = &initial_options {
                    seed_old_route(&cwd, &cwd, &sid);
                    state.perm_caps = CorePermissionCapabilities {
                        permission_presets: false,
                        permission_full_access: false,
                    };
                    state.threads.lock().await.get_mut(&sid).unwrap()["desktop"]["configuration"]
                        ["options"] = raw.clone();
                } else {
                    // 提供真实分叉锚点，避免走空线程克隆路径。
                    state.threads.lock().await.get_mut(&sid).unwrap()["turns"] =
                        json!([{"id":"anchor","status":"completed","items":[]}]);
                }
                client = AcpTestHarness::start(options, state.clone());
                client
                    .call_collecting(1, "initialize", json!({"protocolVersion":1}))
                    .await;
                let foreign = tempfile::tempdir().unwrap();
                for (id, path, code) in [
                    (sid.as_str(), foreign.path(), "session_in_other_folder"),
                    ("unregistered", cwd.as_path(), "session_not_found"),
                ] {
                    let (reply, _) = client
                        .call_collecting(2, method, json!({"sessionId":id,"cwd":path}))
                        .await;
                    assert_eq!(
                        reply["error"]["data"]["code"], code,
                        "{method} {mode:?} {reply}"
                    );
                }
                assert_eq!(state.recorded_routes.lock().await.len(), 1);
                assert_eq!(state.recorded_configures.lock().await.len(), 1);
                assert!(state.recorded_forks.lock().await.is_empty());
                let (reply, _) = client
                    .call_collecting(3, method, json!({"sessionId":sid,"cwd":cwd}))
                    .await;
                assert!(reply["error"].is_null(), "{method} {reply}");
                let opened = reply["result"]["sessionId"].as_str().unwrap();
                assert_eq!(opened != sid, fork);
                sid = opened.to_owned();
                client.recv().await;
            }
            let prompt = json!({"sessionId":sid,"prompt":[{"type":"text","text":"run"}]});
            for (id, option) in [(4, "allow_once"), (5, "reject_once")] {
                client
                    .send(
                        json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":prompt}),
                    )
                    .await;
                if mode == Ask {
                    let req = client.recv().await;
                    assert_eq!(
                        req["method"], "session/request_permission",
                        "{method} {req}"
                    );
                    client.send(json!({"jsonrpc":"2.0","id":req["id"],"result":{"outcome":{"outcome":"selected","optionId":option}}})).await;
                }
                loop {
                    let frame = client.recv().await;
                    assert_ne!(frame["method"], "session/request_permission");
                    if frame["id"] == id {
                        assert_eq!(
                            frame["result"]["stopReason"], "end_turn",
                            "{method} {frame}"
                        );
                        break;
                    }
                }
            }
            let cfg = json!({"revision":99,"options":{"permissionPreset":"fullAccess"}});
            state.threads.lock().await.get_mut(&sid).unwrap()["desktop"]["configuration"] =
                cfg.clone();
            state.broadcast_tx.send(json!({"method":"areal/thread/configured","params":{"threadId":sid,"configuration":cfg}})).unwrap();
            client
                .flush_event_stream_barrier(&state, &sid, "policy")
                .await;
            let (blocked, _) = client.call_collecting(6, "session/prompt", prompt).await;
            assert_eq!(blocked["error"]["code"], protocol::ERR_SESSION_ERROR);
            assert_eq!(
                blocked["error"]["message"],
                "Thread permissions exceed ACP policy"
            );
            assert_eq!(state.threads.lock().await.len(), 1 + usize::from(fork));
            assert_eq!(state.recorded_forks.lock().await.len(), usize::from(fork));
            assert_eq!(
                state.recorded_configures.lock().await.len(),
                1 + usize::from(initial_options.is_some())
            );
            assert_eq!(state.turn_start_calls.load(Ordering::Relaxed), 2);
            assert_eq!(state.request_receipts.lock().await.len(), 2);
            let sent = state.recorded_interactions.lock().await.clone();
            assert_eq!(sent.len(), 2);
            assert_eq!(
                sent[0]["decision"],
                if mode == Ask { "allowOnce" } else { "deny" }
            );
            assert_eq!(sent[1]["decision"], "deny");
            assert_ne!(sent[0]["requestId"], sent[1]["requestId"]);
            client.close().await;
        }
    }
}

#[tokio::test]
async fn acp_approval_rejects_wrong_digest_and_malformed_grants_once() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let options = Options {
        data_dir: Some(dir.path().into()),
        ..Default::default()
    };
    let (mut client, sid) = start_test_session(options, &state, dir.path()).await;
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: false,
    };
    for (i, extra) in [
        json!({"argumentsDigest":"wrong"}),
        json!({"connectionGeneration":999}),
        json!({"turnId":"foreign"}),
        json!({"sessionId":"foreign"}),
        json!({"requestId":"foreign"}),
        json!({"error":{"code":-1,"message":"no"}}),
    ]
    .into_iter()
    .enumerate()
    {
        client.send(json!({"jsonrpc":"2.0","method":"session/prompt","id":3,"params":{"sessionId":sid,"prompt":[{"type":"text","text":"run"}]}})).await;
        let req = client.recv().await;
        assert_eq!(req["method"], "session/request_permission");
        let mut grant = json!({"jsonrpc":"2.0","id":req["id"],"result":{"outcome":{"outcome":"selected","optionId":"allow_once"}}});
        let valid = grant.clone();
        if extra.get("error").is_some() {
            grant["error"] = extra["error"].clone();
        } else {
            grant["result"]["outcome"]
                .as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
        }
        client.send(grant).await;
        client.send(valid).await;
        while client.recv().await["id"] != 3 {}
        let sent = state.recorded_interactions.lock().await;
        assert_eq!(sent.len(), i + 1);
        assert_eq!(sent[i]["decision"], "deny");
    }
    client.close().await;
}

#[tokio::test]
async fn acp_approval_allow_once_prompts_again_for_identical_call_in_same_session() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = FakeCoreState::new(FakeCoreState::default_catalog());
    let args = json!({"command":"echo identical"});
    state.approval_arguments = Some(args.clone());
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: true,
    };
    let options = Options {
        data_dir: Some(dir.path().into()),
        ..Default::default()
    };
    let (mut client, sid) = start_test_session(options, &state, dir.path()).await;
    let mut first_grant: Option<Value> = None;
    for (id, option) in [(3, "allow_once"), (4, "reject_once")] {
        client
            .send(json!({"jsonrpc":"2.0","method":"session/prompt","id":id,
            "params":{"sessionId":sid,"prompt":[{"type":"text","text":"run"}]}}))
            .await;
        let req = client.recv().await;
        assert_eq!(req["method"], "session/request_permission", "{req}");
        assert_eq!(req["params"]["sessionId"], sid);
        assert_eq!(req["params"]["toolCall"]["rawInput"], args);
        assert!(
            req["params"]["options"]
                .as_array()
                .unwrap()
                .iter()
                .any(|o| o["optionId"] == "allow_always")
        );
        let response = json!({"jsonrpc":"2.0","id":req["id"],"result":{
            "outcome":{"outcome":"selected","optionId":option}}});
        if let Some(grant) = first_grant.take() {
            assert_ne!(req["id"], grant["id"]);
            client.send(grant).await;
        } else {
            first_grant = Some(response.clone());
        }
        client.send(response).await;
        loop {
            let frame = client.recv().await;
            assert_ne!(frame["method"], "session/request_permission");
            if frame["id"] == id {
                assert_eq!(frame["result"]["stopReason"], "end_turn");
                break;
            }
        }
    }
    let sent = state.recorded_interactions.lock().await.clone();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0]["decision"], "allowOnce");
    assert_eq!(sent[1]["decision"], "deny");
    assert_ne!(sent[0]["requestId"], sent[1]["requestId"]);
    assert!(sent[0]["argumentsDigest"].is_string());
    assert_eq!(sent[0]["argumentsDigest"], sent[1]["argumentsDigest"]);
    assert_eq!(state.recorded_reattaches.lock().await.len(), 1);
    client.close().await;
}

#[tokio::test]
async fn acp_approval_static_modes_answer_once_without_client() {
    use super::ApprovalMode::{Allow, Reject};
    for (approval_mode, scope, yolo, decision) in [
        (Allow, None, false, "allowOnce"),
        (Reject, None, false, "deny"),
        (
            Allow,
            Some(json!({"readRoots":["/outside"],"writeRoots":["/outside"]})),
            false,
            "deny",
        ),
        (Allow, Some(json!({"network":true})), false, "deny"),
        (Allow, Some(json!({"network":true})), true, "allowOnce"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let mut state = FakeCoreState::new(FakeCoreState::default_catalog());
        state.approval_arguments = scope
            .as_ref()
            .map(|request| json!({"command":"run","permissionRequest":request}));
        let options = Options {
            approval_mode,
            permissions: yolo.then(|| "YOLO".into()),
            data_dir: Some(dir.path().into()),
            ..Default::default()
        };
        let (mut client, sid) = start_test_session(options, &state, dir.path()).await;
        let config = state.recorded_configures.lock().await[0].clone();
        if yolo {
            assert_eq!(config["options"]["permissionPreset"], "fullAccess");
        } else {
            assert_eq!(config["options"]["permissionPreset"], "ask");
            assert_eq!(config["options"]["approvalTools"], json!(["*"]));
        }
        *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
            tool: "run_command".into(),
            remember_allowed: scope.is_none(),
        };
        let (done, events) = client
            .call_collecting(
                3,
                "session/prompt",
                json!({"sessionId":sid,"prompt":[{"type":"text","text":"run"}]}),
            )
            .await;
        assert_eq!(done["result"]["stopReason"], "end_turn");
        assert!(
            !events
                .iter()
                .any(|frame| frame["method"] == "session/request_permission")
        );
        let sent = state.recorded_interactions.lock().await.clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(
            sent[0]["decision"], decision,
            "scope={scope:?}, yolo={yolo}"
        );
        client.close().await;
    }
}

#[tokio::test]
async fn acp_approval_timeout_cancel_and_stale_grants_after_resume() {
    let dir = tempfile::tempdir().unwrap();
    let mut state = FakeCoreState::new(FakeCoreState::default_catalog());
    state.approval_ttl = 3;
    let options = Options {
        data_dir: Some(dir.path().into()),
        ..Default::default()
    };
    let (mut client, sid) = start_test_session(options, &state, dir.path()).await;
    *state.next_behavior.lock().await = TurnBehavior::ApprovalThenComplete {
        tool: "run_command".into(),
        remember_allowed: false,
    };
    let mut previous = Value::Null;
    for action in ["silent", "cancel", "grant", "reject"] {
        client.send(json!({"jsonrpc":"2.0","method":"session/prompt","id":3,"params":{"sessionId":sid,"prompt":[{"type":"text","text":"run"}]}})).await;
        let request = client.recv().await;
        assert_eq!(request["method"], "session/request_permission");
        let grant = json!({"jsonrpc":"2.0","id":request["id"],"result":{"outcome":{"outcome":"selected","optionId":"allow_once"}}});
        if !previous.is_null() {
            client.send(previous).await;
        }
        match action {
            "cancel" => {
                client.send(json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":sid}})).await;
                client.send(grant.clone()).await;
            }
            "grant" => client.send(grant.clone()).await,
            "reject" => client.send(json!({"jsonrpc":"2.0","id":request["id"],"result":{"outcome":{"outcome":"cancelled"}}})).await,
            _ => (),
        }
        while client.recv().await["id"] != 3 {}
        previous = grant;
        let (result, _) = client
            .call_collecting(
                4,
                "session/resume",
                json!({"sessionId":sid,"cwd":dir.path()}),
            )
            .await;
        assert_eq!(result["result"]["sessionId"], sid);
        client.recv().await;
    }
    let sent = state.recorded_interactions.lock().await.clone();
    assert_eq!(
        sent.iter()
            .map(|v| v["decision"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["deny", "deny", "allowOnce", "deny"]
    );
    assert_eq!(state.recorded_interrupts.lock().await.len(), 1);
    client.close().await;
}

#[tokio::test]
async fn acp_index_write_error_reports_created_thread() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("sessions"), "blocked").unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        state.clone(),
    );
    client
        .call_collecting(1, "initialize", json!({"protocolVersion":1}))
        .await;
    let (result, _) = client
        .call_collecting(2, "session/new", json!({"cwd":dir.path()}))
        .await;
    let sid = result["error"]["data"]["sessionId"].as_str().unwrap();
    assert!(state.threads.lock().await.contains_key(sid));
    client.close().await;
}

#[tokio::test]
async fn load_preserves_order_within_and_across_own_history_pages() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let (mut client, sid) = start_test_session(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        &state,
        dir.path(),
    )
    .await;
    let expected = ["A", "中", "🦀Z"];
    let rows: Vec<_> = expected.iter().enumerate().map(|(i, text)| {
        let id = format!("msg-{i}");
        json!({"sourceThreadId":sid,"sourceTurnId":"t","sourceTurnStatus":"completed","sourceItemId":id,
               "turn":{"id":"t","status":"completed"},"item":{"id":id,"type":"agentMessage","text":text}})
    }).collect();
    for cuts in [&[][..], &[1], &[2], &[1, 2]] {
        let mut pages = HashMap::new();
        let mut end = rows.len();
        let mut key = "own:".to_owned();
        for &start in cuts.iter().rev().chain([0].iter()) {
            let next = (start != 0).then(|| format!("before-{start}"));
            pages.insert(key, json!({"snapshotId":"stable","complete":next.is_none(),"nextCursor":next,"data":&rows[start..end]}));
            key = format!("own:before-{start}");
            end = start;
        }
        *state.history_pages.lock().await = pages;
        let (reply, updates) = client
            .call_collecting(3, "session/load", json!({"sessionId":sid,"cwd":dir.path()}))
            .await;
        assert_eq!(reply["result"]["sessionId"], sid, "{reply}");
        let texts: Vec<_> = updates
            .iter()
            .filter_map(|frame| frame["params"]["update"]["content"]["text"].as_str())
            .collect();
        assert_eq!(texts, expected, "{cuts:?}");
        client.recv().await;
    }
    assert_eq!(state.turn_start_calls.load(Ordering::Relaxed), 0);
    client.close().await;
}

#[tokio::test]
async fn load_orders_fork_and_own_pages_before_reply_and_rejects_snapshot_drift() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().join("data")),
            ..Default::default()
        },
        state.clone(),
    );
    let (created, _) = client
        .call_collecting(1, "session/new", json!({"cwd":dir.path()}))
        .await;
    let sid = created["result"]["sessionId"].as_str().unwrap();
    client.recv().await;
    state.threads.lock().await.get_mut(sid).unwrap()["conversation"] =
        json!({"historySeed":{"snapshotId":"base","itemCount":1,"turnCount":1}});
    let row = |source: &str, item: Value| json!({"sourceThreadId":source,"sourceTurnId":"t","sourceTurnStatus":"completed","sourceItemId":item["id"],"turn":{"id":"t","status":"completed"},"item":item});
    let page = |snap: &str, entry: Value, next: Option<&str>| json!({"snapshotId":snap,"data":[entry],"complete":next.is_none(),"nextCursor":next});
    let tool = row(
        sid,
        json!({"id":"tool","type":"dynamicToolCall","callId":"c","tool":"read","arguments":{},"status":"completed","success":true,"contentItems":[{"type":"inputText","text":"回执"}]}),
    );
    let encoded = tool.to_string();
    use sha2::{Digest, Sha256};
    let version = format!("{:x}", Sha256::digest(encoded.as_bytes()));
    let mut fragment = tool.clone();
    fragment.as_object_mut().unwrap().remove("item");
    fragment["fragment"] = json!({"text":encoded,"offsetUtf8":0,"nextOffsetUtf8":encoded.len(),"totalBytes":encoded.len(),"version":version});
    let mut pages = state.history_pages.lock().await;
    let mut parent = row(
        "parent",
        json!({"id":"u","type":"userMessage","content":[{"type":"text","text":"first"}]}),
    );
    let text = parent.to_string();
    parent.as_object_mut().unwrap().remove("item");
    let split = text.len() / 2;
    for (key, offset, end, next) in [
        ("inherited:", 0, split, Some("tail")),
        ("inherited:tail", split, text.len(), None),
    ] {
        parent["fragment"] = json!({"text":&text[offset..end],"offsetUtf8":offset,"nextOffsetUtf8":end,"totalBytes":text.len()});
        pages.insert(key.into(), page("base", parent.clone(), next));
    }
    pages.insert(
        "own:".into(),
        page(
            "own",
            row(sid, json!({"id":"a","type":"agentMessage","text":"last"})),
            Some("older"),
        ),
    );
    pages.insert("own:older".into(),page("own",row(sid,json!({"id":"tool","type":"historyDeferred","originalType":"dynamicToolCall","cursor":"detail","totalBytes":encoded.len(),"version":version})),Some("first")));
    pages.insert(
        "own:first".into(),
        page(
            "own",
            row(
                sid,
                json!({"id":"early","type":"agentMessage","text":"before tool"}),
            ),
            None,
        ),
    );
    pages.insert("own:detail".into(), page("own", fragment, None));
    drop(pages);
    let params = json!({"cwd":dir.path(),"sessionId":sid});
    let (reply, frames) = client
        .call_collecting(2, "session/load", params.clone())
        .await;
    assert!(reply["result"].is_object(), "{reply}");
    assert_eq!(
        frames
            .iter()
            .map(|f| f["params"]["update"]["sessionUpdate"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "user_message_chunk",
            "agent_message_chunk",
            "tool_call",
            "tool_call_update",
            "agent_message_chunk"
        ]
    );
    let updates: Vec<_> = frames
        .iter()
        .map(|frame| &frame["params"]["update"])
        .collect();
    assert_eq!(updates[0]["content"]["text"], "first");
    assert_eq!(updates[1]["content"]["text"], "before tool");
    assert_eq!(updates[2]["toolCallId"], "c");
    assert_eq!(updates[3]["toolCallId"], "c");
    assert_eq!(updates[3]["rawOutput"], "回执");
    assert_eq!(updates[4]["content"]["text"], "last");
    client.recv().await;
    let original = state.history_pages.lock().await.clone();
    let mut bad_digest = original.clone();
    for (key, path) in [("own:older", "item"), ("own:detail", "fragment")] {
        bad_digest.get_mut(key).unwrap()["data"][0][path]["version"] = json!("0".repeat(64));
    }
    let mut cases = vec![(bad_digest, "invalid deferred item digest or type")];
    for (key, path, value, reason) in [
        (
            "own:older",
            "/snapshotId",
            json!("rotated"),
            "history snapshot changed",
        ),
        (
            "own:older",
            "/nextCursor",
            json!("older"),
            "history cursor cycle",
        ),
        ("own:detail", "/data", json!([]), "empty history page"),
        (
            "inherited:tail",
            "/snapshotId",
            json!("another"),
            "history snapshot changed",
        ),
        (
            "own:older",
            "/data/0/item/originalType",
            json!("agentMessage"),
            "invalid deferred item digest or type",
        ),
        (
            "own:detail",
            "/data/0/fragment/version",
            json!("changed"),
            "history version changed",
        ),
        (
            "own:detail",
            "/data/0/fragment/nextOffsetUtf8",
            json!(encoded.len() + 1),
            "invalid history fragment bounds",
        ),
        (
            "inherited:tail",
            "/data/0/fragment/offsetUtf8",
            json!(split - 1),
            "invalid history fragment bounds",
        ),
        (
            "own:first",
            "/data/0",
            original["own:"]["data"][0].clone(),
            "duplicate history item",
        ),
        (
            "own:first",
            "/data/0/item",
            json!({"type":"userMessage","id":"early","content":[{"type":"image","url":"data:;base64,AA=="}]}),
            "invalid image MIME type",
        ),
    ] {
        let mut pages = original.clone();
        *pages.get_mut(key).unwrap().pointer_mut(path).unwrap() = value;
        cases.push((pages, reason));
    }
    for (i, (pages, reason)) in cases.into_iter().enumerate() {
        *state.history_pages.lock().await = pages;
        let (reply, frames) = client
            .call_collecting(i as i64 + 3, "session/load", params.clone())
            .await;
        assert_eq!(reply["error"]["message"], reason, "{reply}");
        assert!(frames.is_empty(), "{frames:?}");
    }
    client.close().await;
}

#[test]
fn acp_unknown_reasoning_metadata_does_not_grant_efforts() {
    let catalog = super::protocol::parse_model_catalog(
        &json!({"data":[{"modelId":"unknown","available":true}]}),
    );
    assert!(!catalog[0].supports_effort("high"));
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let known = protocol::parse_model_catalog(&FakeCoreState::default_catalog());
    for (models, id) in [
        (&catalog, catalog[0].id.as_str()),
        (&known, "local:unlisted"),
    ] {
        let options =
            protocol::build_config_options(models, Some(id), "high", "ask", state.perm_caps);
        assert!(
            !options
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["id"] == "reasoning_effort")
        );
    }
}

#[tokio::test]
async fn acp_eof_after_completion_must_leave_a_peers_pending_queue_untouched() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let (mut client, sid) = start_test_session(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        &state,
        dir.path(),
    )
    .await;
    *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
    client.send(json!({"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":sid,"prompt":[{"type":"text","text":"owned"}]}})).await;
    client.recv().await;
    // 终态广播尚未送达客户端，持久层已完成，而且另一个客户端已入队。
    {
        let mut threads = state.threads.lock().await;
        let thread = threads.get_mut(&sid).unwrap();
        thread["turns"][0]["status"] = json!("completed");
        thread["desktop"]["queue"] =
            json!({"paused":false,"items":[{"status":"pending","id":"peer"}]});
    }
    client.close().await;
    assert_eq!(state.recorded_request_reads.lock().await.len(), 1);
    assert!(state.recorded_interrupts.lock().await.is_empty());
    assert!(state.recorded_closes.lock().await.is_empty());
}

#[tokio::test]
async fn acp_many_unconfirmed_starts_share_one_deadline_and_keep_request_ids() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        state.clone(),
    );
    let mut sessions = Vec::new();
    for n in 1..=10 {
        let (created, _) = client
            .call_collecting(n, "session/new", json!({"cwd":dir.path()}))
            .await;
        sessions.push(created["result"]["sessionId"].clone());
        client.recv().await;
    }
    state.delay_start_ms.store(10000, Ordering::SeqCst);
    for (n, sid) in sessions.iter().enumerate() {
        client.send(json!({"jsonrpc":"2.0","id":30+n,"method":"session/prompt","params":{"sessionId":sid,"prompt":[{"type":"text","text":"wait"}]}})).await;
    }
    client
        .send(json!({"jsonrpc":"2.0","id":41,"method":"authenticate","params":{}}))
        .await;
    let start = std::time::Instant::now();
    assert!(
        client
            .close_expect_err()
            .await
            .to_string()
            .contains("unresolved")
    );
    assert!(start.elapsed() < Duration::from_secs(5));
    let path = std::fs::read_dir(dir.path().join("unresolved"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let records: Vec<Value> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(records.len(), sessions.len());
    for sid in sessions {
        assert!(
            records
                .iter()
                .any(|r| r["sessionId"] == sid && r["requestId"].is_string())
        );
    }
    assert!(state.recorded_interrupts.lock().await.is_empty());
}

#[tokio::test]
async fn acp_provider_reset_clears_model_and_ignores_stale_revision() {
    let dir = tempfile::tempdir().unwrap();
    let mut catalog = FakeCoreState::default_catalog();
    catalog["data"][2]["providerId"] = Value::Null;
    let state = FakeCoreState::new(catalog);
    let (mut client, sid) = start_test_session(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        &state,
        dir.path(),
    )
    .await;
    let stale = state.threads.lock().await[&sid]["desktop"]["configuration"].clone();
    for (id, key, value) in [
        (3, "reasoning_effort", "high"),
        (4, "model", "default:plain-c"),
    ] {
        let (result, _) = client
            .call_collecting(
                id,
                "session/set_config_option",
                json!({"sessionId":sid,"configId":key,"value":value}),
            )
            .await;
        assert!(result["result"]["configOptions"].is_array(), "{result}");
        client.recv().await;
    }
    let cfg = state.threads.lock().await[&sid]["desktop"]["configuration"].clone();
    assert!(
        cfg["model"].is_null() && cfg["parameters"]["reasoningEffort"].is_null(),
        "{cfg}"
    );
    state.broadcast_tx.send(json!({"method":"areal/thread/configured","params":{"threadId":sid,"configuration":stale}})).unwrap();
    assert!(
        client
            .flush_event_stream_barrier(&state, &sid, "after-stale")
            .await
            .is_empty()
    );
    let (error, _) = client
        .call_collecting(
            5,
            "session/set_config_option",
            json!({"sessionId":sid,"configId":"reasoning_effort","value":"high"}),
        )
        .await;
    assert_eq!(error["error"]["code"], protocol::ERR_INVALID_PARAMS);
    client.close().await;
}

#[tokio::test]
async fn warm_load_fences_old_events_and_auth_until_replay() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let (mut client, sid) = start_test_session(
        Options {
            no_session_name: true,
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        &state,
        dir.path(),
    )
    .await;
    let mut pages = state.history_pages.lock().await;
    pages.insert("own:".into(),json!({"snapshotId":"snap","complete":true,"nextCursor":null,"data":[{
        "sourceThreadId":sid,"sourceTurnId":"t","sourceTurnStatus":"completed","sourceItemId":"i",
        "turn":{"id":"t","status":"completed"},"item":{"id":"i","type":"agentMessage","text":"history"}
    }]}));
    let count = state.recorded_configures.lock().await.len();
    client
        .send(json!({"id":3,"method":"session/load","params":{"cwd":dir.path(),"sessionId":sid}}))
        .await;
    tokio::time::timeout(Duration::from_secs(3), state.history_entered.notified())
        .await
        .unwrap();
    // 分页连接仍阻塞，旧连接先接收计划，再回应同一连接上的模型刷新。
    state
        .broadcast_tx
        .send(json!({"method":"areal/plan/updated","params":{"threadId":sid,"plan":{"steps":[]}}}))
        .unwrap();
    let (auth, before) = client.call_collecting(4, "authenticate", json!({})).await;
    assert!(auth["result"].is_object(), "{auth}");
    assert!(before.is_empty(), "{before:?}");
    drop(pages);
    assert_eq!(
        client.recv().await["params"]["update"]["content"]["text"],
        "history"
    );
    assert_eq!(client.recv().await["result"]["sessionId"], sid);
    assert_eq!(state.recorded_configures.lock().await.len(), count);
    client.close().await;
}

#[tokio::test]
async fn warm_load_invalid_history_never_configures_core() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let (mut client, sid) = start_test_session(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        &state,
        dir.path(),
    )
    .await;
    let cfg = state.threads.lock().await[&sid]["desktop"]["configuration"].clone();
    state.history_pages.lock().await.insert(
        "own:".into(),
        json!({"snapshotId":"bad","complete":false,"nextCursor":null,"data":[]}),
    );
    let (result, frames) = client.call_collecting(3,"session/load",json!({"sessionId":sid,"cwd":dir.path(),"_meta":{"areal":{"systemPrompt":{"append":"must not persist"}}}})).await;
    assert_eq!(result["error"]["message"], "invalid history continuation");
    assert!(frames.is_empty());
    assert_eq!(
        state.threads.lock().await[&sid]["desktop"]["configuration"],
        cfg
    );
    assert!(
        client
            .flush_event_stream_barrier(&state, &sid, "old-connection-restored")
            .await
            .is_empty()
    );
    client.close().await;
}

#[tokio::test]
async fn acp_broken_stdout_terminates_with_stdin_open() {
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let mut client = AcpTestHarness::start(Options::default(), state.clone());
    drop(client.reader);
    client
        .writer
        .write_all(b"{\"id\":1,\"method\":\"unknown\"}\n")
        .await
        .unwrap();
    let err = tokio::time::timeout(Duration::from_secs(3), client.server)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(
        err.downcast_ref::<std::io::Error>().unwrap().kind(),
        std::io::ErrorKind::BrokenPipe
    );
    assert!(state.shutdown_called.load(Ordering::SeqCst));
    drop(client.writer);
}

#[tokio::test]
async fn acp_stale_config_reply_cannot_replace_newer_broadcast_or_its_default_model() {
    let dir = tempfile::tempdir().unwrap();
    let mut catalog = FakeCoreState::default_catalog();
    catalog["data"][0]["isDefault"] = json!(false);
    let state = FakeCoreState::new(catalog);
    let (mut client, sid) = start_test_session(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        &state,
        dir.path(),
    )
    .await;
    let mut cfg = state.threads.lock().await[&sid]["desktop"]["configuration"].clone();
    let gate = Arc::new(tokio::sync::Notify::new());
    *state.config_gate.lock().await = Some(gate.clone());
    client.send(json!({"id":3,"method":"session/set_config_option","params":{"sessionId":sid,"configId":"model","value":"local:model-b"}})).await;
    tokio::time::timeout(Duration::from_secs(3), state.config_entered.notified())
        .await
        .unwrap();
    let broadcast = |cfg: &Value| {
        state.broadcast_tx.send(json!({"method":"areal/thread/configured","params":{"threadId":sid,"configuration":cfg}})).unwrap()
    };
    cfg["revision"] = json!(8);
    cfg["model"] = Value::Null;
    broadcast(&cfg);
    let update = client.recv().await;
    assert_eq!(
        update["params"]["update"]["configOptions"][0]["currentValue"],
        "local:model-a"
    );
    gate.notify_one();
    let rejected = client.recv().await;
    assert_eq!(rejected["id"], 3);
    assert_eq!(rejected["error"]["message"], "Configuration superseded");
    let prompt = json!({"sessionId":sid,"prompt":[{"type":"text","text":"go"}]});
    let (ok, _) = client
        .call_collecting(4, "session/prompt", prompt.clone())
        .await;
    assert_eq!(ok["result"]["stopReason"], "end_turn", "{ok}");
    cfg["revision"] = json!(9);
    cfg["model"] = json!({"providerId":"local","modelId":"unlisted"});
    broadcast(&cfg);
    assert_eq!(
        client.recv().await["params"]["update"]["sessionUpdate"],
        "config_option_update"
    );
    let (error, _) = client.call_collecting(5, "session/prompt", prompt).await;
    assert_eq!(error["error"]["code"], protocol::ERR_AUTH_REQUIRED);
    client.close().await;
}

#[tokio::test]
async fn acp_eof_waits_for_in_progress_turn_without_interrupting_pending_peer() {
    let dir = tempfile::tempdir().unwrap();
    let state = FakeCoreState::new(FakeCoreState::default_catalog());
    let (mut client, sid) = start_test_session(
        Options {
            data_dir: Some(dir.path().into()),
            ..Default::default()
        },
        &state,
        dir.path(),
    )
    .await;
    *state.next_behavior.lock().await = TurnBehavior::SlowStreamForCancel;
    client.send(json!({"id":3,"method":"session/prompt","params":{"sessionId":sid,"prompt":[{"type":"text","text":"owned"}]}})).await;
    client.recv().await;
    state.threads.lock().await.get_mut(&sid).unwrap()["desktop"]["queue"] =
        json!({"paused":false,"items":[{"status":"pending","id":"peer"}]});
    let close = tokio::spawn(client.close());
    // 等待第一次观察捕获进行中状态，第二次观察才能看到自然完成。
    tokio::time::timeout(Duration::from_secs(2), state.observed.notified())
        .await
        .unwrap();
    state.threads.lock().await.get_mut(&sid).unwrap()["turns"][0]["status"] = json!("completed");
    close.await.unwrap();
    assert!(state.recorded_interrupts.lock().await.is_empty());
    assert!(state.recorded_closes.lock().await.is_empty());
}

#[tokio::test]
async fn acp_disconnected_turn_is_retired_only_after_settlement_or_delete() {
    for delete in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let state = FakeCoreState::new(FakeCoreState::default_catalog());
        let (mut client, sid) = start_test_session(
            Options {
                data_dir: Some(dir.path().into()),
                ..Default::default()
            },
            &state,
            dir.path(),
        )
        .await;
        *state.next_behavior.lock().await = TurnBehavior::DisconnectMidTurn;
        let (reply, _) = client
            .call_collecting(
                3,
                "session/prompt",
                json!({"sessionId":sid,"prompt":[{"type":"text","text":"drop"}]}),
            )
            .await;
        assert_eq!(reply["error"]["data"]["code"], "core_disconnected");
        if delete {
            state.threads.lock().await.get_mut(&sid).unwrap()["turns"][0]["status"] =
                json!("completed");
            let (resumed, _) = client
                .call_collecting(
                    4,
                    "session/resume",
                    json!({"sessionId":sid,"cwd":dir.path()}),
                )
                .await;
            assert!(resumed["result"].is_object(), "{resumed}");
            let (deleted, _) = client
                .call_collecting(5, "session/delete", json!({"sessionId":sid}))
                .await;
            assert!(deleted["result"].is_object(), "{deleted}");
            assert_eq!(state.recorded_archives.lock().await.len(), 1);
        } else {
            client
                .send(json!({"method":"session/cancel","params":{"sessionId":sid}}))
                .await;
            tokio::time::timeout(Duration::from_secs(3), state.released.notified())
                .await
                .unwrap();
            let mut threads = state.threads.lock().await;
            let thread = threads.get_mut(&sid).unwrap();
            assert_eq!(thread["turns"][0]["status"], "interrupted");
            thread["turns"] = json!([]);
        }
        client.close().await;
        assert!(!dir.path().join("unresolved").exists());
    }
}
