//! Schedule persistence for gateway-resolved domain calls.
use super::{Caller, Change, DomainWrite, ScheduleStore, Scope};
use crate::domains::schedules::{SchedulePostback, SchedulePostbacks, intent, invalid, rejected};
use crate::domains::{DomainExecutionContext, DomainHandlerError};
use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::cell::RefCell;

pub(crate) trait ScheduleBackend {
    fn schedule_store(&self) -> Result<&RefCell<ScheduleStore>>;
    fn registered(&self, project: &str) -> bool;
    fn binding(
        &self,
        db: &Connection,
        project: &str,
        id: &str,
        thread: Option<&str>,
    ) -> Result<String>;
    fn rows(
        &self,
        db: &Connection,
        id: Option<&str>,
        project: Option<&str>,
        binding: Option<&str>,
    ) -> Result<Vec<Value>>;
    fn notify_schedule_change(&self);
}
pub(crate) fn postbacks(
    port: &dyn ScheduleBackend,
    project: &str,
    thread: &str,
) -> Result<Value, DomainHandlerError> {
    let store = port
        .schedule_store()
        .map_err(DomainHandlerError::Indeterminate)?
        .borrow();
    let db = &store.db;
    let registration = port
        .binding(db, project, "", None)
        .map_err(|_| rejected())?;
    read_postbacks(db, project, &registration, thread).map_err(DomainHandlerError::Indeterminate)
}

fn read_postbacks(
    db: &Connection,
    project: &str,
    registration: &str,
    thread: &str,
) -> Result<Value> {
    let mut stmt=db.prepare("SELECT postback_id,task_id,run_id,progress_seq,task_title_snapshot,outcome_kind,summary_text,run_thread_id,created_at_ms
        FROM schedule_postbacks WHERE logical_project_id=? AND registration_id=? AND target_thread_id=? ORDER BY created_at_ms,rowid")?;
    let postbacks = stmt
        .query_map(params![project, registration, thread], |r| {
            Ok(SchedulePostback {
                postback_id: r.get(0)?,
                task_id: r.get(1)?,
                run_id: r.get(2)?,
                progress_seq: r.get(3)?,
                task_title_snapshot: r.get(4)?,
                outcome_kind: r.get(5)?,
                summary_text: r.get(6)?,
                run_thread_id: r.get(7)?,
                created_at_ms: r.get::<_, i64>(8)?.to_string(),
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(serde_json::to_value(SchedulePostbacks { postbacks })?)
}

// schedule_store refreshed registration drift before this lookup. Quarantined
// rows can retain their health state even after the project was removed.
fn orphan_binding(
    port: &dyn ScheduleBackend,
    db: &Connection,
    id: &str,
) -> Result<Option<(String, String)>, DomainHandlerError> {
    let row = db
        .query_row(
            "SELECT logical_project_id, execution_registration_id, health_state='orphan'
         FROM scheduled_tasks WHERE task_id=? AND logical_project_id IS NOT NULL
         AND owner_principal='desktop-owner' AND source_id='local'",
            [id],
            |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| DomainHandlerError::Indeterminate(e.into()))?;
    Ok(row
        .filter(|(project, _, orphan)| *orphan || !port.registered(project))
        .map(|(project, registration, _)| (project, registration)))
}

pub(crate) fn tasks(
    port: &dyn ScheduleBackend,
    project: Option<&str>,
    name: &str,
    id: Option<&str>,
) -> Result<Vec<Value>, DomainHandlerError> {
    let store = port
        .schedule_store()
        .map_err(DomainHandlerError::Indeterminate)?
        .borrow();
    let db = &store.db;
    let binding = project
        .map(|p| port.binding(db, p, "", None))
        .transpose()
        .map_err(|_| rejected())?;
    let retained = match (name, id) {
        ("globalGet" | "globalRuns", Some(id)) => orphan_binding(port, db, id)?,
        _ => None,
    };
    let (filter, binding) = match &retained {
        Some((project, registration)) => (Some(project.as_str()), Some(registration.as_str())),
        None if name == "hostOverview" => (None, None),
        None => (Some(project.unwrap_or_default()), binding.as_deref()),
    };
    port.rows(db, id, filter, binding)
        .map_err(DomainHandlerError::Indeterminate)
}

pub(crate) fn apply(
    port: &dyn ScheduleBackend,
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    p: &Value,
) -> Result<Value, DomainHandlerError> {
    let mut store = port
        .schedule_store()
        .map_err(DomainHandlerError::Indeterminate)?
        .borrow_mut();
    let command = ctx.command_id.ok_or_else(invalid)?;
    let project = ctx.canonical_project_id.unwrap_or_default();
    let ledger = format!("domain.schedules:{}", ctx.canonical_scope);
    let old=store.db.query_row("SELECT task_id,created_at_ms FROM schedule_write_receipts WHERE principal=? AND method=? AND request_id=?",params![ctx.principal_id,ledger,command],|r|Ok((r.get::<_,String>(0)?,r.get::<_,i64>(1)?))).optional().map_err(|e|DomainHandlerError::Indeterminate(e.into()))?;
    let now = old
        .as_ref()
        .map_or_else(|| chrono::Utc::now().timestamp_millis(), |(_, ms)| *ms);
    let create = matches!(name, "create" | "globalCreate");
    let id = if create {
        old.map_or_else(|| uuid::Uuid::new_v4().to_string(), |(id, _)| id)
    } else {
        p["taskId"].as_str().ok_or_else(invalid)?.to_owned()
    };
    let thread = p["threadId"].as_str();
    let retained = if name == "globalMarkRead"
        || (name == "globalControl"
            && matches!(p["action"].as_str(), Some("pause" | "stopRun" | "delete")))
    {
        orphan_binding(port, &store.db, &id)?
    } else {
        None
    };
    let (project, registration) = match &retained {
        Some((project, registration)) => (project.as_str(), registration.clone()),
        None => (
            project,
            port.binding(&store.db, project, &id, thread)
                .map_err(|_| rejected())?,
        ),
    };
    let source: Option<String> = if create {
        None
    } else {
        store.db.query_row(
            "SELECT source_thread_id FROM scheduled_tasks WHERE task_id=? AND logical_project_id IS nullif(?,'')
             AND execution_registration_id=? AND owner_principal='desktop-owner' AND source_id='local'
             AND (? OR health_state!='orphan')",
            params![id,project,registration,ctx.canonical_project_id.is_none()],
            |r|r.get(0),
        ).map_err(|_|rejected())?
    };
    let scope = Scope {
        principal: "desktop-owner",
        source: "local",
        registration: &registration,
        project,
        source_thread: source.as_deref(),
    };
    let caller = Caller::Domain(DomainWrite {
        principal: ctx.principal_id,
        ledger_method: &ledger,
        workspace: p["workspacePreference"]
            .as_str()
            .map(|w| (w, p["workspaceBaseRef"].as_str())),
        safe_undo: p["safeUndo"] == true,
    });
    let title = p["title"].as_str().unwrap_or_default();
    let objective = p["objective"].as_str().unwrap_or_default();
    let schedule = if p["schedule"].is_null() {
        None
    } else {
        Some(
            areal_engine::schedule::resolve(
                intent(p["schedule"].clone()).map_err(|_| invalid())?,
                now / 1000,
            )
            .map_err(|_| invalid())?,
        )
    };
    let change = match name {
        "create" | "globalCreate" => Change::Create {
            title,
            objective,
            thread,
            schedule: schedule.as_ref().ok_or_else(invalid)?,
            model: None,
        },
        "update" | "globalUpdate" => Change::Edit {
            title,
            objective,
            schedule: schedule.as_ref(),
            model: None,
        },
        "markRead" | "globalMarkRead" => {
            Change::MarkRead(p["upToProgressSeq"].as_i64().ok_or_else(invalid)?)
        }
        _ => match p["action"].as_str().ok_or_else(invalid)? {
            "pause" => Change::Pause(true),
            "resume" => Change::Pause(false),
            "runNow" => Change::RunNow,
            "reopen" => Change::Reopen,
            "delete" => Change::Delete,
            "stopRun" => Change::Stop {
                expected_run: p["expectedRunId"].as_str().ok_or_else(invalid)?,
            },
            _ => return Err(invalid()),
        },
    };
    let result = store
        .write_as(
            (&scope, caller),
            &id,
            command,
            p["expectedRevision"].as_i64().unwrap_or(0),
            change,
            now,
        )
        .map_err(DomainHandlerError::Indeterminate)?;
    drop(store);
    port.notify_schedule_change();
    Ok(
        json!({"taskId":id,"status":if result["error"].is_null(){"completed"}else{"rejected"},"error":result["error"],"revision":result["revision"],"readProgressSeq":result["readProgressSeq"],"runId":result["runId"]}),
    )
}
