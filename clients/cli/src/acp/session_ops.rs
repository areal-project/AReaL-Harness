//! ACP 会话生命周期操作：创建、恢复、冷/热分叉（含继承锚点解析）与索引归档删除。
use crate::{
    acp::{
        backend::{Backend, ThreadConfigPatch, configure_thread},
        protocol::{self, CorePermissionCapabilities, ModelChoice},
    },
    rpc::{EventReceiver, RpcClient},
};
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
    pub rpc: RpcClient,
    pub current_model: Option<String>,
    pub current_effort: String,
    pub current_mode: String,
    pub config_options: Value,
    pub append_instructions: Option<String>,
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
        result: Result<(), RpcFailure>,
    },
}

pub(super) fn spawn_session_new(
    backend: Arc<Backend>,
    rpc_id: Value,
    params: Value,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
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
            if let Some(requested) = env_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                && protocol::find_model(&models, requested, env_provider.as_deref()).is_none()
            {
                backend.release_workspace_binding(&connected.data_dir).await;
                return Err(RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: "Requested model is not in the configured model catalog".into(),
                    data: None,
                });
            }
            if models.is_empty() {
                backend.release_workspace_binding(&connected.data_dir).await;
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
                    model_ref: model_ref.as_ref(),
                    reasoning_effort: None,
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
            let effective_mode = infer_mode_from_config(&effective, &mode, connected.perm_caps);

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
                current_mode: effective_mode,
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
        let _ = tx.send(SessionOpOutcome::Created {
            rpc_id,
            key_hint: None,
            result,
        });
    });
}

pub(super) fn spawn_session_resume(
    backend: Arc<Backend>,
    rpc_id: Value,
    session_id: String,
    params: Value,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tokio::spawn(async move {
        let key_hint = Some(session_id.clone());
        let result = async {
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
            // 无论新建还是恢复，启动指令文件的读取/超限/编码错误都必须直接报错，不能静默回落。
            let append_instructions = backend
                .load_append_instructions(params.get("_meta"))
                .map_err(|e| RpcFailure {
                    code: protocol::ERR_INVALID_PARAMS,
                    message: format!("{e:#}"),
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
            if thread.pointer("/desktop/archived").and_then(Value::as_bool) == Some(true) {
                return Err(RpcFailure {
                    code: protocol::ERR_SESSION_ERROR,
                    message: format!("Session not found: {session_id}"),
                    data: Some(json!({
                        "code": "session_not_found",
                        "sessionId": session_id,
                    })),
                });
            }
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
            let current_mode = infer_mode_from_config(
                config,
                backend.default_mode(connected.perm_caps),
                connected.perm_caps,
            );
            let current_effort = config["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();
            let current_model = format_effective_model(config).or_else(|| {
                protocol::pick_default_model(&models, catalog.get("lastAcceptedModel"), None, None)
                    .map(|m| m.id)
            });
            let last_completed_turn_id = last_terminal_turn_id(thread);

            // 若待恢复线程在受限部署（无 restrictedScopeIsolation）上被推断为 Ask，但 Core 持久配置仍是默认无审批（YOLO），
            // 必须先按版本 CAS 写入 Ask 审批规则（approvalTools: ["*"]），失败则显式报错，绝不空头宣称 Ask。
            let needs_ask_install =
                current_mode == "ask" && !config_enforces_ask(config, connected.perm_caps);
            let (final_revision, final_options, final_mode) = if append_instructions.is_some()
                || backend.options.no_session_name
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
                        model_ref: None,
                        reasoning_effort: None,
                    },
                )
                .await
                .map_err(RpcFailure::from_core)?;
                let eff_mode =
                    infer_mode_from_config(&effective, &current_mode, connected.perm_caps);
                if eff_mode == "ask" && !config_enforces_ask(&effective, connected.perm_caps) {
                    return Err(RpcFailure::internal(
                        "Core did not confirm Ask approval policy during session resume",
                    ));
                }
                (
                    effective["revision"].as_u64().unwrap_or(revision),
                    effective.get("options").cloned().unwrap_or(options_val),
                    eff_mode,
                )
            } else {
                (revision, options_val, current_mode)
            };

            let _ = backend.record_session(&session_id, &connected.cwd, &connected.data_dir);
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
            }))
        }
        .await;
        let _ = tx.send(SessionOpOutcome::Created {
            rpc_id,
            key_hint,
            result,
        });
    });
}

pub(super) fn spawn_session_fork(
    backend: Arc<Backend>,
    warm: Option<WarmForkContext>,
    rpc_id: Value,
    params: Value,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tokio::spawn(async move {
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

            let (cwd, explicit_data_dir) = if let Some(w) = &warm {
                (w.cwd.clone(), Some(w.data_dir.clone()))
            } else {
                let indexed = backend.lookup_session(&source_id).ok().flatten();
                let cwd_path = if let Some(cwd_str) = params["cwd"].as_str() {
                    PathBuf::from(cwd_str)
                } else if let Some(entry) = &indexed {
                    PathBuf::from(&entry.cwd)
                } else {
                    return Err(RpcFailure {
                        code: protocol::ERR_SESSION_ERROR,
                        message: format!("Session not found: {source_id}"),
                        data: Some(json!({"code": "session_not_found", "sessionId": source_id})),
                    });
                };
                let data_dir = indexed.and_then(|e| e.data_dir).map(PathBuf::from);
                (cwd_path, data_dir)
            };

            // 为分叉会话建立独立 WebSocket 连接：当 mcpServers 为空（如 Orca 分叉）时附着原服务身份，避免 MCP 部署冲突。
            let connected = if mcp_servers.is_empty() {
                backend.reattach_workspace(&cwd, explicit_data_dir).await
            } else {
                backend
                    .connect_workspace(&cwd, &mcp_servers, explicit_data_dir)
                    .await
            }
            .map_err(RpcFailure::from_core)?;

            let read_rpc = warm.as_ref().map(|w| &w.rpc).unwrap_or(&connected.rpc);
            let read = read_rpc
                .call(
                    "thread/read",
                    json!({"threadId": source_id, "includeTurns": true}),
                )
                .await
                .map_err(RpcFailure::from_core)?;
            let source_thread = &read["thread"];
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
            let has_fresh_source_config = source_config.is_object();
            let source_options = source_config
                .get("options")
                .filter(|v| v.is_object())
                .cloned()
                .or_else(|| {
                    warm.as_ref()
                        .map(|w| w.config_options.clone())
                        .filter(Value::is_object)
                })
                .unwrap_or_else(|| json!({}));
            let default_mode = backend.default_mode(connected.perm_caps);
            let intended_mode = if has_fresh_source_config {
                infer_mode_from_config(source_config, default_mode, connected.perm_caps)
            } else {
                warm.as_ref()
                    .map(|w| w.current_mode.clone())
                    .unwrap_or_else(|| default_mode.to_owned())
            };
            let intended_effort = if has_fresh_source_config {
                source_config["parameters"]["reasoningEffort"]
                    .as_str()
                    .unwrap_or("default")
                    .to_owned()
            } else {
                warm.as_ref()
                    .map(|w| w.current_effort.clone())
                    .unwrap_or_else(|| "default".to_owned())
            };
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
            let source_append = if has_fresh_source_config {
                source_options["appendInstructions"]
                    .as_str()
                    .map(str::to_owned)
            } else {
                warm.as_ref().and_then(|w| w.append_instructions.clone())
            };
            let intended_append = explicit_append.clone().or(source_append);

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
            let forked_config = &forked_thread["thread"]["desktop"]["configuration"];
            let forked_revision = forked_config["revision"].as_u64().unwrap_or(1);
            let forked_options = forked_config
                .get("options")
                .filter(|v| v.is_object())
                .cloned()
                .unwrap_or_else(|| json!({}));
            let forked_mode =
                infer_mode_from_config(forked_config, default_mode, connected.perm_caps);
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
                || explicit_append.is_some()
                || forked_mode != intended_mode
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
                        infer_mode_from_config(&effective, default_mode, connected.perm_caps),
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
                        forked_mode,
                        forked_effort,
                        forked_model.or(intended_model),
                    )
                };

            let _ = backend.record_session(&new_session_id, &connected.cwd, &connected.data_dir);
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
            }))
        }
        .await;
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
                backend.remove_session(&session_id);
            }
            Ok(())
        }
        .await;
        let _ = tx.send(SessionOpOutcome::Closed {
            rpc_id,
            session_id,
            conn_gen: Some(conn_gen),
            result,
        });
    });
}

/// 删除已关闭（不在内存 `sessions` 表中）的会话：通过索引定位原工作区/数据目录并向 Core 确认归档，
/// 归档失败或未知时保留索引并向客户端返回明确错误（含 `requestId` 以便幂等对账）。
pub(super) fn spawn_delete_indexed(
    backend: Arc<Backend>,
    session_id: String,
    rpc_id: Value,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tokio::spawn(async move {
        let result = async {
            let entry = backend
                .lookup_session(&session_id)
                .map_err(RpcFailure::from_core)?
                .ok_or_else(|| RpcFailure {
                    code: protocol::ERR_SESSION_ERROR,
                    message: format!("Session not found: {session_id}"),
                    data: Some(json!({
                        "code": "session_not_found",
                        "sessionId": session_id,
                    })),
                })?;
            let connected = backend
                .reattach_workspace(
                    PathBuf::from(&entry.cwd).as_path(),
                    entry.data_dir.map(PathBuf::from),
                )
                .await
                .map_err(RpcFailure::from_core)?;
            let archive_res = close_and_maybe_archive(&connected.rpc, &session_id, true).await;
            backend.release_workspace_binding(&connected.data_dir).await;
            archive_res?;
            backend.remove_session(&session_id);
            Ok(())
        }
        .await;
        let _ = tx.send(SessionOpOutcome::Closed {
            rpc_id,
            session_id,
            conn_gen: None,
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

/// 校验 Core 持久配置是否真正启用了 Ask 审批策略（避免在缺少受限隔离的部署上对默认 YOLO 线程虚报 Ask）。
pub(super) fn config_enforces_ask(config: &Value, perm_caps: CorePermissionCapabilities) -> bool {
    let options = &config["options"];
    if perm_caps.permission_presets && options["permissionPreset"].as_str() == Some("ask") {
        return true;
    }
    options["approvalTools"]
        .as_array()
        .is_some_and(|tools| tools.iter().any(|v| v.as_str() == Some("*")))
}

pub(super) fn infer_mode_from_config(
    config: &Value,
    default_mode: &str,
    perm_caps: CorePermissionCapabilities,
) -> String {
    let options = &config["options"];
    if config["readOnly"] == true || options["readOnly"] == true {
        return "plan".into();
    }
    match options["permissionPreset"].as_str() {
        Some("ask") => return "ask".into(),
        Some("autoReview") if perm_caps.supports_mode("auto") => return "auto".into(),
        Some("fullAccess") if perm_caps.supports_mode("full-access") => {
            return "full-access".into();
        }
        _ => {}
    }
    if options["approvalTools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty())
    {
        return "ask".into();
    }
    if perm_caps.supports_mode(default_mode) {
        default_mode.to_owned()
    } else {
        "ask".into()
    }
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
