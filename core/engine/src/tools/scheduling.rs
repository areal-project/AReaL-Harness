//! 连续可信读取按空闲槽补位；其他调用形成必须排空的串行屏障。

use super::*;
use futures_util::{StreamExt, stream::FuturesUnordered};
use std::time::Instant;

pub(crate) struct ParallelReadResult {
    pub(crate) bytes: usize,
    pub(crate) unexecuted: Option<String>,
}

enum ReadOwner<'a> {
    Model {
        limit: usize,
        steer: &'a mpsc::Receiver<bool>,
        response: &'a mut crate::trajectory::PendingResponse,
    },
    Program {
        invocation: &'a extensions::Invocation<'a>,
        results: BTreeMap<String, Value>,
        deadline: Instant,
    },
}

fn batch_error(code: rt::ErrorCode, message: &str) -> anyhow::Error {
    rt::Error::new(code, message).into()
}

fn uncertain(error: &anyhow::Error) -> bool {
    error.downcast_ref::<rt::Error>().is_none_or(|e| {
        matches!(
            e.code,
            rt::ErrorCode::Unavailable | rt::ErrorCode::CleanupFailed | rt::ErrorCode::StaleHandle
        )
    })
}

pub(super) fn read_reservation(
    minimum: usize,
    id_bytes: usize,
    available: usize,
    inflight: bool,
) -> Option<usize> {
    // 为每个调用保留有界结果、参数审计副本和 JSON 转义后的空间。
    let bound = minimum
        .saturating_mul(24)
        .saturating_add(id_bytes.saturating_mul(24));
    (available >= minimum && (!inflight || available >= bound)).then(|| bound.min(available))
}

impl Engine {
    pub(crate) async fn parallel_read_width(&self, cell: &Cell) -> usize {
        if cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .is_some_and(|active| !active.hooks.is_empty())
        {
            1
        } else {
            self.extensions.policy.parallel_read_calls
        }
    }

    pub(crate) fn supports_parallel_read_call(&self, tool: &registry::RegisteredTool) -> bool {
        tool.supports_parallel_reads()
            && !self
                .extensions
                .hooks
                .iter()
                .any(|hook| hook.matcher == "*" || hook.matcher == tool.definition.name)
    }

    pub(crate) async fn parallel_read_tools(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        cancel: &CancellationToken,
        calls: Vec<ToolCall>,
        delivery: (
            &mpsc::Receiver<bool>,
            &mut crate::trajectory::PendingResponse,
        ),
        budgets: (usize, usize),
    ) -> anyhow::Result<ParallelReadResult> {
        let (steer, response) = delivery;
        let (limit, remaining) = budgets;
        let width = self.parallel_read_width(cell).await;
        let mut owner = ReadOwner::Model {
            limit,
            steer,
            response,
        };
        self.run_read_window(
            cell,
            cancel,
            calls,
            width,
            remaining.saturating_sub(HANDOFF_OUTPUT_RESERVE),
            &mut owner,
        )
        .await
    }

    pub(super) async fn program_read_batch(
        self: &Arc<Self>,
        invocation: &extensions::Invocation<'_>,
        cancel: &CancellationToken,
        calls: Vec<ToolCall>,
        remaining: &mut usize,
        deadline: Instant,
    ) -> rt::Result<Vec<Value>> {
        let ids: Vec<_> = calls.iter().map(|c| c.id.clone()).collect();
        let width = self.parallel_read_width(invocation.cell).await;
        let mut owner = ReadOwner::Program {
            invocation,
            results: BTreeMap::new(),
            deadline,
        };
        let report = self
            .run_read_window(
                invocation.cell,
                cancel,
                calls,
                width,
                *remaining,
                &mut owner,
            )
            .await
            .map_err(|e| match e.downcast::<rt::Error>() {
                Ok(error) => error,
                Err(error) => rt::Error::new(rt::ErrorCode::Unavailable, error.to_string()),
            })?;
        *remaining = remaining.saturating_sub(report.bytes);
        if report.unexecuted.is_some() {
            return Err(rt::Error::new(
                rt::ErrorCode::ResourceExhausted,
                "insufficient output reservation; remaining reads not dispatched",
            ));
        }
        let ReadOwner::Program { mut results, .. } = owner else {
            unreachable!()
        };
        ids.into_iter()
            .map(|id| {
                results.remove(&id).ok_or_else(|| {
                    rt::Error::new(rt::ErrorCode::Unavailable, "missing settled batch receipt")
                })
            })
            .collect()
    }

    async fn run_read_window(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        cancel: &CancellationToken,
        calls: Vec<ToolCall>,
        width: usize,
        remaining: usize,
        owner: &mut ReadOwner<'_>,
    ) -> anyhow::Result<ParallelReadResult> {
        let finite = self.limits.max_output_bytes != 0;
        let mut available = remaining;
        let mut pending = FuturesUnordered::new();
        let mut repeat_keys = BTreeMap::new();
        let mut calls = calls.into_iter().peekable();
        let mut error = None;
        let mut stopped = false;
        let mut bytes = 0usize;
        let mut unexecuted = None;
        let deadline = match owner {
            ReadOwner::Program { deadline, .. } => Some(*deadline),
            _ => None,
        };
        // 计时器覆盖等 ready 和收尾，不丢弃已受理的 future，也不凭时钟覆盖子回执。
        let expire = async {
            if let Some(deadline) = deadline {
                tokio::time::sleep_until(deadline.into()).await;
            } else {
                std::future::pending::<()>().await;
            }
        };
        tokio::pin!(expire);
        let mut expired = false;
        loop {
            while !stopped && pending.len() < width {
                if cancel.is_cancelled() || deadline.is_some_and(|d| Instant::now() >= d) {
                    if !cancel.is_cancelled() {
                        expired = true;
                        cancel.cancel();
                    } else if let ReadOwner::Model { response, .. } = owner {
                        response.settle(Some("cancelled"));
                        error = Some(crate::outcome::TurnCancelled.into());
                    }
                    stopped = true;
                    break;
                }
                if let ReadOwner::Model {
                    steer, response, ..
                } = owner
                    && !steer.is_empty()
                {
                    response.settle(Some("completion_steered"));
                    stopped = true;
                    break;
                }
                let Some(call) = calls.peek() else { break };
                // 窗口只包含不打断重复计数的可信读取。同参须先有确定结果；
                // 已触及门禁的调用可能结束整个 Turn，不能提前派发其尾项。
                let repeat_limit = self.limits.max_repeated_tool_failures;
                let mut repeat_barrier = false;
                let repeat_key = if repeat_limit > 0 {
                    let key = (call.name.clone(), repeat_arguments(call));
                    if repeat_keys.values().any(|active| active == &key) {
                        break;
                    }
                    let state = cell.state.lock().await;
                    repeat_barrier = consecutive_matching_failures(
                        &state.thread.turns.last().unwrap().items,
                        call,
                    ) >= repeat_limit;
                    if repeat_barrier && !pending.is_empty() {
                        break;
                    }
                    Some(key)
                } else {
                    None
                };
                let reservation = if finite {
                    let minimum = self.tool_output_budget(cell, call).await;
                    let Some(r) =
                        read_reservation(minimum, call.id.len(), available, !pending.is_empty())
                    else {
                        if pending.is_empty() {
                            unexecuted = Some(call.name.clone());
                            stopped = true;
                        }
                        break;
                    };
                    r
                } else {
                    usize::MAX
                };
                let call = calls.next().unwrap();
                let id = call.id.clone();
                let (started, mut ready) = tokio::sync::oneshot::channel();
                let admission = async {
                    match owner {
                        ReadOwner::Model {
                            limit,
                            steer,
                            response,
                        } => {
                            self.start_tool(
                                cell,
                                cancel,
                                call,
                                reservation,
                                Some(started),
                                ToolOrigin::Model {
                                    steer,
                                    limit: *limit,
                                    response,
                                    rejection: None,
                                },
                            )
                            .await
                        }
                        ReadOwner::Program { invocation, .. } => Ok(self
                            .start_nested_tool(invocation, cancel, call, reservation, Some(started))
                            .await?),
                    }
                }
                .await;
                let result = match admission {
                    Ok(r) => r,
                    Err(e) if e.is::<ResponseSteered>() => {
                        if let ReadOwner::Model { response, .. } = owner {
                            response.settle(Some("completion_steered"));
                        }
                        stopped = true;
                        break;
                    }
                    Err(e) => {
                        error = Some(e);
                        stopped = true;
                        break;
                    }
                };
                if finite {
                    available -= reservation;
                }
                if let Some(key) = repeat_key {
                    repeat_keys.insert(id.clone(), key);
                }
                // 集合中只有独立任务的 receiver；不会在无人轮询的锁 future 后面等待同一把锁。
                pending.push(async move { (id, reservation, result.await) });
                tokio::select! {
                    result = &mut ready => { if result.is_err() { stopped = true; } }
                    _ = &mut expire, if !expired => {expired=true; stopped=true; cancel.cancel();}
                    _ = cancel.cancelled() => {stopped=true;}
                }
                if repeat_barrier {
                    break;
                }
            }
            if pending.is_empty() {
                break;
            }
            let (id, reservation, raw) = tokio::select! {
                result = pending.next() => result.unwrap(),
                _ = &mut expire, if !expired => {expired=true; stopped=true; cancel.cancel(); continue;}
            };
            repeat_keys.remove(&id);
            let (size, result) = match owner {
                ReadOwner::Model { .. } => unpack_model_read(raw),
                ReadOwner::Program {
                    invocation,
                    results,
                    ..
                } => {
                    let (size, result) = self.settle_nested_tool(invocation, &id, raw).await;
                    (
                        size,
                        result
                            .and_then(|v| match v["outcome"].as_str() {
                                Some("unknown" | "running") => Err(rt::Error::new(
                                    rt::ErrorCode::Unavailable,
                                    "unsettled batch child; no replay",
                                )),
                                Some("cancelled") => Err(rt::Error::new(
                                    rt::ErrorCode::ScopeClosed,
                                    "batch child cancelled",
                                )),
                                _ => {
                                    results.insert(id, v);
                                    Ok(())
                                }
                            })
                            .map_err(anyhow::Error::from),
                    )
                }
            };
            bytes = bytes.saturating_add(size);
            if finite {
                available = available.saturating_add(reservation).saturating_sub(size);
                if size > reservation {
                    stopped = true;
                    match owner {
                        ReadOwner::Model { .. } => {
                            // 顶层读取在预留越界时停止补位并保留已落盘结果，将未派发尾项交给未完成交接而非崩掉整轮。
                            if unexecuted.is_none() {
                                unexecuted = calls.peek().map(|c| c.name.clone());
                            }
                        }
                        ReadOwner::Program { .. } => {
                            error.get_or_insert_with(|| batch_error(rt::ErrorCode::ResourceExhausted, "trusted read receipt exceeded its output reservation; results retained, no further calls admitted"));
                        }
                    }
                }
            }
            if let Err(e) = result {
                // 多项同时结算时，已知失败不能盖过另一项仍未确认的副作用。
                if error
                    .as_ref()
                    .is_none_or(|old| !uncertain(old) && uncertain(&e))
                {
                    error = Some(e);
                }
                stopped = true;
            }
        }
        if let Some(error) = error {
            if expired
                && error
                    .downcast_ref::<rt::Error>()
                    .is_some_and(|e| e.code == rt::ErrorCode::ScopeClosed)
            {
                return Err(batch_error(
                    rt::ErrorCode::ResourceExhausted,
                    "read batch deadline exhausted; cancellation confirmed",
                ));
            }
            return Err(error);
        }
        if expired {
            return Err(batch_error(
                rt::ErrorCode::ResourceExhausted,
                "read batch deadline exhausted; admitted calls settled",
            ));
        }
        if cancel.is_cancelled() {
            return Err(match owner {
                ReadOwner::Model { .. } => crate::outcome::TurnCancelled.into(),
                ReadOwner::Program { .. } => batch_error(rt::ErrorCode::ScopeClosed, "cancelled"),
            });
        }
        Ok(ParallelReadResult { bytes, unexecuted })
    }
}

fn unpack_model_read(
    raw: std::result::Result<anyhow::Result<usize>, tokio::sync::oneshot::error::RecvError>,
) -> (usize, anyhow::Result<()>) {
    match raw {
        Ok(Ok(size)) => (size, Ok(())),
        Ok(Err(e)) => match e.downcast::<composition::SettledStop>() {
            // 已持久化的停止回执同样计入本窗口输出预算，并向 uncertain() 暴露真实错误码。
            Ok(stop) => (stop.bytes, Err(stop.error.into())),
            Err(e) => (0, Err(e)),
        },
        Err(e) => (0, Err(e.into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settled_stop_accounts_bytes_and_preserves_unknown_priority_over_known_failure() {
        let known_stop: anyhow::Error = composition::SettledStop {
            bytes: 640,
            error: rt::Error::new(rt::ErrorCode::InvalidArgument, "known post-hook failure"),
        }
        .into();
        let unknown_stop: anyhow::Error = composition::SettledStop {
            bytes: 320,
            error: rt::Error::new(rt::ErrorCode::Unavailable, "outcome is UNKNOWN"),
        }
        .into();
        let (known_bytes, known_res) = unpack_model_read(Ok(Err(known_stop)));
        let (unknown_bytes, unknown_res) = unpack_model_read(Ok(Err(unknown_stop)));
        assert_eq!(known_bytes, 640);
        assert_eq!(unknown_bytes, 320);
        let known_err = known_res.unwrap_err();
        let unknown_err = unknown_res.unwrap_err();
        assert!(!uncertain(&known_err));
        assert!(uncertain(&unknown_err));
        let mut selected = Some(known_err);
        if selected
            .as_ref()
            .is_none_or(|old| !uncertain(old) && uncertain(&unknown_err))
        {
            selected = Some(unknown_err);
        }
        assert_eq!(
            selected.unwrap().downcast_ref::<rt::Error>().unwrap().code,
            rt::ErrorCode::Unavailable
        );
    }
}
