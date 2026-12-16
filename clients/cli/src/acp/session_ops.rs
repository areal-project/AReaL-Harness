//! ACP 会话生命周期操作：创建、恢复、冷/热分叉（含继承锚点解析）与索引归档删除。
use crate::{
    acp::{
        backend::{Backend, ThreadConfigPatch, configure_thread},
        protocol::{self, CorePermissionCapabilities, ModelChoice},
    },
    rpc::{EventReceiver, RpcClient},
};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};
use tokio::sync::mpsc;

pub(super) struct SessionCreatedPayload {
    pub session_id: String,
    pub cwd: PathBuf,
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
    pub rpc: RpcClient,
    pub current_model: Option<String>,
    pub current_effort: String,
    pub current_mode: String,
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
            let effective_mode = infer_mode_from_config(&effective, &mode);

            Ok(Box::new(SessionCreatedPayload {
                session_id,
                cwd: connected.cwd,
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
            let current_mode =
                infer_mode_from_config(config, backend.default_mode(connected.perm_caps));
            let current_effort = config["parameters"]["reasoningEffort"]
                .as_str()
                .unwrap_or("default")
                .to_owned();
            let current_model = format_effective_model(config).or_else(|| {
                protocol::pick_default_model(&models, catalog.get("lastAcceptedModel"), None, None)
                    .map(|m| m.id)
            });
            let last_completed_turn_id = last_terminal_turn_id(thread);

            let (final_revision, final_options, final_mode) =
                if append_instructions.is_some() || backend.options.no_session_name {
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
                    let eff_mode = infer_mode_from_config(&effective, &current_mode);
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
                (w.cwd.clone(), None)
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

            // 为分叉会话建立独立 WebSocket 连接，保证事件流相互隔离。
            let connected = backend
                .connect_workspace(&cwd, &mcp_servers, explicit_data_dir)
                .await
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
            // 先找本地已完成轮次；若本地轮次为空（例如二次分叉 A->B->C），则解析继承分叉快照中的最后一个终端轮次。
            let anchor_turn = resolve_fork_anchor_turn(read_rpc, &source_id, source_thread)
                .await
                .or_else(|| warm.as_ref().and_then(|w| w.last_completed_turn_id.clone()));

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
                // 仅在源会话完全没有任何本地或继承轮次时，克隆为空的新线程并保留其原配置。
                let source_config = &source_thread["desktop"]["configuration"];
                let model_ref = warm
                    .as_ref()
                    .and_then(|w| w.current_model.as_deref())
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
            // 优先保留分叉后 Core 冻结的有效配置，冷分叉绝不以默认 full-access 覆盖原 plan/ask 权限。
            let forked_config = &forked_thread["thread"]["desktop"]["configuration"];
            let source_config = &source_thread["desktop"]["configuration"];
            let effective_base_config = if forked_config.is_object() {
                forked_config
            } else {
                source_config
            };
            let revision = effective_base_config["revision"].as_u64().unwrap_or(1);
            let base_options = effective_base_config
                .get("options")
                .cloned()
                .unwrap_or_else(|| json!({}));

            let preserved_mode = warm
                .as_ref()
                .map(|w| w.current_mode.clone())
                .unwrap_or_else(|| {
                    infer_mode_from_config(
                        effective_base_config,
                        backend.default_mode(connected.perm_caps),
                    )
                });
            let preserved_effort = warm
                .as_ref()
                .map(|w| w.current_effort.clone())
                .unwrap_or_else(|| {
                    effective_base_config["parameters"]["reasoningEffort"]
                        .as_str()
                        .unwrap_or("default")
                        .to_owned()
                });
            let preserved_model = warm
                .as_ref()
                .and_then(|w| w.current_model.clone())
                .or_else(|| format_effective_model(effective_base_config))
                .or_else(|| {
                    protocol::pick_default_model(
                        &models,
                        catalog.get("lastAcceptedModel"),
                        None,
                        None,
                    )
                    .map(|m| m.id)
                });

            let append_to_apply = explicit_append
                .clone()
                .or_else(|| warm.as_ref().and_then(|w| w.append_instructions.clone()));
            let needs_configure = explicit_append.is_some()
                || backend.options.no_session_name
                || forked_thread["thread"]["conversation"].is_null();

            let (final_revision, final_options, final_mode, final_effort) = if needs_configure {
                let model_ref = preserved_model
                    .as_deref()
                    .and_then(|id| models.iter().find(|m| m.id == id))
                    .and_then(ModelChoice::core_model_ref);
                let effective = configure_thread(
                    &connected.rpc,
                    ThreadConfigPatch {
                        thread_id: &new_session_id,
                        expected_revision: revision,
                        base_options: Some(&base_options),
                        append_instructions: append_to_apply.as_deref(),
                        no_session_name: backend.options.no_session_name.then_some(true),
                        mode: &preserved_mode,
                        perm_caps: connected.perm_caps,
                        model_ref: model_ref.as_ref(),
                        reasoning_effort: Some(&preserved_effort),
                    },
                )
                .await
                .map_err(RpcFailure::from_core)?;
                (
                    effective["revision"].as_u64().unwrap_or(revision + 1),
                    effective.get("options").cloned().unwrap_or(base_options),
                    infer_mode_from_config(&effective, &preserved_mode),
                    effective["parameters"]["reasoningEffort"]
                        .as_str()
                        .unwrap_or(&preserved_effort)
                        .to_owned(),
                )
            } else {
                (revision, base_options, preserved_mode, preserved_effort)
            };

            let _ = backend.record_session(&new_session_id, &connected.cwd, &connected.data_dir);
            let last_turn =
                resolve_fork_anchor_turn(&connected.rpc, &new_session_id, &forked_thread["thread"])
                    .await;

            Ok(Box::new(SessionCreatedPayload {
                session_id: new_session_id,
                cwd: connected.cwd,
                rpc: connected.rpc,
                events: connected.events,
                perm_caps: connected.perm_caps,
                bounded_retry_enforced: connected.bounded_retry_enforced,
                models,
                current_model: preserved_model,
                current_effort: final_effort,
                current_mode: final_mode,
                config_revision: final_revision,
                config_options: final_options,
                append_instructions: append_to_apply,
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
    event_pump: tokio::task::JoinHandle<()>,
    session_id: String,
    rpc_id: Value,
    is_delete: bool,
    tx: mpsc::UnboundedSender<SessionOpOutcome>,
) {
    tokio::spawn(async move {
        let result = async {
            close_and_maybe_archive(&rpc, &session_id, is_delete).await?;
            event_pump.abort();
            if is_delete {
                backend.remove_session(&session_id);
            }
            Ok(())
        }
        .await;
        let _ = tx.send(SessionOpOutcome::Closed {
            rpc_id,
            session_id,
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
                .connect_workspace(
                    PathBuf::from(&entry.cwd).as_path(),
                    &[],
                    entry.data_dir.map(PathBuf::from),
                )
                .await
                .map_err(RpcFailure::from_core)?;
            close_and_maybe_archive(&connected.rpc, &session_id, true).await?;
            backend.remove_session(&session_id);
            Ok(())
        }
        .await;
        let _ = tx.send(SessionOpOutcome::Closed {
            rpc_id,
            session_id,
            result,
        });
    });
}

async fn close_and_maybe_archive(
    rpc: &RpcClient,
    session_id: &str,
    is_delete: bool,
) -> Result<(), RpcFailure> {
    if let Err(error) = rpc
        .call(
            "areal/thread/closeResources",
            json!({"threadId": session_id}),
        )
        .await
    {
        if is_delete {
            return Err(RpcFailure::from_core(error));
        }
        eprintln!("AReaL ACP: closeResources failed for {session_id}: {error:#}");
    }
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
/// 2. 若本地为空但存在 `conversation.historySeed`，分页读取 `areal/conversation/history (view="inherited")`
///    以支持二次分叉（A -> B -> C），必要时回落到 `conversation.origin.sourceTurnId`。
pub(super) async fn resolve_fork_anchor_turn(
    rpc: &RpcClient,
    thread_id: &str,
    thread: &Value,
) -> Option<String> {
    if let Some(local) = last_terminal_turn_id(thread) {
        return Some(local);
    }
    let conversation = thread.get("conversation")?;
    let turn_count = conversation
        .pointer("/historySeed/turnCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if turn_count == 0 {
        return None;
    }
    let mut cursor: Option<String> = None;
    let mut last_inherited: Option<String> = None;
    for _ in 0..64 {
        let mut params = json!({
            "threadId": thread_id,
            "view": "inherited",
        });
        if let Some(ref c) = cursor {
            params["cursor"] = json!(c);
        }
        let Ok(page) = rpc.call("areal/conversation/history", params).await else {
            break;
        };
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
            Some(next) if !next.is_empty() => cursor = Some(next.to_owned()),
            _ => break,
        }
    }
    last_inherited.or_else(|| {
        (conversation
            .pointer("/origin/boundary")
            .and_then(Value::as_str)
            == Some("after"))
        .then(|| {
            conversation
                .pointer("/origin/sourceTurnId")
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .flatten()
    })
}

pub(super) fn format_effective_model(config: &Value) -> Option<String> {
    let model = &config["model"];
    let model_id = model["modelId"].as_str()?;
    let provider_id = model["providerId"].as_str().unwrap_or("default");
    Some(format!("{provider_id}:{model_id}"))
}

pub(super) fn infer_mode_from_config(config: &Value, default_mode: &str) -> String {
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

pub(super) fn last_terminal_turn_id(thread: &Value) -> Option<String> {
    thread["turns"]
        .as_array()?
        .iter()
        .rev()
        .find(|turn| turn["status"].as_str() != Some("inProgress"))
        .and_then(|turn| turn["id"].as_str())
        .map(str::to_owned)
}
