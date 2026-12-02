//! 组合入口共用原生子调用派发，不增加执行后端或恢复重放。
use super::*;
use std::{sync::atomic::Ordering, time::Instant};

pub(super) struct NestedTool {
    child: tokio::sync::oneshot::Receiver<anyhow::Result<usize>>,
    journaled: Arc<std::sync::Mutex<Option<Item>>>,
}

impl Engine {
    pub(super) async fn dispatch_nested_tool(
        self: &Arc<Self>,
        invocation: &extensions::Invocation<'_>,
        cancel: &CancellationToken,
        call: ToolCall,
        remaining: &mut usize,
        deadline: Instant,
    ) -> rt::Result<Value> {
        let child = self
            .start_nested_tool(invocation, cancel, call, *remaining, deadline)
            .await?;
        let (value, bytes) = self
            .finish_nested_tool(invocation, cancel, child, deadline)
            .await?;
        *remaining = remaining.saturating_sub(bytes);
        Ok(value)
    }

    pub(super) async fn start_nested_tool(
        self: &Arc<Self>,
        invocation: &extensions::Invocation<'_>,
        cancel: &CancellationToken,
        call: ToolCall,
        reservation: usize,
        deadline: Instant,
    ) -> rt::Result<NestedTool> {
        let error = |code, message: &str| rt::Error::new(code, message);
        if cancel.is_cancelled() || Instant::now() >= deadline {
            return Err(error(
                rt::ErrorCode::ScopeClosed,
                "composition cancelled before dispatch",
            ));
        }
        if reservation < self.tool_output_budget(invocation.cell, &call).await {
            return Err(error(
                rt::ErrorCode::ResourceExhausted,
                "shared output budget exhausted",
            ));
        }
        {
            let mut state = invocation.cell.state.lock().await;
            if cancel.is_cancelled() || Instant::now() >= deadline {
                return Err(error(
                    rt::ErrorCode::ScopeClosed,
                    "composition cancelled before dispatch",
                ));
            }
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
            let active = state.active.as_mut().unwrap();
            if active.sealed || (limit != 0 && active.tool_calls >= limit) {
                return Err(error(
                    rt::ErrorCode::ResourceExhausted,
                    "shared tool budget exhausted",
                ));
            }
            self.reserve_agent_tool_call(invocation.cell)
                .map_err(|e| rt::Error::new(rt::ErrorCode::ResourceExhausted, e.to_string()))?;
            active.tool_calls += 1;
        }
        let (started, mut ready) = tokio::sync::oneshot::channel();
        let journaled = Arc::new(std::sync::Mutex::new(None));
        let child = self
            .start_tool(
                invocation.cell,
                cancel,
                call,
                reservation,
                Some(started),
                Some((invocation.call.id.clone(), journaled.clone())),
            )
            .await
            .map_err(|e| rt::Error::new(rt::ErrorCode::Unavailable, e.to_string()))?;
        // 按 JS 调用顺序写入意图，再允许下一叶子准入；执行可在之后重叠。
        // 取消或截止时间到达时立即让出控制权，但保留句柄以保证后续结算。
        tokio::select! {
            biased;
            _ = &mut ready => {}
            _ = cancel.cancelled() => {}
            _ = tokio::time::sleep_until(deadline.into()) => { cancel.cancel(); }
        }
        Ok(NestedTool { child, journaled })
    }

    pub(super) async fn finish_nested_tool(
        &self,
        invocation: &extensions::Invocation<'_>,
        cancel: &CancellationToken,
        nested: NestedTool,
        deadline: Instant,
    ) -> rt::Result<(Value, usize)> {
        let NestedTool {
            mut child,
            journaled,
        } = nested;
        // 取消后仍等待原生收据结算，不能遗留写入后继续派发后续操作。
        let result = tokio::select! {
            value = &mut child => value,
            _ = cancel.cancelled() => (&mut child).await,
            _ = tokio::time::sleep_until(deadline.into()) => { cancel.cancel(); (&mut child).await }
        };
        let item = journaled.lock().unwrap().take();
        let bytes = match result {
            Ok(Ok(bytes)) => bytes,
            value => {
                // UNKNOWN/重复失败门禁可能在保存收据后返回错误；仍计入已归档字节。
                if let Some(item) = item {
                    let bytes = serde_json::to_vec(&item).map_or(0, |bytes| bytes.len());
                    invocation
                        .nested_output_bytes
                        .fetch_add(bytes, Ordering::Relaxed);
                }
                return Err(rt::Error::new(
                    rt::ErrorCode::Unavailable,
                    format!("composition child did not settle: {value:?}"),
                ));
            }
        };
        invocation
            .nested_output_bytes
            .fetch_add(bytes, Ordering::Relaxed);
        let item = item
            .ok_or_else(|| rt::Error::new(rt::ErrorCode::Unavailable, "missing child journal"))?;
        Ok((program::child_view(&item), bytes))
    }
}
