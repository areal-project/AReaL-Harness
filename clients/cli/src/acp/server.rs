//! 双向异步 JSON-RPC 2.0 泵：在 Turn 执行期间并行读取 stdin，无死锁处理取消与反向交互请求。
use crate::{
    acp::{
        Options,
        backend::{Backend, ThreadConfigPatch, configure_thread},
        protocol::{self, ModelChoice, TurnResolution},
    },
    rpc::{EventReceiver, RpcClient},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::mpsc,
    task::JoinHandle,
};

struct ActivePrompt {
    rpc_id: Value,
    turn_id: Option<String>,
    cancel_requested: bool,
    settled: bool,
}

struct SessionState {
    cwd: PathBuf,
    rpc: RpcClient,
    event_pump: JoinHandle<()>,
    models: Vec<ModelChoice>,
    current_model: Option<String>,
    current_effort: String,
    current_mode: String,
    config_revision: u64,
    config_options: Value,
    append_instructions: String,
    preapproved_tools: Vec<String>,
    auth_missing: bool,
    last_completed_turn_id: Option<String>,
    active_prompt: Option<ActivePrompt>,
    seen_interactions: BTreeSet<String>,
}

impl SessionState {
    fn config_options_json(&self) -> Value {
        protocol::build_config_options(
            &self.models,
            self.current_model.as_deref(),
            &self.current_effort,
            &self.current_mode,
        )
    }

    fn models_state_json(&self) -> Value {
        protocol::build_models_state(&self.models, self.current_model.as_deref())
    }

    fn current_model_choice(&self) -> Option<&ModelChoice> {
        self.current_model
            .as_deref()
            .and_then(|id| self.models.iter().find(|m| m.id == id))
    }
}

struct PendingReverseRequest {
    session_id: String,
    turn_id: String,
    interaction: Value,
}

enum InternalEvent {
    CoreEvent {
        session_id: String,
        event: Value,
    },
    CoreDisconnected {
        session_id: String,
        reason: String,
    },
    SessionCreated {
        rpc_id: Value,
        result: Result<Box<SessionCreatedPayload>, RpcFailure>,
    },
    TurnStarted {
        session_id: String,
        rpc_id: Value,
        result: Result<String, RpcFailure>,
    },
    ConfigUpdated {
        session_id: String,
        rpc_id: Value,
        result: Result<ConfigUpdatePayload, RpcFailure>,
    },
    PromptSettled {
        session_id: String,
        rpc_id: Value,
        turn_id: Option<String>,
        usage: Option<(u64, u64)>,
        resolution: TurnResolution,
    },
    CompactFinished {
        session_id: String,
        rpc_id: Value,
        result: Result<Value, RpcFailure>,
    },
    SessionClosed {
        rpc_id: Value,
        result: Result<(), RpcFailure>,
    },
    ReverseActionDone {
        session_id: String,
        remember_tool: Option<String>,
    },
}

struct SessionCreatedPayload {
    session_id: String,
    cwd: PathBuf,
    rpc: RpcClient,
    events: EventReceiver,
    models: Vec<ModelChoice>,
    current_model: Option<String>,
    current_effort: String,
    current_mode: String,
    config_revision: u64,
    config_options: Value,
    append_instructions: String,
    auth_missing: bool,
    last_completed_turn_id: Option<String>,
    emit_commands: bool,
}

struct ConfigUpdatePayload {
    current_model: Option<String>,
    current_effort: String,
    current_mode: String,
    config_revision: u64,
    config_options: Value,
    auth_missing: bool,
}

struct RpcFailure {
    code: i64,
    message: String,
    data: Option<Value>,
}

impl RpcFailure {
    fn internal(message: impl Into<String>) -> Self {
        Self {
            code: protocol::ERR_INTERNAL,
            message: message.into(),
            data: None,
        }
    }

    fn from_core(error: anyhow::Error) -> Self {
        let text = format!("{error:#}");
        let (code, message, data) = protocol::classify_core_error(&text);
        Self {
            code,
            message,
            data,
        }
    }
}

pub async fn serve_io<R, W>(reader: R, writer: W, options: Options) -> Result<()>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    serve_io_with_backend(reader, writer, Backend::new(options)).await
}

pub async fn serve_io_with_backend<R, W>(
    reader: R,
    mut writer: W,
    backend: Arc<Backend>,
) -> Result<()>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            let Ok(mut line) = serde_json::to_string(&frame) else {
                continue;
            };
            line.push('\n');
            if writer.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
    });

    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<Result<String, std::io::Error>>();
    let reader_task = tokio::spawn(async move {
        let mut lines = BufReader::new(reader);
        loop {
            let mut line = String::new();
            match lines.read_line(&mut line).await {
                Ok(0) => break,
                Ok(_) => {
                    if stdin_tx.send(Ok(line)).is_err() {
                        break;
                    }
                }
                Err(error) => {
                    let _ = stdin_tx.send(Err(error));
                    break;
                }
            }
        }
    });

    let (internal_tx, mut internal_rx) = mpsc::unbounded_channel::<InternalEvent>();
    let mut sessions: HashMap<String, SessionState> = HashMap::new();
    let mut pending_reverse: HashMap<String, PendingReverseRequest> = HashMap::new();
    let mut client_supports_elicitation_form = false;
    let reverse_seq = AtomicU64::new(1);

    let mut sigterm =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).ok();

    loop {
        tokio::select! {
            biased;
            _ = async {
                match &mut sigterm {
                    Some(sig) => sig.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                break;
            }
            _ = async {
                match &mut sigint {
                    Some(sig) => sig.recv().await,
                    None => std::future::pending().await,
                }
            } => {
                break;
            }
            incoming = stdin_rx.recv() => {
                let Some(line_res) = incoming else {
                    break;
                };
                let Ok(line) = line_res else {
                    break;
                };
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let frame: Value = match serde_json::from_str(trimmed) {
                    Ok(value) => value,
                    Err(error) => {
                        let _ = out_tx.send(protocol::jsonrpc_error(
                            Value::Null,
                            protocol::ERR_PARSE,
                            format!("Parse error: {error}"),
                            None,
                        ));
                        continue;
                    }
                };
                // 没有 method 且存在 id：视为客户端对我们发起的反向请求的响应。
                if frame.get("method").is_none() {
                    if let Some(id_key) = frame.get("id").and_then(id_to_key)
                        && let Some(pending) = pending_reverse.remove(&id_key)
                    {
                        handle_reverse_response(
                            &sessions,
                            pending,
                            &frame,
                            &internal_tx,
                        );
                    }
                    continue;
                }
                let Some(method) = frame["method"].as_str() else {
                    if let Some(id) = frame.get("id").cloned() {
                        let _ = out_tx.send(protocol::jsonrpc_error(
                            id,
                            protocol::ERR_INVALID_REQUEST,
                            "Invalid JSON-RPC request",
                            None,
                        ));
                    }
                    continue;
                };
                let params = frame.get("params").cloned().unwrap_or_else(|| json!({}));
                let id = frame.get("id").cloned();

                match method {
                    "initialize" => {
                        if let Some(id) = id {
                            let version = params["protocolVersion"].as_u64();
                            if version.is_none_or(|v| v == 0) {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    id,
                                    protocol::ERR_INVALID_PARAMS,
                                    "protocolVersion must be a positive integer",
                                    None,
                                ));
                                continue;
                            }
                            client_supports_elicitation_form = params
                                .pointer("/clientCapabilities/elicitation/form")
                                .is_some_and(|v| v.is_object() || v == &Value::Bool(true));
                            let _ = out_tx.send(protocol::jsonrpc_result(
                                id,
                                protocol::initialize_result(),
                            ));
                        }
                    }
                    "initialized" | "notifications/initialized" => {}
                    "authenticate" => {
                        if let Some(id) = id {
                            let env = std::env::vars_os().collect();
                            let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
                            let homedir = std::env::home_dir();
                            let has_available = crate::models::collect_models(
                                &cwd,
                                homedir.as_deref(),
                                &env,
                                backend.options.config.clone(),
                            )
                            .map(|list| list.models.iter().any(|m| m.available))
                            .unwrap_or(false);
                            if has_available {
                                let _ = out_tx.send(protocol::jsonrpc_result(id, json!({})));
                            } else {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    id,
                                    protocol::ERR_AUTH_REQUIRED,
                                    "Authentication required",
                                    Some(json!({"code": "authentication_required"})),
                                ));
                            }
                        }
                    }
                    "session/new" => {
                        if let Some(id) = id {
                            spawn_session_new(
                                backend.clone(),
                                id,
                                params,
                                internal_tx.clone(),
                            );
                        }
                    }
                    "session/resume" | "session/load" => {
                        if let Some(id) = id {
                            spawn_session_resume(
                                backend.clone(),
                                id,
                                params,
                                internal_tx.clone(),
                            );
                        }
                    }
                    "session/fork" => {
                        if let Some(id) = id {
                            spawn_session_fork(
                                backend.clone(),
                                &sessions,
                                id,
                                params,
                                internal_tx.clone(),
                            );
                        }
                    }
                    "session/close" | "session/delete" => {
                        if let Some(id) = id {
                            let is_delete = method == "session/delete";
                            let Some(session_id) = params["sessionId"].as_str().map(str::to_owned)
                            else {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    id,
                                    protocol::ERR_INVALID_PARAMS,
                                    "sessionId is required",
                                    None,
                                ));
                                continue;
                            };
                            pending_reverse.retain(|_, req| req.session_id != session_id);
                            let removed = sessions.remove(&session_id);
                            let backend_clone = backend.clone();
                            let tx = internal_tx.clone();
                            tokio::spawn(async move {
                                let res = async {
                                    if let Some(state) = removed {
                                        if let Some(active) = state.active_prompt
                                            && let Some(turn_id) = active.turn_id
                                        {
                                            let _ = state
                                                .rpc
                                                .call(
                                                    "turn/interrupt",
                                                    json!({"threadId": session_id, "turnId": turn_id}),
                                                )
                                                .await;
                                        }
                                        let _ = state
                                            .rpc
                                            .call(
                                                "areal/thread/closeResources",
                                                json!({"threadId": session_id}),
                                            )
                                            .await;
                                        if is_delete {
                                            let _ = state
                                                .rpc
                                                .call(
                                                    "areal/thread/archive",
                                                    json!({
                                                        "requestId": uuid::Uuid::new_v4().to_string(),
                                                        "threadId": session_id,
                                                    }),
                                                )
                                                .await;
                                        }
                                        state.event_pump.abort();
                                    }
                                    if is_delete {
                                        backend_clone.remove_session(&session_id);
                                    }
                                    Ok(())
                                }
                                .await;
                                let _ = tx.send(InternalEvent::SessionClosed {
                                    rpc_id: id,
                                    result: res,
                                });
                            });
                        }
                    }
                    "session/set_config_option" => {
                        if let Some(id) = id {
                            handle_set_config_option(
                                &sessions,
                                backend.options.no_session_name,
                                id,
                                params,
                                &out_tx,
                                &internal_tx,
                            );
                        }
                    }
                    "session/set_model" => {
                        if let Some(id) = id {
                            let mapped = json!({
                                "sessionId": params["sessionId"],
                                "configId": "model",
                                "value": params["modelId"],
                            });
                            handle_set_config_option(
                                &sessions,
                                backend.options.no_session_name,
                                id,
                                mapped,
                                &out_tx,
                                &internal_tx,
                            );
                        }
                    }
                    "session/set_mode" => {
                        if let Some(id) = id {
                            let mapped = json!({
                                "sessionId": params["sessionId"],
                                "configId": "mode",
                                "value": params["modeId"],
                            });
                            handle_set_config_option(
                                &sessions,
                                backend.options.no_session_name,
                                id,
                                mapped,
                                &out_tx,
                                &internal_tx,
                            );
                        }
                    }
                    "session/prompt" => {
                        if let Some(id) = id {
                            handle_session_prompt(
                                &mut sessions,
                                id,
                                params,
                                &out_tx,
                                &internal_tx,
                            );
                        }
                    }
                    "session/cancel" => {
                        if let Some(session_id) = params["sessionId"].as_str() {
                            pending_reverse.retain(|_, req| req.session_id != session_id);
                            if let Some(state) = sessions.get_mut(session_id)
                                && let Some(active) = state.active_prompt.as_mut()
                            {
                                active.cancel_requested = true;
                                if let Some(turn_id) = active.turn_id.clone() {
                                    let rpc = state.rpc.clone();
                                    let thread_id = session_id.to_owned();
                                    tokio::spawn(async move {
                                        let _ = rpc
                                            .call(
                                                "turn/interrupt",
                                                json!({"threadId": thread_id, "turnId": turn_id}),
                                            )
                                            .await;
                                    });
                                }
                            }
                        }
                    }
                    _ => {
                        if let Some(id) = id {
                            let _ = out_tx.send(protocol::jsonrpc_error(
                                id,
                                protocol::ERR_METHOD_NOT_FOUND,
                                format!("Method not found: {method}"),
                                None,
                            ));
                        }
                    }
                }
            }
            event = internal_rx.recv() => {
                let Some(event) = event else {
                    break;
                };
                match event {
                    InternalEvent::SessionCreated { rpc_id, result } => match result {
                        Ok(payload) => {
                            let session_id = payload.session_id.clone();
                            let event_pump = spawn_core_event_pump(
                                session_id.clone(),
                                payload.events,
                                internal_tx.clone(),
                            );
                            let state = SessionState {
                                cwd: payload.cwd,
                                rpc: payload.rpc,
                                event_pump,
                                models: payload.models,
                                current_model: payload.current_model,
                                current_effort: payload.current_effort,
                                current_mode: payload.current_mode,
                                config_revision: payload.config_revision,
                                config_options: payload.config_options,
                                append_instructions: payload.append_instructions,
                                preapproved_tools: Vec::new(),
                                auth_missing: payload.auth_missing,
                                last_completed_turn_id: payload.last_completed_turn_id,
                                active_prompt: None,
                                seen_interactions: BTreeSet::new(),
                            };
                            let response = json!({
                                "sessionId": session_id,
                                "configOptions": state.config_options_json(),
                                "models": state.models_state_json(),
                            });
                            if let Some(old) = sessions.insert(session_id.clone(), state) {
                                old.event_pump.abort();
                            }
                            let _ = out_tx.send(protocol::jsonrpc_result(rpc_id, response));
                            if payload.emit_commands {
                                let _ = out_tx.send(protocol::available_commands_update(&session_id));
                            }
                        }
                        Err(err) => {
                            let _ = out_tx.send(protocol::jsonrpc_error(
                                rpc_id,
                                err.code,
                                err.message,
                                err.data,
                            ));
                        }
                    },
                    InternalEvent::TurnStarted { session_id, rpc_id, result } => {
                        if let Some(state) = sessions.get_mut(&session_id) {
                            match result {
                                Ok(turn_id) => {
                                    if let Some(active) = state.active_prompt.as_mut()
                                        && active.rpc_id == rpc_id
                                    {
                                        active.turn_id = Some(turn_id.clone());
                                        // 若在 turn/start 回执前已收到 session/cancel，立即补发 interrupt。
                                        if active.cancel_requested && !active.settled {
                                            let rpc = state.rpc.clone();
                                            let thread_id = session_id.clone();
                                            tokio::spawn(async move {
                                                let _ = rpc
                                                    .call(
                                                        "turn/interrupt",
                                                        json!({"threadId": thread_id, "turnId": turn_id}),
                                                    )
                                                    .await;
                                            });
                                        }
                                    }
                                }
                                Err(err) => {
                                    if state
                                        .active_prompt
                                        .as_ref()
                                        .is_some_and(|a| a.rpc_id == rpc_id && !a.settled)
                                    {
                                        state.active_prompt = None;
                                        let _ = out_tx.send(protocol::jsonrpc_error(
                                            rpc_id,
                                            err.code,
                                            err.message,
                                            err.data,
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    InternalEvent::ConfigUpdated { session_id, rpc_id, result } => match result {
                        Ok(payload) => {
                            if let Some(state) = sessions.get_mut(&session_id) {
                                state.current_model = payload.current_model;
                                state.current_effort = payload.current_effort;
                                state.current_mode = payload.current_mode;
                                state.config_revision = payload.config_revision;
                                state.config_options = payload.config_options;
                                state.auth_missing = payload.auth_missing;
                                let config_options = state.config_options_json();
                                let _ = out_tx.send(protocol::jsonrpc_result(
                                    rpc_id,
                                    json!({"configOptions": config_options}),
                                ));
                                let _ = out_tx.send(protocol::session_update(
                                    &session_id,
                                    json!({
                                        "sessionUpdate": "config_option_update",
                                        "configOptions": config_options,
                                    }),
                                ));
                            } else {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    rpc_id,
                                    protocol::ERR_SESSION_ERROR,
                                    format!("Session not found: {session_id}"),
                                    Some(json!({"code": "session_not_found"})),
                                ));
                            }
                        }
                        Err(err) => {
                            let _ = out_tx.send(protocol::jsonrpc_error(
                                rpc_id,
                                err.code,
                                err.message,
                                err.data,
                            ));
                        }
                    },
                    InternalEvent::PromptSettled {
                        session_id,
                        rpc_id,
                        turn_id,
                        usage,
                        resolution,
                    } => {
                        pending_reverse.retain(|_, req| req.session_id != session_id);
                        if let Some(state) = sessions.get_mut(&session_id) {
                            if let Some(tid) = turn_id {
                                state.last_completed_turn_id = Some(tid);
                            }
                            if state
                                .active_prompt
                                .as_ref()
                                .is_some_and(|a| a.rpc_id == rpc_id)
                            {
                                state.active_prompt = None;
                            }
                        }
                        if let Some((used, size)) = usage {
                            let _ = out_tx.send(protocol::usage_update(&session_id, used, size));
                        }
                        match resolution {
                            TurnResolution::StopReason(reason) => {
                                let _ = out_tx.send(protocol::jsonrpc_result(
                                    rpc_id,
                                    json!({"stopReason": reason}),
                                ));
                            }
                            TurnResolution::RpcError { code, message, data } => {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    rpc_id,
                                    code,
                                    message,
                                    data,
                                ));
                            }
                        }
                    }
                    InternalEvent::CompactFinished { session_id, rpc_id, result } => match result {
                        Ok(value) => {
                            let _ = out_tx.send(protocol::compaction_update(&session_id, &value));
                            let _ = out_tx.send(protocol::jsonrpc_result(
                                rpc_id,
                                json!({"stopReason": "end_turn"}),
                            ));
                        }
                        Err(err) => {
                            let _ = out_tx.send(protocol::jsonrpc_error(
                                rpc_id,
                                err.code,
                                err.message,
                                err.data,
                            ));
                        }
                    },
                    InternalEvent::SessionClosed { rpc_id, result } => match result {
                        Ok(()) => {
                            let _ = out_tx.send(protocol::jsonrpc_result(rpc_id, json!({})));
                        }
                        Err(err) => {
                            let _ = out_tx.send(protocol::jsonrpc_error(
                                rpc_id,
                                err.code,
                                err.message,
                                err.data,
                            ));
                        }
                    },
                    InternalEvent::ReverseActionDone {
                        session_id,
                        remember_tool,
                    } => {
                        if let (Some(tool), Some(state)) =
                            (remember_tool, sessions.get_mut(&session_id))
                            && !state.preapproved_tools.contains(&tool)
                        {
                            state.preapproved_tools.push(tool);
                        }
                    }
                    InternalEvent::CoreDisconnected { session_id, reason } => {
                        pending_reverse.retain(|_, req| req.session_id != session_id);
                        if let Some(state) = sessions.get_mut(&session_id)
                            && let Some(active) = state.active_prompt.take()
                            && !active.settled
                        {
                            let _ = out_tx.send(protocol::jsonrpc_error(
                                active.rpc_id,
                                protocol::ERR_INTERNAL,
                                format!("Core connection closed during turn: {reason}"),
                                Some(json!({"code": "core_disconnected", "permanent": false})),
                            ));
                        }
                    }
                    InternalEvent::CoreEvent { session_id, event } => {
                        handle_core_event(
                            &mut sessions,
                            &mut pending_reverse,
                            &reverse_seq,
                            client_supports_elicitation_form,
                            &session_id,
                            &event,
                            &out_tx,
                            &internal_tx,
                        );
                    }
                }
            }
        }
    }

    // 优雅退出：中断未决 Turn 并释放隔离 Host（如使用 `--data-dir`）。
    for (session_id, state) in sessions.drain() {
        if let Some(active) = state.active_prompt
            && let Some(turn_id) = active.turn_id
        {
            let _ = tokio::time::timeout(
                Duration::from_secs(2),
                state.rpc.call(
                    "turn/interrupt",
                    json!({"threadId": session_id, "turnId": turn_id}),
                ),
            )
            .await;
        }
        state.event_pump.abort();
    }
    backend.shutdown().await;
    reader_task.abort();
    drop(out_tx);
    let _ = tokio::time::timeout(Duration::from_secs(1), writer_task).await;
    Ok(())
}

fn id_to_key(id: &Value) -> Option<String> {
    match id {
        Value::String(s) => Some(format!("s:{s}")),
        Value::Number(n) => Some(format!("n:{n}")),
        _ => None,
    }
}

fn spawn_core_event_pump(
    session_id: String,
    mut events: EventReceiver,
    tx: mpsc::UnboundedSender<InternalEvent>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if tx
                .send(InternalEvent::CoreEvent {
                    session_id: session_id.clone(),
                    event,
                })
                .is_err()
            {
                break;
            }
        }
        let _ = tx.send(InternalEvent::CoreDisconnected {
            session_id,
            reason: "event stream ended".into(),
        });
    })
}

fn spawn_session_new(
    backend: Arc<Backend>,
    rpc_id: Value,
    params: Value,
    tx: mpsc::UnboundedSender<InternalEvent>,
) {
    tokio::spawn(async move {
        let result = async {
            let cwd_str = params["cwd"].as_str().ok_or_else(|| RpcFailure {
                code: protocol::ERR_INVALID_PARAMS,
                message: "cwd is required".into(),
                data: None,
            })?;
            let mcp_servers = params["mcpServers"].as_array().cloned().unwrap_or_default();
            let append_instructions = backend
                .load_append_instructions(params.get("_meta"))
                .map_err(|e| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: format!("{e:#}"),
                    data: None,
                })?;

            let connected = backend
                .connect_workspace(PathBuf::from(cwd_str).as_path(), &mcp_servers, None)
                .await
                .map_err(RpcFailure::from_core)?;

            let catalog = connected
                .rpc
                .call("areal/model/list", json!({}))
                .await
                .map_err(RpcFailure::from_core)?;
            let models = protocol::parse_model_catalog(&catalog);
            let env_model = std::env::var("AREAL_HARNESS_MODEL")
                .or_else(|_| std::env::var("AREAL_MODEL"))
                .ok();
            let env_provider = std::env::var("AREAL_HARNESS_MODEL_PROVIDER").ok();
            let picked = protocol::pick_default_model(
                &models,
                catalog.get("lastAcceptedModel"),
                env_model.as_deref(),
                env_provider.as_deref(),
            );
            let auth_missing = !models.iter().any(|m| m.available);
            let model_ref = picked.as_ref().and_then(ModelChoice::core_model_ref);

            let thread = connected
                .rpc
                .call(
                    "areal/thread/start",
                    json!({
                        "requestId": uuid::Uuid::new_v4().to_string(),
                        "model": model_ref,
                    }),
                )
                .await
                .map_err(RpcFailure::from_core)?;
            let session_id = thread["thread"]["id"]
                .as_str()
                .ok_or_else(|| RpcFailure::internal("Core did not return a thread id"))?
                .to_owned();
            let config = &thread["thread"]["desktop"]["configuration"];
            let revision = config["revision"].as_u64().unwrap_or(1);
            let mode = backend.default_mode().to_owned();
            let effective = configure_thread(
                &connected.rpc,
                ThreadConfigPatch {
                    thread_id: &session_id,
                    expected_revision: revision,
                    base_options: config.get("options"),
                    append_instructions: (!append_instructions.is_empty())
                        .then_some(append_instructions.as_str()),
                    no_session_name: backend.options.no_session_name,
                    mode: &mode,
                    model_ref: model_ref.as_ref(),
                    reasoning_effort: None,
                    preapproved_tools: &[],
                },
            )
            .await
            .map_err(RpcFailure::from_core)?;

            let _ = backend.record_session(&session_id, &connected.cwd, &connected.data_dir);
            let current_model = picked
                .as_ref()
                .map(|m| m.id.clone())
                .or_else(|| format_effective_model(&effective));
            let current_effort = effective["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();

            Ok(Box::new(SessionCreatedPayload {
                session_id,
                cwd: connected.cwd,
                rpc: connected.rpc,
                events: connected.events,
                models,
                current_model,
                current_effort,
                current_mode: mode,
                config_revision: effective["revision"].as_u64().unwrap_or(revision + 1),
                config_options: effective
                    .get("options")
                    .cloned()
                    .unwrap_or_else(|| json!({})),
                append_instructions,
                auth_missing,
                last_completed_turn_id: None,
                emit_commands: true,
            }))
        }
        .await;
        let _ = tx.send(InternalEvent::SessionCreated { rpc_id, result });
    });
}

fn spawn_session_resume(
    backend: Arc<Backend>,
    rpc_id: Value,
    params: Value,
    tx: mpsc::UnboundedSender<InternalEvent>,
) {
    tokio::spawn(async move {
        let result = async {
            let session_id = params["sessionId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: "sessionId is required".into(),
                    data: None,
                })?
                .to_owned();
            let cwd_str = params["cwd"].as_str().ok_or_else(|| RpcFailure {
                code: protocol::ERR_INVALID_PARAMS,
                message: "cwd is required".into(),
                data: None,
            })?;
            let requested_cwd = PathBuf::from(cwd_str)
                .canonicalize()
                .map_err(|e| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: format!("workspace directory not accessible: {e}"),
                    data: None,
                })?;
            let mcp_servers = params["mcpServers"].as_array().cloned().unwrap_or_default();

            let indexed = backend.lookup_session(&session_id).ok().flatten();
            if let Some(entry) = &indexed {
                let recorded = PathBuf::from(&entry.cwd);
                if recorded != requested_cwd {
                    return Err(RpcFailure {
                        code: protocol::ERR_SESSION_ERROR,
                        message: format!(
                            "Session belongs to another workspace: expected {}, got {}",
                            recorded.display(),
                            requested_cwd.display()
                        ),
                        data: Some(json!({
                            "code": "session_in_other_folder",
                            "sessionId": session_id,
                            "expectedCwd": recorded,
                            "requestedCwd": requested_cwd,
                        })),
                    });
                }
            }
            let explicit_data_dir = indexed
                .as_ref()
                .and_then(|e| e.data_dir.as_deref())
                .map(PathBuf::from);

            let connected = backend
                .connect_workspace(&requested_cwd, &mcp_servers, explicit_data_dir)
                .await
                .map_err(RpcFailure::from_core)?;

            let observed = match connected
                .rpc
                .call(
                    "areal/thread/observe",
                    json!({
                        "threadId": session_id,
                        "mode": "bounded",
                        "maxBytes": areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES,
                    }),
                )
                .await
            {
                Ok(value) => Ok(value),
                Err(_) => {
                    connected
                        .rpc
                        .call(
                            "thread/read",
                            json!({"threadId": session_id, "includeTurns": true}),
                        )
                        .await
                }
            };
            let thread_envelope = observed.map_err(|error| {
                let detail = format!("{error:#}");
                let lower = detail.to_ascii_lowercase();
                if lower.contains("not found")
                    || lower.contains("-32001")
                    || lower.contains("unknown thread")
                {
                    RpcFailure {
                        code: protocol::ERR_SESSION_ERROR,
                        message: format!("Session not found: {session_id}"),
                        data: Some(json!({
                            "code": "session_not_found",
                            "sessionId": session_id,
                        })),
                    }
                } else {
                    RpcFailure::from_core(error)
                }
            })?;

            let thread = &thread_envelope["thread"];
            if let Some(thread_cwd) = thread["cwd"].as_str() {
                let thread_path = PathBuf::from(thread_cwd)
                    .canonicalize()
                    .unwrap_or_else(|_| PathBuf::from(thread_cwd));
                if thread_path != requested_cwd {
                    return Err(RpcFailure {
                        code: protocol::ERR_SESSION_ERROR,
                        message: format!(
                            "Session belongs to another workspace: expected {}, got {}",
                            thread_path.display(),
                            requested_cwd.display()
                        ),
                        data: Some(json!({
                            "code": "session_in_other_folder",
                            "sessionId": session_id,
                            "expectedCwd": thread_path,
                            "requestedCwd": requested_cwd,
                        })),
                    });
                }
            }

            let catalog = connected
                .rpc
                .call("areal/model/list", json!({}))
                .await
                .map_err(RpcFailure::from_core)?;
            let models = protocol::parse_model_catalog(&catalog);
            let auth_missing = !models.iter().any(|m| m.available);
            let config = &thread["desktop"]["configuration"];
            let revision = config["revision"].as_u64().unwrap_or(1);
            let options_val = config.get("options").cloned().unwrap_or_else(|| json!({}));
            let current_mode = infer_mode_from_config(config, backend.default_mode());
            let current_effort = config["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();
            let current_model = format_effective_model(config).or_else(|| {
                protocol::pick_default_model(&models, catalog.get("lastAcceptedModel"), None, None)
                    .map(|m| m.id)
            });
            let append_instructions = backend
                .load_append_instructions(params.get("_meta"))
                .unwrap_or_default();
            let last_completed_turn_id = last_terminal_turn_id(thread);

            let (final_revision, final_options) =
                if !append_instructions.is_empty() || backend.options.no_session_name {
                    let effective = configure_thread(
                        &connected.rpc,
                        ThreadConfigPatch {
                            thread_id: &session_id,
                            expected_revision: revision,
                            base_options: Some(&options_val),
                            append_instructions: (!append_instructions.is_empty())
                                .then_some(append_instructions.as_str()),
                            no_session_name: backend.options.no_session_name,
                            mode: &current_mode,
                            model_ref: None,
                            reasoning_effort: None,
                            preapproved_tools: &[],
                        },
                    )
                    .await
                    .map_err(RpcFailure::from_core)?;
                    (
                        effective["revision"].as_u64().unwrap_or(revision),
                        effective.get("options").cloned().unwrap_or(options_val),
                    )
                } else {
                    (revision, options_val)
                };

            let _ = backend.record_session(&session_id, &connected.cwd, &connected.data_dir);
            Ok(Box::new(SessionCreatedPayload {
                session_id,
                cwd: connected.cwd,
                rpc: connected.rpc,
                events: connected.events,
                models,
                current_model,
                current_effort,
                current_mode,
                config_revision: final_revision,
                config_options: final_options,
                append_instructions,
                auth_missing,
                last_completed_turn_id,
                emit_commands: true,
            }))
        }
        .await;
        let _ = tx.send(InternalEvent::SessionCreated { rpc_id, result });
    });
}

fn spawn_session_fork(
    backend: Arc<Backend>,
    sessions: &HashMap<String, SessionState>,
    rpc_id: Value,
    params: Value,
    tx: mpsc::UnboundedSender<InternalEvent>,
) {
    let source_id = params["sessionId"].as_str().map(str::to_owned);
    let existing = source_id
        .as_deref()
        .and_then(|id| sessions.get(id))
        .map(|s| {
            (
                s.cwd.clone(),
                s.rpc.clone(),
                s.current_model.clone(),
                s.current_effort.clone(),
                s.current_mode.clone(),
                s.append_instructions.clone(),
                s.last_completed_turn_id.clone(),
            )
        });
    tokio::spawn(async move {
        let result = async {
            let source_id = source_id
                .filter(|s| !s.is_empty())
                .ok_or_else(|| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: "sessionId is required".into(),
                    data: None,
                })?;
            let (
                cwd,
                source_rpc,
                current_model,
                current_effort,
                current_mode,
                append_instructions,
                known_turn,
            ) = if let Some(info) = existing {
                info
            } else {
                let cwd_str = params["cwd"].as_str().ok_or_else(|| RpcFailure {
                    code: protocol::ERR_SESSION_ERROR,
                    message: format!("Session not found: {source_id}"),
                    data: Some(json!({"code": "session_not_found", "sessionId": source_id})),
                })?;
                let connected = backend
                    .connect_workspace(PathBuf::from(cwd_str).as_path(), &[], None)
                    .await
                    .map_err(RpcFailure::from_core)?;
                let mode = backend.default_mode().to_owned();
                let append = backend
                    .load_append_instructions(params.get("_meta"))
                    .unwrap_or_default();
                (
                    connected.cwd,
                    connected.rpc,
                    None,
                    "default".to_owned(),
                    mode,
                    append,
                    None,
                )
            };

            let read = source_rpc
                .call(
                    "thread/read",
                    json!({"threadId": source_id, "includeTurns": true}),
                )
                .await
                .map_err(RpcFailure::from_core)?;
            let anchor_turn = last_terminal_turn_id(&read["thread"]).or(known_turn);

            // 为分叉会话建立独立 WebSocket 连接，保证事件流相互隔离。
            let mcp_servers = params["mcpServers"].as_array().cloned().unwrap_or_default();
            let connected = backend
                .connect_workspace(&cwd, &mcp_servers, None)
                .await
                .map_err(RpcFailure::from_core)?;
            let catalog = connected
                .rpc
                .call("areal/model/list", json!({}))
                .await
                .map_err(RpcFailure::from_core)?;
            let models = protocol::parse_model_catalog(&catalog);
            let auth_missing = !models.iter().any(|m| m.available);

            let forked_thread = if let Some(turn_id) = anchor_turn {
                connected
                    .rpc
                    .call(
                        "areal/thread/fork",
                        json!({
                            "requestId": uuid::Uuid::new_v4().to_string(),
                            "sourceThreadId": source_id,
                            "anchor": {
                                "turnId": turn_id,
                                "boundary": "after",
                            },
                            "workspaceMode": "sharedCurrent",
                        }),
                    )
                    .await
                    .map_err(RpcFailure::from_core)?
            } else {
                let model_ref = current_model
                    .as_deref()
                    .and_then(|id| models.iter().find(|m| m.id == id))
                    .and_then(ModelChoice::core_model_ref);
                connected
                    .rpc
                    .call(
                        "areal/thread/start",
                        json!({
                            "requestId": uuid::Uuid::new_v4().to_string(),
                            "model": model_ref,
                        }),
                    )
                    .await
                    .map_err(RpcFailure::from_core)?
            };

            let new_session_id = forked_thread["thread"]["id"]
                .as_str()
                .ok_or_else(|| RpcFailure::internal("Core fork did not return a thread id"))?
                .to_owned();
            let config = &forked_thread["thread"]["desktop"]["configuration"];
            let revision = config["revision"].as_u64().unwrap_or(1);
            let model_ref = current_model
                .as_deref()
                .and_then(|id| models.iter().find(|m| m.id == id))
                .and_then(ModelChoice::core_model_ref);
            let effective = configure_thread(
                &connected.rpc,
                ThreadConfigPatch {
                    thread_id: &new_session_id,
                    expected_revision: revision,
                    base_options: config.get("options"),
                    append_instructions: (!append_instructions.is_empty())
                        .then_some(append_instructions.as_str()),
                    no_session_name: backend.options.no_session_name,
                    mode: &current_mode,
                    model_ref: model_ref.as_ref(),
                    reasoning_effort: Some(&current_effort),
                    preapproved_tools: &[],
                },
            )
            .await
            .map_err(RpcFailure::from_core)?;

            let _ = backend.record_session(&new_session_id, &connected.cwd, &connected.data_dir);
            let resolved_model = current_model
                .or_else(|| format_effective_model(&effective))
                .or_else(|| {
                    protocol::pick_default_model(
                        &models,
                        catalog.get("lastAcceptedModel"),
                        None,
                        None,
                    )
                    .map(|m| m.id)
                });

            Ok(Box::new(SessionCreatedPayload {
                session_id: new_session_id,
                cwd: connected.cwd,
                rpc: connected.rpc,
                events: connected.events,
                models,
                current_model: resolved_model,
                current_effort,
                current_mode,
                config_revision: effective["revision"].as_u64().unwrap_or(revision + 1),
                config_options: effective
                    .get("options")
                    .cloned()
                    .unwrap_or_else(|| json!({})),
                append_instructions,
                auth_missing,
                last_completed_turn_id: last_terminal_turn_id(&forked_thread["thread"]),
                emit_commands: true,
            }))
        }
        .await;
        let _ = tx.send(InternalEvent::SessionCreated { rpc_id, result });
    });
}

fn handle_set_config_option(
    sessions: &HashMap<String, SessionState>,
    no_session_name: bool,
    rpc_id: Value,
    params: Value,
    out_tx: &mpsc::UnboundedSender<Value>,
    internal_tx: &mpsc::UnboundedSender<InternalEvent>,
) {
    let Some(session_id) = params["sessionId"].as_str().map(str::to_owned) else {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_INVALID_PARAMS,
            "sessionId is required",
            None,
        ));
        return;
    };
    let Some(config_id) = params["configId"].as_str().map(str::to_owned) else {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_INVALID_PARAMS,
            "configId is required",
            None,
        ));
        return;
    };
    let Some(value) = params["value"].as_str().map(str::to_owned) else {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_INVALID_PARAMS,
            "value must be a string",
            None,
        ));
        return;
    };
    let Some(state) = sessions.get(&session_id) else {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_SESSION_ERROR,
            format!("Session not found: {session_id}"),
            Some(json!({"code": "session_not_found", "sessionId": session_id})),
        ));
        return;
    };

    let mut next_model = state.current_model.clone();
    let mut next_effort = state.current_effort.clone();
    let mut next_mode = state.current_mode.clone();
    let mut next_auth_missing = state.auth_missing;
    let mut model_ref_override = None;

    match config_id.as_str() {
        "model" => {
            let Some(found) = protocol::find_model(&state.models, &value, None) else {
                let _ = out_tx.send(protocol::jsonrpc_error(
                    rpc_id,
                    protocol::ERR_INVALID_PARAMS,
                    format!("Unknown model: {value}"),
                    None,
                ));
                return;
            };
            next_model = Some(found.id.clone());
            next_auth_missing = !found.available;
            model_ref_override = found.core_model_ref();
        }
        "reasoning_effort" | "thought_level" => {
            if !protocol::is_valid_effort(&value) {
                let _ = out_tx.send(protocol::jsonrpc_error(
                    rpc_id,
                    protocol::ERR_INVALID_PARAMS,
                    format!("Unsupported reasoning_effort: {value}"),
                    None,
                ));
                return;
            }
            next_effort = value;
        }
        "mode" => {
            if !protocol::is_valid_mode(&value) {
                let _ = out_tx.send(protocol::jsonrpc_error(
                    rpc_id,
                    protocol::ERR_INVALID_PARAMS,
                    format!("Unsupported mode: {value}"),
                    None,
                ));
                return;
            }
            next_mode = value;
        }
        other => {
            let _ = out_tx.send(protocol::jsonrpc_error(
                rpc_id,
                protocol::ERR_INVALID_PARAMS,
                format!("Unsupported configId: {other}"),
                None,
            ));
            return;
        }
    }

    let rpc = state.rpc.clone();
    let expected_revision = state.config_revision;
    let base_options = state.config_options.clone();
    let append = state.append_instructions.clone();
    let preapproved = state.preapproved_tools.clone();
    let tx = internal_tx.clone();
    tokio::spawn(async move {
        let result = configure_thread(
            &rpc,
            ThreadConfigPatch {
                thread_id: &session_id,
                expected_revision,
                base_options: Some(&base_options),
                append_instructions: (!append.is_empty()).then_some(append.as_str()),
                no_session_name,
                mode: &next_mode,
                model_ref: model_ref_override.as_ref(),
                reasoning_effort: Some(&next_effort),
                preapproved_tools: &preapproved,
            },
        )
        .await
        .map_err(RpcFailure::from_core)
        .map(|effective| ConfigUpdatePayload {
            current_model: next_model,
            current_effort: next_effort,
            current_mode: next_mode,
            config_revision: effective["revision"]
                .as_u64()
                .unwrap_or(expected_revision + 1),
            config_options: effective.get("options").cloned().unwrap_or(base_options),
            auth_missing: next_auth_missing,
        });
        let _ = tx.send(InternalEvent::ConfigUpdated {
            session_id,
            rpc_id,
            result,
        });
    });
}

fn handle_session_prompt(
    sessions: &mut HashMap<String, SessionState>,
    rpc_id: Value,
    params: Value,
    out_tx: &mpsc::UnboundedSender<Value>,
    internal_tx: &mpsc::UnboundedSender<InternalEvent>,
) {
    let Some(session_id) = params["sessionId"].as_str().map(str::to_owned) else {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_INVALID_PARAMS,
            "sessionId is required",
            None,
        ));
        return;
    };
    let Some(prompt_blocks) = params["prompt"].as_array() else {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_INVALID_PARAMS,
            "prompt must be an array of ContentBlocks",
            None,
        ));
        return;
    };
    let Some(state) = sessions.get_mut(&session_id) else {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_SESSION_ERROR,
            format!("Session not found: {session_id}"),
            Some(json!({"code": "session_not_found", "sessionId": session_id})),
        ));
        return;
    };
    if state.active_prompt.is_some() {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_INVALID_REQUEST,
            "A prompt is already running for this session",
            None,
        ));
        return;
    }

    if protocol::is_compact_command(prompt_blocks) {
        let rpc = state.rpc.clone();
        let tx = internal_tx.clone();
        tokio::spawn(async move {
            let result = rpc
                .call("areal/context/compact", json!({"threadId": session_id}))
                .await
                .map_err(RpcFailure::from_core);
            let _ = tx.send(InternalEvent::CompactFinished {
                session_id,
                rpc_id,
                result,
            });
        });
        return;
    }

    if state.auth_missing
        || state
            .current_model_choice()
            .is_some_and(|model| !model.available)
    {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_AUTH_REQUIRED,
            "Authentication required",
            Some(json!({"code": "authentication_required"})),
        ));
        return;
    }

    let input = match protocol::convert_prompt_blocks(prompt_blocks) {
        Ok(input) => input,
        Err(error) => {
            let _ = out_tx.send(protocol::jsonrpc_error(
                rpc_id,
                protocol::ERR_INVALID_PARAMS,
                format!("{error:#}"),
                None,
            ));
            return;
        }
    };

    state.active_prompt = Some(ActivePrompt {
        rpc_id: rpc_id.clone(),
        turn_id: None,
        cancel_requested: false,
        settled: false,
    });
    let rpc = state.rpc.clone();
    let expected_revision = state.config_revision;
    let tx = internal_tx.clone();
    tokio::spawn(async move {
        let res = rpc
            .call(
                "areal/turn/start",
                json!({
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "threadId": session_id,
                    "input": input,
                    "expectedConfigRevision": expected_revision,
                    "interactionMode": "interactive",
                }),
            )
            .await
            .map_err(RpcFailure::from_core)
            .and_then(|value| {
                value["turn"]["id"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| RpcFailure::internal("Core did not return a turn id"))
            });
        let _ = tx.send(InternalEvent::TurnStarted {
            session_id,
            rpc_id,
            result: res,
        });
    });
}

#[allow(clippy::too_many_arguments)]
fn handle_core_event(
    sessions: &mut HashMap<String, SessionState>,
    pending_reverse: &mut HashMap<String, PendingReverseRequest>,
    reverse_seq: &AtomicU64,
    client_supports_elicitation_form: bool,
    session_id: &str,
    event: &Value,
    out_tx: &mpsc::UnboundedSender<Value>,
    internal_tx: &mpsc::UnboundedSender<InternalEvent>,
) {
    let Some(state) = sessions.get_mut(session_id) else {
        return;
    };
    if event.get("id").is_some() {
        let rpc = state.rpc.clone();
        let id = event["id"].clone();
        tokio::spawn(async move {
            let _ = rpc
                .send(json!({
                    "id": id,
                    "error": {"code": -32601, "message": "ACP server has no ambient tool host"},
                }))
                .await;
        });
        return;
    }

    let method = event["method"].as_str().unwrap_or("");
    let params = &event["params"];

    if method == "areal/interaction/requested" {
        let interaction = &params["interaction"];
        if interaction["threadId"].as_str() != Some(session_id) {
            return;
        }
        let Some(request_id) = interaction["requestId"].as_str() else {
            return;
        };
        if !state.seen_interactions.insert(request_id.to_owned()) {
            return;
        }
        let turn_id = interaction["turnId"].as_str().unwrap_or("").to_owned();
        if let Some(active) = state.active_prompt.as_mut()
            && active.turn_id.is_none()
            && !turn_id.is_empty()
        {
            active.turn_id = Some(turn_id.clone());
        }
        if interaction["kind"] == "approval" {
            // 若用户已通过 allow_always 记住本会话的该工具（当 Core 不允许 rememberAllowed 时的兜底），自动放行。
            if let Some(tool) = interaction["tool"].as_str()
                && state.preapproved_tools.iter().any(|t| t == tool)
            {
                let rpc = state.rpc.clone();
                let payload = json!({
                    "threadId": session_id,
                    "turnId": turn_id,
                    "requestId": request_id,
                    "decision": "allowOnce",
                    "argumentsDigest": interaction["argumentsDigest"],
                });
                tokio::spawn(async move {
                    let _ = rpc.call("areal/interaction/respond", payload).await;
                });
                return;
            }
            let seq = reverse_seq.fetch_add(1, Ordering::Relaxed);
            let req_id = format!("areal-req-{seq}");
            let req_id_val = json!(req_id);
            if let Some(key) = id_to_key(&req_id_val) {
                pending_reverse.insert(
                    key,
                    PendingReverseRequest {
                        session_id: session_id.to_owned(),
                        turn_id,
                        interaction: interaction.clone(),
                    },
                );
            }
            let _ = out_tx.send(protocol::jsonrpc_request(
                req_id_val,
                "session/request_permission",
                protocol::permission_request_params(session_id, interaction),
            ));
        } else if interaction["kind"] == "question" {
            if client_supports_elicitation_form {
                let seq = reverse_seq.fetch_add(1, Ordering::Relaxed);
                let req_id = format!("areal-req-{seq}");
                let req_id_val = json!(req_id);
                if let Some(key) = id_to_key(&req_id_val) {
                    pending_reverse.insert(
                        key,
                        PendingReverseRequest {
                            session_id: session_id.to_owned(),
                            turn_id,
                            interaction: interaction.clone(),
                        },
                    );
                }
                let _ = out_tx.send(protocol::jsonrpc_request(
                    req_id_val,
                    "elicitation/create",
                    protocol::elicitation_request_params(session_id, interaction),
                ));
            } else {
                // 客户端未声明 elicitation.form 能力时立即优雅中断，避免死等交互超时。
                let rpc = state.rpc.clone();
                let thread_id = session_id.to_owned();
                tokio::spawn(async move {
                    let _ = rpc
                        .call(
                            "turn/interrupt",
                            json!({"threadId": thread_id, "turnId": turn_id}),
                        )
                        .await;
                });
            }
        }
        return;
    }

    if params["threadId"].as_str() != Some(session_id) {
        return;
    }

    match method {
        "areal/plan/updated" => {
            let _ = out_tx.send(protocol::plan_update(session_id, &params["plan"]));
            return;
        }
        "areal/context/compacted" => {
            let _ = out_tx.send(protocol::compaction_update(session_id, params));
            return;
        }
        _ => {}
    }

    let Some(active) = state.active_prompt.as_mut() else {
        return;
    };
    if active.settled {
        return;
    }

    let event_turn_id = params["turnId"]
        .as_str()
        .or_else(|| params["turn"]["id"].as_str());
    if let (Some(expected), Some(actual)) = (active.turn_id.as_deref(), event_turn_id)
        && expected != actual
    {
        return;
    }
    if active.turn_id.is_none()
        && let Some(actual) = event_turn_id
    {
        active.turn_id = Some(actual.to_owned());
    }

    match method {
        "item/agentMessage/delta" => {
            if let Some(delta) = params["delta"].as_str()
                && !delta.is_empty()
            {
                let _ = out_tx.send(protocol::session_update(
                    session_id,
                    json!({
                        "sessionUpdate": "agent_message_chunk",
                        "content": {
                            "type": "text",
                            "text": delta,
                        },
                    }),
                ));
            }
        }
        "item/reasoning/textDelta" | "item/reasoning/summaryTextDelta" => {
            if let Some(delta) = params["delta"].as_str()
                && !delta.is_empty()
            {
                let _ = out_tx.send(protocol::session_update(
                    session_id,
                    json!({
                        "sessionUpdate": "agent_thought_chunk",
                        "content": {
                            "type": "text",
                            "text": delta,
                        },
                    }),
                ));
            }
        }
        "item/started" => {
            let item = &params["item"];
            if item["type"] == "dynamicToolCall" {
                let _ = out_tx.send(protocol::tool_call_started_update(session_id, item));
            }
        }
        "item/completed" => {
            let item = &params["item"];
            if item["type"] == "dynamicToolCall" {
                let _ = out_tx.send(protocol::tool_call_completed_update(session_id, item));
            }
        }
        "turn/completed" => {
            active.settled = true;
            let rpc_id = active.rpc_id.clone();
            let cancel_requested = active.cancel_requested;
            let turn = params["turn"].clone();
            let turn_id = turn["id"].as_str().map(str::to_owned);
            let resolution = protocol::classify_turn_completion(&turn, cancel_requested);
            let rpc = state.rpc.clone();
            let thread_id = session_id.to_owned();
            let tx = internal_tx.clone();
            tokio::spawn(async move {
                let usage = fetch_usage_snapshot(&rpc, &thread_id, &turn).await;
                let _ = tx.send(InternalEvent::PromptSettled {
                    session_id: thread_id,
                    rpc_id,
                    turn_id,
                    usage,
                    resolution,
                });
            });
        }
        _ => {}
    }
}

fn handle_reverse_response(
    sessions: &HashMap<String, SessionState>,
    pending: PendingReverseRequest,
    frame: &Value,
    internal_tx: &mpsc::UnboundedSender<InternalEvent>,
) {
    let Some(state) = sessions.get(&pending.session_id) else {
        return;
    };
    let rpc = state.rpc.clone();
    let session_id = pending.session_id;
    let turn_id = pending.turn_id;
    let interaction = pending.interaction;
    let request_id = interaction["requestId"].as_str().unwrap_or("").to_owned();
    let tx = internal_tx.clone();

    if interaction["kind"] == "approval" {
        let outcome = frame.pointer("/result/outcome");
        let (decision, remember_tool) = match outcome.and_then(|o| o["outcome"].as_str()) {
            Some("selected") => match outcome.and_then(|o| o["optionId"].as_str()) {
                Some("allow_once") => ("allowOnce", None),
                Some("allow_always") => {
                    let can_remember =
                        interaction["effectivePermissions"]["rememberAllowed"] == true;
                    if can_remember {
                        ("allowSession", None)
                    } else {
                        ("allowOnce", interaction["tool"].as_str().map(str::to_owned))
                    }
                }
                _ => ("deny", None),
            },
            _ => ("deny", None),
        };
        let payload = json!({
            "threadId": session_id,
            "turnId": turn_id,
            "requestId": request_id,
            "decision": decision,
            "argumentsDigest": interaction["argumentsDigest"],
        });
        tokio::spawn(async move {
            let _ = rpc.call("areal/interaction/respond", payload).await;
            let _ = tx.send(InternalEvent::ReverseActionDone {
                session_id,
                remember_tool,
            });
        });
    } else if interaction["kind"] == "question" {
        let questions = interaction["questions"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let answers = frame
            .get("result")
            .and_then(|result| protocol::extract_elicitation_answers(result, &questions));
        tokio::spawn(async move {
            if let Some(answers) = answers {
                let _ = rpc
                    .call(
                        "areal/interaction/respond",
                        json!({
                            "threadId": session_id,
                            "turnId": turn_id,
                            "requestId": request_id,
                            "answers": answers,
                        }),
                    )
                    .await;
            } else {
                let _ = rpc
                    .call(
                        "turn/interrupt",
                        json!({"threadId": session_id, "turnId": turn_id}),
                    )
                    .await;
            }
        });
    }
}

async fn fetch_usage_snapshot(
    rpc: &RpcClient,
    thread_id: &str,
    turn: &Value,
) -> Option<(u64, u64)> {
    if let Ok(Ok(context)) = tokio::time::timeout(
        Duration::from_secs(2),
        rpc.call("areal/context/read", json!({"threadId": thread_id})),
    )
    .await
        && let (Some(used), Some(size)) = (
            context["budget"]["estimatedInputTokens"].as_u64(),
            context["budget"]["windowTokens"].as_u64(),
        )
    {
        return Some((used, size));
    }
    let usage = &turn["usage"];
    if usage.is_object() {
        let input = usage["inputTokens"].as_u64().unwrap_or(0);
        let output = usage["outputTokens"].as_u64().unwrap_or(0);
        let used = input.saturating_add(output);
        if used > 0 {
            return Some((used, 0));
        }
    }
    None
}

fn format_effective_model(config: &Value) -> Option<String> {
    let model = &config["model"];
    let model_id = model["modelId"].as_str()?;
    let provider_id = model["providerId"].as_str().unwrap_or("default");
    Some(format!("{provider_id}:{model_id}"))
}

fn infer_mode_from_config(config: &Value, default_mode: &str) -> String {
    let options = &config["options"];
    if config["readOnly"] == true || options["readOnly"] == true {
        return "plan".into();
    }
    match options["permissionPreset"].as_str() {
        Some("ask") => return "ask".into(),
        Some("autoReview") => return "auto".into(),
        Some("fullAccess") => return "full-access".into(),
        _ => {}
    }
    if options["approvalTools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty())
    {
        return "ask".into();
    }
    default_mode.to_owned()
}

fn last_terminal_turn_id(thread: &Value) -> Option<String> {
    thread["turns"]
        .as_array()?
        .iter()
        .rev()
        .find(|turn| turn["status"].as_str() != Some("inProgress"))
        .and_then(|turn| turn["id"].as_str())
        .map(str::to_owned)
}
