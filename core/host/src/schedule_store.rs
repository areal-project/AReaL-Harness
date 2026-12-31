//! Host 持锁期间的定时控制面。
use anyhow::{Result, ensure};
use areal_engine::schedule::{Plan, Recovery};
use areal_protocol::{goals::GoalUsage, schedules::ScheduleV2};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use uuid::Uuid;

pub(crate) mod domain;
mod runs;
pub use runs::{Attempt, Observation};
#[cfg(test)]
mod tests;

pub struct ScheduleStore {
    pub(crate) db: Connection,
    pub(crate) generation: String,
}

/// 由 Host 验权后提供，不允许从请求正文反序列化。
#[derive(Serialize)]
pub struct Scope<'a> {
    pub principal: &'a str,
    pub project: &'a str,
    pub source: &'a str,
    pub registration: &'a str,
    pub source_thread: Option<&'a str>,
}

#[derive(Serialize)]
pub enum Change<'a> {
    Create {
        title: &'a str,
        objective: &'a str,
        schedule: &'a ScheduleV2,
        thread: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<&'a Value>,
    },
    Edit {
        title: &'a str,
        objective: &'a str,
        model: Option<&'a Value>,
        schedule: Option<&'a ScheduleV2>,
    },
    Pause(bool),
    RunNow,
    Reopen,
    Stop {
        expected_run: &'a str,
    },
    Delete,
    MarkRead(i64),
}

impl Change<'_> {
    fn method(&self) -> &'static str {
        match self {
            Self::Create { .. } => "create",
            Self::Edit { .. } => "edit",
            Self::Pause(true) => "pause",
            Self::Pause(false) => "resume",
            Self::Reopen => "reopen",
            Self::RunNow => "runNow",
            Self::Stop { .. } => "stop",
            Self::Delete => "delete",
            Self::MarkRead(_) => "markRead",
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct DomainWrite<'a> {
    pub principal: &'a str,
    pub ledger_method: &'a str,
    pub workspace: Option<(&'a str, Option<&'a str>)>,
    pub safe_undo: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Caller<'a> {
    Domain(DomainWrite<'a>),
    V1,
    Agent,
}

pub(crate) fn is_v1_manageable(schedule: &ScheduleV2, policy: &str, workspace: &str) -> bool {
    policy == "read_only"
        && workspace == "local"
        && areal_protocol::tasks::ScheduleV2::try_from(schedule.clone()).is_ok()
}

fn guard(
    tx: &Transaction<'_>,
    task: &str,
    caller: Caller<'_>,
    change: &Change<'_>,
) -> Result<Option<&'static str>> {
    if matches!(change, Change::MarkRead(_)) {
        return Ok((!matches!(caller, Caller::Domain(_))).then_some("forbidden"));
    }
    if matches!(change, Change::Pause(true) | Change::Stop { .. }) {
        return Ok(None);
    }
    if caller == Caller::V1 {
        if matches!(change, Change::Reopen) {
            return Ok(Some("forbidden"));
        }
        if let Change::Create { schedule, .. }
        | Change::Edit {
            schedule: Some(schedule),
            ..
        } = change
            && !is_v1_manageable(schedule, "read_only", "local")
        {
            return Ok(Some("forbidden"));
        }
    }
    if matches!(change, Change::Create { .. }) {
        return Ok(None);
    }
    let (plan,policy,workspace,completed,objective):(String,String,String,bool,String)=tx.query_row("SELECT schedule_json,execution_policy,workspace_preference,completion_state='completed',objective FROM scheduled_tasks WHERE task_id=?",[task],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
    let authorized = match caller {
        Caller::V1 => is_v1_manageable(&serde_json::from_str(&plan)?, &policy, &workspace),
        Caller::Domain(write) => {
            if write.safe_undo && tx.query_row(
                "SELECT revision<>1 OR EXISTS(SELECT 1 FROM scheduled_task_runs WHERE task_id=?1) FROM scheduled_tasks WHERE task_id=?1",
                [task], |r| r.get::<_, bool>(0)
            )? {
                return Ok(Some("unsafeUndo"));
            }
            if let Some((preference, base)) = write.workspace
                && (preference != workspace
                    || tx.query_row(
                        "SELECT workspace_base_ref IS NOT ?2 FROM scheduled_tasks WHERE task_id=?1",
                        params![task, base],
                        |r| r.get::<_, bool>(0),
                    )?)
                && runs::active(tx, task)?.is_some()
            {
                return Ok(Some("activeRunExists"));
            }
            true
        }
        Caller::Agent => policy == "read_only" && workspace == "local",
    };
    if !authorized {
        return Ok(Some("forbidden"));
    }
    if (matches!(change,Change::Edit{objective:new,..} if *new!=objective)
        || matches!(change, Change::Reopen | Change::RunNow))
        && runs::active(tx, task)?.is_some()
    {
        return Ok(Some("activeRunExists"));
    }
    if completed && matches!(change, Change::Pause(false) | Change::RunNow) {
        return Ok(Some("completed"));
    }
    if !completed && matches!(change, Change::Reopen) {
        return Ok(Some("notCompleted"));
    }
    Ok(None)
}

pub(crate) fn commit(tx: Transaction<'_>) -> Result<()> {
    ensure!(tx.execute("UPDATE meta SET value=value+1 WHERE key='global_seq'", [])? == 1);
    tx.commit()?;
    Ok(())
}

impl ScheduleStore {
    // 旧 Host 异常退出后只读检查，不能启动调度器或创建空库来代替旧状态。
    pub(crate) fn offline_controls(host_dir: &Path) -> Result<String> {
        let db = Connection::open_with_flags(
            host_dir.join("host.db"),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.execute_batch("PRAGMA trusted_schema=OFF;")?;
        let app: i64 = db.query_row("PRAGMA application_id", [], |r| r.get(0))?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        ensure!(
            app == 0x41524C48 && matches!(version, 1 | 2),
            "unsupported schedule database"
        );
        Ok(db.query_row(
            "SELECT value FROM meta WHERE key='controls'
             AND NOT EXISTS(SELECT 1 FROM active_runs)
             AND NOT EXISTS(SELECT 1 FROM project_schedule_controls
                            WHERE pending_request_id IS NOT NULL OR import_blocked != 0)",
            [],
            |r| r.get(0),
        )?)
    }

    pub fn open(host_dir: &Path, generation: String) -> Result<Self> {
        if !host_dir.join("host.db").try_exists()? {
            use fs2::FileExt;
            ensure!(host_dir.ends_with("host"), "expected Host directory");
            let home = host_dir.parent().unwrap().canonicalize()?;
            let lock = areal_local_service::storage::open_private(&home.join("host.lock"), true)?;
            lock.lock_exclusive()?;
            crate::host_db::activate(&home, &lock)?;
        }
        Self::open_mode(&host_dir.canonicalize()?, generation, false)
    }
    pub(crate) fn open_mode(host_dir: &Path, generation: String, create: bool) -> Result<Self> {
        if !create {
            ensure!(
                host_dir.join("host.db").try_exists()?,
                "missing Host database"
            );
        }
        let db = crate::host_db::domain(host_dir, "schedules")?;
        ensure!(db.query_row("SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND name IN ('immutable_run_intent','irreversible_cancel','immutable_task_identity')",[],|r|r.get::<_,i64>(0))?==3,"schedules Degraded");
        db.prepare("SELECT 1 FROM eligible_tasks LIMIT 0")?;
        Ok(Self { db, generation })
    }

    pub fn demand(&self) -> Result<(i64, bool)> {
        Ok(self.db.query_row(
            "SELECT CAST(value AS INTEGER),
        EXISTS(SELECT 1 FROM eligible_tasks WHERE paused=0 AND next_run_at_s IS NOT NULL)
        OR EXISTS(SELECT 1 FROM active_runs)
        OR EXISTS(SELECT 1 FROM project_schedule_controls WHERE pending_request_id IS NOT NULL)
        FROM meta WHERE key='global_seq'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?)
    }

    pub fn write(
        &mut self,
        scope: &Scope<'_>,
        task: &str,
        request: &str,
        expected: i64,
        change: Change<'_>,
        now_ms: i64,
    ) -> Result<Value> {
        self.write_as((scope, Caller::V1), task, request, expected, change, now_ms)
    }
    pub(crate) fn write_as(
        &mut self,
        (scope, caller): (&Scope<'_>, Caller<'_>),
        task: &str,
        request: &str,
        expected: i64,
        change: Change<'_>,
        now_ms: i64,
    ) -> Result<Value> {
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let revision=tx.query_row("SELECT revision,owner_principal=?2 AND logical_project_id IS nullif(?3,'') AND source_id=?4
          AND execution_registration_id=?5 AND source_thread_id IS ?6,delete_requested_at_ms IS NOT NULL
          FROM scheduled_tasks WHERE task_id=?1",params![task,scope.principal,scope.project,scope.source,scope.registration,scope.source_thread],
          |r|Ok((r.get::<_,i64>(0)?,r.get::<_,bool>(1)?,r.get::<_,bool>(2)?))).optional()?;
        ensure!(
            revision.map_or(
                matches!(change, Change::Create { .. }),
                |(_, allowed, _)| allowed
            ),
            "unauthorized"
        );
        // The authenticated command principal can differ from the resource owner
        // (a project-authorized Relay may acknowledge progress).
        let (principal, method) = match caller {
            Caller::Domain(write) => (write.principal, write.ledger_method),
            _ => (scope.principal, change.method()),
        };
        let digest = format!(
            "{:x}",
            Sha256::digest(match caller {
                Caller::Domain(write) => serde_json::to_vec(&(
                    scope,
                    task,
                    expected,
                    &change,
                    write.workspace,
                    write.safe_undo
                ))?,
                _ => serde_json::to_vec(&(scope, task, expected, &change))?,
            })
        );
        if let Some((old,result))=tx.query_row("SELECT params_digest,result_json FROM schedule_write_receipts WHERE principal=? AND method=? AND request_id=?",
            [principal,method,request],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()? {
            ensure!(old==digest,"COMMAND_CONFLICT");
            return Ok(serde_json::from_str(&result)?)
        }
        let now = now_ms.div_euclid(1000);
        // A refused objective change does not consume a revision. Report the
        // same active-run blocker for a subsequent overlapping start.
        let result = if let Some(error) = guard(&tx, task, caller, &change)? {
            json!({"error":error})
        } else if let Change::MarkRead(up_to) = change {
            let read:i64=tx.query_row("UPDATE scheduled_tasks SET read_progress_seq=max(read_progress_seq,min(?2,progress_seq)) WHERE task_id=?1 AND deleted_at_ms IS NULL RETURNING read_progress_seq",params![task,up_to],|r|r.get(0))?;
            json!({"readProgressSeq":read})
        } else if revision.map_or(0, |r| r.0) != expected
            || revision.is_some_and(|r| r.2)
            || (revision.is_some() && matches!(change, Change::Create { .. }))
        {
            json!({"error":"revisionConflict"})
        } else {
            let mut result = json!({"revision":expected+1});
            match change {
                Change::Create {
                    title, objective, ..
                }
                | Change::Edit {
                    title, objective, ..
                } if title.trim().is_empty() || objective.trim().is_empty() => {
                    result = json!({"error":"invalidTask"});
                }
                Change::Create {
                    title,
                    objective,
                    schedule,
                    thread,
                    model,
                } => {
                    ensure!(
                        !scope.project.is_empty() || thread.is_none(),
                        "global thread binding forbidden"
                    );
                    let next = Plan::versioned(schedule)?.next(now, &mut vec![])?;
                    if !scope.project.is_empty() {
                        tx.execute("INSERT INTO project_schedule_controls(project_id,updated_at_ms) VALUES(?,?) ON CONFLICT(project_id) DO NOTHING",params![scope.project,now_ms])?;
                    }
                    tx.execute("INSERT INTO scheduled_tasks(task_id,owner_principal,source_id,scope_kind,logical_project_id,execution_registration_id,source_thread_id,
                    title,objective,schedule_json,next_run_at_s,created_at_ms,updated_at_ms,delivery_mode,bound_thread_id,model_json,postback_thread_id)
                    VALUES(?,?,?,?,nullif(?,''),?,?,?,?,?,?,?,?,?,?,?,?)",params![task,scope.principal,scope.source,if scope.project.is_empty(){"global_internal"}else{"project"},scope.project,scope.registration,scope.source_thread,
                    title,objective,serde_json::to_string(schedule)?,next,now_ms,now_ms,if thread.is_some(){"thread"}else{"new_thread"},thread,model.map(Value::to_string),scope.source_thread])?;
                    tx.execute(
                        "INSERT INTO task_usage_totals(task_id,updated_at_ms) VALUES(?,?)",
                        params![task, now_ms],
                    )?;
                }
                Change::Edit {
                    title,
                    objective,
                    model,
                    schedule,
                } => {
                    if let Some(schedule) = schedule {
                        let watermark=tx.query_row("SELECT last_decided_through_s FROM schedule_watermarks WHERE task_id=?",[task],|r|r.get(0)).optional()?.flatten();
                        let next = Plan::versioned(schedule)?.reschedule(now, watermark)?;
                        tx.execute("UPDATE scheduled_tasks SET schedule_json=?,next_run_at_s=CASE WHEN completion_state='active' THEN ? END WHERE task_id=?",params![serde_json::to_string(schedule)?,next,task])?;
                    }
                    tx.execute("UPDATE scheduled_tasks SET title=?1,objective=?2,model_json=coalesce(?3,model_json),
                    tracking_generation=tracking_generation+(objective<>?2),tracking_state_json=CASE WHEN objective=?2 THEN tracking_state_json END,postback_thread_id=CASE WHEN ?5 THEN source_thread_id ELSE postback_thread_id END WHERE task_id=?4",params![title,objective,model.map(Value::to_string),task,caller==Caller::Agent])?;
                }
                Change::Reopen => {
                    let (plan,watermark):(String,Option<i64>)=tx.query_row("SELECT schedule_json,last_decided_through_s FROM scheduled_tasks LEFT JOIN schedule_watermarks USING(task_id) WHERE task_id=?",[task],|r|Ok((r.get(0)?,r.get(1)?)))?;
                    let next = Plan::versioned(&serde_json::from_str(&plan)?)?
                        .reschedule(now, watermark)?;
                    tx.execute("UPDATE scheduled_tasks SET completion_state='active',completion_summary=NULL,paused=0,next_run_at_s=?,tracking_generation=tracking_generation+1 WHERE task_id=?",params![next,task])?;
                }
                Change::Pause(paused) => {
                    tx.execute(
                        "UPDATE scheduled_tasks SET paused=? WHERE task_id=?",
                        params![paused, task],
                    )?;
                }
                Change::RunNow => {
                    result = if tx.query_row(
                        "SELECT remaining_budget<=0 FROM task_budgets WHERE task_id=?",
                        [task],
                        |r| r.get::<_, bool>(0),
                    )? {
                        json!({"error":"budgetExhausted"})
                    } else if !runs::eligible(&tx, task)? {
                        json!({"error":"blocked"})
                    } else {
                        json!({"revision":expected+1,"runId":runs::insert(&tx,task,&self.generation,now_ms,None,"pending")?})
                    };
                }
                Change::Stop { expected_run } => {
                    if !runs::cancel(&tx, task, expected_run, request, now_ms)? {
                        result = json!({"error":"runConflict"});
                    }
                }
                Change::MarkRead(_) => unreachable!(),
                Change::Delete => {
                    if let Some((id, _)) = runs::active(&tx, task)? {
                        runs::cancel(&tx, task, &id, request, now_ms)?;
                    }
                    tx.execute(
                        "UPDATE scheduled_tasks SET delete_requested_at_ms=? WHERE task_id=?",
                        params![now_ms, task],
                    )?;
                    runs::finish_delete(&tx, task, now_ms)?;
                }
            }
            if let Caller::Domain(write) = caller
                && let Some((preference, base)) = write.workspace
                && result.get("error").is_none()
            {
                tx.execute("UPDATE scheduled_tasks SET workspace_preference=?,workspace_base_ref=? WHERE task_id=?",params![preference,base,task])?;
            }
            if revision.is_some() && result.get("error").is_none() {
                tx.execute("UPDATE scheduled_tasks SET revision=revision+1,updated_at_ms=? WHERE task_id=?",params![now_ms,task])?;
            }
            result
        };
        tx.execute(
            "INSERT INTO schedule_write_receipts VALUES(?,?,?,?,?,?,?,?)",
            params![
                principal,
                method,
                request,
                digest,
                task,
                if result.get("error").is_some() {
                    "rejected"
                } else {
                    "completed"
                },
                result.to_string(),
                now_ms
            ],
        )?;
        commit(tx)?;
        Ok(result)
    }
}
