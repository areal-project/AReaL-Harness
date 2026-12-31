//! Schedules share the Host's locked store. Only the gateway supplies identity,
//! resolved project and command ID. None may be supplied in method parameters.
mod contract;
use super::{DomainExecutionContext, DomainHandlerError, PreparedWatch};
use crate::schedule_store::{Caller, Change, DomainWrite, ScheduleStore, Scope};
use anyhow::Result;
pub use contract::SPEC;
use contract::*;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::cell::RefCell;

pub(crate) trait SchedulePort {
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
    fn watch_revision(&self, project: Option<&str>) -> Result<u32>;
}

fn invalid() -> DomainHandlerError {
    DomainHandlerError::Rejected {
        code: "INVALID_PARAMS",
        message: "invalid schedule parameters".into(),
    }
}
fn parse<T: serde::de::DeserializeOwned>(raw: &Value) -> Result<T, DomainHandlerError> {
    serde_json::from_value(raw.clone()).map_err(|_| invalid())
}

// The protocol omits absent rule fields while generated domain structs use
// explicit nullable fields and arrays. Calendar month days also include "last".
fn wire_arrays(plan: &mut Value) {
    if !plan.is_object() {
        return;
    }
    let rule = &mut plan["rule"];
    if !rule.is_object() {
        return;
    }
    if rule["weekdays"].is_null() {
        rule["weekdays"] = json!([]);
    }
    if rule["activeWindow"].is_object() && rule["activeWindow"]["weekdays"].is_null() {
        rule["activeWindow"]["weekdays"] = json!([]);
    }
    if let Some(days) = rule["monthDays"].as_array_mut() {
        for d in days {
            if d.is_number() {
                *d = json!(d.to_string());
            }
        }
    } else if rule["monthDays"].is_null() {
        rule["monthDays"] = json!([]);
    }
}

fn intent(mut plan: Value) -> Result<areal_protocol::schedules::ScheduleIntent> {
    fn compact(v: &mut Value) {
        if let Some(map) = v.as_object_mut() {
            map.retain(|_, item| !item.is_null() && !item.as_array().is_some_and(Vec::is_empty));
            for child in map.values_mut() {
                compact(child);
            }
        }
    }
    compact(&mut plan);
    if let Some(days) = plan["rule"]
        .get_mut("monthDays")
        .and_then(Value::as_array_mut)
    {
        for d in days {
            if let Some(s) = d.as_str()
                && s != "last"
            {
                *d = json!(s.parse::<u8>()?);
            }
        }
    }
    Ok(serde_json::from_value(plan)?)
}

pub(super) fn prepare(
    name: &str,
    raw: &Value,
) -> Result<(Value, Option<String>), DomainHandlerError> {
    let mut p = raw.clone();
    if let Some(plan) = p.get_mut("schedule") {
        wire_arrays(plan);
    }
    let canonical = match name {
        "create" | "globalCreate" => serde_json::to_value(parse::<ScheduleCreate>(&p)?),
        "update" | "globalUpdate" => serde_json::to_value(parse::<ScheduleUpdate>(&p)?),
        "control" | "globalControl" => {
            let control = parse::<ScheduleControl>(&p)?;
            if !matches!(
                control.action.as_str(),
                "pause" | "resume" | "runNow" | "stopRun" | "reopen" | "delete"
            ) || (control.action == "stopRun") != control.expected_run_id.is_some()
                || (control.safe_undo == Some(true) && control.action != "delete")
            {
                return Err(invalid());
            }
            serde_json::to_value(control)
        }
        "markRead" | "globalMarkRead" => serde_json::to_value(parse::<ScheduleMarkRead>(&p)?),
        _ => return Err(invalid()),
    }
    .map_err(|_| invalid())?;
    if !canonical["schedule"].is_null() {
        let plan = intent(canonical["schedule"].clone()).map_err(|_| invalid())?;
        areal_engine::schedule::resolve(plan, chrono::Utc::now().timestamp())
            .map_err(|_| invalid())?;
    }
    let base = canonical["workspaceBaseRef"].as_str();
    if !matches!(
        canonical["workspacePreference"].as_str(),
        None | Some("local" | "worktree")
    ) || base.is_some_and(|b| {
        canonical["workspacePreference"] != "worktree"
            || b.trim().is_empty()
            || b.len() > 255
            || b.starts_with('-')
            || b.chars().any(char::is_control)
    }) || canonical["objective"]
        .as_str()
        .is_some_and(|s| s.chars().count() > 4000 || s.trim().is_empty())
        || canonical["title"]
            .as_str()
            .is_some_and(|s| s.chars().count() > 512 || s.trim().is_empty())
        || (name == "globalCreate" && !canonical["threadId"].is_null())
        || canonical["taskId"]
            .as_str()
            .is_some_and(|s| s.is_empty() || s.len() > 512)
    {
        return Err(invalid());
    }
    let target = canonical["taskId"]
        .as_str()
        .map(|id| format!("schedule:{id}"));
    Ok((canonical, target))
}

pub(crate) fn topic(project: Option<&str>) -> String {
    project.map_or_else(
        || "schedules:host".into(),
        |p| format!("schedules:project:{p}"),
    )
}
pub(super) fn watch(
    project: Option<&str>,
    raw: &Value,
) -> Result<(String, PreparedWatch), DomainHandlerError> {
    parse::<ScheduleEmpty>(raw)?;
    Ok((topic(project), PreparedWatch::Schedules))
}
pub(super) fn baseline(
    ctx: &DomainExecutionContext<'_>,
) -> Result<(u32, Value), DomainHandlerError> {
    let revision = ctx
        .schedules
        .watch_revision(ctx.canonical_project_id)
        .map_err(DomainHandlerError::Indeterminate)?;
    Ok((revision, json!({"revision":revision})))
}

fn postbacks(db: &Connection, project: &str, registration: &str, thread: &str) -> Result<Value> {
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

fn rejected() -> DomainHandlerError {
    DomainHandlerError::Rejected {
        code: "FORBIDDEN",
        message: "schedule unavailable in this scope".into(),
    }
}

// schedule_store refreshed registration drift before this lookup. Quarantined
// rows can retain their health state even after the project was removed.
fn orphan_binding(
    port: &dyn SchedulePort,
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

pub(super) fn query(
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    raw: &Value,
) -> Result<Value, DomainHandlerError> {
    let project = ctx.canonical_project_id;
    let port = ctx.schedules;
    let store = port
        .schedule_store()
        .map_err(DomainHandlerError::Indeterminate)?
        .borrow();
    let db = &store.db;
    let binding = project
        .map(|p| port.binding(db, p, "", None))
        .transpose()
        .map_err(|_| rejected())?;
    let id = match name {
        "threadPostbacks" => {
            let thread = parse::<ScheduleThread>(raw)?.thread_id;
            return postbacks(
                db,
                project.ok_or_else(invalid)?,
                binding.as_deref().ok_or_else(invalid)?,
                &thread,
            )
            .map_err(DomainHandlerError::Indeterminate);
        }
        "list" | "hostOverview" | "globalList" => {
            parse::<ScheduleEmpty>(raw)?;
            None
        }
        _ => Some(parse::<ScheduleId>(raw)?.task_id),
    };
    let retained = match (name, id.as_deref()) {
        ("globalGet" | "globalRuns", Some(id)) => orphan_binding(port, db, id)?,
        _ => None,
    };
    let (filter, binding) = match &retained {
        Some((project, registration)) => (Some(project.as_str()), Some(registration.as_str())),
        None if name == "hostOverview" => (None, None),
        None => (Some(project.unwrap_or_default()), binding.as_deref()),
    };
    let mut tasks = port
        .rows(db, id.as_deref(), filter, binding)
        .map_err(DomainHandlerError::Indeterminate)?;
    if project.is_some() {
        tasks.retain(|task| task["healthState"] != "orphan");
    }
    for task in &mut tasks {
        if project.is_some() {
            task["projectId"] = json!(ctx.caller_project_id);
        }
        wire_arrays(&mut task["schedule"]);
        // Materialize nullable fields exactly as declared in the generated contract.
        if let Ok(plan) = serde_json::from_value::<SchedulePlan>(task["schedule"].clone()) {
            task["schedule"] = json!(plan);
        }
    }
    if id.is_none() {
        return Ok(json!({"tasks":tasks}));
    }
    let task = tasks.pop().ok_or_else(rejected)?;
    if matches!(name, "runs" | "globalRuns") {
        Ok(json!({"runs":task["runs"]}))
    } else {
        Ok(json!({"task":task}))
    }
}

pub(super) fn mutate(
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    p: &Value,
) -> Result<Value, DomainHandlerError> {
    let port = ctx.schedules;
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
