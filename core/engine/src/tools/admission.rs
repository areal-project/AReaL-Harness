//! 等审批/模型的意图与占用工作区、执行许可的叶子分别准入。
use super::*;

pub(super) struct ExecutionResources<'a> {
    _workspace: Option<tokio::sync::OwnedRwLockReadGuard<()>>,
    _permit: Option<tokio::sync::SemaphorePermit<'a>>,
}

#[derive(Copy, Clone, Eq, PartialEq)]
pub(super) enum Stage {
    Tool,
    Hook,
    BrowserPlan,
}

pub(super) fn not_sent(message: &str) -> rt::Error {
    let mut error = rt::Error::new(rt::ErrorCode::ScopeClosed, message);
    error.details = Some(json!({"dispatch":"not_sent"}));
    error
}

pub(super) fn observation(tool: &registry::RegisteredTool) -> bool {
    matches!(tool.backend, Backend::Builtin)
        && crate::permissions::read_permission_tool(&tool.definition.name)
}

impl<'a> extensions::Invocation<'a> {
    pub(super) async fn admit_execution(&self, stage: Stage) -> rt::Result<ExecutionResources<'a>> {
        let ceased = || not_sent("cancelled before execution admission");
        let valid = |active: &Active| {
            active.id == self.turn_id
                && !active.sealed
                && !active.cancel.is_cancelled()
                && !self.cancel.is_cancelled()
        };
        let (assigned, mut exclusive) = {
            let state = self.cell.state.lock().await;
            let active = state
                .active
                .as_ref()
                .filter(|a| valid(a))
                .ok_or_else(ceased)?;
            if active.workspace_conflict_call.is_some() {
                return Err(rt::Error::new(
                    rt::ErrorCode::Conflict,
                    "WORKSPACE_CHANGED_BEFORE_EXECUTION: this call was NOT executed. Read fresh workspace evidence before a new decision.",
                ));
            }
            (
                state.thread.desktop.as_ref().is_some_and(|d| {
                    d.execution_policy.deferred_write || d.execution_policy.exclusive_write
                }),
                active.workspace_exclusive,
            )
        };
        let orchestration = stage == Stage::Tool
            && matches!(
                self.entry.backend,
                Backend::Core | Backend::Coordination | Backend::Agent
            );
        let writable = stage == Stage::Hook
            || stage == Stage::Tool && !observation(&self.entry) && !orchestration;
        if assigned && writable {
            // 同一 Turn 的升级与让出租约互斥；等待 W 时不得持有受管进程启动也需要的资源门。
            let _transition = tokio::select! {biased;
                _ = self.cancel.cancelled() => return Err(ceased()),
                guard = self.cell.workspace_transition.lock() => guard,
            };
            exclusive = {
                let state = self.cell.state.lock().await;
                let active = state
                    .active
                    .as_ref()
                    .filter(|a| valid(a))
                    .ok_or_else(ceased)?;
                if active.workspace_conflict_call.is_some() {
                    return Err(rt::Error::new(
                        rt::ErrorCode::Conflict,
                        "WORKSPACE_CHANGED_BEFORE_EXECUTION: this call was NOT executed. Inspect the current inputs before deciding on another write.",
                    ));
                }
                active.workspace_exclusive
            };
            self.engine.workspace_refresh_guard(self.cell).await?;
            if !exclusive {
                let guard = tokio::select! {biased;
                    _ = self.cancel.cancelled() => return Err(ceased()),
                    guard = self.engine.workspace_gate.clone().write_owned() => guard,
                };
                self.engine
                    .ensure_workspace_processes_settled()
                    .await
                    .map_err(|e| rt::Error::new(rt::ErrorCode::Conflict, e.to_string()))?;
                let mut state = self.cell.state.lock().await;
                let active = state
                    .active
                    .as_mut()
                    .filter(|a| valid(a))
                    .ok_or_else(ceased)?;
                active.workspace_exclusive = true;
                active.deferred_workspace_guard = Some(guard);
                exclusive = true;
                drop(state);
                if let Some(conflict) = self
                    .engine
                    .check_workspace_version(self.cell, &self.call.id)
                    .await
                {
                    if stage == Stage::Tool {
                        self.edit(|execution, _| execution.backend = Some("core".into()))
                            .await?;
                    }
                    return Err(conflict);
                }
            }
            // 只在真正执行可能留下后台副作用的后端或 hook 时固定租约。
            if stage == Stage::Hook
                || matches!(
                    self.entry.backend,
                    Backend::Client | Backend::Plugin(_) | Backend::Command(_) | Backend::Mcp(_)
                )
            {
                let mut state = self.cell.state.lock().await;
                state
                    .active
                    .as_mut()
                    .filter(|a| valid(a))
                    .ok_or_else(ceased)?
                    .workspace_lease_pinned = true;
            }
        }
        let workspace = if !orchestration && !exclusive {
            Some(tokio::select! {biased;
                _ = self.cancel.cancelled() => return Err(ceased()),
                guard = self.engine.workspace_gate.clone().read_owned() => guard,
            })
        } else {
            None
        };
        let permit = if !orchestration {
            Some(tokio::select! {biased;
                _ = self.cancel.cancelled() => return Err(ceased()),
                permit = self.engine.tool_permits.acquire() => permit.map_err(|_| ceased())?,
            })
        } else {
            None
        };
        let state = self.cell.state.lock().await;
        if state.active.as_ref().is_none_or(|a| !valid(a)) {
            return Err(ceased());
        }
        drop(state);
        let bindings = self.cell.bindings.read().await;
        if bindings
            .registry
            .get(&self.call.name)
            .ok()
            .is_none_or(|current| !Arc::ptr_eq(&self.entry, &current))
            || matches!(self.entry.backend, Backend::Client)
                && self.host.as_ref().zip(bindings.host.as_ref()).is_none_or(
                    |(expected, current)| expected.id() != current.id() || current.is_closed(),
                )
        {
            return Err(rt::Error::new(
                rt::ErrorCode::PermissionDenied,
                "tool binding changed before execution; this call was not sent",
            ));
        }
        Ok(ExecutionResources {
            _workspace: workspace,
            _permit: permit,
        })
    }
}
