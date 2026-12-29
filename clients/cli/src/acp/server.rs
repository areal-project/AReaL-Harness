//! 双向异步 JSON-RPC 2.0 泵：在 Turn 执行期间并行读取 stdin，按连接代际与已准入 Turn ID 严格隔离事件与交互请求。
use crate::{
    acp::{
        Options,
        backend::{Backend, ThreadConfigPatch, configure_thread, confirmed_mode},
        protocol::{self, CorePermissionCapabilities, ModelChoice, TurnResolution},
        session_ops::{
            self, RpcFailure, SessionOpOutcome, WarmForkContext, format_effective_model,
        },
    },
    rpc::{EventReceiver, RpcClient},
};
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, HashSet, VecDeque},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncWrite, AsyncWriteExt},
    sync::mpsc,
    task::JoinHandle,
};

const PERSISTENT_WATCHDOG_RETRY_CAP: u64 = 5;

#[derive(Clone, Debug)]
enum StartOutcome {
    Admitted(String),
    Rejected,
    Uncertain,
}

#[derive(Clone, Debug)]
struct PendingSettlement {
    turn_id: Option<String>,
    response: Value,
}

struct ActivePrompt {
    rpc_id: Value,
    start_request_id: String,
    turn_id: Option<String>,
    start_task: Option<JoinHandle<StartOutcome>>,
    reconciling_disconnect: bool,
    buffered_events: Vec<Value>,
    cancel_requested: bool,
    network_retry_exhausted: bool,
    respond_rejection: Option<String>,
    pending_settlement: Option<PendingSettlement>,
}

struct ActiveCompaction {
    rpc_id: Value,
    compaction_id: String,
    emitted_update: bool,
}

struct ClosingState {
    rpc_id: Value,
    is_delete: bool,
    dispatched: bool,
}

struct UnresolvedTurn {
    session_id: String,
    cwd: PathBuf,
    data_dir: PathBuf,
    turn_id: String,
    request_id: String,
}

struct SessionState {
    conn_gen: u64,
    cwd: PathBuf,
    data_dir: PathBuf,
    rpc: RpcClient,
    event_pump: JoinHandle<()>,
    perm_caps: CorePermissionCapabilities,
    mode_caps: CorePermissionCapabilities,
    approval_mode: super::ApprovalMode,
    policy_blocked: bool,
    bounded_retry_enforced: bool,
    models: Vec<ModelChoice>,
    current_model: Option<String>,
    current_effort: String,
    current_mode: String,
    config_revision: u64,
    config_options: Value,
    append_instructions: Option<String>,
    auth_missing: bool,
    last_completed_turn_id: Option<String>,
    active_prompt: Option<ActivePrompt>,
    active_compaction: Option<ActiveCompaction>,
    /// 记录仅在成功回执先于事件到达时发出的手动压缩 ID，按 FIFO 精确吸收同次晚到广播，绝不吞掉无关自动压缩。
    pending_reply_first_compactions: VecDeque<String>,
    closing: Option<ClosingState>,
    seen_interactions: BTreeSet<String>,
}

impl SessionState {
    fn is_busy(&self) -> bool {
        self.active_prompt.is_some() || self.active_compaction.is_some() || self.closing.is_some()
    }

    fn config_options_json(&self) -> Value {
        protocol::build_config_options(
            &self.models,
            self.current_model.as_deref(),
            &self.current_effort,
            &self.current_mode,
            self.mode_caps,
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
    conn_gen: u64,
    turn_id: String,
    interaction: Value,
    deadline: Option<tokio::time::Instant>,
}

impl PendingReverseRequest {
    fn approval_deadline(interaction: &Value) -> tokio::time::Instant {
        let expiry = interaction["expiresAt"].as_u64().unwrap_or_default();
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default();
        // 给 Core 的持久化应答留出余量。客户端静默最多等两分钟。
        let remaining = Duration::from_secs(expiry)
            .saturating_sub(now)
            .saturating_sub(Duration::from_millis(500));
        tokio::time::Instant::now() + remaining.min(Duration::from_secs(120))
    }

    fn respond(
        self,
        rpc: RpcClient,
        decision: &'static str,
        tx: mpsc::UnboundedSender<InternalEvent>,
    ) {
        let Self {
            session_id,
            conn_gen,
            turn_id,
            interaction,
            ..
        } = self;
        // Core 在同一次提交中校验活跃轮次、待决交互与摘要，绝不接受客户端替换的请求身份。
        let payload = json!({"threadId":session_id,"turnId":turn_id,"requestId":interaction["requestId"],"argumentsDigest":interaction["argumentsDigest"],"decision":decision});
        tokio::spawn(async move {
            if let Err(error) = rpc.call("areal/interaction/respond", payload).await {
                let _ = tx.send(InternalEvent::ReverseRespondFailed {
                    session_id,
                    conn_gen,
                    turn_id,
                    error: format!("{error:#}"),
                });
            }
        });
    }
}

fn cancel_approvals(
    pending: &mut HashMap<String, PendingReverseRequest>,
    id: &str,
    state: &SessionState,
    tx: &mpsc::UnboundedSender<InternalEvent>,
) {
    for (_, req) in pending.extract_if(|_, r| {
        r.session_id == id && r.conn_gen == state.conn_gen && r.deadline.is_some()
    }) {
        req.respond(state.rpc.clone(), "deny", tx.clone());
    }
}

enum InternalEvent {
    CoreEvent {
        session_id: String,
        conn_gen: u64,
        event: Value,
    },
    CoreDisconnected {
        session_id: String,
        conn_gen: u64,
        reason: String,
    },
    TurnStarted {
        session_id: String,
        conn_gen: u64,
        rpc_id: Value,
        uncertain_transport: bool,
        result: Result<String, RpcFailure>,
    },
    ConfigUpdated {
        session_id: String,
        conn_gen: u64,
        rpc_id: Value,
        result: Result<ConfigUpdatePayload, RpcFailure>,
    },
    PromptSettled {
        session_id: String,
        conn_gen: u64,
        rpc_id: Value,
        turn_id: Option<String>,
        usage: Option<(u64, u64)>,
        response: Value,
    },
    CompactFinished {
        session_id: String,
        conn_gen: u64,
        rpc_id: Value,
        result: Result<Value, RpcFailure>,
    },
    ReverseRespondFailed {
        session_id: String,
        conn_gen: u64,
        turn_id: String,
        error: String,
    },
    InterruptOutcome {
        session_id: String,
        conn_gen: u64,
        turn_id: String,
        result: Result<(), String>,
    },
    AdmissionReconciled {
        session_id: String,
        conn_gen: u64,
        rpc_id: Value,
        request_id: String,
        reason: String,
        outcome: ReconcileOutcome,
    },
    AuthRefreshed {
        rpc_id: Value,
        updates: Vec<(String, u64, Vec<ModelChoice>)>,
        has_available: bool,
    },
}

struct ConfigUpdatePayload {
    current_model: Option<String>,
    current_effort: String,
    current_mode: String,
    config_revision: u64,
    config_options: Value,
    auth_missing: bool,
}

/// 生产 stdio 入口：在 Tokio 阻塞池之外使用带 `poll` 取消检查的专用 OS 线程读取 stdin，
/// 确保父进程保持 stdin 打开时收到 `SIGTERM`/`SIGINT` 也能立即干净退出。
pub async fn serve_stdio(options: Options) -> Result<()> {
    let stop_stdin = Arc::new(AtomicBool::new(false));
    let (stdin_tx, stdin_rx) = mpsc::unbounded_channel::<Result<String, std::io::Error>>();
    let stop_flag = stop_stdin.clone();
    std::thread::Builder::new()
        .name("areal-acp-stdin".into())
        .spawn(move || read_stdin_cancellable(stdin_tx, stop_flag))?;

    let result = serve_lines(stdin_rx, tokio::io::stdout(), Backend::new(options)).await;
    stop_stdin.store(true, Ordering::Release);
    result
}

fn read_stdin_cancellable(
    tx: mpsc::UnboundedSender<Result<String, std::io::Error>>,
    stop: Arc<AtomicBool>,
) {
    let mut pending = Vec::<u8>::new();
    let mut chunk = [0u8; 8192];
    let mut pollfd = libc::pollfd {
        fd: libc::STDIN_FILENO,
        events: libc::POLLIN,
        revents: 0,
    };
    while !stop.load(Ordering::Acquire) {
        pollfd.revents = 0;
        let ready = unsafe { libc::poll(&mut pollfd, 1, 50) };
        if ready < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            let _ = tx.send(Err(err));
            return;
        }
        if ready == 0 {
            continue;
        }
        if pollfd.revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
            let n = unsafe {
                libc::read(
                    libc::STDIN_FILENO,
                    chunk.as_mut_ptr().cast::<libc::c_void>(),
                    chunk.len(),
                )
            };
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                let _ = tx.send(Err(err));
                return;
            }
            if n == 0 {
                if !pending.is_empty() {
                    let line = String::from_utf8_lossy(&pending).into_owned();
                    let _ = tx.send(Ok(line));
                }
                return;
            }
            pending.extend_from_slice(&chunk[..n as usize]);
            while let Some(pos) = pending.iter().position(|&b| b == b'\n') {
                let raw: Vec<u8> = pending.drain(..=pos).collect();
                match String::from_utf8(raw) {
                    Ok(line) => {
                        if tx.send(Ok(line)).is_err() {
                            return;
                        }
                    }
                    Err(e) => {
                        let _ =
                            tx.send(Err(std::io::Error::new(std::io::ErrorKind::InvalidData, e)));
                        return;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
pub async fn serve_io_with_backend<R, W>(reader: R, writer: W, backend: Arc<Backend>) -> Result<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    use tokio::io::{AsyncBufReadExt, BufReader};
    let (stdin_tx, stdin_rx) = mpsc::unbounded_channel::<Result<String, std::io::Error>>();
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
    let result = serve_lines(stdin_rx, writer, backend).await;
    reader_task.abort();
    result
}

async fn serve_lines<W>(
    mut stdin_rx: mpsc::UnboundedReceiver<Result<String, std::io::Error>>,
    mut writer: W,
    backend: Arc<Backend>,
) -> Result<()>
where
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

    let (internal_tx, mut internal_rx) = mpsc::unbounded_channel::<InternalEvent>();
    let (session_op_tx, mut session_op_rx) = mpsc::unbounded_channel::<SessionOpOutcome>();
    let mut sessions: HashMap<String, SessionState> = HashMap::new();
    let mut in_flight_resumes: HashSet<String> = HashSet::new();
    let mut pending_reverse: HashMap<String, PendingReverseRequest> = HashMap::new();
    let mut unresolved_turns: Vec<UnresolvedTurn> = Vec::new();
    let mut unresolved_admissions: Vec<(String, String, String)> = Vec::new();
    let mut client_supports_elicitation_form = false;
    let mut stdin_closed = false;
    let mut in_flight_auth: usize = 0;
    let reverse_seq = AtomicU64::new(1);
    let mut next_conn_gen: u64 = 1;

    let mut sigterm =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).ok();

    loop {
        if stdin_closed && in_flight_auth == 0 {
            break;
        }
        let deadline = pending_reverse
            .values()
            .filter_map(|req| req.deadline)
            .min();
        tokio::select! {
            biased;
            _ = async { if let Some(at) = deadline { tokio::time::sleep_until(at).await; } }, if deadline.is_some() => {
                for (_,req) in pending_reverse.extract_if(|_,req| req.deadline.is_some_and(|at| at <= tokio::time::Instant::now())) {
                    handle_reverse_response(&sessions,req,&Value::Null,&internal_tx);
                }
            }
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
            incoming = stdin_rx.recv(), if !stdin_closed => {
                let Some(line_res) = incoming else {
                    stdin_closed = true;
                    continue;
                };
                let Ok(line) = line_res else {
                    stdin_closed = true;
                    continue;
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
                if frame.get("method").is_none() {
                    if let Some(id_key) = frame.get("id").and_then(id_to_key)
                        && let Some(pending) = pending_reverse.remove(&id_key)
                    {
                        handle_reverse_response(&sessions, pending, &frame, &internal_tx);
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
                                protocol::initialize_result(&params["clientCapabilities"], backend.options.config.as_deref(),backend.service_home_override().as_deref()),
                            ));
                        }
                    }
                    "initialized" | "notifications/initialized" => {}
                    "authenticate" => {
                        if let Some(id) = id {
                            if sessions.is_empty() {
                                let has_available = check_offline_auth_available(&backend);
                                if has_available {
                                    let _ = out_tx.send(protocol::jsonrpc_result(id, json!({})));
                                } else {
                                    let _ = out_tx.send(protocol::jsonrpc_error(
                                        id,
                                        protocol::ERR_AUTH_REQUIRED,
                                        protocol::AUTH_GUIDANCE,
                                        Some(protocol::auth_required_data()),
                                    ));
                                }
                            } else {
                                in_flight_auth += 1;
                                spawn_authenticate(
                                    backend.clone(),
                                    &sessions,
                                    id,
                                    internal_tx.clone(),
                                );
                            }
                        }
                    }
                    "session/new" => {
                        if let Some(id) = id {
                            session_ops::spawn_session_new(
                                backend.clone(),
                                id,
                                params,
                                session_op_tx.clone(),
                            );
                        }
                    }
                    "session/resume" | "session/load" => {
                        if let Some(id) = id {
                            let Some(session_id) = params["sessionId"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                            else {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    id,
                                    protocol::ERR_INVALID_PARAMS,
                                    "sessionId is required",
                                    None,
                                ));
                                continue;
                            };
                            // 禁止在会话活动/关闭中或并发恢复期间用重复 resume 覆盖当前连接与泵。
                            if sessions.get(&session_id).is_some_and(SessionState::is_busy)
                                || !in_flight_resumes.insert(session_id.clone())
                            {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    id,
                                    protocol::ERR_INVALID_REQUEST,
                                    format!("Session '{session_id}' is busy; wait for the active turn or close it first"),
                                    Some(json!({"code": "session_busy", "sessionId": session_id})),
                                ));
                                continue;
                            }
                            session_ops::spawn_session_resume(
                                backend.clone(),
                                id,
                                session_id,
                                params,
                                session_op_tx.clone(),
                            );
                        }
                    }
                    "session/fork" => {
                        if let Some(id) = id {
                            let warm = params["sessionId"]
                                .as_str()
                                .and_then(|sid| sessions.get(sid))
                                .map(|s| WarmForkContext {
                                    cwd: s.cwd.clone(),
                                    data_dir: s.data_dir.clone(),
                                    current_model: s.current_model.clone(),
                                    last_completed_turn_id: s.last_completed_turn_id.clone(),
                                });
                            session_ops::spawn_session_fork(
                                backend.clone(),
                                warm,
                                id,
                                params,
                                session_op_tx.clone(),
                            );
                        }
                    }
                    "session/close" | "session/delete" => {
                        if let Some(id) = id {
                            let is_delete = method == "session/delete";
                            let Some(session_id) = params["sessionId"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .map(str::to_owned)
                            else {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    id,
                                    protocol::ERR_INVALID_PARAMS,
                                    "sessionId is required",
                                    None,
                                ));
                                continue;
                            };
                            if let Some(state) = sessions.get_mut(&session_id) {
                                if state.closing.is_some() {
                                    let _ = out_tx.send(protocol::jsonrpc_error(
                                        id,
                                        protocol::ERR_INVALID_REQUEST,
                                        format!("Session '{session_id}' is already closing"),
                                        None,
                                    ));
                                    continue;
                                }
                                cancel_approvals(&mut pending_reverse, &session_id, state, &internal_tx);
                                // 保留原连接直到中断确认与原 Prompt 唯一结算。
                                if let Some(active) = state.active_prompt.as_mut() {
                                    state.closing = Some(ClosingState {
                                        rpc_id: id,
                                        is_delete,
                                        dispatched: false,
                                    });
                                    active.cancel_requested = true;
                                    if let Some(turn_id) = active.turn_id.clone()
                                        && active.pending_settlement.is_none()
                                    {
                                        spawn_interrupt(
                                            state.rpc.clone(),
                                            session_id,
                                            state.conn_gen,
                                            turn_id,
                                            internal_tx.clone(),
                                        );
                                    }
                                    continue;
                                }
                                if state.active_compaction.is_some() {
                                    // Core 手动压缩不支持中途取消；立即明确拒绝关闭而不是挂满 65 秒，保留当前压缩归属。
                                    let _ = out_tx.send(protocol::jsonrpc_error(
                                        id,
                                        protocol::ERR_INTERNAL,
                                        "Manual compaction cannot be cancelled mid-flight; wait for compaction to settle before closing",
                                        Some(json!({
                                            "code": "compaction_in_progress",
                                            "sessionId": session_id,
                                        })),
                                    ));
                                    continue;
                                }
                                // 保持关闭代际留在 sessions 表直到 closeResources/archive 完成，防止重叠 resume 撞上旧关闭回调。
                                state.closing = Some(ClosingState {
                                    rpc_id: id.clone(),
                                    is_delete,
                                    dispatched: true,
                                });
                                session_ops::spawn_close_or_delete_open(
                                    backend.clone(),
                                    state.rpc.clone(),
                                    session_id,
                                    state.conn_gen,
                                    id,
                                    is_delete,
                                    session_op_tx.clone(),
                                );
                            } else if is_delete {
                                // 会话已关闭不在内存表：通过持久索引重连并向 Core 确认归档，禁止静默返回成功。
                                session_ops::spawn_delete_indexed(
                                    backend.clone(),
                                    session_id,
                                    id,
                                    session_op_tx.clone(),
                                );
                            } else {
                                let _ = out_tx.send(protocol::jsonrpc_result(id, json!({})));
                            }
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
                            if let Some(state) = sessions.get_mut(session_id) {
                                cancel_approvals(&mut pending_reverse, session_id, state, &internal_tx);
                                if let Some(active) = state.active_prompt.as_mut() {
                                    active.cancel_requested = true;
                                    if let Some(turn_id) = active.turn_id.clone()
                                        && active.pending_settlement.is_none()
                                    {
                                        spawn_interrupt(
                                            state.rpc.clone(),
                                            session_id.to_owned(),
                                            state.conn_gen,
                                            turn_id,
                                            internal_tx.clone(),
                                        );
                                    }
                                } else if state.active_compaction.is_some() {
                                    // Core `areal/context/compact` 当前不支持单操作中断，记录提示但绝不谎报已提交压缩为 cancelled。
                                    eprintln!(
                                        "AReaL ACP: session/cancel received during non-cancellable compaction on {session_id}"
                                    );
                                }
                            }
                            // 若此前连接在已知 Turn 中途断开并保留了未清理归属，收到 cancel 时重连并中断该 Turn。
                            let matching: Vec<UnresolvedTurn> = unresolved_turns
                                .extract_if(.., |u| u.session_id == session_id)
                                .collect();
                            for item in matching {
                                let backend_clone = backend.clone();
                                tokio::spawn(async move {
                                    if let Ok(reconn) = backend_clone
                                        .reattach_workspace(&item.session_id, &item.cwd, &item.data_dir)
                                        .await
                                    {
                                        if let Err(err) = interrupt_admitted_turn(
                                            &reconn.rpc,
                                            &item.session_id,
                                            &item.turn_id,
                                        )
                                        .await
                                        {
                                            eprintln!(
                                                "AReaL ACP: cancel reconnect interrupt failed ({}/{}): {err}",
                                                item.session_id, item.turn_id
                                            );
                                        }
                                        backend_clone.release_workspace_binding(&reconn.data_dir).await;
                                    }
                                });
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
            op = session_op_rx.recv() => {
                let Some(op) = op else {
                    break;
                };
                match op {
                    SessionOpOutcome::Created { rpc_id, key_hint, result } => {
                        if let Some(key) = key_hint {
                            in_flight_resumes.remove(&key);
                        }
                        match result {
                            Ok(payload) => {
                                let session_id = payload.session_id.clone();
                                if sessions.get(&session_id).is_some_and(SessionState::is_busy) {
                                    backend.release_workspace_binding(&payload.data_dir).await;
                                    let _ = out_tx.send(protocol::jsonrpc_error(
                                        rpc_id,
                                        protocol::ERR_INVALID_REQUEST,
                                        format!("Session '{session_id}' became busy during resume"),
                                        Some(json!({"code": "session_busy", "sessionId": session_id})),
                                    ));
                                    continue;
                                }
                                let conn_gen = next_conn_gen;
                                next_conn_gen += 1;
                                let event_pump = spawn_core_event_pump(
                                    session_id.clone(),
                                    conn_gen,
                                    payload.events,
                                    internal_tx.clone(),
                                );
                                let state = SessionState {
                                    conn_gen,
                                    cwd: payload.cwd,
                                    data_dir: payload.data_dir,
                                    rpc: payload.rpc,
                                    event_pump,
                                    perm_caps: payload.perm_caps,
                                    mode_caps: backend.mode_caps(payload.perm_caps),
                                    approval_mode: backend.options.approval_mode,
                                    policy_blocked: false,
                                    bounded_retry_enforced: payload.bounded_retry_enforced,
                                    models: payload.models,
                                    current_model: payload.current_model,
                                    current_effort: payload.current_effort,
                                    current_mode: payload.current_mode,
                                    config_revision: payload.config_revision,
                                    config_options: payload.config_options,
                                    append_instructions: payload.append_instructions,
                                    auth_missing: payload.auth_missing,
                                    last_completed_turn_id: payload.last_completed_turn_id,
                                    active_prompt: None,
                                    active_compaction: None,
                                    pending_reply_first_compactions: VecDeque::new(),
                                    closing: None,
                                    seen_interactions: BTreeSet::new(),
                                };
                                let response = json!({
                                    "sessionId": session_id,
                                    "configOptions": state.config_options_json(),
                                    "models": state.models_state_json(),
                                });
                                if let Some(old) = sessions.insert(session_id.clone(), state) {
                                    let old_gen = old.conn_gen;
                                    pending_reverse.retain(|_, req| {
                                        !(req.session_id == session_id && req.conn_gen == old_gen)
                                    });
                                    old.event_pump.abort();
                                    backend.release_workspace_binding(&old.data_dir).await;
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
                        }
                    }
                    SessionOpOutcome::Closed {
                        rpc_id,
                        session_id,
                        conn_gen,
                        result,
                    } => {
                        match result {
                            Ok(()) => {
                                // 仅清理与本次关闭代际匹配的会话与待决反向请求，绝不误伤新代际连接。
                                if let Some(expected_gen) = conn_gen {
                                    pending_reverse.retain(|_, req| {
                                        !(req.session_id == session_id
                                            && req.conn_gen == expected_gen)
                                    });
                                    if sessions
                                        .get(&session_id)
                                        .is_some_and(|s| s.conn_gen == expected_gen)
                                        && let Some(removed) = sessions.remove(&session_id)
                                    {
                                        removed.event_pump.abort();
                                        backend.release_workspace_binding(&removed.data_dir).await;
                                    }
                                }
                                let _ = out_tx.send(protocol::jsonrpc_result(rpc_id, json!({})));
                            }
                            Err(err) => {
                                if let Some(expected_gen) = conn_gen
                                    && let Some(state) = sessions.get_mut(&session_id)
                                    && state.conn_gen == expected_gen
                                {
                                    state.closing = None;
                                }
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
            event = internal_rx.recv() => {
                let Some(event) = event else {
                    break;
                };
                match event {
                    InternalEvent::TurnStarted {
                        session_id,
                        conn_gen,
                        rpc_id,
                        uncertain_transport,
                        result,
                    } => {
                        let mut buffered_to_replay = Vec::new();
                        let mut finish_close = false;
                        if let Some(state) = sessions.get_mut(&session_id)
                            && state.conn_gen == conn_gen
                        {
                            match result {
                                Ok(turn_id) => {
                                    if let Some(active) = state.active_prompt.as_mut()
                                        && active.rpc_id == rpc_id
                                    {
                                        active.turn_id = Some(turn_id.clone());
                                        active.start_task = None;
                                        buffered_to_replay =
                                            std::mem::take(&mut active.buffered_events);
                                        if active.cancel_requested
                                            && active.pending_settlement.is_none()
                                        {
                                            spawn_interrupt(
                                                state.rpc.clone(),
                                                session_id.clone(),
                                                conn_gen,
                                                turn_id,
                                                internal_tx.clone(),
                                            );
                                        }
                                    }
                                }
                                Err(err) => {
                                    if let Some(active) = state.active_prompt.as_mut()
                                        && active.rpc_id == rpc_id
                                        && active.pending_settlement.is_none()
                                        && !active.reconciling_disconnect
                                    {
                                        if uncertain_transport {
                                            // 传输断连/超时早于 CoreDisconnected 到达时，同样通过原 requestId 对账 areal/request/read！
                                            active.reconciling_disconnect = true;
                                            let rpc = state.rpc.clone();
                                            let backend_clone = backend.clone();
                                            let cwd = state.cwd.clone();
                                            let data_dir = state.data_dir.clone();
                                            let sid = session_id.clone();
                                            let req_id = active.start_request_id.clone();
                                            let reason_clone = err.message;
                                            let tx = internal_tx.clone();
                                            tokio::spawn(async move {
                                                let outcome = reconcile_turn_admission(
                                                    &rpc,
                                                    &backend_clone,
                                                    &cwd,
                                                    &data_dir,
                                                    &sid,
                                                    &req_id,
                                                )
                                                .await;
                                                let _ = tx.send(InternalEvent::AdmissionReconciled {
                                                    session_id: sid,
                                                    conn_gen,
                                                    rpc_id,
                                                    request_id: req_id,
                                                    reason: reason_clone,
                                                    outcome,
                                                });
                                            });
                                        } else {
                                            state.active_prompt = None;
                                            let _ = out_tx.send(protocol::jsonrpc_error(
                                                rpc_id,
                                                err.code,
                                                err.message,
                                                err.data,
                                            ));
                                            finish_close = state.closing.is_some();
                                        }
                                    }
                                }
                            }
                        }
                        for buffered in buffered_to_replay {
                            handle_core_event(
                                &mut sessions,
                                &mut pending_reverse,
                                &reverse_seq,
                                client_supports_elicitation_form,
                                &session_id,
                                conn_gen,
                                &buffered,
                                &out_tx,
                                &internal_tx,
                            );
                        }
                        if finish_close {
                            finalize_pending_close(
                                &backend,
                                &mut sessions,
                                &session_id,
                                &session_op_tx,
                            );
                        }
                    }
                    InternalEvent::ConfigUpdated { session_id, conn_gen, rpc_id, result } => match result {
                        Ok(payload) => {
                            if let Some(state) = sessions.get_mut(&session_id)
                                && state.conn_gen == conn_gen
                            {
                                if payload.config_revision < state.config_revision || state.policy_blocked && payload.config_revision == state.config_revision {
                                    let _ = out_tx.send(protocol::jsonrpc_error(rpc_id, protocol::ERR_SESSION_ERROR, "Configuration superseded", None));
                                    continue;
                                }
                                state.policy_blocked = false;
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
                        conn_gen,
                        rpc_id,
                        turn_id,
                        usage,
                        response,
                    } => {
                        let mut should_emit = false;
                        let mut finish_close = false;
                        if let Some(state) = sessions.get_mut(&session_id)
                            && state.conn_gen == conn_gen
                        {
                            if let Some(tid) = turn_id {
                                state.last_completed_turn_id = Some(tid);
                            }
                            if state
                                .active_prompt
                                .as_ref()
                                .is_some_and(|a| a.rpc_id == rpc_id)
                            {
                                state.active_prompt = None;
                                should_emit = true;
                                finish_close = state.closing.is_some();
                            }
                        }
                        pending_reverse.retain(|_, req| {
                            !(req.session_id == session_id && req.conn_gen == conn_gen)
                        });
                        if should_emit {
                            if let Some((used, size)) = usage {
                                let _ =
                                    out_tx.send(protocol::usage_update(&session_id, used, size));
                            }
                            let _ = out_tx.send(response);
                        }
                        if finish_close {
                            finalize_pending_close(
                                &backend,
                                &mut sessions,
                                &session_id,
                                &session_op_tx,
                            );
                        }
                    }
                    InternalEvent::CompactFinished { session_id, conn_gen, rpc_id, result } => {
                        let mut finish_close = false;
                        let cmp = sessions
                            .get_mut(&session_id)
                            .filter(|s| s.conn_gen == conn_gen)
                            .and_then(|s| {
                                let taken = s
                                    .active_compaction
                                    .as_ref()
                                    .is_some_and(|c| c.rpc_id == rpc_id)
                                    .then(|| s.active_compaction.take())
                                    .flatten();
                                // 仅当 RPC 成功且回执先于广播事件到达时登记本次操作 ID 以吸收同次晚到广播；
                                // 被 Core 拒绝的 /compact 绝不递增抑制队列，防止误吞后续自动压缩事件。
                                if result.is_ok()
                                    && let Some(ref c) = taken
                                    && !c.emitted_update
                                {
                                    s.pending_reply_first_compactions
                                        .push_back(c.compaction_id.clone());
                                }
                                finish_close = taken.is_some() && s.closing.is_some();
                                taken
                            });
                        if let Some(cmp) = cmp {
                            match result {
                                Ok(value) => {
                                    if !cmp.emitted_update {
                                        let _ = out_tx.send(protocol::compaction_update(
                                            &session_id,
                                            &cmp.compaction_id,
                                            "completed",
                                            &value,
                                        ));
                                    }
                                    // Core 压缩已提交，绝不伪装成 cancelled；如实回报 end_turn。
                                    let _ = out_tx.send(protocol::jsonrpc_result(
                                        rpc_id,
                                        json!({"stopReason": "end_turn"}),
                                    ));
                                }
                                Err(err) => {
                                    if !cmp.emitted_update {
                                        let _ = out_tx.send(protocol::compaction_update(
                                            &session_id,
                                            &cmp.compaction_id,
                                            "failed",
                                            &json!({}),
                                        ));
                                    }
                                    let _ = out_tx.send(protocol::jsonrpc_error(
                                        rpc_id,
                                        err.code,
                                        err.message,
                                        err.data,
                                    ));
                                }
                            }
                        }
                        if finish_close {
                            finalize_pending_close(
                                &backend,
                                &mut sessions,
                                &session_id,
                                &session_op_tx,
                            );
                        }
                    }
                    InternalEvent::ReverseRespondFailed {
                        session_id,
                        conn_gen,
                        turn_id,
                        error,
                    } => {
                        eprintln!("AReaL ACP: interaction respond rejected: {error}");
                        if let Some(state) = sessions.get_mut(&session_id)
                            && state.conn_gen == conn_gen
                            && let Some(active) = state.active_prompt.as_mut()
                            && active.turn_id.as_deref() == Some(turn_id.as_str())
                            && active.pending_settlement.is_none()
                        {
                            // 若用户已取消且在途回答因取消竞态被拒，保留取消语义，不改写为参数错误。
                            if active.cancel_requested {
                                continue;
                            }
                            // 保留 active_prompt 归属直至 Core 通过中断与 turn/completed 确认终止，
                            // 避免中断未决前丢弃所有权导致后续取消或 EOF 清理漏掉活动 Turn。
                            active.respond_rejection = Some(error);
                            spawn_interrupt(
                                state.rpc.clone(),
                                session_id.clone(),
                                conn_gen,
                                turn_id,
                                internal_tx.clone(),
                            );
                        }
                    }
                    InternalEvent::InterruptOutcome {
                        session_id,
                        conn_gen,
                        turn_id,
                        result,
                    } => {
                        match result {
                            Ok(()) => {
                                // Core 确认受理中断后，清理该代际与轮次的待决反向请求。
                                pending_reverse.retain(|_, req| {
                                    !(req.session_id == session_id
                                        && req.conn_gen == conn_gen
                                        && req.turn_id == turn_id)
                                });
                            }
                            Err(error) => {
                                eprintln!(
                                    "AReaL ACP: turn/interrupt rejected for {session_id}/{turn_id}: {error}"
                                );
                                if let Some(state) = sessions.get_mut(&session_id)
                                    && state.conn_gen == conn_gen
                                    && let Some(active) = state.active_prompt.as_mut()
                                    && active.turn_id.as_deref() == Some(turn_id.as_str())
                                {
                                    // Core 拒绝了中断：清除陈旧 cancel_requested，避免后续真正失败的 Turn 被误报成 cancelled。
                                    active.cancel_requested = false;
                                    // 若有挂起的 session/close 或 session/delete 等待该中断，立即回报明确错误并保留活动 Turn 所有权。
                                    if let Some(closing) =
                                        state.closing.as_ref().filter(|c| !c.dispatched)
                                    {
                                        let close_rpc_id = closing.rpc_id.clone();
                                        state.closing = None;
                                        let _ = out_tx.send(protocol::jsonrpc_error(
                                            close_rpc_id,
                                            protocol::ERR_INTERNAL,
                                            format!(
                                                "Failed to interrupt active turn before close: {error}"
                                            ),
                                            Some(json!({
                                                "code": "interrupt_failed",
                                                "sessionId": session_id,
                                                "turnId": turn_id,
                                            })),
                                        ));
                                    }
                                }
                            }
                        }
                    }
                    InternalEvent::AdmissionReconciled {
                        session_id,
                        conn_gen,
                        rpc_id,
                        request_id,
                        reason,
                        outcome,
                    } => {
                        let mut finish_close = false;
                        let session_meta = sessions
                            .get(&session_id)
                            .filter(|s| {
                                s.conn_gen == conn_gen
                                    && s.active_prompt
                                        .as_ref()
                                        .is_some_and(|a| a.rpc_id == rpc_id)
                            })
                            .map(|s| (s.cwd.clone(), s.data_dir.clone(), s.closing.is_some()));
                        if let Some((cwd, data_dir, has_closing)) = session_meta {
                            match outcome {
                                ReconcileOutcome::Admitted(turn_id, reconnect_rpc, release_dir) => {
                                    // 仅在统一中断路径执行并检查结果后再结算/移交归属；中断被拒绝不静默丢弃。
                                    let int_res = interrupt_admitted_turn(
                                        &reconnect_rpc,
                                        &session_id,
                                        &turn_id,
                                    )
                                    .await;
                                    if let Some(dir) = release_dir {
                                        backend.release_workspace_binding(&dir).await;
                                    }
                                    if let Some(state) = sessions.get_mut(&session_id)
                                        && state.conn_gen == conn_gen
                                    {
                                        state.active_prompt = None;
                                    }
                                    match int_res {
                                        Ok(()) => {
                                            let _ = out_tx.send(protocol::jsonrpc_error(
                                                rpc_id,
                                                protocol::ERR_INTERNAL,
                                                format!("Core connection closed after turn admission: {reason}"),
                                                Some(json!({
                                                    "code": "core_disconnected",
                                                    "permanent": false,
                                                    "requestId": request_id,
                                                    "turnId": turn_id,
                                                    "interrupted": true,
                                                })),
                                            ));
                                            finish_close = has_closing;
                                        }
                                        Err(int_err) => {
                                            eprintln!(
                                                "AReaL ACP: interrupt failed after admission recovery (sessionId={session_id}, turnId={turn_id}, requestId={request_id}): {int_err}"
                                            );
                                            unresolved_turns.push(UnresolvedTurn {
                                                session_id: session_id.clone(),
                                                cwd,
                                                data_dir,
                                                turn_id: turn_id.clone(),
                                                request_id: request_id.clone(),
                                            });
                                            let _ = out_tx.send(protocol::jsonrpc_error(
                                                rpc_id,
                                                protocol::ERR_INTERNAL,
                                                format!("Failed to interrupt admitted turn after disconnect: {int_err}"),
                                                Some(json!({
                                                    "code": "interrupt_failed",
                                                    "permanent": false,
                                                    "sessionId": session_id,
                                                    "requestId": request_id,
                                                    "turnId": turn_id,
                                                })),
                                            ));
                                            if has_closing
                                                && let Some(state) = sessions.get_mut(&session_id)
                                                && state.conn_gen == conn_gen
                                                && let Some(closing) =
                                                    state.closing.take().filter(|c| !c.dispatched)
                                            {
                                                let _ = out_tx.send(protocol::jsonrpc_error(
                                                    closing.rpc_id,
                                                    protocol::ERR_INTERNAL,
                                                    format!("Failed to interrupt active turn before close: {int_err}"),
                                                    Some(json!({
                                                        "code": "interrupt_failed",
                                                        "sessionId": session_id,
                                                        "turnId": turn_id,
                                                    })),
                                                ));
                                            }
                                        }
                                    }
                                }
                                ReconcileOutcome::Unknown(detail) => {
                                    if let Some(state) = sessions.get_mut(&session_id)
                                        && state.conn_gen == conn_gen
                                    {
                                        state.active_prompt = None;
                                    }
                                    eprintln!(
                                        "AReaL ACP: turn admission unresolved after disconnect (sessionId={session_id}, requestId={request_id}): {detail}"
                                    );
                                    unresolved_admissions.push((
                                        session_id.clone(),
                                        request_id.clone(),
                                        detail.clone(),
                                    ));
                                    let _ = out_tx.send(protocol::jsonrpc_error(
                                        rpc_id,
                                        protocol::ERR_INTERNAL,
                                        format!("Core connection closed with unresolved turn admission: {detail}"),
                                        Some(json!({
                                            "code": "admission_unknown",
                                            "permanent": false,
                                            "sessionId": session_id,
                                            "requestId": request_id,
                                        })),
                                    ));
                                    finish_close = has_closing;
                                }
                            }
                        }
                        if finish_close {
                            finalize_pending_close(
                                &backend,
                                &mut sessions,
                                &session_id,
                                &session_op_tx,
                            );
                        }
                    }
                    InternalEvent::AuthRefreshed {
                        rpc_id,
                        updates,
                        has_available,
                    } => {
                        in_flight_auth = in_flight_auth.saturating_sub(1);
                        for (sid, conn_gen, models) in updates {
                            if let Some(state) = sessions.get_mut(&sid)
                                && state.conn_gen == conn_gen
                            {
                                state.models = models;
                                state.auth_missing = !state.models.iter().any(|m| m.available);
                                let cfg = state.config_options_json();
                                let _ = out_tx.send(protocol::session_update(
                                    &sid,
                                    json!({
                                        "sessionUpdate": "config_option_update",
                                        "configOptions": cfg,
                                    }),
                                ));
                            }
                        }
                        if has_available {
                            let _ = out_tx.send(protocol::jsonrpc_result(rpc_id, json!({})));
                        } else {
                            let _ = out_tx.send(protocol::jsonrpc_error(
                                rpc_id,
                                protocol::ERR_AUTH_REQUIRED,
                                protocol::AUTH_GUIDANCE,
                                Some(protocol::auth_required_data()),
                            ));
                        }
                    }
                    InternalEvent::CoreDisconnected {
                        session_id,
                        conn_gen,
                        reason,
                    } => {
                        pending_reverse.retain(|_, req| {
                            !(req.session_id == session_id && req.conn_gen == conn_gen)
                        });
                        let mut finish_close = false;
                        if let Some(state) = sessions.get_mut(&session_id)
                            && state.conn_gen == conn_gen
                        {
                            if let Some(active) = state.active_prompt.as_mut() {
                                if let Some(settlement) = active.pending_settlement.take() {
                                    // turn/completed 已收到但可选 usage 查询期间断连：丢弃可选 usage，立即发出唯一终态回复，绝不挂死客户端。
                                    if let Some(tid) = settlement.turn_id {
                                        state.last_completed_turn_id = Some(tid);
                                    }
                                    state.active_prompt = None;
                                    let _ = out_tx.send(settlement.response);
                                    finish_close = state.closing.is_some();
                                } else if active.turn_id.is_none() && !active.reconciling_disconnect {
                                    // 准入回执丢失：通过原 requestId 对账 Core，必要时重连查询 areal/request/read。
                                    active.reconciling_disconnect = true;
                                    let rpc = state.rpc.clone();
                                    let backend_clone = backend.clone();
                                    let cwd = state.cwd.clone();
                                    let data_dir = state.data_dir.clone();
                                    let sid = session_id.clone();
                                    let rpc_id = active.rpc_id.clone();
                                    let req_id = active.start_request_id.clone();
                                    let reason_clone = reason.clone();
                                    let tx = internal_tx.clone();
                                    tokio::spawn(async move {
                                        let outcome = reconcile_turn_admission(
                                            &rpc,
                                            &backend_clone,
                                            &cwd,
                                            &data_dir,
                                            &sid,
                                            &req_id,
                                        )
                                        .await;
                                        let _ = tx.send(InternalEvent::AdmissionReconciled {
                                            session_id: sid,
                                            conn_gen,
                                            rpc_id,
                                            request_id: req_id,
                                            reason: reason_clone,
                                            outcome,
                                        });
                                    });
                                } else if !active.reconciling_disconnect {
                                    // 已准入 Turn 在完成前断连：保留已知 turnId 归属（取消/关闭中立即重连中断，否则登记到 unresolved_turns 供后续 cancel/EOF 清理）。
                                    if (active.cancel_requested || state.closing.is_some())
                                        && let Some(turn_id) = active.turn_id.clone()
                                    {
                                        active.reconciling_disconnect = true;
                                        let backend_clone = backend.clone();
                                        let cwd = state.cwd.clone();
                                        let data_dir = state.data_dir.clone();
                                        let sid = session_id.clone();
                                        let rpc_id = active.rpc_id.clone();
                                        let req_id = active.start_request_id.clone();
                                        let reason_clone = reason.clone();
                                        let tx = internal_tx.clone();
                                        tokio::spawn(async move {
                                            let outcome = match tokio::time::timeout(
                                                Duration::from_secs(3),
                                                backend_clone.reattach_workspace(
                                                    &sid, &cwd, &data_dir,
                                                ),
                                            )
                                            .await
                                            {
                                                Ok(Ok(reconn)) => ReconcileOutcome::Admitted(
                                                    turn_id,
                                                    reconn.rpc,
                                                    Some(reconn.data_dir),
                                                ),
                                                Ok(Err(error)) => ReconcileOutcome::Unknown(
                                                    format!("reconnect failed: {error:#}"),
                                                ),
                                                Err(_) => ReconcileOutcome::Unknown(
                                                    "reconnect timed out".into(),
                                                ),
                                            };
                                            let _ = tx.send(InternalEvent::AdmissionReconciled {
                                                session_id: sid,
                                                conn_gen,
                                                rpc_id,
                                                request_id: req_id,
                                                reason: reason_clone,
                                                outcome,
                                            });
                                        });
                                    } else {
                                        let active = state.active_prompt.take().unwrap();
                                        if let Some(tid) = active.turn_id.clone() {
                                            unresolved_turns.push(UnresolvedTurn {
                                                session_id: session_id.clone(),
                                                cwd: state.cwd.clone(),
                                                data_dir: state.data_dir.clone(),
                                                turn_id: tid,
                                                request_id: active.start_request_id.clone(),
                                            });
                                        }
                                        let _ = out_tx.send(protocol::jsonrpc_error(
                                            active.rpc_id,
                                            protocol::ERR_INTERNAL,
                                            format!("Core connection closed during turn: {reason}"),
                                            Some(json!({
                                                "code": "core_disconnected",
                                                "permanent": false,
                                                "requestId": active.start_request_id,
                                                "turnId": active.turn_id,
                                            })),
                                        ));
                                        finish_close = state.closing.is_some();
                                    }
                                }
                            } else {
                                finish_close = state.closing.is_some();
                            }
                            if let Some(cmp) = state.active_compaction.take() {
                                let _ = out_tx.send(protocol::jsonrpc_error(
                                    cmp.rpc_id,
                                    protocol::ERR_INTERNAL,
                                    format!("Core connection closed during compaction: {reason}"),
                                    Some(json!({"code": "core_disconnected", "permanent": false})),
                                ));
                                finish_close = state.closing.is_some();
                            }
                        }
                        if finish_close {
                            finalize_pending_close(
                                &backend,
                                &mut sessions,
                                &session_id,
                                &session_op_tx,
                            );
                        }
                    }
                    InternalEvent::CoreEvent {
                        session_id,
                        conn_gen,
                        event,
                    } => {
                        handle_core_event(
                            &mut sessions,
                            &mut pending_reverse,
                            &reverse_seq,
                            client_supports_elicitation_form,
                            &session_id,
                            conn_gen,
                            &event,
                            &out_tx,
                            &internal_tx,
                        );
                    }
                }
            }
        }
    }

    // 优雅退出：使用统一中断与对账路径，绝不吞掉 Core 拒绝或未确认的 Turn 归属。
    let mut unresolved_shutdown_errors: Vec<String> = unresolved_admissions
        .into_iter()
        .map(|(sid, req_id, detail)| {
            format!("unresolved turn admission (sessionId={sid}, requestId={req_id}): {detail}")
        })
        .collect();

    for (session_id, state) in sessions.drain() {
        cancel_approvals(&mut pending_reverse, &session_id, &state, &internal_tx);
        if let Some(mut active) = state.active_prompt {
            let mut interrupt_target: Option<(String, RpcClient, Option<PathBuf>)> = active
                .turn_id
                .take()
                .map(|tid| (tid, state.rpc.clone(), None));
            if interrupt_target.is_none() {
                let outcome = if let Some(handle) = active.start_task.take() {
                    match tokio::time::timeout(Duration::from_secs(2), handle).await {
                        Ok(Ok(start_outcome)) => start_outcome,
                        Ok(Err(_)) | Err(_) => StartOutcome::Uncertain,
                    }
                } else {
                    StartOutcome::Uncertain
                };
                match outcome {
                    StartOutcome::Admitted(tid) => {
                        interrupt_target = Some((tid, state.rpc.clone(), None));
                    }
                    StartOutcome::Rejected => {}
                    StartOutcome::Uncertain => {
                        match reconcile_turn_admission(
                            &state.rpc,
                            &backend,
                            &state.cwd,
                            &state.data_dir,
                            &session_id,
                            &active.start_request_id,
                        )
                        .await
                        {
                            ReconcileOutcome::Admitted(tid, rpc, release_dir) => {
                                interrupt_target = Some((tid, rpc, release_dir));
                            }
                            ReconcileOutcome::Unknown(detail) => {
                                let msg = format!(
                                    "shutdown could not confirm turn admission (sessionId={session_id}, requestId={}): {detail}",
                                    active.start_request_id
                                );
                                eprintln!("AReaL ACP: {msg}");
                                unresolved_shutdown_errors.push(msg);
                            }
                        }
                    }
                }
            }
            if let Some((tid, rpc, release_dir)) = interrupt_target {
                if let Err(err) = interrupt_admitted_turn(&rpc, &session_id, &tid).await {
                    let msg = format!(
                        "shutdown turn/interrupt failed (sessionId={session_id}, turnId={tid}): {err}"
                    );
                    eprintln!("AReaL ACP: {msg}");
                    unresolved_shutdown_errors.push(msg);
                }
                if let Some(dir) = release_dir {
                    backend.release_workspace_binding(&dir).await;
                }
            }
        }
        state.event_pump.abort();
        backend.release_workspace_binding(&state.data_dir).await;
    }

    // 对此前断连或中断被拒保留的已知 Turn 归属再做一次重连清理，若仍失败则通过退出错误显式暴露。
    for item in unresolved_turns {
        match tokio::time::timeout(
            Duration::from_secs(3),
            backend.reattach_workspace(&item.session_id, &item.cwd, &item.data_dir),
        )
        .await
        {
            Ok(Ok(reconn)) => {
                if let Err(err) =
                    interrupt_admitted_turn(&reconn.rpc, &item.session_id, &item.turn_id).await
                {
                    let msg = format!(
                        "shutdown cleanup turn/interrupt failed (sessionId={}, turnId={}, requestId={}): {err}",
                        item.session_id, item.turn_id, item.request_id
                    );
                    eprintln!("AReaL ACP: {msg}");
                    unresolved_shutdown_errors.push(msg);
                }
                backend.release_workspace_binding(&reconn.data_dir).await;
            }
            Ok(Err(error)) => {
                let msg = format!(
                    "shutdown reconnect failed for unresolved turn (sessionId={}, turnId={}): {error:#}",
                    item.session_id, item.turn_id
                );
                eprintln!("AReaL ACP: {msg}");
                unresolved_shutdown_errors.push(msg);
            }
            Err(_) => {
                let msg = format!(
                    "shutdown reconnect timed out for unresolved turn (sessionId={}, turnId={})",
                    item.session_id, item.turn_id
                );
                eprintln!("AReaL ACP: {msg}");
                unresolved_shutdown_errors.push(msg);
            }
        }
    }

    let shutdown_res = backend.shutdown().await;
    drop(out_tx);
    let _ = tokio::time::timeout(Duration::from_secs(1), writer_task).await;
    shutdown_res?;
    if !unresolved_shutdown_errors.is_empty() {
        bail!(
            "ACP shutdown completed with unresolved turn cleanup: {}",
            unresolved_shutdown_errors.join("; ")
        );
    }
    Ok(())
}

/// 统一的 Turn 绑定中断路径：同时校验外层超时与 Core RPC 拒绝（`Ok(Err(...))`），绝不静默丢弃失败。
async fn interrupt_admitted_turn(
    rpc: &RpcClient,
    session_id: &str,
    turn_id: &str,
) -> Result<(), String> {
    match tokio::time::timeout(
        Duration::from_secs(2),
        rpc.call(
            "turn/interrupt",
            json!({"threadId": session_id, "turnId": turn_id}),
        ),
    )
    .await
    {
        Ok(Ok(_)) => Ok(()),
        Ok(Err(error)) => Err(format!("{error:#}")),
        Err(_) => Err("turn/interrupt timed out".into()),
    }
}

/// 依据 Core 错误契约区分显式拒绝与不确定状态（Storage / OperationOutcome / unknown）：
/// 仅当 Core 明确声明 `outcome.kind` 为 `rejected`/`noMutation` 或明确的非存储校验拒绝码时返回 true。
pub(super) fn is_explicit_core_rejection(error_text: &str) -> bool {
    let Some(json_str) = error_text.strip_prefix("Core: ") else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(json_str) else {
        return false;
    };
    if let Some(kind) = parsed.pointer("/data/outcome/kind").and_then(Value::as_str) {
        return matches!(kind, "rejected" | "noMutation");
    }
    if parsed
        .pointer("/data/recovery/kind")
        .and_then(Value::as_str)
        .is_some_and(|r| r != "none")
    {
        return false;
    }
    matches!(
        parsed["code"].as_i64(),
        Some(-32600 | -32601 | -32602 | -32001 | -32004 | -32009 | -32010)
    )
}

enum ReconcileOutcome {
    Admitted(String, RpcClient, Option<PathBuf>),
    Unknown(String),
}

/// 通过 `areal/request/read`（必要时通过 `reattach_workspace` 重连原服务）按原 `(threadId, requestId)` 精确对账 Turn 准入回执。
/// 依据 `docs/api/desktop.md`，空 `data` 表示未确认（`Unknown`），绝不视作已拒绝或跳过归属保留，也不从 `thread/read` 猜测外部 Turn。
async fn reconcile_turn_admission(
    rpc: &RpcClient,
    backend: &Arc<Backend>,
    cwd: &Path,
    data_dir: &Path,
    session_id: &str,
    request_id: &str,
) -> ReconcileOutcome {
    let query = json!({
        "threadId": session_id,
        "requestId": request_id,
    });
    let (active_rpc, release_dir) = match tokio::time::timeout(
        Duration::from_secs(2),
        rpc.call("areal/request/read", query.clone()),
    )
    .await
    {
        Ok(Ok(first_val)) => {
            if let Some(tid) = extract_admitted_turn_id(&first_val, session_id, request_id) {
                return ReconcileOutcome::Admitted(tid, rpc.clone(), None);
            }
            (rpc.clone(), None)
        }
        _ => match tokio::time::timeout(
            Duration::from_secs(3),
            backend.reattach_workspace(session_id, cwd, data_dir),
        )
        .await
        {
            Ok(Ok(reconnected)) => (reconnected.rpc, Some(reconnected.data_dir)),
            Ok(Err(error)) => {
                return ReconcileOutcome::Unknown(format!("reconnect failed: {error:#}"));
            }
            Err(_) => return ReconcileOutcome::Unknown("reconnect timed out".into()),
        },
    };

    // 对空回执做有界重读（覆盖第二连接在插件刷新/落盘前先读到空列表的竞态），若仍为空则保持 Unknown。
    let mut last_err: Option<String> = None;
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(80)).await;
        }
        match tokio::time::timeout(
            Duration::from_secs(2),
            active_rpc.call("areal/request/read", query.clone()),
        )
        .await
        {
            Ok(Ok(value)) => {
                if let Some(tid) = extract_admitted_turn_id(&value, session_id, request_id) {
                    return ReconcileOutcome::Admitted(tid, active_rpc, release_dir);
                }
                last_err = None;
            }
            Ok(Err(error)) => {
                last_err = Some(format!("{error:#}"));
                break;
            }
            Err(_) => {
                last_err = Some("areal/request/read timed out".into());
                break;
            }
        }
    }
    if let Some(dir) = release_dir {
        backend.release_workspace_binding(&dir).await;
    }
    ReconcileOutcome::Unknown(
        last_err
            .unwrap_or_else(|| "no durable receipt observed; turn admission unconfirmed".into()),
    )
}

fn extract_admitted_turn_id(value: &Value, session_id: &str, request_id: &str) -> Option<String> {
    value["data"].as_array()?.iter().find_map(|entry| {
        let req_matches = entry["requestId"].as_str() == Some(request_id);
        let thread_matches = entry["threadId"].as_str().is_none_or(|t| t == session_id);
        let method_matches = entry["method"]
            .as_str()
            .is_none_or(|m| m == "areal/turn/start");
        if req_matches && thread_matches && method_matches {
            entry
                .pointer("/result/turn/id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        } else {
            None
        }
    })
}

fn finalize_pending_close(
    backend: &Arc<Backend>,
    sessions: &mut HashMap<String, SessionState>,
    session_id: &str,
    session_op_tx: &mpsc::UnboundedSender<SessionOpOutcome>,
) {
    if let Some(state) = sessions.get_mut(session_id)
        && let Some(closing) = state.closing.as_mut()
        && !closing.dispatched
    {
        closing.dispatched = true;
        session_ops::spawn_close_or_delete_open(
            backend.clone(),
            state.rpc.clone(),
            session_id.to_owned(),
            state.conn_gen,
            closing.rpc_id.clone(),
            closing.is_delete,
            session_op_tx.clone(),
        );
    }
}

fn spawn_interrupt(
    rpc: RpcClient,
    thread_id: String,
    conn_gen: u64,
    turn_id: String,
    tx: mpsc::UnboundedSender<InternalEvent>,
) {
    tokio::spawn(async move {
        let result = interrupt_admitted_turn(&rpc, &thread_id, &turn_id).await;
        let _ = tx.send(InternalEvent::InterruptOutcome {
            session_id: thread_id,
            conn_gen,
            turn_id,
            result,
        });
    });
}

fn check_offline_auth_available(backend: &Backend) -> bool {
    let env = std::env::vars_os().collect();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let homedir = std::env::home_dir();
    crate::models::collect_models_with_service_home(
        &cwd,
        homedir.as_deref(),
        &env,
        backend.options.config.clone(),
        backend.service_home_override().as_deref(),
    )
    .map(|list| list.models.iter().any(|m| m.available))
    .unwrap_or(false)
}

fn spawn_authenticate(
    backend: Arc<Backend>,
    sessions: &HashMap<String, SessionState>,
    rpc_id: Value,
    tx: mpsc::UnboundedSender<InternalEvent>,
) {
    let open_sessions: Vec<(String, u64, RpcClient)> = sessions
        .iter()
        .map(|(sid, s)| (sid.clone(), s.conn_gen, s.rpc.clone()))
        .collect();
    tokio::spawn(async move {
        let mut updates = Vec::new();
        let mut any_live_available = false;
        for (sid, conn_gen, rpc) in &open_sessions {
            if let Ok(catalog) = rpc.call("areal/model/list", json!({})).await {
                let models = protocol::parse_model_catalog(&catalog);
                if models.iter().any(|m| m.available) {
                    any_live_available = true;
                }
                updates.push((sid.clone(), *conn_gen, models));
            }
        }
        let has_available = if !open_sessions.is_empty() {
            any_live_available
        } else {
            check_offline_auth_available(&backend)
        };
        let _ = tx.send(InternalEvent::AuthRefreshed {
            rpc_id,
            updates,
            has_available,
        });
    });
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
    conn_gen: u64,
    mut events: EventReceiver,
    tx: mpsc::UnboundedSender<InternalEvent>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if tx
                .send(InternalEvent::CoreEvent {
                    session_id: session_id.clone(),
                    conn_gen,
                    event,
                })
                .is_err()
            {
                break;
            }
        }
        let _ = tx.send(InternalEvent::CoreDisconnected {
            session_id,
            conn_gen,
            reason: "event stream ended".into(),
        });
    })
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

    if state.policy_blocked {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_SESSION_ERROR,
            "Thread permissions exceed ACP policy",
            None,
        ));
        return;
    }
    let mut next_model = state.current_model.clone();
    let mut next_effort = state.current_effort.clone();
    let mut next_mode = state.current_mode.clone();
    let mut next_auth_missing = state.auth_missing;
    let mut model_ref_override = None;
    let mut send_effort = false;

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
            if !found.available {
                let _ = out_tx.send(protocol::jsonrpc_error(
                    rpc_id,
                    protocol::ERR_AUTH_REQUIRED,
                    protocol::AUTH_GUIDANCE,
                    Some(protocol::auth_required_detail(&format!(
                        "Model '{}' is unavailable because its provider credential is missing",
                        found.id
                    ))),
                ));
                return;
            }
            next_model = Some(found.id.clone());
            next_auth_missing = false;
            model_ref_override = found.core_model_ref();
            // 切换模型时若当前 effort 不被新模型支持（或新模型不支持推理），在同一请求中自动重置为 default。
            if !found.supports_effort(&next_effort) {
                next_effort = "default".into();
                send_effort = true;
            }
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
            if let Some(model) = state.current_model_choice()
                && !model.supports_effort(&value)
            {
                let _ = out_tx.send(protocol::jsonrpc_error(
                    rpc_id,
                    protocol::ERR_INVALID_PARAMS,
                    format!(
                        "Model '{}' does not support reasoning_effort '{}'",
                        model.id, value
                    ),
                    Some(json!({"code": "unsupported_option"})),
                ));
                return;
            }
            next_effort = value;
            send_effort = true;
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
            if !state.mode_caps.supports_mode(&value) {
                let _ = out_tx.send(protocol::jsonrpc_error(
                    rpc_id,
                    protocol::ERR_INVALID_PARAMS,
                    format!(
                        "Permission mode '{value}' is not allowed by local policy or Core/Runtime"
                    ),
                    Some(json!({"code": "unsupported_option"})),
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
    let conn_gen = state.conn_gen;
    let perm_caps = state.perm_caps;
    let expected_revision = state.config_revision;
    let base_options = state.config_options.clone();
    let append = state.append_instructions.clone();
    let tx = internal_tx.clone();
    tokio::spawn(async move {
        let result = configure_thread(
            &rpc,
            ThreadConfigPatch {
                thread_id: &session_id,
                expected_revision,
                base_options: Some(&base_options),
                append_instructions: append.as_deref(),
                no_session_name: no_session_name.then_some(true),
                mode: &next_mode,
                perm_caps,
                model_ref: model_ref_override.as_ref(),
                reasoning_effort: send_effort.then_some(next_effort.as_str()),
            },
        )
        .await
        .map_err(RpcFailure::from_core)
        .map(|effective| {
            let eff_effort = effective["parameters"]["reasoningEffort"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    if send_effort {
                        next_effort
                    } else {
                        "default".into()
                    }
                });
            ConfigUpdatePayload {
                current_model: next_model,
                current_effort: eff_effort,
                current_mode: next_mode,
                config_revision: effective["revision"]
                    .as_u64()
                    .unwrap_or(expected_revision + 1),
                config_options: effective.get("options").cloned().unwrap_or(base_options),
                auth_missing: next_auth_missing,
            }
        });
        let _ = tx.send(InternalEvent::ConfigUpdated {
            session_id,
            conn_gen,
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
    if state.policy_blocked {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_SESSION_ERROR,
            "Thread permissions exceed ACP policy",
            None,
        ));
        return;
    }
    if state.is_busy() {
        let _ = out_tx.send(protocol::jsonrpc_error(
            rpc_id,
            protocol::ERR_INVALID_REQUEST,
            "Session is busy with an active prompt, compaction, or close operation",
            None,
        ));
        return;
    }

    if protocol::is_compact_command(prompt_blocks) {
        let compaction_id = uuid::Uuid::new_v4().to_string();
        state.active_compaction = Some(ActiveCompaction {
            rpc_id: rpc_id.clone(),
            compaction_id,
            emitted_update: false,
        });
        let rpc = state.rpc.clone();
        let conn_gen = state.conn_gen;
        let tx = internal_tx.clone();
        tokio::spawn(async move {
            let result = rpc
                .call("areal/context/compact", json!({"threadId": session_id}))
                .await
                .map_err(RpcFailure::from_core);
            let _ = tx.send(InternalEvent::CompactFinished {
                session_id,
                conn_gen,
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
            protocol::AUTH_GUIDANCE,
            Some(protocol::auth_required_data()),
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

    let start_request_id = uuid::Uuid::new_v4().to_string();
    let rpc = state.rpc.clone();
    let conn_gen = state.conn_gen;
    let expected_revision = state.config_revision;
    let tx = internal_tx.clone();
    let req_id_clone = start_request_id.clone();
    let sid_clone = session_id.clone();
    let rpc_id_clone = rpc_id.clone();
    let start_task = tokio::spawn(async move {
        let raw_res = rpc
            .call(
                "areal/turn/start",
                json!({
                    "requestId": req_id_clone,
                    "threadId": sid_clone,
                    "input": input,
                    "expectedConfigRevision": expected_revision,
                    "interactionMode": "interactive",
                }),
            )
            .await;
        let outcome = match &raw_res {
            Ok(value) => match value["turn"]["id"].as_str() {
                Some(tid) if !tid.is_empty() => StartOutcome::Admitted(tid.to_owned()),
                _ => StartOutcome::Rejected,
            },
            Err(error) => {
                // 仅当收到 Core 明确非存储/非未决的拒绝时判定为 Rejected；存储/未决错误及传输异常一律记为 Uncertain。
                let text = format!("{error:#}");
                if is_explicit_core_rejection(&text) {
                    StartOutcome::Rejected
                } else {
                    StartOutcome::Uncertain
                }
            }
        };
        let res = raw_res.map_err(RpcFailure::from_core).and_then(|value| {
            value["turn"]["id"]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| RpcFailure::internal("Core did not return a turn id"))
        });
        let uncertain_transport = matches!(outcome, StartOutcome::Uncertain);
        let _ = tx.send(InternalEvent::TurnStarted {
            session_id: sid_clone,
            conn_gen,
            rpc_id: rpc_id_clone,
            uncertain_transport,
            result: res,
        });
        outcome
    });

    state.active_prompt = Some(ActivePrompt {
        rpc_id,
        start_request_id,
        turn_id: None,
        start_task: Some(start_task),
        reconciling_disconnect: false,
        buffered_events: Vec::new(),
        cancel_requested: false,
        network_retry_exhausted: false,
        respond_rejection: None,
        pending_settlement: None,
    });
}

#[allow(clippy::too_many_arguments)]
fn handle_core_event(
    sessions: &mut HashMap<String, SessionState>,
    pending_reverse: &mut HashMap<String, PendingReverseRequest>,
    reverse_seq: &AtomicU64,
    client_supports_elicitation_form: bool,
    session_id: &str,
    conn_gen: u64,
    event: &Value,
    out_tx: &mpsc::UnboundedSender<Value>,
    internal_tx: &mpsc::UnboundedSender<InternalEvent>,
) {
    let Some(state) = sessions.get_mut(session_id) else {
        return;
    };
    if state.conn_gen != conn_gen {
        return;
    }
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

    // 线程级无 Turn 绑定事件先处理：配置同步、计划与上下文压缩。
    if params["threadId"].as_str() == Some(session_id) {
        match method {
            "areal/thread/configured" => {
                let cfg = &params["configuration"];
                if cfg.is_object() {
                    let Some(rev) = cfg["revision"].as_u64() else {
                        state.policy_blocked = true;
                        return;
                    };
                    if rev < state.config_revision {
                        return;
                    }
                    state.config_revision = rev;
                    let Some(mode) = confirmed_mode(cfg, state.perm_caps)
                        .filter(|mode| state.mode_caps.supports_mode(mode))
                    else {
                        state.policy_blocked = true;
                        return;
                    };
                    state.policy_blocked = false;
                    if let Some(opts) = cfg.get("options").filter(|v| v.is_object()) {
                        state.config_options = opts.clone();
                        state.append_instructions =
                            opts["appendInstructions"].as_str().map(str::to_owned);
                    }
                    if let Some(m) = format_effective_model(cfg) {
                        state.current_model = Some(m);
                    }
                    state.current_effort = cfg["parameters"]["reasoningEffort"]
                        .as_str()
                        .unwrap_or("default")
                        .to_owned();
                    state.current_mode = mode.to_owned();
                    let cfg_opts = state.config_options_json();
                    let _ = out_tx.send(protocol::session_update(
                        session_id,
                        json!({
                            "sessionUpdate": "config_option_update",
                            "configOptions": cfg_opts,
                        }),
                    ));
                }
                return;
            }
            "areal/plan/updated" => {
                let _ = out_tx.send(protocol::plan_update(session_id, &params["plan"]));
                return;
            }
            "areal/context/compacted" => {
                // 先按 FIFO 吸收之前“回执先于广播”的同次手动压缩延迟事件，防止把 A 操作的晚到事件错归给正在进行的 B 操作！
                if state.pending_reply_first_compactions.pop_front().is_some() {
                    return;
                }
                if let Some(cmp) = state.active_compaction.as_mut() {
                    if !cmp.emitted_update {
                        cmp.emitted_update = true;
                        let cid = cmp.compaction_id.clone();
                        let _ = out_tx.send(protocol::compaction_update(
                            session_id,
                            &cid,
                            "completed",
                            params,
                        ));
                    }
                } else {
                    let cid = uuid::Uuid::new_v4().to_string();
                    let _ = out_tx.send(protocol::compaction_update(
                        session_id,
                        &cid,
                        "completed",
                        params,
                    ));
                }
                return;
            }
            "areal/context/compactionFailed" => {
                if let Some(cmp) = state.active_compaction.as_mut() {
                    if !cmp.emitted_update {
                        cmp.emitted_update = true;
                        let cid = cmp.compaction_id.clone();
                        let _ = out_tx.send(protocol::compaction_update(
                            session_id, &cid, "failed", params,
                        ));
                    }
                } else {
                    let cid = uuid::Uuid::new_v4().to_string();
                    let _ = out_tx.send(protocol::compaction_update(
                        session_id, &cid, "failed", params,
                    ));
                }
                return;
            }
            _ => {}
        }
    }

    if method == "areal/interaction/resolved" {
        let resolved = &params["interaction"];
        pending_reverse.retain(|_, req| {
            !(req.session_id == session_id
                && req.conn_gen == conn_gen
                && resolved["threadId"] == session_id
                && resolved["turnId"] == req.turn_id
                && resolved["requestId"] == req.interaction["requestId"])
        });
        return;
    }

    // 仅处理属于本连接已准入活跃 Prompt 的事件；空闲观察者绝不拦截或中断其他客户端的交互与轮次。
    let Some(active) = state.active_prompt.as_mut() else {
        return;
    };
    if active.pending_settlement.is_some() {
        return;
    }

    // 若 turn/start 回执尚未到达，暂存属于本线程的事件，待回执确认 turnId 后严格过滤重放。
    let event_thread_id = if method == "areal/interaction/requested" {
        params["interaction"]["threadId"].as_str()
    } else {
        params["threadId"].as_str()
    };
    if event_thread_id != Some(session_id) {
        return;
    }
    let Some(admitted_turn_id) = active.turn_id.clone() else {
        if active.buffered_events.len() < 512 {
            active.buffered_events.push(event.clone());
        }
        return;
    };

    let event_turn_id = if method == "areal/interaction/requested" {
        params["interaction"]["turnId"].as_str()
    } else {
        params["turnId"]
            .as_str()
            .or_else(|| params["turn"]["id"].as_str())
    };
    if event_turn_id != Some(admitted_turn_id.as_str()) {
        return;
    }

    if method == "areal/interaction/requested" {
        let interaction = &params["interaction"];
        let Some(request_id) = interaction["requestId"].as_str() else {
            return;
        };
        if !state.seen_interactions.insert(request_id.to_owned()) {
            return;
        }
        if interaction["kind"] == "approval" {
            let deadline = PendingReverseRequest::approval_deadline(interaction);
            let request = PendingReverseRequest {
                session_id: session_id.into(),
                conn_gen,
                turn_id: admitted_turn_id,
                interaction: interaction.clone(),
                deadline: Some(deadline),
            };
            let valid = !active.cancel_requested
                && !state.policy_blocked
                && interaction["status"] == "pending"
                && !request_id.is_empty()
                && interaction["argumentsDigest"]
                    .as_str()
                    .is_some_and(|digest| !digest.is_empty())
                && deadline > tokio::time::Instant::now();
            if !valid || state.approval_mode != super::ApprovalMode::Ask {
                let decision = if valid
                    && state.approval_mode == super::ApprovalMode::Allow
                    && state.current_mode != "plan"
                    && (state.mode_caps.supports_mode("full-access")
                        || interaction["effectiveArguments"]
                            .get("permissionRequest")
                            .is_none())
                {
                    "allowOnce"
                } else {
                    "deny"
                };
                request.respond(state.rpc.clone(), decision, internal_tx.clone());
                return;
            }
            // ID 跨重连和进程重启不复用，标准客户端无需实现私有回显字段。
            let id = json!(format!("areal-req-{}", uuid::Uuid::new_v4()));
            pending_reverse.insert(id_to_key(&id).expect("string ID"), request);
            let _ = out_tx.send(protocol::jsonrpc_request(
                id,
                "session/request_permission",
                protocol::permission_request_params(session_id, interaction),
            ));
        } else if interaction["kind"] == "question" {
            if client_supports_elicitation_form {
                let seq = reverse_seq.fetch_add(1, Ordering::Relaxed);
                let req_id_val = json!(format!("areal-req-{seq}"));
                if let Some(key) = id_to_key(&req_id_val) {
                    pending_reverse.insert(
                        key,
                        PendingReverseRequest {
                            session_id: session_id.to_owned(),
                            conn_gen,
                            turn_id: admitted_turn_id,
                            interaction: interaction.clone(),
                            deadline: None,
                        },
                    );
                }
                let _ = out_tx.send(protocol::jsonrpc_request(
                    req_id_val,
                    "elicitation/create",
                    protocol::elicitation_request_params(session_id, interaction),
                ));
            } else {
                // 仅中断本 ACP 自己发起的 Turn，客户端未声明 elicitation.form 能力时不挂起。
                spawn_interrupt(
                    state.rpc.clone(),
                    session_id.to_owned(),
                    conn_gen,
                    admitted_turn_id,
                    internal_tx.clone(),
                );
            }
        }
        return;
    }

    match method {
        "areal/model/watchdogRetry" => {
            // 若连接的是未启用 bounded 的共享 persistent 服务，达到上限时中断，但绝不无依据伪造 rate_limit_exceeded。
            let retry = params["retry"].as_u64().unwrap_or(0);
            if !state.bounded_retry_enforced && retry >= PERSISTENT_WATCHDOG_RETRY_CAP {
                active.network_retry_exhausted = true;
                spawn_interrupt(
                    state.rpc.clone(),
                    session_id.to_owned(),
                    conn_gen,
                    admitted_turn_id,
                    internal_tx.clone(),
                );
            }
        }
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
            let rpc_id = active.rpc_id.clone();
            let cancel_requested = active.cancel_requested;
            let network_retry_exhausted = active.network_retry_exhausted;
            let respond_rejection = active.respond_rejection.take();
            let turn = params["turn"].clone();
            let turn_id = turn["id"].as_str().map(str::to_owned);
            let resolution = if cancel_requested {
                protocol::classify_turn_completion(&turn, true)
            } else if let Some(reject_err) = respond_rejection {
                TurnResolution::RpcError {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: format!("Interaction response rejected by Core: {reject_err}"),
                    data: Some(json!({"code": "interaction_response_rejected"})),
                }
            } else if network_retry_exhausted {
                // 仅当 Core 自身返回了真实限流证据时才归类 rate_limit_exceeded，通用传输/超时重试归类 network_retry_exhausted。
                let classified = protocol::classify_turn_completion(&turn, false);
                match classified {
                    TurnResolution::RpcError { ref data, .. }
                        if data.as_ref().and_then(|d| d["code"].as_str())
                            == Some("rate_limit_exceeded") =>
                    {
                        classified
                    }
                    _ => TurnResolution::RpcError {
                        code: protocol::ERR_INTERNAL,
                        message: "Model provider transient network retry budget exhausted".into(),
                        data: Some(json!({
                            "code": "network_retry_exhausted",
                            "permanent": false,
                        })),
                    },
                }
            } else {
                protocol::classify_turn_completion(&turn, false)
            };
            // 在发送唯一客户端回复之前保留终态结果：若 usage 查询期间断连，CoreDisconnected 直接发出该回复。
            let model = format_effective_model(&turn["configuration"]);
            let response = protocol::prompt_response(
                rpc_id.clone(),
                resolution,
                &turn,
                model.as_deref().or(state.current_model.as_deref()),
            );
            active.pending_settlement = Some(PendingSettlement {
                turn_id: turn_id.clone(),
                response: response.clone(),
            });
            pending_reverse
                .retain(|_, req| !(req.session_id == session_id && req.conn_gen == conn_gen));
            let rpc = state.rpc.clone();
            let thread_id = session_id.to_owned();
            let tx = internal_tx.clone();
            tokio::spawn(async move {
                let usage = fetch_usage_snapshot(&rpc, &thread_id, &turn).await;
                let _ = tx.send(InternalEvent::PromptSettled {
                    session_id: thread_id,
                    conn_gen,
                    rpc_id,
                    turn_id,
                    usage,
                    response,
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
    if state.conn_gen != pending.conn_gen {
        return;
    }
    let Some(active) = state.active_prompt.as_ref().filter(|active| {
        active.turn_id.as_ref() == Some(&pending.turn_id) && active.pending_settlement.is_none()
    }) else {
        return;
    };
    if let Some(deadline) = pending.deadline {
        let decision = if deadline <= tokio::time::Instant::now()
            || active.cancel_requested
            || state.policy_blocked
        {
            "deny"
        } else {
            protocol::permission_decision(frame, &pending.interaction, pending.conn_gen)
        };
        pending.respond(state.rpc.clone(), decision, internal_tx.clone());
        return;
    }
    let rpc = state.rpc.clone();
    let session_id = pending.session_id;
    let conn_gen = pending.conn_gen;
    let turn_id = pending.turn_id;
    let interaction = pending.interaction;
    let request_id = interaction["requestId"].as_str().unwrap_or("").to_owned();
    let tx = internal_tx.clone();

    if interaction["kind"] == "question" {
        let questions = interaction["questions"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let answers = frame
            .get("result")
            .and_then(|result| protocol::extract_elicitation_answers(result, &questions));
        tokio::spawn(async move {
            if let Some(answers) = answers {
                if let Err(error) = rpc
                    .call(
                        "areal/interaction/respond",
                        json!({
                            "threadId": session_id,
                            "turnId": turn_id,
                            "requestId": request_id,
                            "answers": answers,
                        }),
                    )
                    .await
                {
                    let _ = tx.send(InternalEvent::ReverseRespondFailed {
                        session_id,
                        conn_gen,
                        turn_id,
                        error: format!("{error:#}"),
                    });
                }
            } else {
                spawn_interrupt(rpc, session_id, conn_gen, turn_id, tx);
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
