//! ACP 会话生命周期操作：创建、恢复、冷/热分叉（含继承锚点解析）与索引归档删除。
use crate::{
    acp::{
        backend::{
            Backend, ConnectedCore, SessionIndexEntry, ThreadConfigPatch, configure_thread,
            confirmed_mode,
        },
        protocol::{self, CorePermissionCapabilities, ModelChoice},
    },
    rpc::{EventReceiver, RpcClient},
};
use areal_protocol::desktop::ClientOptions;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{collections::HashSet, path::PathBuf, sync::Arc};
use tokio::sync::mpsc;

pub(super) struct SessionCreatedPayload {
    pub session_id: String,
    pub cwd: PathBuf,
    pub data_dir: PathBuf,
    pub rpc: RpcClient,
    pub events: EventReceiver,
    pub perm_caps: CorePermissionCapabilities,
    pub bounded_retry_enforced: bool,
    pub models: Vec<ModelChoice>,
    pub current_model: Option<String>,
    pub current_effort: String,
    pub current_mode: String,
    pub config_revision: u64,
    pub config_options: Value,
    pub append_instructions: Option<String>,
    pub auth_missing: bool,
    pub last_completed_turn_id: Option<String>,
    pub emit_commands: bool,
    pub replay: Option<super::history::Replay>,
}

pub(super) struct RpcFailure {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl RpcFailure {
    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            code: protocol::ERR_INTERNAL,
            message: message.into(),
            data: None,
        }
    }

    pub fn from_core(error: anyhow::Error) -> Self {
        let text = format!("{error:#}");
        if error.is::<super::backend::InvalidMcpParams>() {
            return Self {
                code: protocol::ERR_INVALID_PARAMS,
                message: text,
                data: None,
            };
        }
        let (code, message, data) = protocol::classify_core_error(&text);
        Self {
            code,
            message,
            data,
        }
    }
}

pub(super) struct WarmForkContext {
    pub cwd: PathBuf,
    pub data_dir: PathBuf,
    pub current_model: Option<String>,
    pub last_completed_turn_id: Option<String>,
}

pub(super) enum SessionOpOutcome {
    Created {
        rpc_id: Value,
        key_hint: Option<String>,
        result: Result<Box<SessionCreatedPayload>, RpcFailure>,
    },
    Closed {
        rpc_id: Value,
        session_id: String,
        conn_gen: Option<u64>,
        is_delete: bool,
        result: Result<(), RpcFailure>,
    },
}

fn indexed_route(
    backend: &Backend,
    id: &str,
    cwd: Option<&str>,
) -> Result<SessionIndexEntry, RpcFailure> {
    let entry = backend
        .lookup_session(id)
        .map_err(RpcFailure::from_core)?
        .ok_or_else(|| RpcFailure {
            code: protocol::ERR_SESSION_ERROR,
            message: format!("Session not found: {id}"),
            data: Some(json!({"code":"session_not_found","sessionId":id})),
        })?;
    if let Some(cwd) = cwd
        && PathBuf::from(cwd).canonicalize().ok().as_ref() != Some(&entry.cwd)
    {
        return Err(RpcFailure {
            code: protocol::ERR_SESSION_ERROR,
            message: "Session belongs to another workspace".into(),
            data: Some(
                json!({"code":"session_in_other_folder","sessionId":id,"expectedCwd":entry.cwd,"requestedCwd":cwd}),
            ),
        });
    }
    Ok(entry)
}

fn verify_thread(thread: &Value, id: &str, core: &ConnectedCore) -> Result<(), RpcFailure> {
    if thread["id"] != id
        || thread["cwd"]
            .as_str()
            .and_then(|cwd| PathBuf::from(cwd).canonicalize().ok())
            .as_ref()
            != Some(&core.cwd)
        || thread["desktop"]["archived"] == true
    {
        return Err(RpcFailure {
            code: protocol::ERR_SESSION_ERROR,
            message: format!("Session not found in registered workspace: {id}"),
            data: Some(json!({"code":"session_not_found","sessionId":id})),
        });
    }
    Ok(())
}

fn record(backend: &Backend, id: &str, core: &ConnectedCore) -> Result<(), RpcFailure> {
    backend
        .record_session(id, &core.cwd, &core.data_dir, &core.binding)
        .map_err(|error| RpcFailure {
            code: protocol::ERR_INTERNAL,
            message: format!("Could not persist ACP session index for thread {id}: {error:#}"),
            data: Some(json!({"sessionId":id,"dataDir":core.data_dir})),
        })
}

pub(super) fn spawn_session_new(
    tasks: &mut tokio::task::JoinSet<()>,
    backend: Arc<Backend>,
    rpc_id: Value,
    params: Value,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tasks.spawn(async move {
        let mut acquired = None;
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
                .connect_workspace(PathBuf::from(cwd_str).as_path(), &mcp_servers, None, false)
                .await
                .map_err(RpcFailure::from_core)?;
            acquired = Some(connected.data_dir.clone());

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
            if let Some(requested) = env_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && protocol::find_model(&models, requested, env_provider.as_deref()).is_none()
            {
                return Err(RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: "Requested model is not in the configured model catalog".into(),
                    data: None,
                });
            }
            if models.is_empty() {
                return Err(RpcFailure {
                    code: protocol::ERR_AUTH_REQUIRED,
                    message: protocol::AUTH_GUIDANCE.into(),
                    data: Some(protocol::auth_required_data()),
                });
            }
            let picked = protocol::pick_default_model(
                &models,
                catalog.get("lastAcceptedModel"),
                env_model.as_deref(),
                env_provider.as_deref(),
            );
            let auth_missing = !models.iter().any(|m| m.available);
            let model_ref = picked.as_ref().and_then(ModelChoice::core_model_ref);

            if tx.is_closed() {
                return Err(RpcFailure::internal("ACP session open cancelled"));
            }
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
            verify_thread(&thread["thread"], &session_id, &connected)?;
            let config = &thread["thread"]["desktop"]["configuration"];
            let revision = config["revision"]
                .as_u64()
                .ok_or_else(|| RpcFailure::internal("Missing Core configuration revision"))?;
            let mode = backend.default_mode(connected.perm_caps).to_owned();
            let effective = configure_thread(
                &connected.rpc,
                ThreadConfigPatch {
                    thread_id: &session_id,
                    expected_revision: revision,
                    base_options: config.get("options"),
                    append_instructions: append_instructions.as_deref(),
                    no_session_name: backend.options.no_session_name.then_some(true),
                    mode: &mode,
                    perm_caps: connected.perm_caps,
                    reset_model: false,
                    model_ref: model_ref.as_ref(),
                    reasoning_effort: None,
                },
            )
            .await
            .map_err(RpcFailure::from_core)?;

            record(&backend, &session_id, &connected)?;
            let current_model = format_effective_model(&effective).or_else(|| picked.map(|m| m.id));
            let current_effort = effective["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();

            Ok(Box::new(SessionCreatedPayload {
                session_id,
                cwd: connected.cwd,
                data_dir: connected.data_dir,
                rpc: connected.rpc,
                events: connected.events,
                perm_caps: connected.perm_caps,
                bounded_retry_enforced: connected.bounded_retry_enforced,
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
                replay: None,
            }))
        }
        .await;
        if result.is_err()
            && let Some(dir) = acquired
        {
            backend.release_workspace_binding(&dir).await;
        }
        let _ = tx.send(SessionOpOutcome::Created {
            rpc_id,
            key_hint: None,
            result,
        });
    });
}

pub(super) fn spawn_session_resume(
    tasks: &mut tokio::task::JoinSet<()>,
    backend: Arc<Backend>,
    rpc_id: Value,
    session_id: String,
    params: Value,
    load: bool,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tasks.spawn(async move {
        let key_hint = Some(session_id.clone());
        let mut acquired = None;
        let result = async {
            let cwd_str = params["cwd"].as_str().ok_or_else(|| RpcFailure {
                code: protocol::ERR_INVALID_PARAMS,
                message: "cwd is required".into(),
                data: None,
            })?;
            // 无论新建还是恢复，启动指令文件的读取/超限/编码错误都必须直接报错，不能静默回落。
            let append_instructions = backend
                .load_append_instructions(params.get("_meta"))
                .map_err(|e| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: format!("{e:#}"),
                    data: None,
                })?;
            let mcp_servers = params["mcpServers"].as_array().cloned().unwrap_or_default();

            let entry = indexed_route(&backend, &session_id, Some(cwd_str))?;
            let connected = backend
                .connect_workspace(&entry.cwd, &mcp_servers, Some(&entry), false)
                .await
                .map_err(RpcFailure::from_core)?;
            acquired = Some(connected.data_dir.clone());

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
                Err(_) if !load => {
                    connected
                        .rpc
                        .call(
                            "thread/read",
                            json!({"threadId": session_id, "includeTurns": true}),
                        )
                        .await
                }
                Err(error) => Err(error),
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
            verify_thread(thread, &session_id, &connected)?;
            let catalog = connected
                .rpc
                .call("areal/model/list", json!({}))
                .await
                .map_err(RpcFailure::from_core)?;
            let models = protocol::parse_model_catalog(&catalog);
            let auth_missing = !models.iter().any(|m| m.available);
            let config = &thread["desktop"]["configuration"];
            let revision = config["revision"]
                .as_u64()
                .ok_or_else(|| RpcFailure::internal("Missing Core configuration revision"))?;
            let options_val = config.get("options").cloned().unwrap_or_else(|| json!({}));
            // 旧版无预设部署的未配置线程，只有在验证本地旧索引后才可 CAS 安装审批规则。
            let needs_ask_install = entry.version == 1
                && !connected.perm_caps.permission_presets
                && ClientOptions::deserialize(&options_val)
                    .is_ok_and(|opts| opts == ClientOptions::default());
            let current_mode = if needs_ask_install {
                "ask".to_owned()
            } else {
                stored_mode(&backend, config, connected.perm_caps)?
            };
            let mut current_effort = config["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();
            let mut current_model = format_effective_model(config).or_else(|| {
                protocol::pick_default_model(&models, catalog.get("lastAcceptedModel"), None, None)
                    .map(|m| m.id)
            });
            let last_completed_turn_id = last_terminal_turn_id(thread);

            // 历史可完整回放后才允许 CAS 写入，分页期间退出也不能再修改配置。
            let replay = if load {
                Some(
                    super::history::read(&connected.rpc, &session_id, thread)
                        .await
                        .map_err(RpcFailure::from_core)?,
                )
            } else {
                None
            };
            if tx.is_closed() {
                return Err(RpcFailure::internal("ACP session open cancelled"));
            }
            let (final_revision, final_options, final_mode) = if append_instructions.is_some()
                || (backend.options.no_session_name && options_val["automaticSessionName"] != false)
                || needs_ask_install
            {
                let effective = configure_thread(
                    &connected.rpc,
                    ThreadConfigPatch {
                        thread_id: &session_id,
                        expected_revision: revision,
                        base_options: Some(&options_val),
                        append_instructions: append_instructions.as_deref(),
                        no_session_name: backend.options.no_session_name.then_some(true),
                        mode: &current_mode,
                        perm_caps: connected.perm_caps,
                        reset_model: false,
                        model_ref: None,
                        reasoning_effort: None,
                    },
                )
                .await
                .map_err(RpcFailure::from_core)?;
                current_model = format_effective_model(&effective).or(current_model);
                current_effort = effective["parameters"]["reasoningEffort"]
                    .as_str()
                    .unwrap_or("default")
                    .to_owned();
                (
                    effective["revision"].as_u64().unwrap_or(revision),
                    effective.get("options").cloned().unwrap_or(options_val),
                    current_mode,
                )
            } else {
                (revision, options_val, current_mode)
            };

            record(&backend, &session_id, &connected)?;
            Ok(Box::new(SessionCreatedPayload {
                session_id,
                cwd: connected.cwd,
                data_dir: connected.data_dir,
                rpc: connected.rpc,
                events: connected.events,
                perm_caps: connected.perm_caps,
                bounded_retry_enforced: connected.bounded_retry_enforced,
                models,
                current_model,
                current_effort,
                current_mode: final_mode,
                config_revision: final_revision,
                config_options: final_options,
                append_instructions,
                auth_missing,
                last_completed_turn_id,
                emit_commands: true,
                replay,
            }))
        }
        .await;
        if result.is_err()
            && let Some(dir) = acquired
        {
            backend.release_workspace_binding(&dir).await;
        }
        let _ = tx.send(SessionOpOutcome::Created {
            rpc_id,
            key_hint,
            result,
        });
    });
}

pub(super) fn spawn_session_fork(
    tasks: &mut tokio::task::JoinSet<()>,
    backend: Arc<Backend>,
    warm: Option<WarmForkContext>,
    rpc_id: Value,
    params: Value,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tasks.spawn(async move {
        let mut acquired = None;
        let result = async {
            let source_id = params["sessionId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: "sessionId is required".into(),
                    data: None,
                })?
                .to_owned();
            // 冷/热分叉均校验并透传附加指令文件错误。
            let explicit_append = backend
                .load_append_instructions(params.get("_meta"))
                .map_err(|e| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: format!("{e:#}"),
                    data: None,
                })?;

            let mcp_servers = params["mcpServers"].as_array().cloned().unwrap_or_default();

            let entry = indexed_route(&backend, &source_id, params["cwd"].as_str())?;
            if warm
                .as_ref()
                .is_some_and(|w| w.cwd != entry.cwd || w.data_dir != entry.data_dir)
            {
                return Err(RpcFailure::internal("ACP session route changed"));
            }
            let connected = backend
                .connect_workspace(
                    &entry.cwd,
                    &mcp_servers,
                    Some(&entry),
                    mcp_servers.is_empty(),
                )
                .await
                .map_err(RpcFailure::from_core)?;
            acquired = Some(connected.data_dir.clone());
            let read_rpc = &connected.rpc;
            let read = read_rpc
                .call(
                    "thread/read",
                    json!({"threadId": source_id, "includeTurns": true}),
                )
                .await
                .map_err(RpcFailure::from_core)?;
            let source_thread = &read["thread"];
            verify_thread(source_thread, &source_id, &connected)?;
            // 先找本地已完成轮次；若本地为空但有继承历史，则精确解析锚点（绝不静默截断，无法解析时显式失败）。
            let anchor_turn = resolve_fork_anchor_turn(read_rpc, &source_id, source_thread)
                .await?
                .or_else(|| warm.as_ref().and_then(|w| w.last_completed_turn_id.clone()));

            let catalog = connected
                .rpc
                .call("areal/model/list", json!({}))
                .await
                .map_err(RpcFailure::from_core)?;
            let models = protocol::parse_model_catalog(&catalog);
            let auth_missing = !models.iter().any(|m| m.available);

            // 始终以 Core 刚读取到的最新源线程配置为准（除非显式传入分叉指令覆盖），
            // 防止陈旧的热连接缓存把其他客户端刚切成的 Plan/effort/指令回滚成 Full Access。
            let source_config = &source_thread["desktop"]["configuration"];
            let intended_mode = stored_mode(&backend, source_config, connected.perm_caps)?;
            let source_options = source_config["options"].clone();
            let intended_effort = source_config["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();
            let intended_model = format_effective_model(source_config)
                .or_else(|| warm.as_ref().and_then(|w| w.current_model.clone()))
                .or_else(|| {
                    protocol::pick_default_model(
                        &models,
                        catalog.get("lastAcceptedModel"),
                        None,
                        None,
                    )
                    .map(|m| m.id)
                });
            let source_append = source_options["appendInstructions"]
                .as_str()
                .map(str::to_owned);
            let intended_append = explicit_append.clone().or(source_append);

            if tx.is_closed() {
                return Err(RpcFailure::internal("ACP session open cancelled"));
            }
            let is_empty_clone = anchor_turn.is_none();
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
                // 源会话完全无任何本地或继承轮次时克隆新线程，随后使用子线程自身 revision 复制源选项与参数。
                let model_ref = intended_model
                    .as_deref()
                    .and_then(|id| models.iter().find(|m| m.id == id))
                    .and_then(ModelChoice::core_model_ref)
                    .or_else(|| {
                        let m = &source_config["model"];
                        m.is_object().then(|| m.clone())
                    });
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
            verify_thread(&forked_thread["thread"], &new_session_id, &connected)?;
            let forked_config = &forked_thread["thread"]["desktop"]["configuration"];
            let forked_revision = forked_config["revision"]
                .as_u64()
                .ok_or_else(|| RpcFailure::internal("Missing fork configuration revision"))?;
            let forked_options = forked_config
                .get("options")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));

            let forked_effort = forked_config["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();
            let forked_model = format_effective_model(forked_config);
            let forked_append = forked_options["appendInstructions"]
                .as_str()
                .map(str::to_owned);
            let forked_auto_name = forked_options["automaticSessionName"].as_bool();

            // 当子线程在 Core 上实际冻结的配置与目标源策略有任何不一致（或属于空源克隆/显式指令覆盖）时，
            // 必须向 Core 显式应用目标策略，并仅回报 Core 生效后的子配置。
            let append_differs = match (&intended_append, &forked_append) {
                (Some(want), Some(have)) => want != have,
                (Some(want), None) => !want.is_empty(),
                (None, _) => false,
            };
            let needs_configure = is_empty_clone
                || confirmed_mode(forked_config, connected.perm_caps)
                    != Some(intended_mode.as_str())
                || explicit_append.is_some()
                || forked_effort != intended_effort
                || (intended_model.is_some() && forked_model != intended_model)
                || append_differs
                || (backend.options.no_session_name && forked_auto_name != Some(false));

            let (final_revision, final_options, final_mode, final_effort, final_model) =
                if needs_configure {
                    let model_ref = intended_model
                        .as_deref()
                        .and_then(|id| models.iter().find(|m| m.id == id))
                        .and_then(ModelChoice::core_model_ref);
                    let base_for_child = if is_empty_clone {
                        &source_options
                    } else {
                        &forked_options
                    };
                    let effective = configure_thread(
                        &connected.rpc,
                        ThreadConfigPatch {
                            thread_id: &new_session_id,
                            expected_revision: forked_revision,
                            base_options: Some(base_for_child),
                            append_instructions: intended_append.as_deref(),
                            no_session_name: backend.options.no_session_name.then_some(true),
                            mode: &intended_mode,
                            perm_caps: connected.perm_caps,
                            reset_model: false,
                            model_ref: model_ref.as_ref(),
                            reasoning_effort: Some(&intended_effort),
                        },
                    )
                    .await
                    .map_err(RpcFailure::from_core)?;
                    (
                        effective["revision"]
                            .as_u64()
                            .unwrap_or(forked_revision + 1),
                        effective
                            .get("options")
                            .cloned()
                            .unwrap_or_else(|| base_for_child.clone()),
                        intended_mode,
                        effective["parameters"]["reasoningEffort"]
                            .as_str()
                            .unwrap_or("default")
                            .to_owned(),
                        format_effective_model(&effective).or(intended_model),
                    )
                } else {
                    (
                        forked_revision,
                        forked_options,
                        intended_mode,
                        forked_effort,
                        forked_model.or(intended_model),
                    )
                };

            record(&backend, &new_session_id, &connected)?;
            let last_turn =
                resolve_fork_anchor_turn(&connected.rpc, &new_session_id, &forked_thread["thread"])
                    .await
                    .ok()
                    .flatten();

            Ok(Box::new(SessionCreatedPayload {
                session_id: new_session_id,
                cwd: connected.cwd,
                data_dir: connected.data_dir,
                rpc: connected.rpc,
                events: connected.events,
                perm_caps: connected.perm_caps,
                bounded_retry_enforced: connected.bounded_retry_enforced,
                models,
                current_model: final_model,
                current_effort: final_effort,
                current_mode: final_mode,
                config_revision: final_revision,
                config_options: final_options,
                append_instructions: intended_append,
                auth_missing,
                last_completed_turn_id: last_turn,
                emit_commands: true,
                replay: None,
            }))
        }
        .await;
        if result.is_err()
            && let Some(dir) = acquired
        {
            backend.release_workspace_binding(&dir).await;
        }
        let _ = tx.send(SessionOpOutcome::Created {
            rpc_id,
            key_hint: None,
            result,
        });
    });
}

pub(super) fn spawn_close_or_delete_open(
    backend: Arc<Backend>,
    rpc: RpcClient,
    session_id: String,
    conn_gen: u64,
    rpc_id: Value,
    is_delete: bool,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tokio::spawn(async move {
        let result = async {
            close_and_maybe_archive(&rpc, &session_id, is_delete).await?;
            if is_delete {
                backend
                    .remove_session(&session_id)
                    .map_err(RpcFailure::from_core)?;
            }
            Ok(())
        }
        .await;
        let _ = tx.send(SessionOpOutcome::Closed {
            rpc_id,
            session_id,
            conn_gen: Some(conn_gen),
            is_delete,
            result,
        });
    });
}

/// 删除已关闭（不在内存 `sessions` 表中）的会话：通过索引定位原工作区/数据目录并向 Core 确认归档，
/// 归档失败或未知时保留索引并向客户端返回明确错误（含 `requestId` 以便幂等对账）。
pub(super) fn spawn_delete_indexed(
    tasks: &mut tokio::task::JoinSet<()>,
    backend: Arc<Backend>,
    session_id: String,
    rpc_id: Value,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tasks.spawn(async move {
        let result = async {
            let entry = indexed_route(&backend, &session_id, None)?;
            let connected = backend
                .connect_workspace(&entry.cwd, &[], Some(&entry), true)
                .await
                .map_err(RpcFailure::from_core)?;
            let archive_res = async {
                let read = connected
                    .rpc
                    .call(
                        "thread/read",
                        json!({"threadId":session_id,"includeTurns":false}),
                    )
                    .await
                    .map_err(RpcFailure::from_core)?;
                verify_thread(&read["thread"], &session_id, &connected)?;
                close_and_maybe_archive(&connected.rpc, &session_id, true).await
            }
            .await;
            backend.release_workspace_binding(&connected.data_dir).await;
            archive_res?;
            backend
                .remove_session(&session_id)
                .map_err(RpcFailure::from_core)?;
            Ok(())
        }
        .await;
        let _ = tx.send(SessionOpOutcome::Closed {
            rpc_id,
            session_id,
            conn_gen: None,
            is_delete: true,
            result,
        });
    });
}

async fn close_and_maybe_archive(
    rpc: &RpcClient,
    session_id: &str,
    is_delete: bool,
) -> Result<(), RpcFailure> {
    // 无论是普通 session/close 还是 session/delete，closeResources 失败均必须向客户端显式报错，不谎称关闭成功。
    rpc.call(
        "areal/thread/closeResources",
        json!({"threadId": session_id}),
    )
    .await
    .map_err(RpcFailure::from_core)?;
    if is_delete {
        let request_id = uuid::Uuid::new_v4().to_string();
        if let Err(error) = rpc
            .call(
                "areal/thread/archive",
                json!({
                    "requestId": request_id,
                    "threadId": session_id,
                }),
            )
            .await
        {
            let detail_text = format!("{error:#}");
            if !detail_text.contains("THREAD_ARCHIVED") {
                let mut failure = RpcFailure::from_core(error);
                let detail = failure.data.take().unwrap_or_else(|| json!({}));
                failure.data = Some(json!({
                    "code": detail.get("code").and_then(Value::as_str).unwrap_or("archive_failed"),
                    "requestId": request_id,
                    "sessionId": session_id,
                }));
                return Err(failure);
            }
        }
    }
    Ok(())
}

/// 解析用于 `areal/thread/fork` 的最后一个已完成轮次 ID：
/// 1. 优先读取本地 `thread.turns`；
/// 2. 若本地为空但存在 `conversation.historySeed`：
///    - 对于 `origin.boundary == "after"`，直接使用精确的 `origin.sourceTurnId`（不受页数上限截断）；
///    - 否则完整分页读取 `areal/conversation/history (view="inherited")` 直至 `complete == true`（无静默 64 页截断）；
///    - 分页错误、游标循环或有继承轮次但无法解析锚点时一律显式报错，绝不静默丢弃尾部历史。
pub(super) async fn resolve_fork_anchor_turn(
    rpc: &RpcClient,
    thread_id: &str,
    thread: &Value,
) -> Result<Option<String>, RpcFailure> {
    if let Some(local) = last_terminal_turn_id(thread) {
        return Ok(Some(local));
    }
    let Some(conversation) = thread.get("conversation").filter(|v| !v.is_null()) else {
        return Ok(None);
    };
    let turn_count = conversation
        .pointer("/historySeed/turnCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if turn_count == 0 {
        return Ok(None);
    }
    if conversation
        .pointer("/origin/boundary")
        .and_then(Value::as_str)
        == Some("after")
        && let Some(origin_turn) = conversation
            .pointer("/origin/sourceTurnId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
    {
        return Ok(Some(origin_turn.to_owned()));
    }

    let mut cursor: Option<String> = None;
    let mut seen_cursors: HashSet<String> = HashSet::new();
    let mut last_inherited: Option<String> = None;
    loop {
        let mut params = json!({
            "threadId": thread_id,
            "view": "inherited",
        });
        if let Some(ref c) = cursor {
            params["cursor"] = json!(c);
        }
        let page = rpc
            .call("areal/conversation/history", params)
            .await
            .map_err(RpcFailure::from_core)?;
        if let Some(entries) = page["data"].as_array() {
            for entry in entries {
                if entry["sourceTurnStatus"].as_str() != Some("inProgress")
                    && let Some(tid) = entry["sourceTurnId"].as_str()
                    && !tid.is_empty()
                {
                    last_inherited = Some(tid.to_owned());
                }
            }
        }
        if page["complete"] == true {
            break;
        }
        match page["nextCursor"].as_str() {
            Some(next) if !next.is_empty() => {
                if !seen_cursors.insert(next.to_owned()) {
                    return Err(RpcFailure::internal(
                        "Inherited conversation history pagination encountered a cursor cycle",
                    ));
                }
                cursor = Some(next.to_owned());
            }
            _ => {
                return Err(RpcFailure::internal(
                    "Inherited conversation history returned incomplete page without nextCursor",
                ));
            }
        }
    }
    last_inherited.ok_or_else(|| {
        RpcFailure::internal(format!(
            "Failed to resolve fork anchor for thread '{thread_id}' with {turn_count} inherited turns"
        ))
    })
    .map(Some)
}

pub(super) fn format_effective_model(config: &Value) -> Option<String> {
    let model = &config["model"];
    let model_id = model["modelId"].as_str()?;
    let provider_id = model["providerId"].as_str().unwrap_or("default");
    Some(format!("{provider_id}:{model_id}"))
}

fn stored_mode(
    backend: &Backend,
    config: &Value,
    caps: CorePermissionCapabilities,
) -> Result<String, RpcFailure> {
    confirmed_mode(config, caps)
        .filter(|mode| backend.mode_caps(caps).supports_mode(mode))
        .map(str::to_owned)
        .ok_or_else(|| {
            RpcFailure::internal("Stored permissions exceed ACP policy or cannot be verified")
        })
}

pub(super) fn last_terminal_turn_id(thread: &Value) -> Option<String> {
    thread["turns"]
        .as_array()?
        .iter()
        .rev()
        .find(|turn| turn["status"].as_str() != Some("inProgress"))
        .and_then(|turn| turn["id"].as_str())
        .map(str::to_owned)
}
