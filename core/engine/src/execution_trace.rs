//! 过程记录只追加到现有轮次历史，查询与上传开关无关。
use super::*;
use areal_protocol::TraceActivity;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

fn invalid(error: impl std::fmt::Display) -> Error {
    Error::Invalid(error.to_string())
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}
#[derive(Clone)]
pub(crate) struct TraceTimer(Arc<std::sync::Mutex<TimerState>>);
#[derive(Clone)]
struct TimerState {
    finished: bool,
    id: String,
    turn_id: String,
    started: Instant,
    first_content: bool,
}
#[derive(Clone)]
pub(crate) struct RequestTrace {
    pub(crate) engine: Arc<Engine>,
    pub(crate) cell: Arc<Cell>,
    pub(crate) timer: Option<TraceTimer>,
    pub(crate) logical_id: String,
}
tokio::task_local! { pub(crate) static REQUEST_TRACE: RequestTrace; }
impl RequestTrace {
    pub(crate) async fn restart(&self, label: &str) -> anyhow::Result<()> {
        if let (Some(current), Some(next)) = (
            &self.timer,
            self.engine
                .trace_begin(&self.cell, "model", label, None, Some(&self.logical_id))
                .await?,
        ) {
            *current.0.lock().unwrap() = next.0.lock().unwrap().clone();
        }
        Ok(())
    }
}
impl Engine {
    pub(crate) async fn trace_model_permit(
        &self,
        cell: &Cell,
        cancel: &CancellationToken,
    ) -> anyhow::Result<OwnedSemaphorePermit> {
        if let Ok(permit) = self.permits.clone().try_acquire_owned() {
            return Ok(permit);
        }
        let mut timer = self
            .trace_begin(
                cell,
                "modelCapacityWait",
                "Waiting for model capacity",
                None,
                None,
            )
            .await?;
        let acquired = tokio::select! {
            _ = cancel.cancelled() => None,
            permit = self.permits.clone().acquire_owned() => Some(permit),
        };
        let error = match &acquired {
            None => Some("cancelled".to_owned()),
            Some(Err(error)) => Some(error.to_string()),
            _ => None,
        };
        self.trace_finish(cell, &mut timer, error.as_deref())
            .await?;
        acquired
            .ok_or(crate::outcome::TurnCancelled)?
            .map_err(Into::into)
    }
    pub(crate) async fn trace_begin(
        &self,
        cell: &Cell,
        kind: &str,
        label: &str,
        call_id: Option<&str>,
        logical_id: Option<&str>,
    ) -> anyhow::Result<Option<TraceTimer>> {
        let mut state = cell.state.lock().await;
        let idle_compaction = state.active.is_none()
            && (kind == "compaction"
                || (state.compacting
                    && logical_id.is_some()
                    && matches!(kind, "model" | "retryWait")));
        let turn_id = if let Some(active) = &state.active {
            active.id.clone()
        } else if idle_compaction {
            // 空闲时手动压缩复用最后一轮的 trace.activities，在时间线末尾呈现而不改协议/存储格式。
            let Some(last_turn) = state.thread.turns.last() else {
                return Ok(None);
            };
            last_turn.id.clone()
        } else {
            return Ok(None);
        };
        let mut candidate = state.thread.clone();
        let archive_tail = idle_compaction
            .then(|| {
                candidate
                    .history_archive
                    .as_ref()
                    .map(|archive| archive.through_item_id.clone())
            })
            .flatten();
        let turn = candidate
            .turns
            .iter_mut()
            .find(|t| t.id == turn_id)
            .ok_or_else(|| anyhow::anyhow!("active turn missing"))?;
        let timer = TimerState {
            id: id(),
            turn_id: turn_id.clone(),
            started: Instant::now(),
            first_content: false,
            finished: false,
        };
        let after_item_id = call_id
            .and_then(|call| {
                turn.items
                    .iter()
                    .find(|item| matches!(item, Item::DynamicToolCall { call_id, .. } if call_id == call))
                    .map(|item| item.id().to_owned())
            })
            .or_else(|| {
                (matches!(kind, "model" | "retryWait"))
                    .then(|| {
                        turn.trace
                            .activities
                            .iter()
                            .rev()
                            .find(|a| a.logical_id.as_deref() == logical_id)
                            .and_then(|a| a.after_item_id.clone())
                    })
                    .flatten()
            })
            // 公开对话投影会过滤 ModelContext，这里跳过它以锚定到最近一条可见条目。
            .or_else(|| {
                turn.items
                    .iter()
                    .rev()
                    .find(|item| !matches!(item, Item::ModelContext { .. }))
                    .map(|item| item.id().to_owned())
            })
            .or_else(|| {
                (turn.items.is_empty() && turn.status != TurnStatus::InProgress)
                    .then_some(archive_tail)
                    .flatten()
            });
        turn.trace.activities.push(TraceActivity {
            retry_delay_ms: None,
            retry_disposition: None,
            after_item_id,
            id: timer.id.clone(),
            kind: kind.into(),
            label: label.into(),
            call_id: call_id.map(str::to_owned),
            logical_id: logical_id.map(str::to_owned),
            started_at_ms: now_ms(),
            completed_at_ms: None,
            duration_ms: None,
            first_content_ms: None,
            first_content_at_ms: None,
            usage: None,
            status: "running".into(),
            error: None,
        });
        self.persist(&candidate).await?;
        state.thread = candidate;
        if matches!(kind, "model" | "retryWait" | "compaction")
            && let Some(activity) = state
                .thread
                .turns
                .iter()
                .find(|turn| turn.id == turn_id)
                .and_then(|turn| turn.trace.activities.iter().find(|a| a.id == timer.id))
        {
            cell.emit(
                "areal/turn/traceActivity",
                json!({"threadId":state.thread.id,"turnId":turn_id,"activity":activity}),
            );
        }
        Ok(Some(TraceTimer(Arc::new(std::sync::Mutex::new(timer)))))
    }
    pub(crate) async fn trace_content(
        &self,
        cell: &Cell,
        timer: &mut Option<TraceTimer>,
        event: &model::ModelEvent,
    ) -> anyhow::Result<()> {
        let Some(timer) = timer else {
            return Ok(());
        };
        let mut measured = timer.0.lock().unwrap().clone();
        let content = matches!(
            event,
            model::ModelEvent::TextDelta(s) | model::ModelEvent::ReasoningDelta { delta: s, .. }
                if !s.is_empty()
        ) || matches!(
            event,
            model::ModelEvent::Progress | model::ModelEvent::ToolCall(_)
        ) || matches!(
            event,
            model::ModelEvent::Binary { data, .. } if !data.is_empty()
        );
        let usage = if let model::ModelEvent::Usage(usage) = event {
            Some(usage)
        } else {
            None
        };
        let first_content = content && !measured.first_content;
        if !first_content && usage.is_none() {
            return Ok(());
        }
        let mut state = cell.state.lock().await;
        if !first_content {
            // 中间流式累计用量仅更新内存态，避免逐帧克隆整棵会话写盘，统一由 trace_finish 持久化。
            if let Some(usage) = usage
                && let Some(activity) = state
                    .thread
                    .turns
                    .iter_mut()
                    .find(|t| t.id == measured.turn_id)
                    .and_then(|t| t.trace.activities.iter_mut().find(|a| a.id == measured.id))
            {
                activity
                    .usage
                    .get_or_insert_with(Default::default)
                    .add_assign(usage);
            }
            return Ok(());
        }
        let mut candidate = state.thread.clone();
        if let Some(activity) = candidate
            .turns
            .iter_mut()
            .find(|t| t.id == measured.turn_id)
            .and_then(|t| t.trace.activities.iter_mut().find(|a| a.id == measured.id))
        {
            if content && !measured.first_content {
                measured.first_content = true;
                activity.first_content_ms =
                    Some(measured.started.elapsed().as_millis().min(u64::MAX as u128) as u64);
                activity.first_content_at_ms = Some(now_ms().max(activity.started_at_ms));
            }
            if let Some(usage) = usage {
                activity
                    .usage
                    .get_or_insert_with(Default::default)
                    .add_assign(usage);
            }
        }
        self.persist(&candidate).await?;
        *timer.0.lock().unwrap() = measured;
        state.thread = candidate;
        Ok(())
    }
    pub(crate) async fn trace_finish(
        &self,
        cell: &Cell,
        timer: &mut Option<TraceTimer>,
        error: Option<&str>,
    ) -> anyhow::Result<()> {
        let Some(timer) = timer.take() else {
            return Ok(());
        };
        let mut measured = timer.0.lock().unwrap().clone();
        if measured.finished {
            return Ok(());
        }
        measured.finished = true;
        *timer.0.lock().unwrap() = measured.clone();
        let mut state = cell.state.lock().await;
        let mut candidate = state.thread.clone();
        if let Some(activity) = candidate
            .turns
            .iter_mut()
            .find(|t| t.id == measured.turn_id)
            .and_then(|t| t.trace.activities.iter_mut().find(|a| a.id == measured.id))
        {
            let min_end = activity
                .first_content_at_ms
                .unwrap_or(activity.started_at_ms)
                .max(activity.started_at_ms);
            activity.completed_at_ms = Some(now_ms().max(min_end));
            activity.duration_ms =
                Some(measured.started.elapsed().as_millis().min(u64::MAX as u128) as u64);
            activity.status = match error {
                Some("cancelled") => "cancelled",
                Some(_) => "failed",
                None => "completed",
            }
            .into();
            activity.error = error.map(str::to_owned);
        }
        self.persist(&candidate).await?;
        state.thread = candidate;
        if let Some(turn) = state
            .thread
            .turns
            .iter()
            .find(|turn| turn.id == measured.turn_id)
            && let Some(activity) = turn.trace.activities.iter().find(|activity| {
                activity.id == measured.id
                    && matches!(activity.kind.as_str(), "model" | "retryWait" | "compaction")
            })
        {
            cell.emit(
                "areal/turn/traceActivity",
                json!({"threadId":state.thread.id,"turnId":turn.id,"activity":activity}),
            );
        }
        Ok(())
    }

    pub(crate) async fn trace_retry(
        &self,
        cell: &Cell,
        logical_id: &str,
        delay_ms: Option<u64>,
        disposition: Option<&str>,
    ) -> anyhow::Result<()> {
        let mut state = cell.state.lock().await;
        let mut candidate = state.thread.clone();
        let Some(turn) = candidate.turns.last_mut() else {
            return Ok(());
        };
        if disposition == Some("exhausted") {
            // 同一逻辑请求可能在适配器内重发 HTTP，每个实际尝试都有独立的 model 活动。
            let attempts = turn
                .trace
                .activities
                .iter()
                .filter(|a| a.kind == "model" && a.logical_id.as_deref() == Some(logical_id))
                .count();
            tracing::warn!(
                logical_id,
                attempts,
                retry_disposition = "exhausted",
                "model retry exhausted"
            );
        }
        let mut cleared_events = Vec::new();
        if disposition.is_none() {
            // 外层看门狗接管同一逻辑请求继续退避重试时，清除前序内层尝试暂标的 exhausted。
            for prior in turn
                .trace
                .activities
                .iter_mut()
                .filter(|activity| activity.logical_id.as_deref() == Some(logical_id))
            {
                if prior.retry_disposition.take().is_some() {
                    cleared_events
                        .push(json!({"threadId":candidate.id,"turnId":turn.id,"activity":prior}));
                }
            }
        }
        let Some(activity) = turn
            .trace
            .activities
            .iter_mut()
            .rev()
            .find(|activity| activity.logical_id.as_deref() == Some(logical_id))
        else {
            return Ok(());
        };
        activity.retry_delay_ms = delay_ms;
        activity.retry_disposition = disposition.map(str::to_owned);
        let event = json!({"threadId":candidate.id,"turnId":turn.id,"activity":activity});
        self.persist(&candidate).await?;
        state.thread = candidate;
        for cleared in cleared_events {
            cell.emit("areal/turn/traceActivity", cleared);
        }
        cell.emit("areal/turn/traceActivity", event);
        Ok(())
    }
}

impl Engine {
    /// 查询沿已有委派归属鉴权；隔离历史只通过可信工厂读取，不打开第二个 Store owner。
    pub async fn execution_trace(
        &self,
        thread_id: &str,
        execution_id: Option<&str>,
        worker_thread_id: Option<&str>,
        cursor: Option<String>,
    ) -> Result<Value> {
        use areal_protocol::delegation::ExecutionRef;
        let mut sources = Vec::new();
        let mut isolated = false;
        let mut source_live = true;
        let thread = if let Some(execution_id) = execution_id {
            let record = self.execution_record(thread_id, execution_id).await?;
            match &record.execution {
                Some(ExecutionRef::Thread { thread_id, .. }) => self.read(thread_id, true).await?,
                Some(ExecutionRef::Workgroup {
                    workgroup_id,
                    automatic,
                }) => {
                    isolated = true;
                    source_live = self
                        .execution_workgroups(*automatic)?
                        .trace_live(workgroup_id, &crate::delegation::owner_key(&record.owner))
                        .await
                        .map_err(invalid)?;
                    let threads = self
                        .execution_workgroups(*automatic)?
                        .trace(workgroup_id, &crate::delegation::owner_key(&record.owner))
                        .await
                        .map_err(invalid)?;
                    sources = threads
                        .iter()
                        .map(|t| json!({"threadId":t.id,"title":t.preview}))
                        .collect();
                    let selected =
                        worker_thread_id.or_else(|| threads.first().map(|t| t.id.as_str()));
                    threads
                        .iter()
                        .find(|t| Some(t.id.as_str()) == selected)
                        .cloned()
                        .ok_or(Error::NotFound)?
                }
                None => return Err(invalid("execution has no confirmed trace source")),
            }
        } else {
            if worker_thread_id.is_some() {
                return Err(invalid("worker thread requires an execution"));
            }
            self.read(thread_id, true).await?
        };
        let linked: HashSet<_> = thread
            .desktop
            .as_ref()
            .into_iter()
            .flat_map(|d| &d.executions)
            .filter_map(|r| match &r.execution {
                Some(ExecutionRef::Thread { thread_id, .. }) => Some(thread_id.clone()),
                _ => None,
            })
            .collect();
        let mut legacy_sources = Vec::new();
        if !isolated {
            let mut after: Option<String> = None;
            loop {
                let (children, next) = self.list(after.as_deref(), 100, Some(&thread.id)).await?;
                legacy_sources.extend(
                    children
                        .into_iter()
                        .filter(|t| !linked.contains(&t.id))
                        .map(|t| json!({"threadId":t.id,"title":t.preview})),
                );
                if next.is_none() {
                    break;
                }
                after = next;
            }
        }
        let state_confirmed = source_live
            || thread
                .turns
                .iter()
                .all(|turn| turn.status != TurnStatus::InProgress);
        let id = thread.id.clone();
        let active_turn = thread
            .turns
            .last()
            .filter(|t| t.status == areal_protocol::TurnStatus::InProgress)
            .cloned();
        let queue = thread.desktop.as_ref().map(|d| d.queue.clone());
        let title = thread.preview.clone();
        let parent = thread.parent_thread_id.clone();
        let page = self
            .store
            .own_history_page(
                thread,
                format!("trace:{thread_id}:{}", execution_id.unwrap_or_default()),
                cursor,
                262144,
                None,
                None,
                false,
            )
            .await?;
        let executions = if isolated {
            json!({"data":[],"nextOffset":null})
        } else {
            self.execution_list(&id, 0, 100).await?
        };
        Ok(
            json!({"threadId":id,"parentThreadId":parent,"title":title,"page":page,"activeTurn":active_turn,"sources":sources,"legacySources":legacy_sources,"executions":executions,"queue":queue,"readAtMs":now_ms(),"stateConfirmed":state_confirmed}),
        )
    }
}

impl Engine {
    pub async fn execution_trace_result(
        &self,
        parent: &str,
        execution_id: &str,
        worker: &str,
        uri: &str,
    ) -> Result<Vec<u8>> {
        use areal_protocol::delegation::ExecutionRef;
        let record = self.execution_record(parent, execution_id).await?;
        match &record.execution {
            Some(ExecutionRef::Workgroup {
                workgroup_id,
                automatic,
            }) => self
                .execution_workgroups(*automatic)?
                .trace_result(
                    workgroup_id,
                    &crate::delegation::owner_key(&record.owner),
                    worker,
                    uri,
                )
                .await
                .map_err(invalid),
            Some(ExecutionRef::Thread { thread_id, .. }) if thread_id == worker => {
                self.thread_blob(
                    worker,
                    uri.strip_prefix("areal://blob/")
                        .ok_or_else(|| invalid("invalid result URI"))?,
                )
                .await
            }
            _ => Err(Error::NotFound),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Message, Model, ModelEvent, ModelStream};
    use futures_util::{StreamExt, stream};
    use tokio::sync::Notify;

    struct GatedModel {
        entered: Arc<Notify>,
        content: Arc<Notify>,
        finish: Arc<Notify>,
    }
    #[async_trait::async_trait]
    impl Model for GatedModel {
        fn name(&self) -> &str {
            "trace-gated-model"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            self.entered.notify_one();
            self.content.notified().await;
            let finish = self.finish.clone();
            Ok(Box::pin(
                stream::iter(vec![Ok(ModelEvent::TextDelta("trace answer".into()))]).chain(
                    stream::once(async move {
                        finish.notified().await;
                        Ok(ModelEvent::Usage(areal_protocol::ModelUsage {
                            input_tokens: 7,
                            output_tokens: 2,
                            ..Default::default()
                        }))
                    }),
                ),
            ))
        }
    }
    #[tokio::test]
    async fn request_wait_content_terminal_and_saved_history_are_distinct() {
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(GatedModel {
            entered: Arc::new(Notify::new()),
            content: Arc::new(Notify::new()),
            finish: Arc::new(Notify::new()),
        });
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("inspect timing")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), model.entered.notified())
            .await
            .unwrap();
        let page = engine
            .execution_trace(&thread.id, None, None, None)
            .await
            .unwrap();
        assert_eq!(page["activeTurn"]["trace"]["queueDurationMs"], 0);
        let attempt = &page["activeTurn"]["trace"]["activities"][0];
        assert_eq!(attempt["kind"], "model");
        assert_eq!(attempt["status"], "running");
        assert!(attempt["firstContentMs"].is_null());
        assert!(attempt["firstContentAtMs"].is_null());
        assert!(page["activeTurn"]["trace"]["completedAtMs"].is_null());
        let saved = engine
            .store
            .read_thread_snapshot_sync(&thread.id, 1024 * 1024, true)
            .unwrap();
        assert_eq!(saved.turns[0].trace.activities[0].status, "running");
        model.content.notify_one();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let thread = engine.read(&thread.id, true).await.unwrap();
                if thread.turns[0].trace.activities[0]
                    .first_content_ms
                    .is_some()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        model.finish.notify_one();
        let completed = engine.wait(&thread.id).await.unwrap();
        let turn_trace = &completed.turns[0].trace;
        assert!(turn_trace.completed_at_ms.unwrap() >= turn_trace.started_at_ms.unwrap());
        let trace = &turn_trace.activities[0];
        assert_eq!(trace.status, "completed");
        assert_eq!(trace.usage.as_ref().unwrap().output_tokens, 2);
        assert!(trace.duration_ms.unwrap() >= trace.first_content_ms.unwrap());
        assert!(trace.first_content_at_ms.unwrap() >= trace.started_at_ms);
        assert!(trace.completed_at_ms.unwrap() >= trace.first_content_at_ms.unwrap());
        assert!(completed.turns[0].duration_ms.unwrap() >= trace.duration_ms.unwrap());
        assert!(matches!(
            &completed.turns[0].items[0],
            Item::UserMessage { created_at_ms: Some(ms), .. } if *ms > 0
        ));
        assert!(matches!(
            completed.turns[0].items.last().unwrap(),
            Item::AgentMessage {
                created_at_ms: Some(started),
                completed_at_ms: Some(finished),
                ..
            } if *finished >= *started && *started > 0
        ));
        engine.shutdown().await;
        drop(engine);
        let reopened = Engine::open(dir.path(), model, Limits::default()).unwrap();
        let saved = reopened
            .execution_trace(&thread.id, None, None, None)
            .await
            .unwrap();
        assert!(saved["activeTurn"].is_null());
        assert!(
            saved["page"]["data"]
                .as_array()
                .unwrap()
                .iter()
                .any(|row| row["turn"]["trace"]["activities"][0]["status"] == "completed")
        );
        assert!(
            reopened
                .execution_trace(&thread.id, None, Some("foreign"), None)
                .await
                .is_err()
        );
        reopened.shutdown().await;
    }

    #[tokio::test]
    async fn native_factory_reads_live_worker_without_taking_store_ownership() {
        use crate::workgroup::service::{Factory, NativeFactory};
        let dir = tempfile::tempdir().unwrap();
        let attempt = dir.path().join("bindings/attempt-0");
        std::fs::create_dir_all(&attempt).unwrap();
        let model = Arc::new(GatedModel {
            entered: Arc::new(Notify::new()),
            content: Arc::new(Notify::new()),
            finish: Arc::new(Notify::new()),
        });
        let engine =
            Engine::open(&attempt.join("history"), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/worker-fixture".into()).await.unwrap();
        std::fs::write(
            attempt.join("binding.json"),
            serde_json::to_vec(&json!({"threadId":thread.id})).unwrap(),
        )
        .unwrap();
        engine
            .start(&thread.id, vec![Input::text("isolated input")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), model.entered.notified())
            .await
            .unwrap();
        let factory = NativeFactory {
            worker_limits: Limits::default(),
            catalog: None,
            model: model.clone(),
            watchdog_disable: false,
            tool_call_limits: Default::default(),
            runtime: "unused".into(),
            file_helper: "unused".into(),
            toolchain: None,
        };
        // 以真实 Store 保存原文和其历史引用，验证读取不会接管 worker 的写锁。
        let raw = b"worker original result\n".to_vec();
        let media = engine
            .store
            .save_blob("text/plain".into(), raw.clone())
            .await
            .unwrap();
        {
            let cell = engine.raw_cell(&thread.id).await.unwrap();
            let mut state = cell.state.lock().await;
            state.thread.turns[0].items.push(serde_json::from_value(json!({
                "type":"dynamicToolCall","id":id(),"tool":"fixture","arguments":{},"status":"completed","success":true,"callId":"raw-fixture",
                "execution":{"runtimeEpoch":"fixture","scopeId":"fixture","operationId":"fixture","outcome":"succeeded","resultSnapshot":media}
            })).unwrap());
            engine.persist(&state.thread).await.unwrap();
        }
        assert_eq!(
            factory
                .trace_result(dir.path(), &thread.id, &media.uri)
                .await
                .unwrap(),
            raw
        );
        assert!(
            factory
                .trace_result(dir.path(), "foreign", &media.uri)
                .await
                .is_err()
        );
        let traces = factory.trace(dir.path()).await.unwrap();
        assert_eq!(traces.len(), 1);
        assert_eq!(traces[0].turns[0].trace.activities[0].status, "running");
        assert!(
            matches!(&traces[0].turns[0].items[0], Item::UserMessage { content, .. } if content[0].as_text() == "isolated input")
        );
        assert!(
            factory
                .trace_result(dir.path(), "foreign", "areal://blob/../../private")
                .await
                .is_err()
        );
        model.content.notify_one();
        model.finish.notify_one();
        engine.wait(&thread.id).await.unwrap();
        engine.shutdown().await;
    }
    #[tokio::test]
    async fn http_retries_retain_each_failed_attempt_and_wait() {
        use axum::{Router, response::IntoResponse, routing::post};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let app = Router::new().route("/", post(move || {
            let seen = seen.clone();
            async move {
                if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                    return (axum::http::StatusCode::SERVICE_UNAVAILABLE, "unavailable").into_response();
                }
                let body = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"retry succeeded\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2,\"total_tokens\":5}}\n\ndata: [DONE]\n\n";
                ([(axum::http::header::CONTENT_TYPE, "text/event-stream")], body).into_response()
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(
            crate::model::HttpModel::new(
                format!("http://{address}/"),
                "retry-fixture".into(),
                None,
            )
            .unwrap(),
        );
        let engine = Engine::open(dir.path(), model, Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("inspect retries")])
            .await
            .unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let activities = &completed.turns[0].trace.activities;
        let attempts: Vec<_> = activities.iter().filter(|a| a.kind == "model").collect();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(attempts.len(), 2);
        assert_eq!(attempts[0].status, "failed");
        assert_eq!(attempts[1].status, "completed", "{:?}", completed.turns[0]);
        assert_eq!(attempts[0].logical_id, attempts[1].logical_id);
        assert_eq!(attempts[0].after_item_id, attempts[1].after_item_id);
        assert_eq!(
            activities
                .iter()
                .filter(|a| a.kind == "retryWait" && a.status == "completed")
                .count(),
            1
        );
        assert!(
            activities.iter().any(
                |activity| activity.kind == "retryWait" && activity.retry_delay_ms == Some(250)
            )
        );
        assert!(
            activities
                .iter()
                .all(|activity| activity.retry_disposition.is_none())
        );
        assert_eq!(completed.turns[0].status, TurnStatus::Completed);
        engine.shutdown().await;
        server.abort();
    }
    #[tokio::test]
    async fn legacy_nested_children_are_readable_and_stop_counting_after_shutdown() {
        struct Held(std::sync::atomic::AtomicUsize);
        #[async_trait::async_trait]
        impl Model for Held {
            fn name(&self) -> &str {
                "legacy-nested-trace"
            }
            async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
                self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(Box::pin(stream::pending()))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(Held(std::sync::atomic::AtomicUsize::new(0)));
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let parent = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&parent.id, vec![Input::text("parent")])
            .await
            .unwrap();
        let (child, _) = engine
            .spawn_child(&parent.id, vec![Input::text("child")])
            .await
            .unwrap();
        let (nested, _) = engine
            .spawn_child(&child.id, vec![Input::text("nested evidence")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while model.0.load(std::sync::atomic::Ordering::SeqCst) < 3 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let root = engine
            .execution_trace(&parent.id, None, None, None)
            .await
            .unwrap();
        assert!(
            root["legacySources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["threadId"] == child.id)
        );
        let branch = engine
            .execution_trace(&child.id, None, None, None)
            .await
            .unwrap();
        assert!(
            branch["legacySources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["threadId"] == nested.id)
        );
        let leaf = engine
            .execution_trace(&nested.id, None, None, None)
            .await
            .unwrap();
        assert_eq!(
            leaf["activeTurn"]["items"][0]["content"][0]["text"],
            "nested evidence"
        );
        assert_eq!(
            leaf["activeTurn"]["trace"]["activities"][0]["kind"],
            "model"
        );
        tokio::time::timeout(Duration::from_secs(15), engine.shutdown())
            .await
            .unwrap();
        let stopped = engine
            .execution_trace(&nested.id, None, None, None)
            .await
            .unwrap();
        assert!(stopped["activeTurn"].is_null());
        assert!(
            stopped["page"]["data"]
                .as_array()
                .unwrap()
                .iter()
                .all(|v| v["turn"]["status"] != "inProgress")
        );
    }

    #[tokio::test]
    async fn compaction_trace_emits_live_events_and_records_idle_manual_compaction() {
        struct EchoModel;
        #[async_trait::async_trait]
        impl Model for EchoModel {
            fn name(&self) -> &str {
                "echo-compaction-trace"
            }
            async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
                Ok(Box::pin(stream::iter(vec![Ok(
                    model::ModelEvent::TextDelta("done".into()),
                )])))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(EchoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let mut events = engine.subscribe(&thread.id).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("hello")])
            .await
            .unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let last_turn = completed.turns.last().unwrap();
        let last_item_id = last_turn.items.last().unwrap().id().to_owned();
        // 排空首轮事件，只断言空闲手动压缩期间的 traceActivity 通知。
        while events.try_recv().is_ok() {}
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut timer = engine
            .trace_begin(&cell, "compaction", "上下文压缩", None, None)
            .await
            .unwrap();
        assert!(timer.is_some());
        let begin_event = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["method"] == "areal/turn/traceActivity"
                    && event["params"]["activity"]["kind"] == "compaction"
                {
                    break event;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(begin_event["params"]["turnId"], last_turn.id);
        assert_eq!(begin_event["params"]["activity"]["status"], "running");
        assert_eq!(
            begin_event["params"]["activity"]["afterItemId"],
            last_item_id
        );

        engine.trace_finish(&cell, &mut timer, None).await.unwrap();
        let finish_event = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let event = events.recv().await.unwrap();
                if event["method"] == "areal/turn/traceActivity"
                    && event["params"]["activity"]["kind"] == "compaction"
                {
                    break event;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(finish_event["params"]["turnId"], last_turn.id);
        assert_eq!(finish_event["params"]["activity"]["status"], "completed");
        assert_eq!(
            finish_event["params"]["activity"]["afterItemId"],
            last_item_id
        );

        let reloaded = engine.read(&thread.id, true).await.unwrap();
        let persisted = reloaded
            .turns
            .last()
            .unwrap()
            .trace
            .activities
            .iter()
            .find(|activity| activity.kind == "compaction")
            .unwrap();
        assert_eq!(persisted.status, "completed");
        assert_eq!(
            persisted.after_item_id.as_deref(),
            Some(last_item_id.as_str())
        );
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn compaction_trace_skips_model_context_and_projections_remap_hidden_anchors() {
        struct EchoModel;
        #[async_trait::async_trait]
        impl Model for EchoModel {
            fn name(&self) -> &str {
                "echo-model-context"
            }
            fn replay_protocol(&self) -> Option<crate::model::ModelProtocol> {
                Some(crate::model::ModelProtocol::Responses)
            }
            async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
                Ok(Box::pin(stream::iter(vec![Ok(
                    model::ModelEvent::TextDelta("final answer".into()),
                )])))
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(EchoModel), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("hello")])
            .await
            .unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let turn_id = completed.turns[0].id.clone();
        let visible_reply_id = completed.turns[0].items.last().unwrap().id().to_owned();

        // 模拟 Responses 解码器在可见最终回答之后追加隐藏的 ModelContext，同时保留一条旧快照中直接锚定到该 ModelContext 的历史压缩记录。
        let cell = engine.cell(&thread.id).await.unwrap();
        {
            let mut state = cell.state.lock().await;
            let mut candidate = state.thread.clone();
            let turn = candidate
                .turns
                .iter_mut()
                .find(|turn| turn.id == turn_id)
                .unwrap();
            turn.items.push(
                serde_json::from_value(json!({
                    "type": "dynamicToolCall",
                    "id": "tool-defer",
                    "callId": "call-defer",
                    "tool": "fs_read",
                    "arguments": {"path": "README.md"},
                    "status": "completed",
                    "contentItems": [{"type": "inputText", "text": "file body"}],
                    "success": true,
                    "execution": {
                        "runtimeEpoch": "ep",
                        "scopeId": "sc",
                        "operationId": "op-defer",
                        "outcome": "succeeded"
                    }
                }))
                .unwrap(),
            );
            turn.items.push(Item::ModelContext {
                id: "mc-tail".into(),
                value: json!({"type": "reasoning", "encrypted_content": "opaque"}),
            });
            turn.trace.activities.push(TraceActivity {
                retry_delay_ms: None,
                retry_disposition: None,
                after_item_id: Some("mc-tail".into()),
                id: "model-context-compaction".into(),
                kind: "compaction".into(),
                label: "上下文压缩".into(),
                call_id: None,
                logical_id: None,
                started_at_ms: 1000,
                completed_at_ms: Some(1500),
                duration_ms: Some(500),
                first_content_ms: None,
                first_content_at_ms: None,
                usage: None,
                status: "completed".into(),
                error: None,
            });
            turn.trace.activities.push(TraceActivity {
                retry_delay_ms: None,
                retry_disposition: None,
                after_item_id: Some("unloaded-public-item".into()),
                id: "unloaded-compact".into(),
                kind: "compaction".into(),
                label: "上下文压缩".into(),
                call_id: None,
                logical_id: None,
                started_at_ms: 1100,
                completed_at_ms: Some(1200),
                duration_ms: Some(100),
                first_content_ms: None,
                first_content_at_ms: None,
                usage: None,
                status: "completed".into(),
                error: None,
            });
            engine.persist(&candidate).await.unwrap();
            state.thread = candidate;
        }

        // 1. 新发起的空闲压缩在写入阶段即跳过 ModelContext，直接锚定到前一条公开回答。
        let mut timer = engine
            .trace_begin(&cell, "compaction", "上下文压缩", None, None)
            .await
            .unwrap();
        assert!(timer.is_some());
        engine.trace_finish(&cell, &mut timer, None).await.unwrap();
        let saved = engine.read(&thread.id, true).await.unwrap();
        let new_compact = saved.turns[0].trace.activities.last().unwrap();
        assert_eq!(new_compact.kind, "compaction");
        assert_eq!(new_compact.after_item_id.as_deref(), Some("tool-defer"));

        // 2. 生产 conversation/observe 投影会把历史指向 ModelContext 的锚点映射到前一条公开条目，且不误改真正未加载的公开锚点。
        let template = json!({"thread": {"id": thread.id, "turns": []}});
        let observed = engine
            .store
            .own_history_page(
                saved.clone(),
                "test".into(),
                None,
                65536,
                Some(template),
                None,
                true,
            )
            .await
            .unwrap();
        let observed_turn = &observed["thread"]["turns"][0];
        let observed_items = observed_turn["items"].as_array().unwrap();
        assert!(
            observed_items
                .iter()
                .all(|item| item["type"] != "modelContext")
        );
        let observed_activities = observed_turn["trace"]["activities"].as_array().unwrap();
        let remapped = observed_activities
            .iter()
            .find(|a| a["id"] == "model-context-compaction")
            .unwrap();
        assert_eq!(remapped["afterItemId"], "tool-defer");
        let unloaded = observed_activities
            .iter()
            .find(|a| a["id"] == "unloaded-compact")
            .unwrap();
        assert_eq!(unloaded["afterItemId"], "unloaded-public-item");

        // 2b. historyDeferred.version 与分片详情读取使用同一未改写版本依据，展开详情不触发 HISTORY_ITEM_CHANGED。
        let deferred_tool = observed_items
            .iter()
            .find(|item| item["id"] == "tool-defer" && item["type"] == "historyDeferred")
            .unwrap();
        let detail_cursor = deferred_tool["cursor"].as_str().unwrap().to_owned();
        let detail = engine
            .store
            .own_history_page(
                saved.clone(),
                "test".into(),
                Some(detail_cursor),
                65536,
                None,
                None,
                false,
            )
            .await
            .unwrap();
        assert_eq!(detail["data"][0]["sourceItemId"], "tool-defer");

        // 2c. 轻量首屏元数据保留 checkpoint 计数与边界，但不带长摘要正文。
        let mut with_cp = saved.clone();
        with_cp.context_checkpoint = Some(areal_protocol::ContextCheckpoint {
            through_item_id: visible_reply_id.clone(),
            summary: "long summary".into(),
            compactions: 2,
            total_duration_ms: 400,
            usage: Default::default(),
            retained_inputs: None,
            app_reference_seen: None,
            evidence: vec!["ev".into()],
            dehydrated_tool_media: Vec::new(),
        });
        let meta = crate::store::archive::own::thread_metadata_without_turns(&with_cp, true);
        let cp = meta.context_checkpoint.unwrap();
        assert_eq!(cp.compactions, 2);
        assert_eq!(cp.through_item_id, visible_reply_id);
        assert!(cp.summary.is_empty());
        assert!(cp.evidence.is_empty());

        // 3. 从该会话创建 fork 后，继承页 Turn 头保留压缩 trace 且同样完成 ModelContext 锚点映射。
        let forked = engine
            .fork_thread(
                "test".into(),
                areal_protocol::desktop::ForkThread {
                    request_id: "fork-req-1".into(),
                    source_thread_id: thread.id.clone(),
                    anchor: areal_protocol::desktop::ForkAnchor {
                        turn_id: turn_id.clone(),
                        boundary: "after".into(),
                    },
                    workspace_mode: "sharedCurrent".into(),
                    target: None,
                },
            )
            .await
            .unwrap();
        let inherited = engine.fork_history(&forked.id, None, None).await.unwrap();
        let inherited_activities = inherited["data"][0]["turn"]["trace"]["activities"]
            .as_array()
            .unwrap();
        let inherited_remapped = inherited_activities
            .iter()
            .find(|a| a["id"] == "model-context-compaction")
            .unwrap();
        assert_eq!(inherited_remapped["afterItemId"], "tool-defer");
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn reasoning_tool_only_and_final_text_rounds_preserve_ordered_phase_timestamps() {
        struct PhasedModel(std::sync::atomic::AtomicUsize);
        #[async_trait::async_trait]
        impl Model for PhasedModel {
            fn name(&self) -> &str {
                "phased-timestamp-model"
            }
            async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
                let round = self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if round == 0 {
                    Ok(Box::pin(stream::once(async {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                        Ok(ModelEvent::ToolCall(crate::model::ToolCall {
                            id: "call-plan-1".into(),
                            name: "plan_update".into(),
                            arguments: json!({
                                "expectedRevision": 0,
                                "steps": [{"id": "s1", "text": "inspect", "status": "completed"}]
                            })
                            .to_string(),
                        }))
                    })))
                } else {
                    Ok(Box::pin(
                        stream::once(async { Ok(ModelEvent::reasoning("thinking first")) })
                            .chain(stream::once(async {
                                tokio::time::sleep(Duration::from_millis(12)).await;
                                Ok(ModelEvent::text("answer first "))
                            }))
                            .chain(stream::once(async {
                                tokio::time::sleep(Duration::from_millis(12)).await;
                                Ok(ModelEvent::text("answer second"))
                            })),
                    ))
                }
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(PhasedModel(std::sync::atomic::AtomicUsize::new(0)));
        let engine = Engine::open(dir.path(), model, Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("run phased rounds")])
            .await
            .unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let turn = &completed.turns[0];
        assert_eq!(turn.status, TurnStatus::Completed);

        // 第 1 轮为纯工具调用：model 活动应记录 first_content_at_ms，预创建空 AgentMessage 不得伪造起止时间。
        let model_acts: Vec<_> = turn
            .trace
            .activities
            .iter()
            .filter(|a| a.kind == "model")
            .collect();
        assert_eq!(model_acts.len(), 2);
        assert!(model_acts[0].first_content_ms.is_some());
        assert!(model_acts[0].first_content_at_ms.unwrap() >= model_acts[0].started_at_ms);

        let empty_shell = turn
            .items
            .iter()
            .find(|item| matches!(item, Item::AgentMessage { text, .. } if text.is_empty()))
            .expect("empty tool-round agentMessage shell");
        if let Item::AgentMessage {
            created_at_ms,
            completed_at_ms,
            ..
        } = empty_shell
        {
            assert!(created_at_ms.is_none());
            assert!(completed_at_ms.is_none());
        }

        // 第 2 轮含 Reasoning -> TextDelta：Reasoning 在首个 TextDelta 到来时即封口，不吞入后续流式正文耗时。
        let reasoning = turn
            .items
            .iter()
            .find_map(|item| match item {
                Item::Reasoning {
                    created_at_ms,
                    completed_at_ms,
                    ..
                } => Some((*created_at_ms, *completed_at_ms)),
                _ => None,
            })
            .expect("reasoning item");
        let final_msg = turn
            .items
            .iter()
            .rev()
            .find_map(|item| match item {
                Item::AgentMessage {
                    text,
                    created_at_ms,
                    completed_at_ms,
                    ..
                } if !text.is_empty() => Some((*created_at_ms, *completed_at_ms)),
                _ => None,
            })
            .expect("final assistant message");

        let r_start = reasoning.0.unwrap();
        let r_end = reasoning.1.unwrap();
        let a_start = final_msg.0.unwrap();
        let a_end = final_msg.1.unwrap();
        assert!(r_end >= r_start);
        assert!(
            a_start >= r_end,
            "assistant text start ({a_start}) must be >= reasoning completion ({r_end})"
        );
        assert!(
            a_end > r_end,
            "reasoning completion ({r_end}) must precede final text stream end ({a_end})"
        );
        engine.shutdown().await;
    }

    #[tokio::test]
    async fn live_interrupt_stamps_open_items_and_steered_subagent_wait_settles_cancelled() {
        // Part A: 实时中断流式输出时，落盘的 AgentMessage.completed_at_ms 与 item/completed 通知一致。
        let dir = tempfile::tempdir().unwrap();
        let gated = Arc::new(GatedModel {
            entered: Arc::new(Notify::new()),
            content: Arc::new(Notify::new()),
            finish: Arc::new(Notify::new()),
        });
        let engine = Engine::open(dir.path(), gated.clone(), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let mut events = engine.subscribe(&thread.id).await.unwrap();
        let turn = engine
            .start(&thread.id, vec![Input::text("interrupt mid-stream")])
            .await
            .unwrap();
        gated.entered.notified().await;
        gated.content.notify_one();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let snap = engine.read(&thread.id, true).await.unwrap();
                if snap.turns[0]
                    .items
                    .iter()
                    .any(|i| matches!(i, Item::AgentMessage { text, .. } if !text.is_empty()))
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        engine.interrupt(&thread.id, &turn.id).await.unwrap();
        let interrupted = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(interrupted.turns[0].status, TurnStatus::Interrupted);
        let persisted_msg_end = interrupted.turns[0]
            .items
            .iter()
            .find_map(|item| match item {
                Item::AgentMessage {
                    text,
                    created_at_ms: Some(s),
                    completed_at_ms: Some(e),
                    ..
                } if !text.is_empty() => {
                    assert!(e >= s);
                    Some(*e)
                }
                _ => None,
            })
            .expect("interrupted non-empty AgentMessage must record completed_at_ms");
        let mut wire_end = None;
        while let Ok(ev) = events.try_recv() {
            if ev["method"] == "item/completed" && ev["params"]["item"]["type"] == "agentMessage" {
                wire_end = ev["params"]["completedAtMs"].as_i64();
                assert_eq!(
                    ev["params"]["item"]["completedAtMs"].as_i64(),
                    Some(persisted_msg_end)
                );
            }
        }
        assert_eq!(wire_end, Some(persisted_msg_end));
        engine.shutdown().await;

        // Part B: join_model_children 等待期间收到 steer 时，subagentWait 必须结算为 cancelled 而非悬空变 unknown。
        struct SteerWaitModel {
            parent_release: Arc<Notify>,
            child_entered: Arc<Notify>,
            child_release: Arc<Notify>,
        }
        #[async_trait::async_trait]
        impl Model for SteerWaitModel {
            fn name(&self) -> &str {
                "steer-subagent-wait-model"
            }
            async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
                let is_child = messages.iter().any(|m| {
                    m.content
                        .iter()
                        .any(|p| matches!(p, crate::model::ContentPart::Text(t) if t.contains("slow-child-task")))
                });
                if is_child {
                    self.child_entered.notify_one();
                    self.child_release.notified().await;
                    Ok(Box::pin(stream::iter(vec![Ok(ModelEvent::text(
                        "child done",
                    ))])))
                } else {
                    let steered = messages.iter().any(|m| {
                        m.content
                            .iter()
                            .any(|p| matches!(p, crate::model::ContentPart::Text(t) if t.contains("steer-while-waiting")))
                    });
                    if !steered {
                        self.parent_release.notified().await;
                    }
                    Ok(Box::pin(stream::iter(vec![Ok(ModelEvent::text(
                        if steered {
                            "steered reply"
                        } else {
                            "first draft"
                        },
                    ))])))
                }
            }
        }

        let dir2 = tempfile::tempdir().unwrap();
        let sw_model = Arc::new(SteerWaitModel {
            parent_release: Arc::new(Notify::new()),
            child_entered: Arc::new(Notify::new()),
            child_release: Arc::new(Notify::new()),
        });
        let engine2 = Engine::open(dir2.path(), sw_model.clone(), Limits::default()).unwrap();
        let parent = engine2.create("/fixture".into()).await.unwrap();
        let p_turn = engine2
            .start(&parent.id, vec![Input::text("parent start")])
            .await
            .unwrap();
        let (child, _) = engine2
            .spawn_child(&parent.id, vec![Input::text("slow-child-task")])
            .await
            .unwrap();
        engine2
            .cell(&parent.id)
            .await
            .unwrap()
            .state
            .lock()
            .await
            .active
            .as_mut()
            .unwrap()
            .model_children
            .push(child.id.clone());
        sw_model.child_entered.notified().await;
        sw_model.parent_release.notify_one();

        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let page = engine2
                    .execution_trace(&parent.id, None, None, None)
                    .await
                    .unwrap();
                if page["activeTurn"]["trace"]["activities"]
                    .as_array()
                    .is_some_and(|acts| {
                        acts.iter()
                            .any(|a| a["kind"] == "subagentWait" && a["status"] == "running")
                    })
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        engine2
            .steer(
                &parent.id,
                &p_turn.id,
                vec![Input::text("steer-while-waiting")],
            )
            .await
            .unwrap();
        sw_model.child_release.notify_one();
        let settled_parent =
            tokio::time::timeout(Duration::from_secs(10), engine2.wait(&parent.id))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(settled_parent.turns[0].status, TurnStatus::Completed);
        let waits: Vec<_> = settled_parent.turns[0]
            .trace
            .activities
            .iter()
            .filter(|a| a.kind == "subagentWait")
            .collect();
        assert!(!waits.is_empty());
        assert!(
            waits
                .iter()
                .any(|w| w.status == "cancelled" && w.completed_at_ms.is_some()),
            "steered subagentWait must be settled as cancelled: {waits:?}"
        );
        assert!(
            waits.iter().all(|w| w.status != "unknown"),
            "completed turn must not have unknown subagentWait: {waits:?}"
        );
        engine2.shutdown().await;
    }
}
