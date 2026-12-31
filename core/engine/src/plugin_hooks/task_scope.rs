//! Trusted task ancestry for bounded Runtime hook write groups. Task identity is
//! the validated opaque scope, never the free-form owner task/plugin label.
use super::*;
use anyhow::Context;
use areal_runtime_protocol as rt;

pub(super) enum Anchor {
    Ready(rt::ScopeInfo),
    Unknown {
        operation: Option<String>,
        scope: Option<String>,
        error: rt::Error,
    },
    Closed,
}
impl Engine {
    pub(crate) async fn runtime_task_parent(&self, cell: &Cell) -> rt::Result<String> {
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| rt::Error::new(rt::ErrorCode::Unavailable, "Runtime unavailable"))?;
        let client = &runtime.client;
        let mut parent = runtime.command_scope.as_ref().map_or_else(
            || client.info().root_scope_id.clone(),
            |scope| scope.scope_id.clone(),
        );
        if let Some(timeout) = self.limits.command_timeout_ms {
            parent = self
                .command_parent
                .get_or_init(|| async {
                    client
                        .create_scope(rt::CreateScope {
                            operation_id: self
                                .command_parent_operation
                                .get_or_init(|| client.operation_id())
                                .clone(),
                            parent_scope_id: client.info().root_scope_id.clone(),
                            owner: rt::Owner {
                                task_id: "core-command-tools".into(),
                                plugin_instance_id: None,
                            },
                            permissions: Default::default(),
                            limits: rt::LimitRequest {
                                wall_time_ms: Some(timeout),
                                ..Default::default()
                            },
                        })
                        .await
                        .map(|scope| scope.scope_id)
                })
                .await
                .clone()?;
        }
        let parent_thread = cell.state.lock().await.thread.parent_thread_id.clone();
        if let Some(parent_id) = parent_thread {
            let owner = self
                .cell(&parent_id)
                .await
                .map_err(|e| rt::Error::new(rt::ErrorCode::Unavailable, e.to_string()))?;
            if let Some(scope) = owner
                .state
                .lock()
                .await
                .active
                .as_ref()
                .and_then(|active| active.base_scope.clone())
            {
                parent = scope;
            }
        }
        let needed = {
            let state = cell.state.lock().await;
            let hooks = state.active.as_ref().map_or_else(
                || self.frozen_plugin_hooks(&state.thread),
                |active| active.hooks.clone(),
            );
            hooks.iter().any(|hook| {
                matches!(
                    hook.definition.handler,
                    areal_plugins::hooks::HookHandler::Command { .. }
                )
            })
        };
        let mut anchor = cell.hooks.task_scope.lock().await;
        match anchor.as_ref() {
            Some(Anchor::Ready(scope)) => return Ok(scope.scope_id.clone()),
            Some(Anchor::Unknown { error, .. }) => return Err(error.clone()),
            Some(Anchor::Closed) => {
                return Err(rt::Error::new(
                    rt::ErrorCode::ScopeClosed,
                    "hook task scope closed",
                ));
            }
            None if !needed => return Ok(parent),
            None => {}
        }
        let info: rt::ScopeInfo = client.call("scope.get", json!({"scopeId":parent})).await?;
        let operation = client.operation_id();
        let result = client
            .create_participant_scope(rt::CreateParticipantScope {
                authority_scope_id: client.info().root_scope_id.clone(),
                scope: rt::CreateScope {
                    operation_id: operation.clone(),
                    parent_scope_id: parent,
                    owner: rt::Owner {
                        task_id: cell.id.clone(),
                        plugin_instance_id: None,
                    },
                    permissions: rt::PermissionRequest::default(),
                    limits: rt::LimitRequest::default(),
                },
                participation: rt::ScopeParticipation::Task {
                    admission_window_ms: info.limits.wall_time_ms.min(60_000),
                },
            })
            .await;
        match result {
            Ok(scope) => {
                let id = scope.scope_id.clone();
                *anchor = Some(Anchor::Ready(scope));
                Ok(id)
            }
            Err(error) if super::runner::uncertain(&error) => {
                *anchor = Some(Anchor::Unknown {
                    operation: Some(operation),
                    scope: None,
                    error: error.clone(),
                });
                drop(anchor);
                cell.state.lock().await.poisoned = true;
                Err(error)
            }
            Err(error) => Err(error),
        }
    }
    pub(crate) async fn hook_task_unknown(&self, cell: &Cell) -> Option<Value> {
        let anchor = cell.hooks.task_scope.lock().await;
        match anchor.as_ref() {
            Some(Anchor::Unknown {
                operation, scope, ..
            }) => Some(
                json!({"threadId":cell.id,"kind":"hookTaskScope","operationId":operation,"scopeId":scope}),
            ),
            _ => None,
        }
    }
    pub(super) async fn close_hook_task_scope(&self, cell: &Cell) -> anyhow::Result<()> {
        self.retire_hook_task_scope(cell, true).await
    }
    pub(crate) async fn retire_hook_task_scope(
        &self,
        cell: &Cell,
        end_session: bool,
    ) -> anyhow::Result<()> {
        let mut anchor = cell.hooks.task_scope.lock().await;
        let scope = match anchor.as_ref() {
            Some(Anchor::Ready(scope)) => scope.scope_id.clone(),
            Some(Anchor::Unknown { .. }) => {
                anyhow::bail!("UNKNOWN Runtime hook task scope; no replay")
            }
            _ => return Ok(()),
        };
        let client = &self.runtime.as_ref().context("Runtime unavailable")?.client;
        match client.close_scope(&scope).await {
            Ok(closed)
                if closed.state == rt::ScopeState::Closed
                    && closed.active_processes == 0
                    && closed.cleanup_error.is_none() =>
            {
                // 子 Turn 清理确认后仍须人工检查未决效果；后续受理必须取得全新作用域。
                *anchor = end_session.then_some(Anchor::Closed);
                Ok(())
            }
            _ => {
                *anchor = Some(Anchor::Unknown {
                    operation: None,
                    scope: Some(scope),
                    error: rt::Error::new(
                        rt::ErrorCode::CleanupFailed,
                        "Runtime hook task scope cleanup unconfirmed",
                    ),
                });
                drop(anchor);
                cell.state.lock().await.poisoned = true;
                anyhow::bail!("UNKNOWN Runtime hook task scope cleanup; no replay")
            }
        }
    }
}
