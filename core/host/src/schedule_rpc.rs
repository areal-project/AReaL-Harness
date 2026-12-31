use super::*;
use crate::domains::schedules::{SchedulePort, topic};
use crate::domains::{DomainExecutionContext, DomainHandlerError};
use crate::schedule_store::domain::{self, ScheduleBackend};
use crate::schedule_store::{Caller, Change, Scope, is_v1_manageable};
use areal_protocol::host::*;
use rusqlite::Connection;
use sha2::{Digest, Sha256};

fn field<'a>(v: &'a Value, name: &str) -> Result<&'a str> {
    v[name]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 512)
        .context("INVALID_PARAMS")
}
fn validate(method: &str, p: &Value) -> Result<()> {
    macro_rules! check {
        ($t:ty) => {{
            serde_json::from_value::<$t>(p.clone()).context("INVALID_PARAMS")?;
        }};
    }
    match method {
        "list" | "subscribe" => ensure!(p == &json!({}), "INVALID_PARAMS"),
        "read" => check!(SchedulesReadParams),
        "runHistory" => check!(SchedulesRunHistoryParams),
        "create" => check!(SchedulesCreateParams),
        "edit" => check!(SchedulesEditParams),
        "runNow" => check!(SchedulesRunNowParams),
        "stop" => check!(SchedulesStopParams),
        "pause" => check!(SchedulesPauseParams),
        "resume" => check!(SchedulesResumeParams),
        "delete" => check!(SchedulesDeleteParams),
        "receipt" => check!(SchedulesReceiptParams),
        "unsubscribe" => check!(SchedulesUnsubscribeParams),
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
    Ok(())
}
fn receipt(db: &Connection, method: &str, request: &str) -> Result<Value> {
    let (id,status,result):(String,String,String)=db.query_row("SELECT task_id,status,result_json FROM schedule_write_receipts WHERE principal='desktop-owner' AND method=? AND request_id=?",params![method,request],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
    let mut v: Value = serde_json::from_str(&result)?;
    v["taskId"] = json!(id);
    v["status"] = json!(status);
    Ok(v)
}
impl Host {
    fn schedule_binding(
        &self,
        db: &Connection,
        project: &str,
        id: &str,
        thread: Option<&str>,
    ) -> Result<String> {
        if project.is_empty() {
            ensure!(thread.is_none() && Uuid::parse_str(id).is_ok(), "FORBIDDEN");
            return Ok(format!("internal-global:{id}"));
        }
        let slots = self.slots.borrow();
        let r = &slots.get(project).context("FORBIDDEN")?.registration;
        if let Some(thread) = thread {
            let t = areal_engine::PersistedConversation::read(&r.data_dir, &r.workspace, thread)
                .context("FORBIDDEN")?;
            ensure!(t.thread().cwd == r.workspace.to_string_lossy(), "FORBIDDEN");
        }
        cutover::execution(db, r)
    }
    fn schedule_rows(
        &self,
        db: &Connection,
        task: Option<&str>,
        caller: Caller,
    ) -> Result<Vec<Value>> {
        self.scoped_rows(db, task, Some(caller), None, None)
    }
    fn scoped_rows(
        &self,
        db: &Connection,
        task: Option<&str>,
        caller: Option<Caller<'_>>,
        project: Option<&str>,
        binding: Option<&str>,
    ) -> Result<Vec<Value>> {
        let mut stmt=db.prepare("SELECT t.task_id,json_object(
 'taskId',t.task_id,'projectId',logical_project_id,'scopeKind',scope_kind,'revision',revision,'title',title,'objective',objective,'schedule',json(schedule_json),'paused',json(iif(paused,'true','false')),'healthState',health_state,'healthReason',health_reason,'sourceThreadId',source_thread_id,'threadId',bound_thread_id,'nextRunAt',next_run_at_s,'importBlocked',json(iif(import_blocked,'true','false')),'tokenBudget',token_budget,'maxTurns',max_turns,'maxActiveSeconds',max_active_seconds,'remainingBudget',remaining_budget,'tokensUsed',tokens_used,'reservedTokens',reserved_tokens,'deleteRequested',json(iif(delete_requested_at_ms IS NULL,'false','true'))),execution_policy,workspace_preference,completion_state,progress_seq,
 read_progress_seq, completion_summary, last_progress_at_ms, t.updated_at_ms, workspace_base_ref,
 CASE WHEN ?4 THEN (SELECT count(*) FROM scheduled_task_runs r WHERE r.task_id=t.task_id) END,
 CASE WHEN ?4 AND progress_seq>0 THEN coalesce((SELECT summary_text FROM schedule_postbacks p
      WHERE p.registration_id=t.execution_registration_id AND p.target_thread_id=t.postback_thread_id
      AND p.task_id=t.task_id AND p.progress_seq=t.progress_seq ORDER BY p.created_at_ms DESC LIMIT 1),
      (SELECT r.candidate_summary FROM scheduled_task_runs r WHERE r.task_id=t.task_id
       AND r.settled_outcome_kind IN ('progress','completed')
       ORDER BY r.completed_at_ms DESC,r.rowid DESC LIMIT 1)) END
 FROM scheduled_tasks t JOIN task_usage_totals USING(task_id) JOIN task_budgets USING(task_id) LEFT JOIN project_schedule_controls c ON c.project_id=t.logical_project_id WHERE t.owner_principal='desktop-owner' AND t.source_id='local' AND t.deleted_at_ms IS NULL AND (?1 IS NULL OR t.task_id=?1)
 AND (?2 IS NULL OR t.logical_project_id IS nullif(?2,'')) AND (?3 IS NULL OR t.execution_registration_id=?3) ORDER BY t.updated_at_ms DESC,t.task_id")?;
        let mut runs=db.prepare("SELECT json_object('runId',run_id,'status',status,'scheduledAt',scheduled_for_s,'trigger',trigger_kind,'threadId',json_extract(session_ref_json,'$.threadId'),'completedAt',completed_at_ms/1000,'cancelRequested',json(iif(cancel_requested,'true','false'))) FROM scheduled_task_runs WHERE task_id=? ORDER BY created_at_ms DESC,rowid DESC LIMIT ?")?;
        let mut rows = stmt.query(params![task, project, binding, caller.is_none()])?;
        let mut out = vec![];
        while let Some(r) = rows.next()? {
            let id: String = r.get(0)?;
            let mut value: Value = serde_json::from_str(&r.get::<_, String>(1)?)?;
            if caller == Some(Caller::V1) {
                let policy = r.get::<_, String>(2)?;
                let workspace = r.get::<_, String>(3)?;
                match serde_json::from_value(value["schedule"].clone()) {
                    Ok(plan) if is_v1_manageable(&plan, &policy, &workspace) => {}
                    // A quarantined record remains diagnosable by ID without
                    // hiding healthy schedules or granting mutation rights.
                    Err(_)
                        if task.is_some()
                            && value["healthState"] == "unknown_quarantined"
                            && policy == "read_only"
                            && workspace == "local" => {}
                    _ => continue,
                }
            } else {
                value["completionState"] = json!(r.get::<_, String>(4)?);
                value["progressSeq"] = json!(r.get::<_, i64>(5)?);
            }
            if caller.is_none() {
                value["executionPolicy"] = json!(r.get::<_, String>(2)?);
                value["workspacePreference"] = json!(r.get::<_, String>(3)?);
                value["readProgressSeq"] = json!(r.get::<_, i64>(6)?);
                value["completionSummary"] = json!(r.get::<_, Option<String>>(7)?);
                value["lastProgressAtMs"] =
                    json!(r.get::<_, Option<i64>>(8)?.map(|n| n.to_string()));
                value["updatedAtMs"] = json!(r.get::<_, i64>(9)?.to_string());
                value["workspaceBaseRef"] = json!(r.get::<_, Option<String>>(10)?);
                value["claimedRunCount"] = json!(r.get::<_, i64>(11)?);
                value["createdRevision"] = json!(1);
                value["latestFinding"] = json!(r.get::<_, Option<String>>(12)?);
            }
            let records = runs
                .query_map(params![id, if task.is_some() { 200 } else { 1 }], |r| {
                    r.get::<_, String>(0)
                })?
                .map(|v| Ok(serde_json::from_str::<Value>(&v?)?))
                .collect::<Result<Vec<_>>>()?;
            value["runs"] = json!(records);
            out.push(value);
        }
        Ok(out)
    }
    pub(crate) fn schedule_rpc(&self, connection: &str, name: &str, p: &Value) -> Result<Value> {
        self.schedule_for(connection, name, p, None, None)
    }
    fn schedule_for(
        &self,
        connection: &str,
        name: &str,
        p: &Value,
        agent: Option<&str>,
        model: Option<&Value>,
    ) -> Result<Value> {
        self.admission()?;
        let m = name.strip_prefix("schedules.").context("INVALID_PARAMS")?;
        if agent.is_none() {
            validate(m, p)?;
        } else if matches!(m, "create" | "edit" | "reopen") {
            // Agent intents use Engine schedule types, not the frozen V1 wire enum.
            if m != "reopen" {
                field(p, "title")?;
                ensure!(
                    p["objective"]
                        .as_str()
                        .is_some_and(|s| s.chars().count() <= 4000),
                    "INVALID_PARAMS"
                );
            }
        } else {
            validate(m, p)?;
        }
        self.refresh_schedule_registrations()?;
        if matches!(m, "list" | "subscribe" | "read") {
            self.schedules.audit.notify_one();
        }
        let mut store = self.schedules.store()?.borrow_mut();
        match m {
            "list" | "subscribe" => {
                let tasks = self.schedule_rows(&store.db, None, Caller::V1)?;
                let id = if m == "subscribe" {
                    let id = Uuid::new_v4().to_string();
                    let mut streams = self.schedules.streams.borrow_mut();
                    let list = streams.entry(connection.into()).or_default();
                    ensure!(list.len() < 32, "CAPACITY_EXCEEDED");
                    list.push(Stream {
                        id: id.clone(),
                        seq: 0,
                        revision: store.demand()?.0,
                    });
                    id
                } else {
                    String::new()
                };
                let mut warnings = vec![];
                for r in self.registrations() {
                    if self.schedules.import_blocked(&r.project_id) {
                        let reason = self
                            .schedules
                            .state
                            .borrow()
                            .projects
                            .get(&r.project_id)
                            .and_then(|p| p.cutover_reason.clone())
                            .unwrap_or_else(|| "importBlocked".into());
                        warnings.push(json!({"projectId":r.project_id,"reason":reason}));
                    }
                }
                let mut stmt=store.db.prepare("SELECT registration_id,quarantined_tasks FROM migration_sources WHERE quarantined_tasks>0")?;
                for row in stmt.query_map([], |r| r.get::<_, String>(0))? {
                    let binding = row?;
                    for r in self.registrations() {
                        if cutover::binding(&r)? == binding {
                            warnings.push(json!({"projectId":r.project_id,"reason":"quarantined"}));
                        }
                    }
                }
                let mut result = json!({"tasks":tasks,"streamSeq":0,"viewEpoch":self.identity.generation,"subscriptionId":id,"warnings":warnings});
                if let Some(metadata) = store
                    .db
                    .query_row(
                        "SELECT value FROM meta WHERE key='schedulesRecovery'",
                        [],
                        |r| r.get::<_, String>(0),
                    )
                    .optional()?
                {
                    result["schedulesRecovery"] = serde_json::from_str(&metadata)?;
                }
                return Ok(result);
            }
            "unsubscribe" => {
                let id = field(p, "subscriptionId")?;
                let mut streams = self.schedules.streams.borrow_mut();
                let list = streams.get_mut(connection).context("FORBIDDEN")?;
                let n = list.len();
                list.retain(|s| s.id != id);
                return Ok(json!({"closed":list.len()!=n}));
            }
            "runHistory" => {
                let id = field(p, "taskId")?;
                let run = field(p, "runId")?;
                let (project, _, registration) = self.checked_task(&store.db, id)?;
                ensure!(
                    self.schedule_binding(&store.db, &project, id, None)? == registration,
                    "FORBIDDEN"
                );
                let (thread,goal):(String,String)=store.db.query_row("SELECT json_extract(session_ref_json,'$.threadId'), json_extract(session_ref_json,'$.goalId') FROM scheduled_task_runs JOIN scheduled_tasks USING(task_id) WHERE task_id=? AND run_id=? AND deleted_at_ms IS NULL",params![id,run],|row|Ok((row.get(0)?,row.get(1)?))).context("FORBIDDEN")?;
                drop(store);
                let (data, work) = if project.is_empty() {
                    let root = self.sandbox(id)?;
                    (root.join("data"), root.join("work"))
                } else {
                    let slots = self.slots.borrow();
                    let r = &slots.get(&project).context("FORBIDDEN")?.registration;
                    (r.data_dir.clone(), r.workspace.clone())
                };
                let history =
                    areal_engine::PersistedConversation::read_live(&data, &work, &thread)?;
                // 只投影本次 Goal 的公开回答，不能泄漏同线程其他运行、推理或配置。
                let mut messages = Vec::new();
                for turn in &history.thread().turns {
                    if turn.goal.as_ref().is_some_and(|g| g.goal_id == goal) {
                        for item in &turn.items {
                            if let areal_protocol::Item::AgentMessage { text, .. } = item {
                                messages.push(text);
                            }
                        }
                    }
                }
                return Ok(json!({"taskId":id,"runId":run,"messages":messages}));
            }
            "read" => {
                return Ok(
                    json!({"task":self.schedule_rows(&store.db,Some(field(p,"taskId")?),Caller::V1)?.pop().context("FORBIDDEN")?}),
                );
            }
            "receipt" => {
                let v = receipt(&store.db, field(p, "method")?, field(p, "requestId")?)?;
                if p["method"] != "create" || v["status"] != "rejected" {
                    self.checked_task(&store.db, field(&v, "taskId")?)?;
                }
                return Ok(v);
            }
            _ => {}
        }
        let request = field(p, "requestId")?;
        let (id, project, thread, registration) = if m == "create" {
            let id=store.db.query_row("SELECT task_id FROM schedule_write_receipts WHERE principal='desktop-owner' AND method='create' AND request_id=?",[request],|r|r.get::<_,String>(0)).optional()?.unwrap_or_else(||Uuid::new_v4().to_string());
            let project = match field(p, "scopeKind")? {
                "global_internal" => {
                    ensure!(
                        p.get("projectId").is_none() && p.get("threadId").is_none(),
                        "FORBIDDEN"
                    );
                    String::new()
                }
                "project" => field(p, "projectId")?.into(),
                _ => anyhow::bail!("INVALID_PARAMS"),
            };
            let thread = p["threadId"].as_str().map(str::to_owned);
            let registration =
                self.schedule_binding(&store.db, &project, &id, thread.as_deref())?;
            (id, project, thread, registration)
        } else {
            let id = field(p, "taskId")?;
            let (project, thread, registration) = self.checked_task(&store.db, id)?;
            if !matches!(m, "pause" | "stop" | "delete" | "runNow") || agent.is_some() {
                ensure!(
                    self.schedule_binding(&store.db, &project, id, None)? == registration,
                    "FORBIDDEN"
                );
            }
            (id.into(), project, thread, registration)
        };
        let source_thread: Option<String> = if m == "create" {
            agent.map(str::to_owned)
        } else {
            store.db.query_row(
                "SELECT source_thread_id FROM scheduled_tasks WHERE task_id=?",
                [&id],
                |r| r.get(0),
            )?
        };
        let scope = Scope {
            principal: "desktop-owner",
            project: &project,
            source: "local",
            registration: &registration,
            source_thread: source_thread.as_deref(),
        };
        let anchor=store.db.query_row("SELECT created_at_ms FROM schedule_write_receipts WHERE principal=? AND method=? AND request_id=?",[scope.principal,m,request],|r|r.get::<_,i64>(0)).optional()?.unwrap_or_else(now);
        let schedule = p
            .get("schedule")
            .map(|v| -> Result<_> {
                Ok(areal_engine::schedule::resolve(
                    serde_json::from_value(v.clone())?,
                    anchor / 1000,
                )?)
            })
            .transpose()?;
        let title = p["title"].as_str().unwrap_or_default();
        let objective = p["objective"].as_str().unwrap_or_default();
        let change = match m {
            "create" => Change::Create {
                title,
                objective,
                schedule: schedule.as_ref().context("INVALID_PARAMS")?,
                thread: thread.as_deref(),
                model,
            },
            "edit" => Change::Edit {
                title,
                objective,
                model: None,
                schedule: schedule.as_ref(),
            },
            "pause" | "resume" => Change::Pause(m == "pause"),
            "runNow" => Change::RunNow,
            "stop" => Change::Stop {
                expected_run: field(p, "expectedRunId")?,
            },
            "reopen" => Change::Reopen,
            "delete" => Change::Delete,
            _ => anyhow::bail!("INVALID_PARAMS"),
        };
        store.write_as(
            (
                &scope,
                if agent.is_some() {
                    Caller::Agent
                } else {
                    Caller::V1
                },
            ),
            &id,
            request,
            p["expectedRevision"].as_i64().context("INVALID_PARAMS")?,
            change,
            anchor,
        )?;
        let result = receipt(&store.db, m, request)?;
        drop(store);
        self.schedules.wake.notify_one();
        self.changed();
        Ok(result)
    }
    fn checked_task(&self, db: &Connection, id: &str) -> Result<(String, Option<String>, String)> {
        let (project,reg,thread):(String,String,Option<String>)=db.query_row("SELECT coalesce(logical_project_id,''),execution_registration_id,bound_thread_id FROM scheduled_tasks WHERE task_id=? AND owner_principal='desktop-owner' AND source_id='local'",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).context("FORBIDDEN")?;
        Ok((project, thread, reg))
    }
    pub(in crate::server) fn schedule_events(&self, connection: &str) -> Result<Vec<Value>> {
        let mut streams = self.schedules.streams.borrow_mut();
        let Some(list) = streams.get_mut(connection) else {
            return Ok(vec![]);
        };
        let revision = self.schedules.store()?.borrow().demand()?.0;
        let mut out = vec![];
        for s in list {
            if revision != s.revision {
                s.revision = revision;
                s.seq += 1;
                out.push(json!({"event":"schedules.changed","subscriptionId":s.id,"streamSeq":s.seq,"prevStreamSeq":s.seq-1,"viewEpoch":self.identity.generation}));
            }
        }
        Ok(out)
    }
}

impl Host {
    pub(in crate::server) fn agent_schedule(
        &self,
        project: &str,
        request: &Value,
    ) -> Result<Value> {
        self.admission()?;
        let source = field(request, "source")?;
        let binding = self.schedule_binding(
            &self.schedules.store()?.borrow().db,
            project,
            "",
            Some(source),
        )?;
        let p = &request["params"];
        let op = field(request, "operation")?;
        if op == "admitPostbacks" {
            return self.schedules.store()?.borrow_mut().admit_postbacks(
                &binding,
                source,
                field(p, "turnId")?,
                now(),
            );
        }
        let store = self.schedules.store()?.borrow();
        let allowed = |id: &str| -> Result<bool> {
            Ok(store.db.query_row("SELECT EXISTS(SELECT 1 FROM scheduled_tasks WHERE task_id=? AND logical_project_id=? AND source_thread_id=? AND execution_registration_id=? AND owner_principal='desktop-owner')",[id,project,source,binding.as_str()],|r|r.get(0))?)
        };
        if op == "list" {
            let mut tasks = vec![];
            for mut row in self.schedule_rows(&store.db, p["taskId"].as_str(), Caller::Agent)? {
                if allowed(field(&row, "taskId")?)? {
                    row["id"] = row["taskId"].clone();
                    tasks.push(row);
                }
            }
            return Ok(json!({"tasks":tasks}));
        }
        if op == "receipt" {
            let mut receipts = vec![];
            for m in [
                "create", "edit", "pause", "resume", "delete", "runNow", "stop", "reopen",
            ] {
                if let Ok(value) = receipt(&store.db, m, field(p, "requestId")?)
                    && allowed(field(&value, "taskId")?)?
                {
                    receipts.push(value);
                }
            }
            return Ok(json!({"receipts":receipts}));
        }
        let mut input =
            json!({"requestId":field(p,"requestId")?,"expectedRevision":p["expectedRevision"]});
        let mut previous = Value::Null;
        if op == "create" {
            input["scopeKind"] = json!("project");
            input["projectId"] = json!(project);
        } else {
            let id = field(p, "taskId")?;
            ensure!(allowed(id)?, "FORBIDDEN");
            input["taskId"] = json!(id);
            previous = self
                .schedule_rows(&store.db, Some(id), Caller::Agent)?
                .pop()
                .context("FORBIDDEN")?;
        }
        if matches!(op, "create" | "edit") {
            let objective = p["objective"]
                .as_str()
                .or_else(|| previous["objective"].as_str())
                .context("INVALID_PARAMS")?;
            input["objective"] = json!(objective);
            input["title"] = json!(objective.chars().take(80).collect::<String>());
            if !p["schedule"].is_null() {
                input["schedule"] = p["schedule"].clone();
            }
        }
        let method = if op == "stopRun" {
            input["expectedRunId"] = p["expectedRunId"].clone();
            "stop"
        } else {
            op
        };
        ensure!(
            matches!(
                method,
                "create" | "edit" | "runNow" | "pause" | "resume" | "delete" | "stop" | "reopen"
            ),
            "FORBIDDEN"
        );
        drop(store);
        let choice = if op == "create" && !p["model"].is_null() {
            let choice: areal_protocol::goals::GoalModel = serde_json::from_value(
                json!({"model":p["model"],"parameters":p.get("parameters").filter(|v|!v.is_null()).cloned().unwrap_or_else(||json!({}))}),
            )?;
            Some(serde_json::to_value(choice)?)
        } else {
            None
        };
        let result = self.schedule_for(
            "",
            &format!("schedules.{method}"),
            &input,
            Some(source),
            choice.as_ref(),
        )?;
        let mut task = self
            .schedule_rows(
                &self.schedules.store()?.borrow().db,
                result["taskId"].as_str(),
                Caller::Agent,
            )?
            .pop()
            .unwrap_or(previous);
        if task.is_object() {
            task["id"] = result["taskId"].clone();
        }
        Ok(json!({"task":task,"result":result}))
    }
}

impl ScheduleBackend for Host {
    fn schedule_store(&self) -> Result<&RefCell<ScheduleStore>> {
        self.admission()?;
        self.refresh_schedule_registrations()?;
        self.schedules.store()
    }
    fn registered(&self, project: &str) -> bool {
        self.slots.borrow().contains_key(project)
    }
    fn binding(
        &self,
        db: &Connection,
        project: &str,
        id: &str,
        thread: Option<&str>,
    ) -> Result<String> {
        self.schedule_binding(db, project, id, thread)
    }
    fn rows(
        &self,
        db: &Connection,
        id: Option<&str>,
        project: Option<&str>,
        binding: Option<&str>,
    ) -> Result<Vec<Value>> {
        self.scoped_rows(db, id, None, project, binding)
    }
    fn notify_schedule_change(&self) {
        self.schedules.wake.notify_one();
        self.changed();
    }
}

impl SchedulePort for Host {
    fn tasks(
        &self,
        project: Option<&str>,
        name: &str,
        id: Option<&str>,
    ) -> Result<Vec<Value>, DomainHandlerError> {
        domain::tasks(self, project, name, id)
    }
    fn postbacks(&self, project: &str, thread: &str) -> Result<Value, DomainHandlerError> {
        domain::postbacks(self, project, thread)
    }
    fn apply(
        &self,
        ctx: &DomainExecutionContext<'_>,
        name: &str,
        params: &Value,
    ) -> Result<Value, DomainHandlerError> {
        domain::apply(self, ctx, name, params)
    }
    fn watch_revision(&self, project: Option<&str>) -> Result<u32> {
        let store = self.schedules.store()?.borrow();
        let db = &store.db;
        let binding = project
            .map(|p| self.schedule_binding(db, p, "", None))
            .transpose()?;
        // Host changes also include chat and service activity. Avoid rereading
        // the task catalog on unrelated notifications.
        let seq: i64 = db.query_row(
            "SELECT CAST(value AS INTEGER) FROM meta WHERE key='global_seq'",
            [],
            |r| r.get(0),
        )?;
        if let Some((revision, _, observed, registration)) = self
            .schedules
            .domain_streams
            .borrow()
            .get(&project.map(str::to_owned))
            && *observed == seq
            && registration == &binding
        {
            return Ok(*revision);
        }
        let rows = self.rows(db, None, project, binding.as_deref())?;
        let hash: [u8; 32] = Sha256::digest(serde_json::to_vec(&rows)?).into();
        let mut streams = self.schedules.domain_streams.borrow_mut();
        let entry = streams
            .entry(project.map(str::to_owned))
            .or_insert((0, hash, seq, None));
        entry.2 = seq;
        entry.3 = binding;
        if entry.1 != hash {
            entry.0 += 1;
            entry.1 = hash;
            self.gateway.domains.watches.publish(
                &topic(project),
                entry.0,
                &json!({"revision":entry.0}),
            );
        }
        Ok(entry.0)
    }
}
impl Host {
    // The store's global_seq can skip and includes other projects. Only send
    // contiguous, scope-local invalidations when the visible projection changes.
    pub(super) fn refresh_schedule_watches(&self) {
        let hub = &self.gateway.domains.watches;
        let mut streams = self.schedules.domain_streams.borrow_mut();
        streams.retain(|project, _| hub.has_topic(&topic(project.as_deref())));
        let scopes: Vec<_> = streams.keys().cloned().collect();
        drop(streams);
        for project in scopes {
            if self.watch_revision(project.as_deref()).is_err() {
                hub.invalidate_sequence_gap(&topic(project.as_deref()), 0);
            }
        }
    }
}
