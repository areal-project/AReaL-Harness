//! 项目单写者内的派发准入。先提交独立意图，随后复用原 Goal 与 Task 的执行和清退回执。
use super::*;
use areal_protocol::desktop::{EffectiveConfig, PermissionPreset};
use sha2::{Digest, Sha256};
use uuid::Uuid;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatchKey {
    pub owner: String,
    pub registration: String,
    pub run_id: String,
    pub digest: String,
}

impl DispatchKey {
    // 用独立的 UUIDv8 命名空间关联 Goal 与原始 Run，普通 UUIDv4 Goal 无需读派发目录。
    fn goal_id(&self) -> String {
        let hash = Sha256::digest(self.run_id.as_bytes());
        uuid::Builder::from_bytes(hash[..16].try_into().unwrap())
            .with_version(uuid::Version::Custom)
            .with_variant(uuid::Variant::RFC4122)
            .into_uuid()
            .to_string()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchState {
    NotFound,
    Accepted,
    Running,
    Completed,
    Failed,
    Cancelled,
    ThreadBusy,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Policy {
    ReadOnly,
    WorkspaceWrite,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Frozen {
    owner: String,
    registration: String,
    objective: String,
    thread: Option<String>,
    model: Option<GoalModel>,
    policy: Policy,
    max_turns: u64,
    max_active_seconds: u64,
    token_budget: u64,
}

#[derive(Serialize, Deserialize)]
struct DispatchRecord {
    key: DispatchKey,
    state: DispatchState,
    policy: Policy,
    cancel: Option<String>,
    busy_attempts: Vec<String>,
}

fn storage(e: impl ToString) -> Error {
    Error::Storage(e.to_string())
}

pub(crate) fn is_dispatch_goal(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|id| id.get_version() == Some(uuid::Version::Custom))
}

impl Engine {
    fn dispatch_record(&self, goal: &str) -> Result<Option<DispatchRecord>> {
        let path = self
            .store
            .root()
            .join("desktop")
            .join(format!("dispatch-{goal}.json"));
        let bytes = match std::fs::read(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            other => other.map_err(storage)?,
        };
        let record: DispatchRecord = serde_json::from_slice(&bytes).map_err(storage)?;
        if record.key.goal_id() != goal {
            return Err(storage("dispatch identity mismatch"));
        }
        Ok(Some(record))
    }

    fn checked_dispatch(&self, key: &DispatchKey) -> Result<Option<DispatchRecord>> {
        let record = self.dispatch_record(&key.goal_id())?;
        if record.as_ref().is_some_and(|r| r.key != *key) {
            return Err(Error::Conflict);
        }
        Ok(record)
    }

    fn save_dispatch(&self, r: &DispatchRecord) -> Result<()> {
        self.store
            .save_metadata_sync(&format!("dispatch-{}", r.key.goal_id()), r)
            .map_err(storage)
    }

    pub(crate) fn apply_dispatch_policy(
        &self,
        goal: &Goal,
        config: &mut EffectiveConfig,
    ) -> Result<()> {
        if is_dispatch_goal(&goal.id) {
            let record = self
                .dispatch_record(&goal.id)?
                .ok_or_else(|| storage("missing dispatch policy"))?;
            if record.cancel.is_some() || goal.interaction_mode != InteractionMode::Headless {
                return Err(Error::Conflict);
            }
            config.read_only |= record.policy == Policy::ReadOnly;
            config.options.read_only |= config.read_only;
            config.options.permission_preset = Some(PermissionPreset::Ask);
            self.project_permissions(config);
        }
        Ok(())
    }

    async fn dispatch_status(&self, r: &DispatchRecord) -> Result<DispatchState> {
        use DispatchState::*;
        if !matches!(r.state, Accepted | Running) {
            return Ok(r.state);
        }
        let task = match self.task_read(&r.key.goal_id()).await {
            Ok(t) => t,
            Err(Error::NotFound) if r.state == Accepted => return Ok(Accepted),
            Err(e) => return Err(e),
        };
        let run = task.runs.last().ok_or(Error::Conflict)?;
        if task.owner != r.key.owner || run.goal_id.as_deref() != Some(&task.id) {
            return Err(Error::Conflict);
        }
        if run.workers.iter().any(|w| !w.settled) {
            return Ok(Running);
        }
        Ok(match run.status {
            RunStatus::Completed => Completed,
            RunStatus::Failed => Failed,
            RunStatus::Blocked if run.reason.as_deref() != Some("goalMissingOrReplaced") => Failed,
            RunStatus::Cancelled => Cancelled,
            _ => Running,
        })
    }

    pub async fn dispatch_receipt(&self, key: &DispatchKey) -> Result<DispatchState> {
        let _gate = self.task_modes.dispatch_gate.lock().await;
        match self.checked_dispatch(key)? {
            Some(r) => self.dispatch_status(&r).await,
            None => Ok(DispatchState::NotFound),
        }
    }

    /// 工作目录由已验证的项目服务提供，不能从冻结参数覆盖。
    pub async fn dispatch_schedule(
        self: &Arc<Self>,
        key: DispatchKey,
        attempt: String,
        frozen: String,
        workspace: String,
    ) -> Result<DispatchState> {
        self.mutate(move |engine| async move {
            let _gate = engine.task_modes.dispatch_gate.lock().await;
            if format!("{:x}", Sha256::digest(frozen.as_bytes())) != key.digest {
                return Err(Error::Conflict);
            }
            let input: Frozen = serde_json::from_str(&frozen).map_err(invalid)?;
            if input.owner != key.owner
                || input.registration != key.registration
                || key.run_id.is_empty()
                || attempt.is_empty()
            {
                return Err(Error::Conflict);
            }
            let mut record = if let Some(r) = engine.checked_dispatch(&key)? {
                if r.state != DispatchState::ThreadBusy
                    || r.busy_attempts.contains(&attempt)
                    || r.cancel.is_some()
                {
                    return engine.dispatch_status(&r).await;
                }
                r
            } else {
                DispatchRecord {
                    key: key.clone(),
                    state: DispatchState::Accepted,
                    policy: input.policy,
                    cancel: None,
                    busy_attempts: vec![],
                }
            };
            if input.max_turns == 0
                || input.max_active_seconds == 0
                || input.token_budget == 0
                || input.objective.trim().is_empty()
            {
                return Err(invalid(
                    "unattended execution requires objective and positive limits",
                ));
            }
            if input.policy == Policy::WorkspaceWrite && !engine.permission_presets_available() {
                return Err(invalid("runtime cannot enforce workspace policy"));
            }
            record.state = DispatchState::Accepted;
            engine.save_dispatch(&record)?;
            let bound = input.thread.is_some();
            let started = async {
                let thread = match input.thread {
                    Some(id) => engine.read(&id, false).await?,
                    None => engine.create(workspace.clone()).await?,
                };
                if thread.cwd != workspace {
                    return Err(invalid("dispatch workspace mismatch"));
                }
                engine
                    .create_goal_inner(
                        key.owner.clone(),
                        GoalCreate {
                            request_id: format!("dispatch-{}", key.goal_id()),
                            thread_id: thread.id,
                            expected_revision: thread.goals.revision,
                            objective: input.objective,
                            model_override: input.model,
                            interaction_mode: Some(InteractionMode::Headless),
                            infer_limits: false,
                            max_turns: Some(input.max_turns),
                            max_active_seconds: Some(input.max_active_seconds),
                            token_budget: Some(input.token_budget),
                        },
                        Some(key.goal_id()),
                    )
                    .await
            }
            .await;
            record.state = match started {
                Ok(result) if bound && result["threadBusy"] == true => {
                    record.busy_attempts.push(attempt);
                    DispatchState::ThreadBusy
                }
                Ok(_) => {
                    engine.start_task_scheduler();
                    DispatchState::Running
                }
                Err(
                    Error::Invalid(_) | Error::Conflict | Error::NotFound | Error::Exhausted(_),
                ) => DispatchState::Failed,
                Err(e) => return Err(e),
            };
            engine.save_dispatch(&record)?;
            Ok(record.state)
        })
        .await
    }

    /// 取消未见 Run 时直接提交墓碑。已受理的 Run 只在原 Task 已清退后报告终态。
    pub async fn cancel_dispatch(
        self: &Arc<Self>,
        key: DispatchKey,
        request: String,
    ) -> Result<DispatchState> {
        self.mutate(move |engine| async move {
            let _gate = engine.task_modes.dispatch_gate.lock().await;
            let mut r = engine
                .checked_dispatch(&key)?
                .unwrap_or_else(|| DispatchRecord {
                    key: key.clone(),
                    state: DispatchState::Cancelled,
                    policy: Policy::ReadOnly,
                    cancel: None,
                    busy_attempts: vec![],
                });
            if r.state == DispatchState::ThreadBusy {
                r.state = DispatchState::Cancelled
            }
            // 持有同一准入门且尚无 Goal 绑定时，首次执行已不可能发生。
            if r.state == DispatchState::Accepted
                && matches!(engine.task_read(&key.goal_id()).await, Err(Error::NotFound))
            {
                r.state = DispatchState::Cancelled;
            }
            r.cancel.get_or_insert(request);
            engine.save_dispatch(&r)?;
            if engine.dispatch_status(&r).await? == DispatchState::Running {
                // 计量和首轮推进可在读回执后改变 revision。按已验权的固定 Goal 在同一把
                // Task 锁内读取并提交取消，避免对旧版本 CAS 失败后留下无人清退的墓碑。
                let goal = key.goal_id();
                engine
                    .edit_task(&goal, |task| {
                        if task.owner == key.owner
                            && task.runs.last().is_some_and(|run| {
                                run.goal_id.as_deref() == Some(&goal) && !run.status.terminal()
                            })
                        {
                            task.cancelled = true;
                        }
                    })
                    .await?;
                engine.start_task_scheduler();
                engine.wake_tasks();
            }
            engine.dispatch_status(&r).await
        })
        .await
    }
}
