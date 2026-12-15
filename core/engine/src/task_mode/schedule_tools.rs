use super::*;
use areal_protocol::{
    ToolDefinition,
    desktop::{EffectiveConfig, ThreadStart, ThreadStartAdmissionGuard},
};

#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    objective: String,
    schedule_v2: ScheduleIntent,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Update {
    task_id: String,
    expected_revision: u64,
    objective: Option<String>,
    schedule_v2: Option<ScheduleIntent>,
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase")]
enum Action {
    Pause,
    Resume,
    RunNow,
    Delete,
    StopRun,
}
impl Action {
    fn method(&self) -> &'static str {
        match self {
            Self::Pause => "pause",
            Self::Resume => "resume",
            Self::RunNow => "runNow",
            Self::Delete => "delete",
            Self::StopRun => "stopRun",
        }
    }
}
#[derive(Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Control {
    task_id: String,
    expected_revision: u64,
    action: Action,
    expected_run_id: Option<String>,
}

fn compact_schemars(mut value: Value) -> Value {
    fn clean(node: &mut Value) {
        match node {
            Value::Object(map) => {
                map.remove("$schema");
                map.remove("title");
                if map
                    .get("format")
                    .and_then(Value::as_str)
                    .is_some_and(|fmt| fmt.starts_with("uint") || fmt.starts_with("int"))
                {
                    map.remove("format");
                }
                for child in map.values_mut() {
                    clean(child);
                }
            }
            Value::Array(items) => {
                for item in items {
                    clean(item);
                }
            }
            _ => {}
        }
    }
    clean(&mut value);
    value
}

pub(crate) fn definitions() -> Vec<ToolDefinition> {
    let definition = |name: &str, description: &str, input_schema: Value| ToolDefinition {
        name: name.into(),
        description: description.into(),
        input_schema,
        output_schema: None,
    };
    vec![
        definition(
            "scheduled_task_list",
            "List schedules created in this conversation (including deleted history), or pass taskId to refresh one task and its current revision before updating/controlling it. Execution requires Core and the schedule Host online.",
            json!({"type":"object","properties":{"taskId":{"type":"string"}},"additionalProperties":false}),
        ),
        definition(
            "scheduled_task_create",
            "Create a scheduled task in this workspace using the current default model (each Run gets an independent conversation and does not reread this chat, so write a self-contained objective; confirm ambiguity first). Pass scheduleV2 (ScheduleIntent v1 with explicit IANA timeZone, misfire and overlap). Does not run immediately; on unknown outcome inspect requestId via scheduled_task_receipt instead of retrying.",
            compact_schemars(json!(schemars::schema_for!(Create))),
        ),
        definition(
            "scheduled_task_update",
            "Update objective and/or scheduleV2 of a task created in this conversation at expectedRevision (refresh first; omitted fields stay unchanged; reconcile conflicts). On unknown outcome inspect requestId via scheduled_task_receipt before retrying.",
            compact_schemars(json!(schemars::schema_for!(Update))),
        ),
        definition(
            "scheduled_task_control",
            "Control a task created in this conversation at expectedRevision: pause, resume, runNow (one Run without enabling a paused schedule), stopRun (requires expectedRunId), or delete (permanent, stops unsettled Runs). On unknown outcome inspect requestId via scheduled_task_receipt instead of repeating.",
            json!({"type":"object","properties":{"taskId":{"type":"string"},"expectedRevision":{"type":"integer","minimum":0},"action":{"type":"string","enum":["pause","resume","runNow","delete","stopRun"]},"expectedRunId":{"type":["string","null"]}},"required":["taskId","expectedRevision","action"],"additionalProperties":false}),
        ),
        definition(
            "scheduled_task_receipt",
            "Read a prior schedule write receipt by requestId under this identity and conversation. Empty does not prove rejection or authorize a blind retry; refresh the task for current state.",
            json!({"type":"object","properties":{"requestId":{"type":"string","minLength":1,"maxLength":128}},"required":["requestId"],"additionalProperties":false}),
        ),
    ]
}

impl Engine {
    pub(crate) async fn schedule_tools_available(
        &self,
        cell: &Cell,
        config: &EffectiveConfig,
        source: &Thread,
    ) -> bool {
        !config.read_only && self.schedule_source_host(cell, source).await.is_ok()
    }

    async fn schedule_source_host(
        &self,
        cell: &Cell,
        source: &Thread,
    ) -> Result<Arc<dyn tools::DynamicToolHost>> {
        if source.parent_thread_id.is_some()
            || source.goal_owner.is_some()
            || source.is_side()
            || cell.handoff_worker.load(Ordering::Acquire)
            || cell.research
            || source.source == "nativeTaskAgent"
            || source.goals.goal.as_ref().is_some_and(|goal| {
                goal.status == GoalStatus::Active || goal.settling || goal.active_turn_id.is_some()
            })
            || source
                .desktop
                .as_ref()
                .is_none_or(|d| d.archived || d.workflow_run.is_some() || d.configuration.read_only)
        {
            return Err(invalid("TASK_PERMISSION_DENIED"));
        }
        if let Some(goal) = &source.goals.goal
            && self.is_desktop_schedule_goal(&goal.id).await?
        {
            return Err(invalid("TASK_PERMISSION_DENIED"));
        }
        let tasks = self.task_modes.state.lock().await;
        if !matches!(
            thread_ownership(source, &tasks, None),
            areal_protocol::desktop::ThreadOwnership::Ordinary
        ) || tasks.tasks.values().any(|task| {
            task.mode != TaskMode::Foreground
                && (task.thread_id.as_deref() == Some(source.id.as_str())
                    || task
                        .runs
                        .iter()
                        .any(|run| run.thread_id.as_deref() == Some(source.id.as_str())))
        }) {
            return Err(invalid("TASK_PERMISSION_DENIED"));
        }
        drop(tasks);
        let host = cell
            .bindings
            .read()
            .await
            .host
            .clone()
            .ok_or_else(|| invalid("TASK_PERMISSION_DENIED"))?;
        if host.is_closed() {
            return Err(invalid("TASK_PERMISSION_DENIED"));
        }
        self.schedule_host(host.identity())
            .await
            .ok_or_else(|| invalid("TASK_PERMISSION_DENIED"))
    }

    #[cfg(test)]
    pub(super) async fn validate_schedule_source(
        &self,
        owner: &str,
        request: &TaskCreate,
    ) -> Result<()> {
        let Some(source_id) = &request.source_thread_id else {
            return Ok(());
        };
        if request.mode != TaskMode::Scheduled || request.thread_id.as_ref() == Some(source_id) {
            return Err(invalid(
                "scheduled sources require a separate execution anchor",
            ));
        }
        let source = self.cell(source_id).await?;
        let source_thread = source.state.lock().await.thread.clone();
        let anchor = self
            .cell(
                request
                    .thread_id
                    .as_deref()
                    .ok_or_else(|| invalid("threadId required"))?,
            )
            .await?;
        let anchor_thread = anchor.state.lock().await.thread.clone();
        self.validate_locked_schedule_source(
            owner,
            &source,
            &source_thread,
            &anchor,
            &anchor_thread,
        )
        .await
    }

    pub(super) async fn validate_locked_schedule_source(
        &self,
        owner: &str,
        source: &Cell,
        source_thread: &Thread,
        anchor: &Cell,
        anchor_thread: &Thread,
    ) -> Result<()> {
        let host = self.schedule_source_host(source, source_thread).await?;
        if host.identity() != owner {
            return Err(invalid("TASK_PERMISSION_DENIED"));
        }
        if anchor_thread.cwd != source_thread.cwd {
            return Err(invalid(
                "source and execution anchor must share a workspace",
            ));
        }
        let anchor_host = anchor
            .bindings
            .read()
            .await
            .host
            .clone()
            .ok_or_else(|| invalid("TASK_PERMISSION_DENIED"))?;
        let source_host = source.bindings.read().await.host.clone();
        let same_source = source_host
            .as_ref()
            .is_some_and(|source| !source.is_closed() && source.id() == anchor_host.id());
        if anchor_host.is_closed()
            || anchor_host.identity() != owner
            || (!same_source && anchor_host.id() != host.id())
            || !self.host_current(&host).await
        {
            return Err(invalid("TASK_PERMISSION_DENIED"));
        }
        Ok(())
    }

    async fn schedule_source_task(&self, owner: &str, source: &str, task_id: &str) -> Result<Task> {
        let task = self.task_read(task_id).await?;
        if task.owner != owner || task.source_thread_id.as_deref() != Some(source) {
            return Err(invalid("TASK_PERMISSION_DENIED"));
        }
        Ok(task)
    }

    pub(crate) async fn scheduled_task_tool(
        self: &Arc<Self>,
        cell: &Cell,
        turn_id: &str,
        call_id: &str,
        tool: &str,
        args: &Value,
    ) -> Value {
        let source = cell.id.clone();
        let request_id = format!(
            "schedule:{}",
            desktop::digest(&(&source, turn_id, call_id)).unwrap()
        );
        let method = match tool {
            "scheduled_task_create" => "create",
            "scheduled_task_update" => "update",
            "scheduled_task_control" => args["action"].as_str().unwrap_or("control"),
            _ => "read",
        };
        let receipt = json!({"requestId":request_id,"method":format!("areal/task/{method}")});
        let result = async {
            {
                let state = cell.state.lock().await;
                let config = state
                    .thread
                    .turns
                    .iter()
                    .find(|t| t.id == turn_id)
                    .and_then(|t| t.configuration.as_ref())
                    .ok_or(Error::Conflict)?;
                if config.read_only
                    || config
                        .tool_allowlist
                        .as_ref()
                        .is_some_and(|list| !list.iter().any(|name| name == tool))
                {
                    return Err(invalid("TASK_PERMISSION_DENIED"));
                }
            }
            let source_thread = cell.state.lock().await.thread.clone();
            let host = self.schedule_source_host(cell, &source_thread).await?;
            let owner = host.identity().to_owned();
            if tool == "scheduled_task_list" {
                let tasks = if let Some(task_id) = args["taskId"].as_str() {
                    vec![self.schedule_source_task(&owner, &source, task_id).await?]
                } else {
                    self.task_list_for_threads(None)
                        .await?
                        .into_iter()
                        .filter(|task| {
                            task.owner == owner && task.source_thread_id.as_deref() == Some(&source)
                        })
                        .collect()
                };
                return Ok(json!({"tasks":tasks.iter().map(summary).collect::<Vec<_>>()}));
            }
            if tool == "scheduled_task_receipt" {
                let id = args["requestId"]
                    .as_str()
                    .ok_or_else(|| invalid("requestId required"))?;
                let mut receipts = Vec::new();
                for record in self.task_receipts(&owner, id).await? {
                    if let Some(task_id) = record["taskId"].as_str()
                        && self
                            .schedule_source_task(&owner, &source, task_id)
                            .await
                            .is_ok()
                    {
                        receipts.push(record);
                    }
                }
                return Ok(json!({"receipts":receipts,"retention":"taskLifetime"}));
            }
            let task = match tool {
                "scheduled_task_create" => {
                    let input: Create = serde_json::from_value(args.clone()).map_err(invalid)?;
                    let previous = self
                        .task_receipts(&owner, &request_id)
                        .await?
                        .into_iter()
                        .find(|record| record["method"] == "areal/task/create");
                    // 和 Codex/T3 一致：对话里建的任务接在这段对话里，模型固定为当前所用。
                    let (model, parameters) = {
                        let state = cell.state.lock().await;
                        let configuration = state
                            .thread
                            .desktop
                            .as_ref()
                            .map(|d| d.configuration.clone())
                            .unwrap_or_default();
                        self.fixed_schedule_model(&configuration)
                    };
                    let anchor_id = if let Some(record) = previous {
                        record["result"]["threadId"]
                            .as_str()
                            .ok_or_else(|| {
                                Error::Storage("schedule receipt has no execution anchor".into())
                            })?
                            .to_owned()
                    } else {
                        if input.objective.trim().is_empty()
                            || input.objective.chars().count() > 4000
                        {
                            return Err(invalid("objective must contain 1..4000 characters"));
                        }
                        schedule::resolve(input.schedule_v2.clone(), self.schedule_now())?;
                        let cwd = cell.state.lock().await.thread.cwd.clone();
                        let anchor = self
                            .create_configured(
                                owner.clone(),
                                ThreadStart {
                                    first_input: None,
                                    prepare_task_directory: None,
                                    creation_admission: None,
                                    request_id: format!("anchor:{request_id}"),
                                    cwd: Some(cwd),
                                    agent_profile: None,
                                    model: None,
                                    parameters: Default::default(),
                                    dynamic_tools: vec![],
                                    options: None,
                                    admission_guard: Some(ThreadStartAdmissionGuard {
                                        ordinary_session: true,
                                    }),
                                },
                                host.clone(),
                            )
                            .await?;
                        anchor.id
                    };
                    self.task_create(
                        owner,
                        TaskCreate {
                            request_id: request_id.clone(),
                            mode: TaskMode::Scheduled,
                            objective: input.objective,
                            source_thread_id: Some(source),
                            delivery: Some(TaskDelivery::Thread),
                            model,
                            parameters,
                            thread_id: Some(anchor_id),
                            interaction_mode: Some(InteractionMode::Interactive),
                            schedule: None,
                            schedule_v2: Some(input.schedule_v2),
                            token_budget: None,
                            max_turns: None,
                            max_active_seconds: None,
                        },
                    )
                    .await?
                }
                "scheduled_task_update" => {
                    let input: Update = serde_json::from_value(args.clone()).map_err(invalid)?;
                    self.schedule_source_task(&owner, &source, &input.task_id)
                        .await?;
                    self.task_update(
                        owner,
                        TaskUpdate {
                            request_id: request_id.clone(),
                            task_id: input.task_id,
                            expected_revision: input.expected_revision,
                            objective: input.objective,
                            schedule: None,
                            schedule_v2: input.schedule_v2,
                            delivery: None,
                            model: None,
                            parameters: None,
                        },
                    )
                    .await?
                }
                "scheduled_task_control" => {
                    let input: Control = serde_json::from_value(args.clone()).map_err(invalid)?;
                    self.schedule_source_task(&owner, &source, &input.task_id)
                        .await?;
                    if matches!(input.action, Action::RunNow) {
                        match self
                            .task_run_now(
                                owner,
                                TaskRunNow {
                                    request_id: request_id.clone(),
                                    task_id: input.task_id.clone(),
                                    expected_revision: input.expected_revision,
                                },
                            )
                            .await?
                        {
                            TaskRunNowAdmission::Accepted(_) => {
                                self.task_summary_for_threads(&input.task_id, None).await?
                            }
                            TaskRunNowAdmission::ActiveRun { .. } => {
                                return Err(invalid("activeRun"));
                            }
                        }
                    } else {
                        self.task_control(
                            owner,
                            input.action.method().into(),
                            TaskControl {
                                request_id: request_id.clone(),
                                task_id: input.task_id,
                                expected_revision: input.expected_revision,
                                expected_run_id: input.expected_run_id,
                            },
                        )
                        .await?
                    }
                }
                _ => return Err(invalid("unknown schedule tool")),
            };
            Ok(json!({"task":task,"receipt":receipt}))
        }
        .await;
        match result {
            Ok(value) => value,
            Err(error) => {
                let unknown = matches!(error, Error::Storage(_) | Error::OperationOutcome(_));
                let reason = match &error {
                    Error::Conflict => "REVISION_CONFLICT",
                    Error::Invalid(message) if message == "TASK_PERMISSION_DENIED" => {
                        "PERMISSION_DENIED"
                    }
                    Error::NotFound => "NOT_FOUND",
                    _ if unknown => "UNKNOWN",
                    _ => "REJECTED",
                };
                json!({"error":{"reason":reason,"message":error.to_string(),
                    "outcome":{"kind":if unknown {"unknown"} else {"rejected"}},
                    "recovery":if unknown {json!({"kind":"readReceipt","tool":"scheduled_task_receipt","requestId":request_id,"instruction":"Do not repeat the write with another tool call, even if its receipt is not yet available."})} else {json!({"kind":"none"})}},"receipt":receipt})
            }
        }
    }
}
