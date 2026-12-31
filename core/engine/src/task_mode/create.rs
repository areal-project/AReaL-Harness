//! Task 创建以原请求为单位串行；跨 Host 的准备不占全局准入门。
use super::*;
use std::collections::BTreeSet;

type Requests = BTreeMap<(String, String), std::sync::Weak<Mutex<()>>>;
#[derive(Default)]
pub(super) struct TaskCreation {
    requests: std::sync::Mutex<Requests>,
    preparing: watch::Sender<BTreeSet<String>>,
}
impl TaskCreation {
    async fn for_request(&self, owner: &str, request: &str) -> tokio::sync::OwnedMutexGuard<()> {
        let key = (owner.to_owned(), request.to_owned());
        let gate = {
            let mut entries = self.requests.lock().unwrap();
            entries.retain(|_, gate| gate.strong_count() != 0);
            entries
                .get(&key)
                .and_then(std::sync::Weak::upgrade)
                .unwrap_or_else(|| {
                    let gate = Arc::new(Mutex::new(()));
                    entries.insert(key, Arc::downgrade(&gate));
                    gate
                })
        };
        gate.lock_owned().await
    }
}
struct Preparation<'a> {
    preparing: &'a watch::Sender<BTreeSet<String>>,
    id: String,
}
impl<'a> Preparation<'a> {
    fn new(preparing: &'a watch::Sender<BTreeSet<String>>) -> Self {
        let id = id();
        preparing.send_modify(|pending| {
            pending.insert(id.clone());
        });
        Self { preparing, id }
    }
}
impl Drop for Preparation<'_> {
    fn drop(&mut self) {
        self.preparing.send_modify(|pending| {
            pending.remove(&self.id);
        });
    }
}

pub(crate) struct PreparationSample {
    pending: watch::Receiver<BTreeSet<String>>,
    initial: usize,
}
impl PreparationSample {
    fn new(preparing: &watch::Sender<BTreeSet<String>>) -> Self {
        let mut pending = preparing.subscribe();
        let initial = pending.borrow_and_update().len();
        Self { pending, initial }
    }
    pub(crate) fn finish(self) -> (usize, Option<String>) {
        let pending = self.pending.borrow();
        // 另一准备可能在扫描中加入又退出，即使两端是同一条也不能声明独占。
        let sole = pending
            .first()
            .filter(|_| pending.len() == 1 && !pending.has_changed())
            .cloned();
        (self.initial.max(pending.len()), sole)
    }
}

impl Engine {
    pub(super) fn check_task_capacity(
        &self,
        state: &Snapshot,
        has_reservation: bool,
    ) -> Result<()> {
        let others = self.pending_task_creations() - usize::from(has_reservation);
        if state.total_task_count().saturating_add(others) >= MAX_TASKS {
            return Err(Error::Exhausted("task capacity reached".into()));
        }
        Ok(())
    }
    pub(crate) fn pending_task_creations(&self) -> usize {
        self.task_modes.creation.preparing.borrow().len()
    }
    pub(crate) fn sample_task_preparations(&self) -> PreparationSample {
        PreparationSample::new(&self.task_modes.creation.preparing)
    }
    pub(crate) async fn wait_task_creations(&self) {
        let _ = self
            .task_modes
            .creation
            .preparing
            .subscribe()
            .wait_for(BTreeSet::is_empty)
            .await;
    }
    pub async fn task_create(
        self: &Arc<Self>,
        owner: String,
        request: TaskCreate,
    ) -> Result<Value> {
        self.mutate(move |engine| async move { engine.create_task_inner(owner, request).await })
            .await
    }

    async fn create_task_inner(
        self: &Arc<Self>,
        owner: String,
        request: TaskCreate,
    ) -> Result<Value> {
        let hash = desktop::digest(&request)?;
        let _request = self
            .task_modes
            .creation
            .for_request(&owner, &request.request_id)
            .await;
        {
            let state = self.task_modes.state.lock().await;
            if let Some(result) = receipt(&state, &owner, "create", &request.request_id, &hash)? {
                return Ok(result);
            }
        }
        if !self.accepting_work() {
            return Err(Error::Closed);
        }
        if request.objective.trim().is_empty() || request.objective.chars().count() > 4000 {
            return Err(invalid("objective must contain 1..4000 characters"));
        }
        if request.token_budget == Some(0)
            || request.max_turns.is_some_and(|n| {
                n == 0 || (self.limits.goals.max_turns > 0 && n > self.limits.goals.max_turns)
            })
            || request.max_active_seconds.is_some_and(|n| {
                n == 0
                    || tokio::time::Instant::now()
                        .checked_add(Duration::from_secs(n))
                        .is_none()
                    || (self.limits.goals.max_active_seconds > 0
                        && n > self.limits.goals.max_active_seconds)
            })
        {
            return Err(invalid("task budgets exceed deployment limits"));
        }
        if request.mode != TaskMode::Background && request.thread_id.is_none() {
            return Err(invalid("foreground and scheduled tasks require threadId"));
        }
        if (request.mode == TaskMode::Scheduled)
            != (request.schedule.is_some() || request.schedule_v2.is_some())
            || (request.schedule.is_some() && request.schedule_v2.is_some())
            || request.schedule.as_ref().is_some_and(|s| {
                s.at < 0
                    || s.interval_seconds
                        .is_some_and(|n| !(1..=31_536_000).contains(&n))
            })
        {
            return Err(invalid(
                "scheduled tasks require a UTC timestamp and optional intervalSeconds in 1..31536000",
            ));
        }
        if request.mode == TaskMode::Background
            && request.interaction_mode == Some(InteractionMode::Interactive)
        {
            return Err(invalid(
                "detached tasks require asynchronous or headless interactions",
            ));
        }
        if request.mode != TaskMode::Scheduled
            && (request.delivery.is_some()
                || request.model.is_some()
                || request.parameters.is_some())
        {
            return Err(invalid("delivery and model apply only to scheduled tasks"));
        }
        if request.parameters.is_some() && request.model.is_none() {
            return Err(invalid("parameters require a model"));
        }
        let anchor = match &request.thread_id {
            Some(id) => Some(self.raw_cell(id).await?),
            None => {
                self.wait_for_deployment_mcp().await?;
                None
            }
        };
        let source = match &request.source_thread_id {
            Some(id)
                if request.mode == TaskMode::Scheduled
                    && Some(id) != request.thread_id.as_ref() =>
            {
                Some(self.raw_cell(id).await?)
            }
            Some(_) => {
                return Err(invalid(
                    "scheduled sources require a separate execution anchor",
                ));
            }
            None => None,
        };
        let captured_now = self.schedule_now();
        let schedule_v2 = request
            .schedule_v2
            .clone()
            .map(|input| schedule::resolve_legacy(input, captured_now))
            .transpose()?;
        let next_run_at = if let Some(value) = &schedule_v2 {
            Some(schedule::Plan::legacy(value)?.first(captured_now, false)?)
        } else {
            request.schedule.as_ref().map(|s| s.at)
        };
        let mut prepared = None;
        let mut reservation = None;
        let (_gate, _anchor, _source, mut state) = loop {
            let (gate, anchor_state) = if let Some(cell) = &anchor {
                let (gate, state) = self.turn_admission(cell).await;
                cell.ensure_unarchived(&state)?;
                if state.thread.parent_thread_id.is_some() || state.thread.goal_owner.is_some() {
                    return Err(invalid("task binding requires a root Thread"));
                }
                if request.mode == TaskMode::Background {
                    require_server_owned_tools(&state.thread)?;
                }
                (gate, Some(state))
            } else {
                (self.desktop.lifecycle.gate.lock().await, None)
            };
            if !self.accepting_work() {
                return Err(Error::Closed);
            }
            let source_state = if let Some(cell) = &source {
                let Ok(state) = cell.state.try_lock() else {
                    drop(anchor_state);
                    drop(gate);
                    drop(cell.state.lock().await);
                    continue;
                };
                cell.ensure_unarchived(&state)?;
                let (anchor, anchor_state) = anchor
                    .as_deref()
                    .zip(anchor_state.as_deref())
                    .ok_or_else(|| invalid("threadId required"))?;
                self.validate_locked_schedule_source(
                    &owner,
                    cell,
                    &state.thread,
                    anchor,
                    &anchor_state.thread,
                )
                .await?;
                Some(state)
            } else {
                None
            };
            if let Some(model) = &request.model {
                self.resolve_config(
                    None,
                    Some(model.clone()),
                    request.parameters.clone().unwrap_or_default(),
                    1,
                )?;
            }
            let state = self.task_modes.state.lock().await;
            self.check_task_capacity(&state, reservation.is_some())?;
            let host = if request.mode == TaskMode::Scheduled {
                self.schedule_create_host(&owner).await
            } else {
                None
            };
            if let Some(previous) = &prepared {
                if host
                    .as_ref()
                    .is_none_or(|current| !Arc::ptr_eq(current, previous) || current.is_closed())
                {
                    return Err(Error::Closed);
                }
                break (gate, anchor_state, source_state, state);
            }
            let Some(host) = host else {
                break (gate, anchor_state, source_state, state);
            };
            // Host 可能向本 Core 回读，甚至持久预约目录。仅保留原请求与容量名额，
            // 让排空看到准备中的资源；回调后重新检查权属、配置、连接与准入。
            let preparation = Preparation::new(&self.task_modes.creation.preparing);
            let mut params = json!({"intent":"create", "requestId":request.request_id, "requestDigest":hash, "threadId":request.thread_id, "preparationId":preparation.id});
            reservation = Some(preparation);
            drop(state);
            drop(source_state);
            drop(anchor_state);
            drop(gate);
            if let Some(source) = &request.source_thread_id {
                params["sourceThreadId"] = json!(source);
            }
            host.prepare_schedule(params, self.shutdown.child_token())
                .await
                .map_err(invalid)?;
            prepared = Some(host);
        };
        let mut candidate = state.clone();
        let task = Task {
            source_thread_id: request.source_thread_id,
            deleted_at: None,
            delivery: request.delivery.unwrap_or_default(),
            model: request.model,
            parameters: request.parameters,
            run_count: 0,
            archived_run_count: 0,
            runs_complete: true,
            skipped_runs: 0,
            last_skipped_at: None,
            id: id(),
            revision: 1,
            channel_sequence: 0,
            owner: owner.clone(),
            mode: request.mode,
            interaction_mode: if request.mode == TaskMode::Scheduled {
                InteractionMode::Interactive
            } else {
                request.interaction_mode.unwrap_or(match request.mode {
                    TaskMode::Foreground => InteractionMode::Interactive,
                    TaskMode::Background => InteractionMode::Asynchronous,
                    TaskMode::Scheduled => InteractionMode::Interactive,
                })
            },
            objective: request.objective,
            thread_id: request.thread_id.clone(),
            next_run_at,
            schedule: request.schedule,
            schedule_v2,
            last_trigger_decision: None,
            paused: false,
            cancelled: false,
            token_budget: request.token_budget,
            max_turns: request.max_turns,
            max_active_seconds: request.max_active_seconds,
            runs: if request.mode == TaskMode::Scheduled {
                vec![]
            } else {
                vec![new_run(request.thread_id, now())]
            },
            messages: vec![],
        };
        let result = summary(&task);
        let task_id = task.id.clone();
        candidate.tasks.insert(task_id.clone(), task);
        remember(
            &mut candidate,
            owner,
            "create",
            request.request_id,
            hash,
            result.clone(),
        );
        self.save_tasks(&mut state, candidate, &task_id, true)
            .await?;
        drop(state);
        self.start_task_scheduler();
        self.wake_tasks();
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transient_overlap_prevents_claiming_an_unchanged_single_preparation() {
        let pending = watch::Sender::default();
        let own = Preparation::new(&pending);
        let sample = PreparationSample::new(&pending);
        drop(Preparation::new(&pending));
        assert_eq!(sample.finish(), (1, None));
        assert_eq!(
            PreparationSample::new(&pending).finish(),
            (1, Some(own.id.clone()))
        );
    }
}
