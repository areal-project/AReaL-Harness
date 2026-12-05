//! 组合入口共用原生子调用派发，不增加执行后端或恢复重放。
use super::*;
use std::{sync::atomic::Ordering, time::Instant};
use tokio::sync::oneshot;

#[derive(Debug, thiserror::Error)]
#[error("{error}")]
pub(super) struct SettledStop {
    pub(super) bytes: usize,
    pub(super) error: rt::Error,
}

impl Engine {
    pub(super) async fn start_nested_tool(
        self: &Arc<Self>,
        invocation: &extensions::Invocation<'_>,
        cancel: &CancellationToken,
        call: ToolCall,
        reservation: usize,
        ready: Option<oneshot::Sender<()>>,
    ) -> rt::Result<oneshot::Receiver<anyhow::Result<usize>>> {
        if reservation < self.tool_output_budget(invocation.cell, &call).await {
            return Err(rt::Error::new(
                rt::ErrorCode::ResourceExhausted,
                "shared output budget exhausted",
            ));
        }
        {
            let mut state = invocation.cell.state.lock().await;
            let limit = if state.thread.is_read_only_side() {
                if self.limits.max_tool_calls == 0 {
                    self.limits.max_side_tool_calls
                } else {
                    self.limits
                        .max_tool_calls
                        .min(self.limits.max_side_tool_calls)
                }
            } else {
                self.limits.max_tool_calls
            };
            let active = state
                .active
                .as_mut()
                .filter(|a| a.id == invocation.turn_id && !a.sealed && !cancel.is_cancelled())
                .ok_or_else(|| admission::not_sent("composition cancelled before dispatch"))?;
            if limit != 0 && active.tool_calls >= limit {
                return Err(rt::Error::new(
                    rt::ErrorCode::ResourceExhausted,
                    "shared tool budget exhausted",
                ));
            }
            self.reserve_agent_tool_call(invocation.cell)
                .map_err(|e| rt::Error::new(rt::ErrorCode::ResourceExhausted, e.to_string()))?;
            active.tool_calls += 1;
        }
        // 此接口只在子任务已登记后返回 receiver；这里返回 Err 证明从未派发。
        self.start_tool(
            invocation.cell,
            cancel,
            call,
            reservation,
            ready,
            ToolOrigin::Nested(NestedCall {
                parent_call_id: invocation.call.id.clone(),
                program_budget: invocation.program_budget.clone(),
            }),
        )
        .await
        .map_err(|e| {
            e.downcast::<rt::Error>().unwrap_or_else(|e| {
                if cancel.is_cancelled() {
                    admission::not_sent("composition cancelled before dispatch")
                } else {
                    rt::Error::new(rt::ErrorCode::ResourceExhausted, e.to_string())
                }
            })
        })
    }

    pub(super) async fn settle_nested_tool(
        &self,
        invocation: &extensions::Invocation<'_>,
        call_id: &str,
        result: std::result::Result<anyhow::Result<usize>, oneshot::error::RecvError>,
    ) -> (usize, rt::Result<Value>) {
        let (bytes, stop) = match result {
            Ok(Ok(bytes)) => (bytes, None),
            Ok(Err(error)) => match error.downcast::<SettledStop>() {
                Ok(stop) => (stop.bytes, Some(stop.error)),
                Err(error) => {
                    let error = error.downcast::<rt::Error>().unwrap_or_else(|e| {
                        rt::Error::new(
                            rt::ErrorCode::Unavailable,
                            format!("composition child settlement unconfirmed: {e}"),
                        )
                    });
                    return (0, Err(error));
                }
            },
            Err(_) => {
                return (
                    0,
                    Err(rt::Error::new(
                        rt::ErrorCode::Unavailable,
                        "composition child settlement channel lost",
                    )),
                );
            }
        };
        invocation
            .nested_output_bytes
            .fetch_add(bytes, Ordering::Relaxed);
        if let Some(stop) = stop {
            invocation.nested_halt.store(true, Ordering::Relaxed);
            return (bytes, Err(stop));
        }
        let state = invocation.cell.state.lock().await;
        let child = state.thread.turns.last().filter(|t| t.id==invocation.turn_id).and_then(|turn| turn.items.iter().find(|item| matches!(item, Item::DynamicToolCall {call_id:id,execution,..} if id==call_id && execution.parent_call_id.as_deref()==Some(&invocation.call.id))));
        (
            bytes,
            child
                .map(program::child_view)
                .ok_or_else(|| rt::Error::new(rt::ErrorCode::Unavailable, "missing child journal")),
        )
    }

    pub(super) async fn dispatch_nested_tool(
        self: &Arc<Self>,
        invocation: &extensions::Invocation<'_>,
        cancel: &CancellationToken,
        call: ToolCall,
        remaining: &mut usize,
        deadline: Instant,
    ) -> rt::Result<Value> {
        if Instant::now() >= deadline && !cancel.is_cancelled() {
            return Err(rt::Error::new(
                rt::ErrorCode::ResourceExhausted,
                "composition deadline exhausted before dispatch",
            ));
        }
        let call_id = call.id.clone();
        let mut child = self
            .start_nested_tool(invocation, cancel, call, *remaining, None)
            .await?;
        let (result, timed_out) = tokio::select! {biased;
            value = &mut child => (value,false),
            _ = cancel.cancelled() => ((&mut child).await,false),
            _ = tokio::time::sleep_until(deadline.into()) => {cancel.cancel(); ((&mut child).await,true)}
        };
        let (bytes, result) = self.settle_nested_tool(invocation, &call_id, result).await;
        *remaining = remaining.saturating_sub(bytes);
        // 仅本层亲自触发的预算取消，且子任务已确认结算时，才能报预算失败。
        match result {
            Err(error) if timed_out && error.code == rt::ErrorCode::ScopeClosed => {
                Err(rt::Error::new(
                    rt::ErrorCode::ResourceExhausted,
                    "composition deadline exhausted; child cancellation confirmed",
                ))
            }
            Ok(value)
                if timed_out
                    && !matches!(value["outcome"].as_str(), Some("unknown" | "running")) =>
            {
                Err(rt::Error::new(
                    rt::ErrorCode::ResourceExhausted,
                    "composition deadline exhausted; child receipt retained",
                ))
            }
            result => result,
        }
    }
}
