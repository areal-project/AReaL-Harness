//! Tool dispatch and lifecycle hooks. Command tools and hooks belong to the Turn's Runtime scope.
use super::*;
use areal_protocol::{DynamicToolResponse, HookExecution};
use registry::RegisteredTool;

pub(super) struct Invocation<'a> {
    pub engine: &'a Arc<Engine>,
    pub cell: &'a Arc<Cell>,
    pub cancel: &'a CancellationToken,
    pub call: &'a ToolCall,
    pub scope: &'a str,
    pub granted_scope: Option<String>,
    pub operation: &'a str,
    pub item_id: &'a str,
    pub thread_id: &'a str,
    pub turn_id: &'a str,
    pub host: Option<Arc<dyn DynamicToolHost>>,
    pub swarm: Option<Arc<SwarmHost>>,
    pub entry: Arc<RegisteredTool>,
    pub remaining_output: usize,
    pub nested: bool,
    pub program_budget: Option<program::CallBudget>,
    pub nested_halt: &'a std::sync::atomic::AtomicBool,
    pub nested_output_bytes: &'a std::sync::atomic::AtomicUsize,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HookResponse {
    #[serde(default)]
    decision: Decision,
    reason: Option<String>,
    updated_arguments: Option<Value>,
}
#[derive(Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Decision {
    #[default]
    Allow,
    Block,
}

fn invalid(error: impl std::fmt::Display) -> rt::Error {
    rt::Error::new(rt::ErrorCode::InvalidArgument, error.to_string())
}
fn unknown(error: impl std::fmt::Display) -> rt::Error {
    rt::Error::new(rt::ErrorCode::Unavailable, error.to_string())
}
async fn check_browser_dispatch(
    permits: &Mutex<HashSet<String>>,
    response: &mut DynamicToolResponse,
) -> rt::Result<()> {
    if response.structured_content.as_ref().is_some_and(|content| {
        content["code"] == "outcome_unknown" && content["dispatch"] == "unknown"
    }) {
        permits.lock().await.clear();
        let mut error = unknown("desktop tool outcome is UNKNOWN; inspect before another action");
        error.details = response.structured_content.take();
        return Err(error);
    }
    Ok(())
}

fn uncertain(error: &rt::Error) -> bool {
    matches!(
        error.code,
        rt::ErrorCode::Unavailable | rt::ErrorCode::StaleHandle | rt::ErrorCode::CleanupFailed
    )
}

fn normalize_edit_files_shorthand(args: &Value) -> Option<Value> {
    let files = args.as_object()?.get("files")?.as_array()?;
    if args.as_object()?.len() != 1 || files.is_empty() {
        return None;
    }
    let mut changed = false;
    let mut normalized_files = Vec::with_capacity(files.len());
    for item in files {
        let Some(obj) = item.as_object() else {
            normalized_files.push(item.clone());
            continue;
        };
        let is_flat_patch = obj.get("path").is_some_and(Value::is_string)
            && obj.get("oldText").is_some_and(Value::is_string)
            && obj.get("newText").is_some_and(Value::is_string)
            && !obj.contains_key("patches")
            && !obj.contains_key("text")
            && !obj.contains_key("replace")
            && obj.keys().all(|k| {
                matches!(
                    k.as_str(),
                    "path"
                        | "oldText"
                        | "newText"
                        | "fileVersion"
                        | "expectedSha256"
                        | "permissionRequest"
                )
            });
        if is_flat_patch {
            let mut next = obj.clone();
            let old_text = next.remove("oldText").unwrap();
            let new_text = next.remove("newText").unwrap();
            next.insert(
                "patches".into(),
                json!([{"oldText": old_text, "newText": new_text}]),
            );
            normalized_files.push(Value::Object(next));
            changed = true;
        } else {
            normalized_files.push(item.clone());
        }
    }
    changed.then(|| json!({"files": normalized_files}))
}

impl Invocation<'_> {
    pub async fn run(
        mut self,
        post_hook_failure: &mut Option<rt::Error>,
    ) -> rt::Result<(bool, Value)> {
        let mut arguments: Value = serde_json::from_str(&self.call.arguments).map_err(invalid)?;
        let shorthand = if self.call.name == "edit_files" {
            normalize_edit_files_shorthand(&arguments)
                .map(|normalized| std::mem::replace(&mut arguments, normalized))
        } else {
            None
        };
        self.validate(&arguments)?;
        if let Some(raw_model_arguments) = shorthand {
            self.edit(|execution, _| {
                execution.model_arguments = Some(raw_model_arguments);
                execution.effective_arguments = Some(arguments.clone());
            })
            .await?;
        }
        {
            let state = self.cell.state.lock().await;
            if matches!(self.entry.backend, Backend::Mcp(_))
                && state.active.as_ref().is_some_and(|active| {
                    active.direct_tool.is_none() && !active.tool_exposure.admits(&self.call.name)
                })
            {
                return Err(rt::Error::new(
                    rt::ErrorCode::PermissionDenied,
                    "MCP_SCHEMA_NOT_OFFERED: search for the tool and call it on the next model request",
                ));
            }
            if state.thread.is_read_only_side()
                && !(self.call.name == "side_context_read"
                    && matches!(self.entry.backend, Backend::Core))
                && !(state.thread.side_workspace_read()
                    && super::side_file_tool(&self.call.name, &self.entry.backend))
            {
                return Err(rt::Error::new(
                    rt::ErrorCode::PermissionDenied,
                    "SIDE_POLICY_VIOLATION",
                ));
            }
            if state.thread.side_workspace_read()
                && super::side_file_tool(&self.call.name, &self.entry.backend)
            {
                if !self.engine.side_workspace_read_available() {
                    return Err(rt::Error::new(
                        rt::ErrorCode::Unavailable,
                        "WORKSPACE_READ_UNAVAILABLE",
                    ));
                }
                let path = arguments.get("path").and_then(Value::as_str).unwrap_or(".");
                let runtime = self.engine.runtime.as_ref().ok_or_else(|| {
                    rt::Error::new(rt::ErrorCode::Unavailable, "WORKSPACE_READ_UNAVAILABLE")
                })?;
                let uri = super::resource_uri(path, runtime).map_err(invalid)?;
                if uri != "workspace://repo" && !uri.starts_with("workspace://repo/") {
                    return Err(rt::Error::new(
                        rt::ErrorCode::PermissionDenied,
                        "SIDE_POLICY_VIOLATION",
                    ));
                }
            }
            if state
                .thread
                .turns
                .last()
                .and_then(|t| t.configuration.as_ref())
                .is_some_and(|c| c.read_only)
                && matches!(
                    self.entry.backend,
                    Backend::Client
                        | Backend::Mcp(_)
                        | Backend::Plugin(_)
                        | Backend::Coordination
                        | Backend::Swarm
                )
                && !crate::agents::read_only_tool(&self.call.name, &self.entry.backend)
            {
                return Err(rt::Error::new(
                    rt::ErrorCode::PermissionDenied,
                    "read-only turns cannot invoke ambient hosts or writable workgroup executors",
                ));
            }
            if state
                .thread
                .turns
                .last()
                .and_then(|turn| turn.configuration.as_ref())
                .and_then(|c| c.tool_allowlist.as_ref())
                .is_some_and(|allowlist| !allowlist.contains(&self.call.name))
            {
                return Err(rt::Error::new(
                    rt::ErrorCode::PermissionDenied,
                    "tool is outside the immutable Turn allowlist",
                ));
            }
        }
        let core_container = matches!(self.entry.backend, Backend::Core)
            && matches!(
                self.call.name.as_str(),
                "tool_search" | "edit_files" | "tool_program"
            );
        // 部署策略硬拒绝容器时，插件和 tools.hooks 都不能先收到这次调用。
        if core_container && self.engine.explicitly_denies_tool(&self.call.name) {
            return Err(rt::Error::new(
                rt::ErrorCode::PermissionDenied,
                "tool denied by permissions.deny",
            ));
        }
        let container_hooks = core_container && self.matching_hooks().next().is_some();
        let (hook_name, hook_input) = crate::plugin_hooks::tool_input(&self.call.name, &arguments);
        let effects = self
            .engine
            .plugin_hook_event(
                self.cell,
                areal_plugins::hooks::HookEvent::PreToolUse,
                json!({"tool_name":hook_name,"tool_input":hook_input,"tool_use_id":self.call.id}),
                self.cancel,
            )
            .await
            .map_err(unknown)?;
        if let Some(reason) = effects.block {
            return Ok((false, json!({"blockedByHook":true,"reason":reason})));
        }
        if let Some(updated) = effects.updated_input {
            arguments = crate::plugin_hooks::updated_input(&self.call.name, &arguments, updated)
                .map_err(invalid)?;
            self.validate(&arguments)?;
            self.edit(|execution, _| {
                execution.model_arguments = None;
                execution.effective_arguments = Some(arguments.clone());
            })
            .await?;
        }
        if !container_hooks
            && matches!(
                self.entry.backend,
                Backend::Coordination | Backend::Core | Backend::Swarm
            )
        {
            self.engine
                .approval(
                    self.cell,
                    &self.call.id,
                    &self.call.name,
                    &arguments,
                    self.cancel,
                )
                .await
                .map_err(|error| {
                    if error.code == rt::ErrorCode::ScopeClosed {
                        admission::not_sent("tool cancelled before approval completed")
                    } else {
                        error
                    }
                })?;
            if self.cancel.is_cancelled() {
                return Err(admission::not_sent("cancelled before dispatch"));
            }
            // Core 编排负责收齐已准入叶子；取消不能在外层丢弃解释器与结算 future。
            let _owner = self.admit_execution(admission::Stage::Tool).await?;
            let (success, value) = self.invoke(&arguments, None, false).await?;
            return self
                .codex_post(&arguments, success, value, post_hook_failure)
                .await;
        }
        for hook in self.hooks(HookEvent::PreToolUse) {
            let response = self.hook(hook, &arguments, None).await?;
            if response.decision == Decision::Block {
                return Ok((
                    false,
                    json!({"blockedByHook":hook.name,"reason":response.reason}),
                ));
            }
            if let Some(updated) = response.updated_arguments {
                self.validate(&updated)?;
                arguments = updated;
                self.edit(|execution, _| {
                    execution.model_arguments = None;
                    execution.effective_arguments = Some(arguments.clone());
                })
                .await?;
            }
        }
        let hook_arguments = arguments.clone();
        if matches!(self.entry.backend, Backend::Builtin)
            && let Some(runtime) = &self.engine.runtime
        {
            let model_arguments = arguments.clone();
            self.cell
                .state
                .lock()
                .await
                .active
                .as_ref()
                .unwrap()
                .handles
                .resolve(&self.call.name, &mut arguments, runtime)
                .map_err(|e| match e.downcast::<CausalVersionConflict>() {
                    Ok(conflict) => rt::Error::new(rt::ErrorCode::Conflict, conflict.0),
                    Err(other) => invalid(other),
                })?;
            if arguments != model_arguments {
                self.edit(|execution, _| {
                    execution.model_arguments = Some(model_arguments.clone());
                    execution.effective_arguments = Some(arguments.clone());
                })
                .await?;
            }
        }
        let requested_permissions = self
            .engine
            .requested_permissions(self.cell, &self.call.name, &mut arguments)
            .await?;
        if requested_permissions.is_some() {
            self.edit(|execution, _| execution.effective_arguments = Some(arguments.clone()))
                .await?;
        }
        let (explicit_preset, can_request) = {
            let state = self.cell.state.lock().await;
            let config = state
                .thread
                .turns
                .last()
                .and_then(|turn| turn.configuration.as_ref());
            (
                config.is_some_and(|c| c.options.permission_preset.is_some()),
                crate::permissions::can_request_permissions(
                    config,
                    &state.thread,
                    self.cell.research,
                ),
            )
        };
        let browser_plan = if self.call.name == "browser_v1"
            && matches!(self.entry.backend, Backend::Client)
            && !self.engine.explicitly_denies_tool("browser_v1")
            && (arguments["operation"] == "describe"
                || matches!(
                    arguments["operation"].as_str(),
                    Some(
                        "act"
                            | "wait"
                            | "navigate"
                            | "newPage"
                            | "openDocument"
                            | "runBatch"
                            | "observe"
                            | "capture"
                            | "diagnostics"
                            | "command"
                    )
                )) {
            let host = self
                .host
                .as_ref()
                .ok_or_else(|| invalid("browser host unavailable"))?;
            let _plan_resources = self.admit_execution(admission::Stage::BrowserPlan).await?;
            let discover = !explicit_preset && arguments["operation"] == "describe";
            let mut request = json!({"threadId":self.thread_id,"turnId":self.turn_id,"itemId":self.item_id,
                "callId":self.call.id,"tool":"browser_v1","arguments":arguments,"hostGeneration":host.id()});
            if discover {
                request["discoverProvider"] = json!(true);
            }
            let reply = host
                .prepare_browser(request, self.cancel.clone())
                .await
                .map_err(invalid)?;
            if discover
                && (reply.is_none()
                    || reply.as_ref().is_some_and(|p| {
                        p["providerKind"] == "legacy_browser" && p["skipPlanToken"] == true
                    }))
            {
                None
            } else {
                let prepared =
                    reply.ok_or_else(|| invalid("browser prepare capability unavailable"))?;
                if let Some(code) = prepared["error"].as_str() {
                    let mut error =
                        invalid(format!("browser prepare {code}; dispatch is not_sent"));
                    // 只透传宿主诊断枚举，不把页面内容或任意异常详情带入模型上下文。
                    let reason = prepared["details"]["reason"]
                        .as_str()
                        .or_else(|| prepared["reason"].as_str())
                        .filter(|reason| {
                            matches!(
                                *reason,
                                "ax_target_invalid"
                                    | "content_quads_unavailable"
                                    | "target_outside_viewport"
                                    | "hit_target_mismatch"
                                    | "target_unavailable"
                                    | "action_not_sent"
                                    | "browser_capacity_busy"
                                    | "capture_not_granted"
                                    | "invalid_observation"
                                    | "stale_snapshot"
                                    | "unsupported_operation"
                            )
                        });
                    error.details = Some(json!({"dispatch":"not_sent", "reason":reason}));
                    return Err(error);
                }
                if (discover && prepared["providerKind"] != "native_webview")
                    || (prepared["providerKind"] == "native_webview"
                        && (host.identity() != "desktop-owner"
                            || prepared["hostGeneration"] != host.id()
                            || !crate::permissions::valid_native_plan(&prepared, &arguments)))
                    || prepared["preparedActionId"]
                        .as_str()
                        .is_none_or(str::is_empty)
                    || (arguments["operation"] != "describe"
                        && prepared["pageId"] != arguments["parameters"]["pageId"])
                    || prepared["operation"] != arguments["operation"]
                    || prepared["origin"].as_str().is_none()
                    || prepared["fingerprint"].as_str().is_none()
                    || (arguments["operation"] == "openDocument"
                        && (!matches!(
                            prepared["document"]["scope"]["kind"].as_str(),
                            Some("exactHtml" | "workspaceDirectory")
                        ) || prepared["document"]["scope"]["canonicalFile"]
                            .as_str()
                            .is_none()
                            || prepared["document"]["entryDigest"].as_str().is_none()
                            || (prepared["document"]["scope"]["kind"] == "workspaceDirectory"
                                && prepared["document"]["scope"]["canonicalRoot"]
                                    .as_str()
                                    .is_none())
                            || prepared["parameters"] != arguments["parameters"]))
                {
                    return Err(invalid("browser host returned an invalid plan"));
                }
                self.edit(|execution, _| {
                    // 审批计划留在审计记录，模型回放只使用经 hooks 校验的规范参数。
                    execution.model_arguments = Some(arguments.clone());
                    execution.effective_arguments =
                        Some(json!({"arguments":arguments,"plan":prepared}))
                })
                .await?;
                Some(prepared)
            }
        } else {
            None
        };
        self.engine
            .approval_with_browser_plan(
                self.cell,
                &self.call.id,
                &self.call.name,
                &arguments,
                browser_plan.as_ref().map(|plan| (plan, self.item_id)),
                self.cancel,
            )
            .await
            .map_err(|error| {
                if error.code == rt::ErrorCode::ScopeClosed {
                    admission::not_sent("tool cancelled before approval completed")
                } else {
                    error
                }
            })?;
        if self.cancel.is_cancelled() {
            return Err(admission::not_sent("cancelled after approval"));
        }
        let pooled_command = self.nested
            && matches!(self.entry.backend, Backend::Builtin)
            && matches!(self.call.name.as_str(), "run_command" | "verify_command")
            && requested_permissions.is_none();
        // 只对实际派发持有叶子许可；此前的人审和已完成的 pre-hook 不占用它。
        let resources = self.admit_execution(admission::Stage::Tool).await?;
        if let Some(permissions) = requested_permissions {
            self.granted_scope = Some(
                self.engine
                    .approved_operation_scope(self.cell, &self.call.id, permissions)
                    .await?,
            );
        } else if pooled_command {
            self.granted_scope = Some(
                self.engine
                    .checkout_command_scope(self.cell, &self.call.id, self.scope)
                    .await?,
            );
        } else if matches!(
            self.call.name.as_str(),
            "read_process" | "write_process" | "terminate_process"
        ) {
            self.granted_scope = self
                .cell
                .state
                .lock()
                .await
                .active
                .as_ref()
                .and_then(|active| {
                    arguments["processId"]
                        .as_str()
                        .and_then(|id| active.handles.process_scopes.get(id))
                })
                .cloned();
            if let Some(scope) = &self.granted_scope {
                self.edit(|execution, _| execution.scope_id = scope.clone())
                    .await?;
            }
        }
        if browser_plan.is_some() {
            let current = self.cell.bindings.read().await.host.clone();
            if self
                .host
                .as_ref()
                .zip(current.as_ref())
                .is_none_or(|(prepared, active)| prepared.id() != active.id() || active.is_closed())
            {
                return Err(invalid(
                    "desktop host changed after approval; prepare again",
                ));
            }
        }
        if self.cancel.is_cancelled() {
            return Err(admission::not_sent("cancelled before dispatch"));
        }
        let trusted_observation = admission::observation(&self.entry);
        let result = if container_hooks
            || matches!(self.entry.backend, Backend::Mcp(_) | Backend::Plugin(_))
        {
            // 编排容器和外部后端负责结算已派发调用；不能先丢弃执行 future。
            self.invoke(&arguments, browser_plan.as_ref(), can_request)
                .await
        } else if matches!(self.entry.backend, Backend::Builtin)
            && matches!(
                self.call.name.as_str(),
                "fs_write" | "fs_create" | "fs_apply_patches"
            )
        {
            self.invoke(&arguments, browser_plan.as_ref(), can_request)
                .await
        } else if matches!(self.entry.backend, Backend::Builtin)
            && matches!(self.call.name.as_str(), "run_command" | "verify_command")
        {
            let runtime = self
                .engine
                .runtime
                .as_ref()
                .expect("registered Runtime tool");
            let mut invocation =
                Box::pin(self.invoke(&arguments, browser_plan.as_ref(), can_request));
            tokio::select! {
                biased;
                result = &mut invocation => result,
                _ = self.cancel.cancelled() => {
                    // 嵌套预算不属于 Turn。只撤销该调用借用的私有域；整轮取消才可关闭共享域。
                    let turn_cancelled = self.cell.state.lock().await.active.as_ref().is_some_and(|a| a.id==self.turn_id && a.cancel.is_cancelled());
                    if self.execution_scope()==self.scope && !turn_cancelled {
                        return Err(unknown("command cancellation has no confirmed private scope; inspect the original operation"));
                    }
                    let cleanup = runtime.client.close_scope(self.execution_scope()).await;
                    let result = invocation.await;
                    match cleanup {
                        Ok(scope) if scope.scope_id==self.execution_scope() && scope.state==rt::ScopeState::Closed && scope.active_processes==0 && scope.cleanup_error.is_none() => result,
                        Ok(_) => Err(unknown("Runtime did not confirm cleanup of the original command scope")) ,
                        Err(error) => {
                            let mut failure = unknown("Runtime scope cleanup failed; tool outcome is UNKNOWN");
                            failure.details = Some(json!({"cleanupError":error,"invocationResult":result}));
                            Err(failure)
                        }
                    }
                }
            }
        } else {
            tokio::select! {
                biased;
                result = self.invoke(&arguments, browser_plan.as_ref(), can_request) => result,
                _ = self.cancel.cancelled() => {
                    if trusted_observation || matches!(self.entry.backend, Backend::Builtin) && self.call.name=="read_process" {
                        let mut error=rt::Error::new(rt::ErrorCode::ScopeClosed,"observation cancelled; no result was collected; no process was terminated");
                        error.details=Some(json!({"processId":arguments.get("processId"),"observationCancelled":true}));
                        Err(error)
                    } else {
                        Err(unknown("interrupted tool invocation; outcome is UNKNOWN"))
                    }
                },
            }
        };
        drop(resources);
        if pooled_command
            && !self.cancel.is_cancelled()
            && let Ok((_, value)) = &result
            && self.execution_scope() != self.scope
        {
            self.engine
                .return_command_scope(self.cell, self.scope, self.execution_scope(), value)
                .await;
        } else if self.call.name == "read_process"
            && let Ok((_, value)) = &result
        {
            self.engine.collect_command_scope(self.cell, value).await;
        }
        // Known capture failures still run ordinary failure hooks. A cancelled
        // capture never submitted the write and must not start effectful hooks.
        if result.as_ref().is_err_and(|error| {
            uncertain(error)
                || self.cancel.is_cancelled()
                    && (error.code == rt::ErrorCode::ScopeClosed
                        || error.details.as_ref().is_some_and(|details| {
                            details["reason"] == "FILE_BEFORE_CAPTURE_FAILED"
                        }))
        }) {
            return result;
        }
        let (success, mut value) = match result {
            Ok(result) => result,
            Err(error) => (false, self.failure(&arguments, error)),
        };

        if matches!(self.entry.backend, Backend::Builtin) {
            permission_guidance(&self.call.name, &mut value, can_request);
            if value["error"]["code"] == "INVALID_ARGUMENT" {
                navigation::add_search_guidance(&self.call.name, &mut value);
            }
        }
        let event = if success {
            HookEvent::PostToolUse
        } else {
            HookEvent::PostToolUseFailure
        };
        let hooks = self.hooks(event);
        if !hooks.is_empty() {
            // Commit the actual tool outcome before invoking potentially effectful hooks.
            // A hook failure must never turn a successful write into a retryable failure.
            let prepared = self
                .engine
                .prepare_tool_result(self.cell, self.item_id, &self.call.name, &value, None)
                .await
                .map_err(unknown)?;
            self.edit(|execution, content| {
                execution.outcome = if success {
                    ToolOutcome::Succeeded
                } else {
                    ToolOutcome::Failed
                };
                *content = Some(if prepared.value == value {
                    content_items(&value)
                } else {
                    vec![json!({"type":"inputText","text":prepared.value.to_string()})]
                });
                execution.result_snapshot = prepared.snapshot;
                execution.output_projection = Some(prepared.metrics);
            })
            .await?;
        }
        for hook in hooks {
            if let Err(failure) = self.hook(hook, &hook_arguments, Some(&value)).await {
                *post_hook_failure = Some(failure);
                break;
            }
        }

        self.codex_post(&hook_arguments, success, value, post_hook_failure)
            .await
    }

    async fn codex_post(
        &self,
        args: &Value,
        success: bool,
        value: Value,
        post_hook_failure: &mut Option<rt::Error>,
    ) -> rt::Result<(bool, Value)> {
        // Persist actual outcome before effectful post handlers; feedback cannot roll back
        // a write or make it replayable. The model projection may be replaced separately.

        let prepared = self
            .engine
            .prepare_tool_result(self.cell, self.item_id, &self.call.name, &value, None)
            .await
            .map_err(unknown)?;
        self.edit(|execution, content| {
            execution.outcome = if success {
                ToolOutcome::Succeeded
            } else {
                ToolOutcome::Failed
            };
            execution.result_snapshot = prepared.snapshot;
            execution.output_projection = Some(prepared.metrics);
            *content = Some(content_items(&value));
        })
        .await?;

        // 持久化后只认受信宿主的原始结构化回执，后置 Hook 不能伪造或抹去停泊。
        if matches!(self.entry.backend, Backend::Swarm)
            && self.call.name == "swarm_wait"
            && success
            && value["structuredContent"]["status"] == "armed"
            && value["structuredContent"]["waitId"]
                .as_str()
                .is_some_and(|id| !id.is_empty())
        {
            self.cell
                .state
                .lock()
                .await
                .active
                .as_mut()
                .unwrap()
                .swarm_wait_armed = true;
        }
        let (name, input) = crate::plugin_hooks::tool_input(&self.call.name, args);
        let effects = match self.engine.plugin_hook_event(self.cell,areal_plugins::hooks::HookEvent::PostToolUse,
            json!({"tool_name":name,"tool_input":input,"tool_response":value,"tool_use_id":self.call.id}),self.cancel).await {
            Ok(effects) => effects,
            Err(error) => {
                // 迟到的是 hook 故障；原操作已经结算，不得把实际写入覆盖成 UNKNOWN。
                *post_hook_failure = Some(unknown(error));
                return Ok((success, value));
            }
        };
        if let Some(reason) = effects.block.or(effects.stop) {
            return Ok((
                success,
                json!({"hookFeedback":reason,"toolOutcomeRetained":true}),
            ));
        }
        Ok((success, value))
    }

    fn failure(&self, arguments: &Value, error: rt::Error) -> Value {
        let mut value = json!({"error":error});
        if let Some(hint) =
            creation_conflict_hint(&self.entry.backend, &self.call.name, arguments, &error)
        {
            value["hint"] = json!(hint);
        }
        value
    }

    fn validate(&self, args: &Value) -> rt::Result<()> {
        if serde_json::to_vec(args).map_err(invalid)?.len() > registry::MAX_ARGUMENT_BYTES {
            return Err(invalid("tool arguments exceed 64 KiB"));
        }

        self.entry.validate_input(args).map_err(invalid)
    }
    fn matching_hooks(&self) -> impl Iterator<Item = &HookDefinition> {
        self.engine
            .extensions
            .hooks
            .iter()
            .filter(|h| !self.cell.research && (h.matcher == "*" || h.matcher == self.call.name))
    }
    fn hooks(&self, event: HookEvent) -> Vec<&HookDefinition> {
        self.matching_hooks().filter(|h| h.event == event).collect()
    }
    fn execution_scope(&self) -> &str {
        self.granted_scope.as_deref().unwrap_or(self.scope)
    }

    async fn invoke(
        &self,
        args: &Value,
        approval_plan: Option<&Value>,
        can_request: bool,
    ) -> rt::Result<(bool, Value)> {
        trajectory::record_json(
            &tracing::Span::current(),
            "areal.tool.call.effective_arguments",
            args,
        );
        let mut response = match &self.entry.backend {
            Backend::Agent => {
                return super::agents::invoke(self.engine, self.cell, &self.call.name, args)
                    .await
                    .map_err(invalid);
            }
            Backend::Core => {
                if self.call.name == "edit_files" {
                    return self.engine.edit_files(self, args).await;
                }
                if self.call.name == "tool_program" {
                    return self.engine.tool_program(self, args).await;
                }
                return self
                    .engine
                    .core_tool(
                        self.cell,
                        self.turn_id,
                        &self.call.id,
                        &self.call.name,
                        args,
                        self.cancel,
                    )
                    .await
                    .map(|value| {
                        (
                            !self.call.name.starts_with("scheduled_task_")
                                || value.get("error").is_none(),
                            value,
                        )
                    })
                    .map_err(|error| {
                        if self.call.name == "development_service_start"
                            && matches!(error, Error::Storage(_))
                        {
                            return unknown(error);
                        }
                        let mut result = invalid(&error);
                        if let Error::Invalid(message) = &error
                            && let Some(details) = message.strip_prefix("GOAL_COMPLETION_PENDING: ")
                        {
                            result.details = serde_json::from_str(details).ok();
                        }
                        result
                    });
            }
            Backend::Coordination => {
                if self.call.name.starts_with("agent_") {
                    let mut arguments = args.clone();
                    if self.call.name == "agent_spawn" && arguments.get("intent").is_some() {
                        // 委派幂等键属于父会话与 Turn，不能直接复用模型的不透明关联 ID。
                        let digest =
                            crate::desktop::digest(&(self.thread_id, self.turn_id, &self.call.id))
                                .map_err(invalid)?;
                        arguments["requestId"] = json!(format!("agent-spawn:{digest}"));
                    }
                    return self
                        .engine
                        .coordinate_agent(
                            self.cell,
                            self.turn_id,
                            &self.call.name,
                            &arguments,
                            self.cancel,
                        )
                        .await
                        .map(|value| {
                            let success =
                                self.call.name != "agent_spawn" || value["status"] != "failed";
                            (success, value)
                        })
                        .map_err(|error| {
                            if matches!(error.downcast_ref::<Error>(), Some(Error::Storage(_))) {
                                unknown(error)
                            } else {
                                invalid(error)
                            }
                        });
                }
                return self
                    .engine
                    .coordinate(
                        &format!("{}/{}", self.thread_id, self.turn_id),
                        &self.call.name,
                        args,
                        self.cancel,
                    )
                    .await
                    .map(|value| (true, value))
                    .map_err(invalid);
            }
            Backend::Builtin => {
                let runtime = self
                    .engine
                    .runtime
                    .as_ref()
                    .expect("registered Runtime tool");
                let mut effective = args.clone();
                if self.call.name == "search_files"
                    && let Some(fields) = effective.as_object_mut()
                    && let Some(limit) = fields.get("limit").and_then(Value::as_u64)
                {
                    fields.insert(
                        "limit".into(),
                        json!(limit.min(super::SEARCH_FILES_MAX_LIMIT)),
                    );
                }
                let state = self.cell.state.lock().await;
                let call = ToolCall {
                    id: self.call.id.clone(),
                    name: self.call.name.clone(),
                    arguments: effective.to_string(),
                };
                let ordinary_search =
                    call.name == "search_files" && !state.thread.is_read_only_side();
                if matches!(call.name.as_str(), "read_file" | "environment_info")
                    || ordinary_search
                        && runtime.client.info().capabilities["filesystem"]["search"]
                            != "scopedNativeV1"
                {
                    drop(state);
                    // 导航辅助进程只读文件，不能继承普通命令的写租约并排队等待后台作者。
                    let navigation_scope = self
                        .engine
                        .navigation_scope(self.cell, &self.call.id, self.execution_scope())
                        .await?;
                    // 额度紧时沿用小页，先保留调用回执、JSON 转义和最终交接所需的空间。
                    let spare = self.remaining_output.saturating_sub(
                        MIN_TOOL_OUTPUT_BUDGET
                            + HANDOFF_OUTPUT_RESERVE
                            + 2 * self.call.arguments.len(),
                    );
                    let output_limit = result_limit(&call.name).min(MAX_RESULT + spare / 2);
                    return navigation::invoke(
                        runtime,
                        &navigation_scope,
                        self.operation,
                        &call.name,
                        &effective,
                        can_request,
                        output_limit,
                    )
                    .await;
                }
                if call.name == "image_read" {
                    drop(state);
                    return images::read(
                        self.engine,
                        runtime,
                        self.execution_scope(),
                        self.operation,
                        &effective,
                    )
                    .await;
                }
                let mut request = request_with_policy(
                    &call,
                    &runtime.workspace,
                    &runtime.client.info().runtime_epoch,
                    &state.active.as_ref().unwrap().process_cursors,
                    &self.engine.extensions.policy,
                )
                .map_err(invalid)?;
                drop(state);
                if let Request::File(command) = &request {
                    file_before::prepare(self, &runtime.client, command).await?;
                }
                let mut verification_receipt = None;
                let mut restricted_command_scope = false;
                if let Request::Command(command) = &mut request {
                    if effective.get("stdinOpen").is_none() && call.name == "run_command" {
                        command.stdin_open = !self.engine.limits.command_stdin_closed;
                    }
                    // 在验证子进程之前解析系统 shim，避免进入沙箱后查询开发工具路径。
                    if command
                        .argv
                        .first()
                        .is_some_and(|arg| arg == "/usr/bin/python3")
                    {
                        command.argv[0] = super::navigation::python_executable()?;
                    }
                    let scope: rt::ScopeInfo = runtime
                        .client
                        .call("scope.get", json!({"scopeId":self.execution_scope()}))
                        .await?;
                    restricted_command_scope = restricted_process_scope(&scope);
                    command.timeout_ms = command.timeout_ms.min(scope.limits.wall_time_ms);
                    if call.name == "verify_command" {
                        let scratch = self.engine.command_scratch(self.cell).ok_or_else(|| {
                            invalid("verify_command requires configured task scratch")
                        })?;
                        let cwd = if command.cwd == "workspace://repo" {
                            runtime.workspace.clone()
                        } else if let Some(path) = command.cwd.strip_prefix("workspace://repo/") {
                            runtime.workspace.join(path)
                        } else if command.cwd == "workspace://scratch" {
                            runtime.command_scratch.as_ref().unwrap().clone()
                        } else if let Some(path) = command.cwd.strip_prefix("workspace://scratch/")
                        {
                            runtime.command_scratch.as_ref().unwrap().join(path)
                        } else {
                            return Err(invalid("unsupported verification cwd"));
                        };
                        let identity = uuid::Uuid::new_v4().simple().to_string();
                        verification_receipt = Some(format!(
                            "{}/verification/{identity}.json",
                            self.engine.scratch_uri(self.cell)
                        ));
                        let request = json!({"argv":command.argv,"cwd":cwd,"workspace":runtime.workspace,"scratch":scratch,"identity":identity});
                        command.argv = vec![
                            super::navigation::python_executable()?,
                            "-I".into(),
                            "-B".into(),
                            "-c".into(),
                            include_str!("verification.py").into(),
                            request.to_string(),
                        ];
                    }
                }
                if let Request::Command(command) = &mut request
                    && let Some(scratch) = self.engine.command_scratch(self.cell)
                {
                    // 通过协议环境传递 scratch，保留 argv[0] 的可信程序身份。
                    command
                        .environment
                        .insert("TMPDIR".into(), scratch.display().to_string());
                    command
                        .environment
                        .insert("PYTHONDONTWRITEBYTECODE".into(), "1".into());
                }
                let command_argv = match &request {
                    Request::Command(command) if self.call.name == "run_command" => {
                        Some(command.argv.clone())
                    }
                    _ => None,
                };
                let file_write = matches!(&request, Request::File(command) if command.writes());
                if file_write {
                    file_before::check_cancel(self.cancel).map_err(file_before::not_sent)?;
                }
                let navigation_scope = if ordinary_search {
                    Some(
                        self.engine
                            .navigation_scope(self.cell, &call.id, self.execution_scope())
                            .await?,
                    )
                } else {
                    None
                };
                let invocation = execute(
                    &runtime.client,
                    request,
                    navigation_scope
                        .as_deref()
                        .unwrap_or(self.execution_scope()),
                    self.operation,
                    &self.engine.extensions.policy,
                    self.nested,
                );
                let (success, mut result) = if file_write {
                    tokio::select! {
                        biased;
                        result = invocation => result?,
                        _ = self.cancel.cancelled() => {
                            return Err(unknown("interrupted file write; outcome is UNKNOWN"));
                        }
                    }
                } else {
                    invocation.await?
                };
                let mut read_process_meta = None;
                if let Some(process) = result["processId"].as_str().map(str::to_owned) {
                    let receipt = {
                        let mut state = self.cell.state.lock().await;
                        let handles = &mut state.active.as_mut().unwrap().handles;
                        if self.call.name == "read_process" {
                            read_process_meta = Some((
                                handles.process_scopes.get(&process).cloned(),
                                handles.process_commands.get(&process).cloned(),
                            ));
                        } else {
                            handles
                                .process_scopes
                                .insert(process.clone(), self.execution_scope().to_owned());
                        }
                        if self.call.name == "run_command"
                            && let Some(argv) = &command_argv
                        {
                            handles
                                .process_commands
                                .insert(process.clone(), argv.clone());
                        }
                        if let Some(receipt) = verification_receipt {
                            handles.verification.insert(process.clone(), receipt);
                        }
                        if handles.verification.contains_key(&process) {
                            if result["state"] == "exited" {
                                handles.pending_verifications.remove(&process);
                            } else {
                                handles.pending_verifications.insert(process.clone());
                            }
                        }
                        handles.verification.get(&process).cloned()
                    };
                    if let Some(receipt) = receipt {
                        verification::attach(
                            &runtime.client,
                            self.execution_scope(),
                            &receipt,
                            &mut result,
                        )
                        .await;
                    }
                }
                if !success && matches!(self.call.name.as_str(), "run_command" | "verify_command") {
                    add_command_sandbox_guidance(
                        &mut result,
                        restricted_command_scope,
                        can_request && self.call.name == "run_command",
                        command_argv.as_deref().unwrap_or_default(),
                    );
                } else if !success
                    && self.call.name == "read_process"
                    && result["processComplete"] == true
                {
                    let (stored_scope, stored_argv) = read_process_meta.unwrap_or((None, None));
                    let scope_id = stored_scope.as_deref().unwrap_or(self.execution_scope());
                    let restricted = runtime
                        .client
                        .call::<_, rt::ScopeInfo>("scope.get", json!({"scopeId": scope_id}))
                        .await
                        .is_ok_and(|scope| restricted_process_scope(&scope));
                    add_command_sandbox_guidance(
                        &mut result,
                        restricted,
                        can_request,
                        stored_argv.as_deref().unwrap_or_default(),
                    );
                }
                return Ok((success, result));
            }
            Backend::Command(tool) => {
                let value = self
                    .command(
                        self.scope,
                        &tool.argv,
                        tool.timeout_ms,
                        self.operation,
                        args,
                        areal_protocol::MAX_TOOL_RESULT_BYTES,
                    )
                    .await?;
                serde_json::from_value::<DynamicToolResponse>(value).map_err(unknown)?
            }
            Backend::Mcp(tool) => {
                self.engine
                    .check_plugin_mcp(tool)
                    .await
                    .map_err(|e| rt::Error::new(rt::ErrorCode::PermissionDenied, e.to_string()))?;
                let mut owner = self
                    .engine
                    .mcp_call_owner(self.cell, self.call)
                    .await
                    .map_err(invalid)?;
                owner.cancellation = self.cancel.child_token();
                let call_cancel = owner.cancellation.clone();
                let owner_token = owner.token.clone();
                let _owner_drop = owner.cancellation.clone().drop_guard();
                let context = self.engine.mcp_request_context(
                    owner.clone(),
                    tool.server_name().into(),
                    tool.generation(),
                    Some(tool.as_ref().clone()),
                );
                let key = (tool.server_name().to_owned(), tool.generation());
                {
                    let mut calls = self.engine.desktop.mcp_interactions.calls.lock().await;
                    if calls.contains_key(&key) {
                        return Err(rt::Error::new(
                            rt::ErrorCode::PermissionDenied,
                            "MCP server has an active caller; refusing ambiguous form ownership",
                        ));
                    }
                    calls.insert(key.clone(), owner);
                }
                let meta = self
                    .cell
                    .state
                    .lock()
                    .await
                    .active
                    .as_ref()
                    .and_then(|a| a.tool_meta.clone());
                let raw = tool
                    .call_raw_owned(args.clone(), meta, call_cancel, Some(&context))
                    .await;
                {
                    let mut calls = self.engine.desktop.mcp_interactions.calls.lock().await;
                    if calls.get(&key).is_some_and(|o| o.token == owner_token) {
                        calls.remove(&key);
                    }
                }
                let raw = raw.map_err(|e| {
                    if e.is::<areal_mcp::AuthenticationFailed>() {
                        rt::Error::new(
                            rt::ErrorCode::PermissionDenied,
                            "MCP authentication required",
                        )
                    } else {
                        unknown(e)
                    }
                })?;
                let mut response = areal_mcp::project_result(&raw).map_err(unknown)?;
                self.engine
                    .materialize_tool_media(self.cell, &mut response.content_items)
                    .await
                    .map_err(unknown)?;
                if let Some(limit) = self.engine.mcp_output_limit(tool).await {
                    let text = serde_json::to_string(&response).map_err(unknown)?;
                    if text.len() > limit {
                        let text = text
                            .chars()
                            .scan(0usize, |used, c| {
                                *used += c.len_utf8();
                                Some((*used, c))
                            })
                            .take_while(|(used, _)| *used <= limit)
                            .map(|(_, c)| c)
                            .collect::<String>();
                        response.content_items =
                            vec![areal_protocol::ToolContent::InputText { text }];
                        response.structured_content = None;
                    }
                }
                let mut value = serde_json::to_value(&response).map_err(unknown)?;
                value["mcpResult"] = serde_json::to_value(&raw).map_err(unknown)?;
                value["mcpServer"] = json!({"serverId":tool.server_name(),"generation":tool.generation(),"toolMetadata":tool.metadata()});
                if serde_json::to_vec(&value).map_err(unknown)?.len()
                    > areal_protocol::MAX_TOOL_RESULT_BYTES
                {
                    return Err(unknown(
                        "MCP result exceeds durable receive budget; inspect before retry",
                    ));
                }
                if response.success {
                    self.entry
                        .validate_output(raw.structured_content.as_ref().unwrap_or(&Value::Null))
                        .map_err(unknown)?;
                }
                return Ok((response.success, value));
            }
            Backend::Plugin(tool) => self.plugin(tool, args).await?,
            Backend::Swarm => {
                let binding = self
                    .swarm
                    .as_ref()
                    .ok_or_else(|| invalid("Swarm host unavailable"))?;
                let host = &binding.host;
                let request = json!({"threadId":self.thread_id,"turnId":self.turn_id,"itemId":self.item_id,"callId":self.call.id,"tool":self.call.name,"arguments":args,"hostGeneration":host.id()});
                tokio::select! { biased;
                    _ = binding.revoked.cancelled() => return Err(unknown("Swarm host revoked during dispatch")),
                    result = host.call(request, self.cancel.clone()) => result.map_err(unknown)?,
                }
            }
            Backend::Client => {
                let host = self
                    .host
                    .as_ref()
                    .ok_or_else(|| unknown("dynamic tool client is unavailable"))?;
                let mut request = json!({"threadId":self.thread_id,"turnId":self.turn_id,"itemId":self.item_id,"callId":self.call.id,"tool":self.call.name,"arguments":args,"hostGeneration":host.id()});
                if let Some(plan) = approval_plan {
                    request["browserApproval"] = json!({"plan":plan});
                }
                host.call(request, self.cancel.clone())
                    .await
                    .map_err(unknown)?
            }
        };
        let raw_mcp_result = response.raw_mcp_result.take();
        if let Some(raw) = &raw_mcp_result {
            let parsed = serde_json::from_value(raw.clone()).map_err(unknown)?;
            response = areal_mcp::project_result(&parsed).map_err(unknown)?;
        }
        if self.call.name == "browser_v1" {
            check_browser_dispatch(&self.cell.browser_permits, &mut response).await?;
        }
        if self.call.name == "browser_v1" && approval_plan.is_some() && response.success {
            let mut contents: Vec<Value> = response.structured_content.iter().cloned().collect();
            for content in &response.content_items {
                if let areal_protocol::ToolContent::InputText { text } = content
                    && let Ok(value) = serde_json::from_str::<Value>(text)
                {
                    contents.push(value);
                }
            }
            for content in contents {
                self.engine
                    .remember_browser_permit(self.cell, &content["controlPermit"])
                    .await;
                if let Some(permits) = content["controlPermits"].as_array() {
                    for permit in permits {
                        self.engine.remember_browser_permit(self.cell, permit).await;
                    }
                }
            }
        }
        self.engine
            .materialize_tool_media(self.cell, &mut response.content_items)
            .await
            .map_err(unknown)?;
        let mut value = serde_json::to_value(&response).map_err(unknown)?;
        if let Some(raw) = &raw_mcp_result {
            value["mcpResult"] = raw.clone();
        }
        let limit = if raw_mcp_result.is_some()
            || response
                .content_items
                .iter()
                .all(|item| matches!(item, areal_protocol::ToolContent::InputText { .. }))
        {
            areal_protocol::MAX_TOOL_RESULT_BYTES
        } else {
            MAX_RESULT
        };
        if serde_json::to_vec(&value).map_err(unknown)?.len() > limit
            || serde_json::to_vec(&content_items(&value))
                .map_err(unknown)?
                .len()
                > limit
        {
            return Err(unknown(
                "custom tool result exceeds its receive limit (8 MiB text/structured, 16 KiB mixed media references); inspect before retrying",
            ));
        }
        if response.success {
            self.entry
                .validate_output(response.structured_content.as_ref().unwrap_or(&Value::Null))
                .map_err(unknown)?;
        }
        Ok((response.success, value))
    }

    async fn hook(
        &self,
        hook: &HookDefinition,
        args: &Value,
        result: Option<&Value>,
    ) -> rt::Result<HookResponse> {
        let pre_without_prior_hook = hook.event == HookEvent::PreToolUse
            && self
                .cell
                .state
                .lock()
                .await
                .thread
                .turns
                .last()
                .is_some_and(|turn| {
                    turn.items.iter().any(|item| {
                        matches!(
                            item,
                            Item::DynamicToolCall { id, execution, .. }
                                if id == self.item_id && execution.hooks.is_empty()
                        )
                    })
                });
        self.engine
            .approval(
                self.cell,
                &self.call.id,
                &format!("hook:{}", hook.name),
                &json!({"argv":hook.argv,"event":hook.event,"tool":self.call.name,"arguments":args}),
                self.cancel,
            )
            .await
            .map_err(|error| {
                if pre_without_prior_hook && error.code == rt::ErrorCode::ScopeClosed {
                    admission::not_sent("tool cancelled before hook approval completed")
                } else {
                    error
                }
            })?;
        let runtime = self.engine.runtime.as_ref().expect("hooks require Runtime");
        // Core 容器没有 Runtime 操作句柄。仅在 hook 获批后绑定原 Turn 的基础 Scope，
        // 不能借部署根、权限父 Scope 或某个叶子的单次授权来执行 hook。
        let base_scope;
        let scope = if self.scope.is_empty() {
            base_scope = Box::pin(
                self.engine
                    .ensure_turn_scope(self.cell, Some(&self.call.id)),
            )
            .await?;
            base_scope.as_str()
        } else {
            self.scope
        };
        let _resources = self.admit_execution(admission::Stage::Hook).await?;
        let operation = runtime.client.operation_id();
        let hook_started = std::time::Instant::now();
        let hook_started_at_ms = crate::execution_trace::now_ms();
        self.edit(|execution, _| {
            if self.scope.is_empty() {
                execution.runtime_epoch = runtime.client.info().runtime_epoch.clone();
                execution.scope_id = scope.to_owned();
            }
            execution.hooks.push(HookExecution {
                name: hook.name.clone(),
                event: hook.event.as_str().into(),
                operation_id: operation.clone(),
                outcome: ToolOutcome::Running,
                result: None,
                started_at_ms: Some(hook_started_at_ms),
                completed_at_ms: None,
                duration_ms: None,
            })
        })
        .await?;
        let payload = json!({"event":hook.event,"threadId":self.thread_id,"turnId":self.turn_id,"callId":self.call.id,"tool":self.call.name,"arguments":args,"result":result});
        let result = tokio::select! {
            biased;
            _ = self.cancel.cancelled() => Err(unknown("interrupted hook; outcome is UNKNOWN")),
            result = self.command(scope, &hook.argv, hook.timeout_ms, &operation, &payload, MAX_RESULT) => result,
        };
        let hook_duration_ms = hook_started.elapsed().as_millis().min(u64::MAX as u128) as u64;
        let hook_completed_at_ms = crate::execution_trace::now_ms().max(hook_started_at_ms);
        let parsed = result.and_then(|value| {
            let response: HookResponse = serde_json::from_value(value.clone()).map_err(unknown)?;
            if hook.event != HookEvent::PreToolUse
                && (response.decision != Decision::Allow || response.updated_arguments.is_some())
            {
                return Err(unknown("post-tool hooks cannot block or change arguments"));
            }
            Ok((response, value))
        });
        self.edit(|execution, _| {
            let entry = execution
                .hooks
                .iter_mut()
                .find(|h| h.operation_id == operation)
                .unwrap();
            entry.duration_ms = Some(hook_duration_ms);
            match &parsed {
                Ok((_, value)) => {
                    entry.outcome = ToolOutcome::Succeeded;
                    entry.completed_at_ms = Some(hook_completed_at_ms);
                    entry.result = Some(value.clone());
                }
                Err(error) => {
                    entry.outcome = if uncertain(error) {
                        ToolOutcome::Unknown
                    } else {
                        entry.completed_at_ms = Some(hook_completed_at_ms);
                        ToolOutcome::Failed
                    };
                    entry.result = Some(json!({"error":error}));
                }
            }
        })
        .await?;
        parsed.map(|(response, _)| response)
    }

    pub(super) async fn edit(
        &self,
        update: impl FnOnce(&mut ToolExecution, &mut Option<Vec<Value>>),
    ) -> rt::Result<()> {
        let mut state = self.cell.state.lock().await;
        let mut candidate = state.tool_progress_candidate();
        let item = candidate
            .turns
            .last_mut()
            .unwrap()
            .items
            .iter_mut()
            .find(|i| i.id() == self.item_id)
            .unwrap();
        if let Item::DynamicToolCall {
            execution,
            content_items,
            status,
            success,
            ..
        } = item
        {
            update(execution, content_items);
            if matches!(
                execution.outcome,
                ToolOutcome::Succeeded | ToolOutcome::Failed
            ) {
                let succeeded = execution.outcome == ToolOutcome::Succeeded;
                *success = Some(succeeded);
                *status = if succeeded {
                    ToolStatus::Completed
                } else {
                    ToolStatus::Failed
                };
            }
        }
        if let Err(error) = self.engine.persist(&candidate).await {
            state.poisoned = true;
            return Err(unknown(error));
        }
        state.thread = candidate;
        Ok(())
    }

    /// A JSON line in, one JSON document out. Runtime owns timeouts, pipes and cleanup.
    async fn command(
        &self,
        scope_id: &str,
        argv: &[String],
        timeout_ms: u64,
        operation: &str,
        input: &Value,
        output_limit: usize,
    ) -> rt::Result<Value> {
        let runtime = self
            .engine
            .runtime
            .as_ref()
            .expect("command requires Runtime");
        let client = &runtime.client;
        let scope: rt::ScopeInfo = client
            .call("scope.get", json!({"scopeId":scope_id}))
            .await?;
        let started = client
            .start(rt::StartProcess {
                required_read_path: None,
                operation_id: operation.into(),
                scope_id: scope_id.into(),
                argv: argv.to_vec(),
                cwd: "workspace://repo".into(),
                env: BTreeMap::new(),
                tty: false,
                pipe_stdin: true,
                detach: false,
                limits: rt::LimitRequest {
                    wall_time_ms: Some(timeout_ms.min(scope.limits.wall_time_ms)),
                    output_bytes: Some(
                        runtime.process_output_limit((output_limit + MAX_RESULT) as u64, &scope),
                    ),
                    max_processes: None,
                },
            })
            .await?;
        // Runtime bounds the encoded operation envelope, including base64 overhead.
        // Chunking also handles hook metadata around an otherwise valid 64 KiB input.
        let input = format!("{input}\n");
        for chunk in input.as_bytes().chunks(16 * 1024) {
            client
                .write(rt::ProcessInput {
                    operation_id: client.operation_id(),
                    process_id: started.process_id.clone(),
                    data_base64: STANDARD.encode(chunk),
                })
                .await
                .map_err(unknown)?;
        }
        let mut after = None;
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        loop {
            let page = client
                .output(rt::ReadOutput {
                    process_id: started.process_id.clone(),
                    after,
                    max_bytes: 4096,
                    wait_ms: 1000,
                })
                .await
                .map_err(unknown)?;
            for chunk in page.chunks {
                let bytes = STANDARD.decode(chunk.data_base64).map_err(unknown)?;
                match chunk.stream {
                    rt::OutputStream::Stderr => stderr.extend(bytes),
                    _ => stdout.extend(bytes),
                }
            }
            if page.gap
                || page.truncated
                || stdout.len() > output_limit
                || stderr.len() > MAX_RESULT
            {
                client
                    .terminate(&started.process_id)
                    .await
                    .map_err(unknown)?;
                client.wait(&started.process_id).await.map_err(unknown)?;
                return Err(unknown(
                    "extension output exceeded its limit; inspect before retrying",
                ));
            }
            after = Some(page.next_cursor);
            if page.closed {
                break;
            }
        }
        let done = client.wait(&started.process_id).await.map_err(unknown)?;
        if done.state == rt::ProcessState::Unknown {
            return Err(unknown("extension process outcome is UNKNOWN"));
        }
        if done.exit_code != Some(0) || done.stop_reason.is_some() {
            // A nonzero exit can follow a partial side effect: do not invite automatic replay.
            return Err(unknown(format!(
                "extension command did not complete successfully: exit={:?}, stop={:?}, stderr={}",
                done.exit_code,
                done.stop_reason,
                String::from_utf8_lossy(&stderr)
            )));
        }
        serde_json::from_slice(&stdout)
            .map_err(|e| unknown(format!("invalid extension JSON result: {e}")))
    }
}

pub(super) fn content_items(value: &Value) -> Vec<Value> {
    let mut items = value
        .get("contentItems")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_else(|| vec![json!({"type":"inputText","text":value.to_string()})]);
    if let Some(structured) = value.get("structuredContent") {
        items.push(json!({"type":"inputText","text":structured.to_string()}));
    }
    items
}

fn creation_conflict_hint(
    backend: &Backend,
    tool: &str,
    arguments: &Value,
    error: &rt::Error,
) -> Option<&'static str> {
    if !matches!(backend, Backend::Builtin) || error.code != rt::ErrorCode::Conflict {
        return None;
    }
    if tool == "fs_create" {
        return Some(
            "fs_create only creates absent files and never overwrites. Read the existing file with read_file or fs_read, then update it with edit_files ({path, patches: [{oldText, newText}]} or {path, text, replace: true}), fs_apply_patches, or fs_write.",
        );
    }
    if tool == "fs_write" && arguments.get("expectedSha256") == Some(&Value::Null) {
        return Some(
            "expectedSha256=null creates a new file. Read the existing file with fs_read, then use its full-file sha256 for fs_write or fs_apply_patches. Do not retry creation or overwrite without a fresh hash.",
        );
    }
    None
}

pub(crate) fn restricted_process_scope(scope: &rt::ScopeInfo) -> bool {
    !scope
        .write_roots
        .iter()
        .any(|root| root == "workspace://host")
        || scope.network == rt::NetworkRequest::Deny
}

pub(super) const DEVELOPER_SHIM_GUIDANCE: &str = "If a macOS developer shim reported this error, use the Runtime PATH to select python3, git, or cc. The diagnostic alone does not establish why the tool failed.";

pub(super) fn developer_shim_error(stdout: &str, stderr: &str) -> bool {
    let has = |needle: &str| stdout.contains(needle) || stderr.contains(needle);
    has("xcode-select: error:") || has("xcrun: error:") || has(": error: developer directory ")
}

pub(crate) fn developer_shim_guidance(output: &str) -> Option<&'static str> {
    developer_shim_error(output, "").then_some(DEVELOPER_SHIM_GUIDANCE)
}

fn browser_termination(
    result: &Value,
    stdout: &str,
    stderr: &str,
    argv: &[String],
) -> Option<&'static str> {
    if !argv
        .iter()
        .map(String::as_str)
        .chain([stdout, stderr])
        .any(|part| {
            let part = part.to_ascii_lowercase();
            ["chrome", "chromium", "playwright"]
                .iter()
                .any(|name| part.contains(name))
        })
    {
        return None;
    }
    if let Some(signal) = result["signal"].as_str() {
        return match signal {
            "6" | "SIGABRT" => Some("Process terminated by SIGABRT (signal 6)."),
            "11" | "SIGSEGV" => Some("Process terminated by SIGSEGV (signal 11)."),
            _ => None,
        };
    }
    for output in [stderr, stdout] {
        let mut words = output
            .split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|w| !w.is_empty())
            .peekable();
        while let Some(word) = words.next() {
            let number = word
                .eq_ignore_ascii_case("signal")
                .then(|| words.peek().copied())
                .flatten();
            if word.eq_ignore_ascii_case("SIGABRT") || number == Some("6") {
                return Some("Process output reports SIGABRT (signal 6).");
            }
            if word.eq_ignore_ascii_case("SIGSEGV") || number == Some("11") {
                return Some("Process output reports SIGSEGV (signal 11).");
            }
        }
    }
    match result["exitCode"].as_i64() {
        Some(134) => Some("Observed exit code 134, consistent with SIGABRT (signal 6)."),
        Some(139) => Some("Observed exit code 139, consistent with SIGSEGV (signal 11)."),
        _ => None,
    }
}

// 保留 Runtime 的 sandboxDenied 退出事实不变；仅在受限作用域出现典型沙箱报错时补充排障指引。
fn add_command_sandbox_guidance(
    result: &mut Value,
    restricted_scope: bool,
    can_request: bool,
    argv: &[String],
) {
    if !restricted_scope {
        return;
    }
    let stdout = result["stdout"].as_str().unwrap_or("");
    let stderr = result["stderr"].as_str().unwrap_or("");
    let has = |needle: &str| stdout.contains(needle) || stderr.contains(needle);
    if let Some(signal) = browser_termination(result, stdout, stderr, argv) {
        result["guidance"] = json!(format!(
            "{signal} For browser tasks, prefer the managed browser_v1 tool."
        ));
    } else if developer_shim_error(stdout, stderr) {
        result["guidance"] = json!(DEVELOPER_SHIM_GUIDANCE);
    } else if can_request && (has("Operation not permitted") || has("Permission denied")) {
        result["guidance"] = json!(
            "This diagnostic alone does not identify the cause. Use $TMPDIR for temporary files needed by later calls; /tmp may be private to one command or unwritable. If additional access is allowed, permissionRequest grants incremental access for this call. The base scope already includes workspace://repo; omit it from readRoots and writeRoots. Request only the specific existing directory needed outside that scope. Inspect any partial effects before deciding on another call."
        );
    }
}

#[cfg(test)]
mod guidance_tests {
    use super::*;

    #[tokio::test]
    async fn browser_unknown_wire_clears_all_permits_and_stays_uncertain() {
        let permits = Mutex::new(HashSet::from([
            String::from("page-a"),
            String::from("page-b"),
        ]));
        let mut response:DynamicToolResponse=serde_json::from_value(json!({"success":false,"contentItems":[],"structuredContent":{"code":"outcome_unknown","dispatch":"unknown"}})).unwrap();
        let details = response.structured_content.clone();
        let error = check_browser_dispatch(&permits, &mut response)
            .await
            .unwrap_err();
        assert!(uncertain(&error));
        assert_eq!(error.details, details);
        assert!(permits.lock().await.is_empty());
    }

    #[test]
    fn creation_conflict_hint_covers_fs_create_and_null_sha_fs_write_only() {
        let conflict = rt::Error::new(rt::ErrorCode::Conflict, "file already exists");
        assert!(
            creation_conflict_hint(
                &Backend::Builtin,
                "fs_create",
                &json!({"path":"a"}),
                &conflict
            )
            .is_some_and(|h| h.contains("fs_create only creates absent files"))
        );
        assert!(
            creation_conflict_hint(
                &Backend::Builtin,
                "fs_write",
                &json!({"path":"a","expectedSha256":null}),
                &conflict
            )
            .is_some_and(|h| h.contains("expectedSha256=null"))
        );
        assert!(
            creation_conflict_hint(
                &Backend::Builtin,
                "fs_write",
                &json!({"path":"a","expectedSha256":"a".repeat(64)}),
                &conflict
            )
            .is_none()
        );
    }

    #[test]
    fn command_sandbox_guidance_preserves_exit_facts_and_scopes_to_restricted_runs() {
        let mut xcrun = json!({"sandboxDenied":false,"stdout":"","stderr":"xcode-select: error: unable to read data link at '/var/select/developer_dir'"});
        add_command_sandbox_guidance(&mut xcrun, true, false, &[]);
        assert_eq!(xcrun["sandboxDenied"], false);
        assert!(xcrun["guidance"].as_str().unwrap().contains("PATH"));

        for can_request in [false, true] {
            let mut clt_shim = json!({"sandboxDenied":false,"stdout":"","stderr":"python3: error: developer directory '/Library/Developer/CommandLineTools' isn't accessible (errno=Operation not permitted)\n"});
            add_command_sandbox_guidance(&mut clt_shim, true, can_request, &[]);
            assert_eq!(clt_shim["sandboxDenied"], false);
            let guidance = clt_shim["guidance"].as_str().unwrap();
            assert!(guidance.contains("Runtime PATH"), "{guidance}");
            assert!(!guidance.contains("permissionRequest"), "{guidance}");
        }

        let mut eperm = json!({"sandboxDenied":false,"stdout":"","stderr":"PermissionError: [Errno 1] Operation not permitted: '/tmp/pkgset.json'"});
        add_command_sandbox_guidance(&mut eperm, true, true, &[]);
        assert_eq!(eperm["sandboxDenied"], false);
        assert!(
            eperm["guidance"].as_str().unwrap().contains("$TMPDIR")
                && eperm["guidance"]
                    .as_str()
                    .unwrap()
                    .contains("permissionRequest")
        );

        let hint = eperm["guidance"].as_str().unwrap();
        for root in ["workspace://repo", "readRoots", "writeRoots", "incremental"] {
            assert!(hint.contains(root));
        }
        let mut eacces = json!({"sandboxDenied":true,"exitCode":1,"stderr":"Permission denied"});
        let facts = eacces.clone();
        add_command_sandbox_guidance(&mut eacces, true, true, &[]);
        assert!(eacces.as_object_mut().unwrap().remove("guidance").is_some());
        assert_eq!(eacces, facts);
        // 只读轮不能扩权；即使 Runtime 明确记录拒绝，也只保留原始事实。
        add_command_sandbox_guidance(&mut eacces, true, false, &[]);
        assert_eq!(eacces, facts);

        let mut missing =
            json!({"sandboxDenied":false,"exitCode":1,"stderr":"No such file or directory"});
        let facts = missing.clone();
        add_command_sandbox_guidance(&mut missing, true, true, &[]);
        assert_eq!(missing, facts);

        let mut unrestricted = eperm.clone();
        unrestricted.as_object_mut().unwrap().remove("guidance");
        add_command_sandbox_guidance(&mut unrestricted, false, true, &[]);
        assert!(unrestricted.get("guidance").is_none());
    }

    #[test]
    fn browser_crash_guidance_identifies_observed_signals_without_changing_exit_facts() {
        for (evidence, argv, restricted, observed) in [
            (
                json!({"signal":"6"}),
                "chromium",
                true,
                Some("terminated by SIGABRT"),
            ),
            (
                json!({"stderr":"Chrome process received signal 11"}),
                "node",
                true,
                Some("reports SIGSEGV"),
            ),
            (
                json!({"stdout":"playwright: SIGABRT"}),
                "node",
                true,
                Some("reports SIGABRT"),
            ),
            (
                json!({"exitCode":139}),
                "playwright",
                true,
                Some("exit code 139"),
            ),
            (
                json!({"exitCode":134}),
                "chrome",
                true,
                Some("exit code 134"),
            ),
            (json!({"exitCode":134}), "compiler", true, None),
            (json!({"exitCode":139}), "compiler", true, None),
            (json!({"signal":"6"}), "chromium", false, None),
            (json!({"stderr":"signal 110"}), "chromium", true, None),
        ] {
            let mut result = evidence;
            result["sandboxDenied"] = json!(false);
            let facts = result.clone();
            add_command_sandbox_guidance(&mut result, restricted, false, &[argv.into()]);
            let guidance = result.as_object_mut().unwrap().remove("guidance");
            assert_eq!(result, facts);
            assert_eq!(guidance.is_some(), observed.is_some());
            if let Some(signal) = observed {
                let hint = guidance.as_ref().unwrap().as_str().unwrap();
                assert!(hint.contains(signal) && hint.contains("browser_v1"));
            }
        }
    }

    #[test]
    fn edit_files_flat_patch_shorthand_normalizes_without_accepting_ambiguous_entries() {
        let shorthand = json!({
            "files": [
                {"path": "src/db.cc", "oldText": "int a = 1;", "newText": "int a = 2;", "fileVersion": "v1"},
                {"path": "src/new.cc", "text": "// created"}
            ]
        });
        assert_eq!(
            normalize_edit_files_shorthand(&shorthand),
            Some(json!({
                "files": [
                    {"path": "src/db.cc", "patches": [{"oldText": "int a = 1;", "newText": "int a = 2;"}], "fileVersion": "v1"},
                    {"path": "src/new.cc", "text": "// created"}
                ]
            }))
        );
        for untouched in [
            json!({"files": [{"path": "src/db.cc", "patches": [{"oldText": "a", "newText": "b"}]}]}),
            json!({"files": [{"path": "src/db.cc", "oldText": "a", "newText": "b", "text": "conflict"}]}),
            json!({"files": [{"path": "src/db.cc", "oldText": "a", "newText": "b", "replace": true}]}),
            json!({"files": [{"path": "src/db.cc", "oldText": "a", "newText": "b", "unknown": 1}]}),
        ] {
            assert_eq!(normalize_edit_files_shorthand(&untouched), None);
        }
    }
}
