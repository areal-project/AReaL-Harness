//! Schedules share the Host's locked store. Only the gateway supplies identity,
//! resolved project and command ID. None may be supplied in method parameters.
mod contract;
use super::{DomainExecutionContext, DomainHandlerError, PreparedWatch};
use anyhow::Result;
pub use contract::SPEC;
use contract::*;
pub(crate) use contract::{SchedulePostback, SchedulePostbacks};
use serde_json::{Value, json};

pub(crate) trait SchedulePort {
    fn tasks(
        &self,
        project: Option<&str>,
        name: &str,
        id: Option<&str>,
    ) -> Result<Vec<Value>, DomainHandlerError>;
    fn postbacks(&self, project: &str, thread: &str) -> Result<Value, DomainHandlerError>;
    fn apply(
        &self,
        ctx: &DomainExecutionContext<'_>,
        name: &str,
        params: &Value,
    ) -> Result<Value, DomainHandlerError>;
    fn watch_revision(&self, project: Option<&str>) -> Result<u32>;
}

pub(crate) fn invalid() -> DomainHandlerError {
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

pub(crate) fn intent(mut plan: Value) -> Result<areal_protocol::schedules::ScheduleIntent> {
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

pub(crate) fn rejected() -> DomainHandlerError {
    DomainHandlerError::Rejected {
        code: "FORBIDDEN",
        message: "schedule unavailable in this scope".into(),
    }
}

pub(super) fn query(
    ctx: &DomainExecutionContext<'_>,
    name: &str,
    raw: &Value,
) -> Result<Value, DomainHandlerError> {
    let project = ctx.canonical_project_id;
    let port = ctx.schedules;
    let id = match name {
        "threadPostbacks" => {
            let thread = parse::<ScheduleThread>(raw)?.thread_id;
            return port.postbacks(project.ok_or_else(invalid)?, &thread);
        }
        "list" | "hostOverview" | "globalList" => {
            parse::<ScheduleEmpty>(raw)?;
            None
        }
        _ => Some(parse::<ScheduleId>(raw)?.task_id),
    };
    let mut tasks = port.tasks(project, name, id.as_deref())?;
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
    ctx.schedules.apply(ctx, name, p)
}
