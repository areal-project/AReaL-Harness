use super::*;
use areal_engine::{ExportedSchedule, ScheduleExport};
use areal_protocol::tasks::{
    Misfire, Overlap, RunStatus, RunTrigger, ScheduleRule, ScheduleV2, TaskDelivery,
};
use fs2::FileExt;

pub(super) fn binding(r: &ProjectRegistration) -> Result<String> {
    Ok(storage::digest(&serde_json::to_vec(&(
        &r.project_id,
        &r.source,
        &r.workspace,
        &r.data_dir,
    ))?))
}

impl Host {
    pub(in crate::server) fn import_schedules(&self, rs: &[ProjectRegistration]) -> Result<()> {
        self.schedules.import(&self.migration, rs)?;
        for r in rs {
            let reason = self.cutover(r).err().map(|e| {
                if e.to_string() == "RequiresCore" {
                    "RequiresCore"
                } else if e
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::WouldBlock)
                    || e.to_string() == "unconfirmed schedule shutdown"
                {
                    "scheduleShutdownUnconfirmed"
                } else {
                    "scheduleCutoverBlocked"
                }
            });
            let blocked = reason.is_some();
            if blocked
                || self
                    .schedules
                    .state
                    .borrow()
                    .projects
                    .get(&r.project_id)
                    .is_some_and(|p| p.cutover_blocked)
            {
                self.schedules.update(|s| {
                    let p = s.projects.entry(r.project_id.clone()).or_default();
                    p.cutover_blocked = blocked;
                    p.cutover_reason = reason.map(str::to_owned);
                })?;
            }
        }
        Ok(())
    }
    pub(in crate::server) fn cutover(&self, r: &ProjectRegistration) -> Result<()> {
        let id = &r.project_id;
        let binding = binding(r)?;
        let mut store = self.schedules.store.borrow_mut();
        let key = format!("registration:{id}");
        let previous: Option<String> = store
            .db
            .query_row("SELECT value FROM meta WHERE key=?", [&key], |r| r.get(0))
            .optional()?;
        let generation = match previous.and_then(|v| serde_json::from_str::<(String, i64)>(&v).ok())
        {
            Some((b, g)) if b == binding => g,
            _ => {
                let generation:i64=store.db.query_row("SELECT coalesce(max(CAST(registration_generation AS INTEGER)),0)+1 FROM migration_sources",[],|r|r.get(0))?;
                store.db.execute("INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",params![key,json!([binding,generation]).to_string()])?;
                generation
            }
        };
        let source = format!("{binding}:{generation}");
        if store.db.query_row("SELECT EXISTS(SELECT 1 FROM migration_sources WHERE source_key=? AND cutover_completed=1)",[&source],|r|r.get::<_,bool>(0))?{return Ok(())}
        let data = &r.data_dir;
        let mut locks = vec![];
        // 注册尚未创建数据目录时没有旧账本。已存在的目录持三锁直至提交。
        let export = if data.try_exists()? {
            ensure!(data.canonicalize()? == *data);
            let dir = storage::registry(&self.home, &Host::service_id(r))?;
            storage::private_dir(&dir)?;
            for path in [
                dir.join("start.lock"),
                data.join("service.lock"),
                data.join("owner.lock"),
            ] {
                let f = storage::open_private(&path, true)?;
                f.try_lock_exclusive()?;
                storage::check_lock_identity(&f, &path)?;
                locks.push((path, f));
            }
            for name in [
                "service.json",
                "replacement.json",
                "recovery.json",
                "control.sock",
            ] {
                ensure!(
                    !dir.join(name).try_exists()?,
                    "unconfirmed schedule shutdown"
                );
            }
            if data.join("desktop/task-mode.json").try_exists()? {
                // 过渡：到 0.2.0 删，已切换的源不再访问旧账本。
                areal_engine::export_legacy_schedules_readonly(data, &r.workspace)?
            } else {
                ScheduleExport::Empty
            }
        } else {
            ScheduleExport::Empty
        };
        let mut tx = store.db.transaction()?;
        let ms = now();
        tx.execute("INSERT INTO migration_sources(source_key,source_id,registration_id,canonical_data_dir,registration_generation,status,diagnostics_json,migrated_at_ms) VALUES(?,'local',?,?,?,'skipped_empty','{}',?)",params![source,binding,data.to_str(),generation,ms])?;
        let mut tasks = 0;
        let mut runs = 0;
        let mut bad = 0;
        match export {
            ScheduleExport::Empty => {}
            ScheduleExport::RequiresCore => anyhow::bail!("RequiresCore"),
            ScheduleExport::Snapshot {
                root_digest,
                workspace_available,
                schedules,
                quarantined,
                receipts,
                ..
            } => {
                tx.execute("UPDATE migration_sources SET source_root_digest=?,status='completed',diagnostics_json=? WHERE source_key=?",params![root_digest,json!({"receiptCount":receipts.len()}).to_string(),source])?;
                for q in quarantined {
                    tx.execute(
                        "INSERT INTO migration_quarantined_tasks VALUES(?,?,?,NULL,?)",
                        params![source, q.task_key, q.reason, ms],
                    )?;
                    bad += 1;
                }
                for t in schedules {
                    let old = t.task.id.clone();
                    let sp = tx.savepoint()?;
                    match import_task(&sp, &source, id, &binding, t, workspace_available, ms) {
                        Ok(n) => {
                            sp.commit()?;
                            tasks += 1;
                            runs += n;
                        }
                        Err(e) if e.downcast_ref::<rusqlite::Error>().is_none() => {
                            drop(sp);
                            tx.execute("INSERT INTO migration_quarantined_tasks VALUES(?,?,'invalidTask',NULL,?)",params![source,old,ms])?;
                            bad += 1;
                        }
                        Err(e) => return Err(e),
                    }
                }
            }
        };
        for (p, f) in &locks {
            storage::check_lock_identity(f, p)?;
        }
        tx.execute("UPDATE migration_sources SET imported_tasks=?,imported_runs=?,quarantined_tasks=?,cutover_completed=1 WHERE source_key=?",params![tasks,i64::try_from(runs)?,bad,source])?;
        commit(tx)
    }
}

fn mapped(
    tx: &rusqlite::Connection,
    source: &str,
    kind: &str,
    id: &str,
    digest: &str,
) -> Result<String> {
    let sql = if kind == "task" {
        "SELECT EXISTS(SELECT 1 FROM scheduled_tasks WHERE task_id=?)"
    } else {
        "SELECT EXISTS(SELECT 1 FROM scheduled_task_runs WHERE run_id=?)"
    };
    let new = if tx.query_row(sql, [id], |r| r.get::<_, bool>(0))? {
        Uuid::new_v4().to_string()
    } else {
        id.into()
    };
    tx.execute(
        "INSERT INTO migration_id_map VALUES(?,?,?,?,?)",
        params![source, kind, id, new, digest],
    )?;
    Ok(new)
}
fn import_task(
    tx: &rusqlite::Connection,
    source: &str,
    project: &str,
    binding: &str,
    item: ExportedSchedule,
    available: bool,
    ms: i64,
) -> Result<usize> {
    let t = item.task;
    let id = mapped(
        tx,
        source,
        "task",
        &t.id,
        &storage::digest(&serde_json::to_vec(&t)?),
    )?;
    let plan = match t.schedule_v2 {
        Some(v) => v,
        None => {
            let s = t.schedule.context("missing schedule")?;
            ScheduleV2 {
                version: 1,
                rule: match s.interval_seconds {
                    Some(n) => ScheduleRule::Interval {
                        anchor_at: s.at,
                        interval_seconds: n,
                    },
                    None => ScheduleRule::Once { at: s.at },
                },
                misfire: Misfire::Coalesce,
                overlap: Overlap::Skip,
            }
        }
    };
    areal_engine::schedule::Plan::versioned(&plan)?;
    let source_thread = t.source_thread_id.clone();
    let thread = if t.delivery == TaskDelivery::Thread {
        t.source_thread_id.or(t.thread_id)
    } else {
        None
    };
    let model = t
        .model
        .map(|m| json!({"model":m,"parameters":t.parameters.unwrap_or_default()}).to_string());
    // 过渡：到 0.2.0 删，旧额度和离线语义一次性固化。
    tx.execute("INSERT INTO scheduled_tasks(task_id,owner_principal,source_id,scope_kind,logical_project_id,execution_registration_id,source_thread_id,title,objective,delivery_mode,bound_thread_id,schedule_json,paused,recovery_mode,health_state,budget_scope,max_turns,max_active_seconds,token_budget,model_json,next_run_at_s,revision,created_at_ms,updated_at_ms) VALUES(?,'desktop-owner','local','project',?,?,?,?,?,?,?,?,?,'legacy_offline_skip',?,'cumulative_legacy',?,?,?,?,?,?,?,?)",params![id,project,binding,source_thread,t.objective.lines().next().unwrap_or_default(),t.objective,if thread.is_some(){"thread"}else{"new_thread"},thread,serde_json::to_string(&plan)?,t.paused||t.cancelled,if available{"healthy"}else{"orphan"},i64::try_from(t.max_turns.unwrap_or(20))?,i64::try_from(t.max_active_seconds.unwrap_or(600))?,i64::try_from(t.token_budget.unwrap_or(200000))?,model,t.next_run_at,i64::try_from(t.revision)?,ms,ms])?;
    let u = item.usage;
    tx.execute(
        "INSERT INTO task_usage_totals VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        params![
            id,
            i64::try_from(u.input_tokens)?,
            i64::try_from(u.cached_input_tokens)?,
            i64::try_from(u.output_tokens)?,
            i64::try_from(u.tokens_used)?,
            i64::try_from(u.reserved_tokens)?,
            i64::try_from(u.unknown_requests)?,
            u.time_used_seconds,
            i64::try_from(u.turns_started)?,
            u.accounting_complete,
            ms
        ],
    )?;
    let mut count = 0;
    for run in item.archived_runs.iter().chain(&t.runs) {
        let digest = storage::digest(&serde_json::to_vec(run)?);
        let rid = mapped(tx, source, "run", &run.id, &digest)?;
        let state = match run.status {
            RunStatus::Completed => "completed",
            RunStatus::Failed => "failed",
            RunStatus::Cancelled => "cancelled",
            _ => "unknown_historical",
        };
        if state == "unknown_historical" {
            tx.execute("UPDATE scheduled_tasks SET health_state='unknown_quarantined',health_reason=? WHERE task_id=?",params![rid,id])?;
        }
        tx.execute("INSERT INTO scheduled_task_runs(run_id,task_id,trigger_kind,scheduled_for_s,status,frozen_task_revision,frozen_dispatch_digest,frozen_params_json,host_generation,attempt_token,session_ref_json,usage_json,created_at_ms,completed_at_ms) VALUES(?,?,?,?,?,?,?,'{}','import','import',?,?,?,?)",params![rid,id,if matches!(run.trigger,RunTrigger::Manual){"manual"}else{"scheduled"},run.scheduled_at,state,i64::try_from(t.revision)?,digest,json!({"threadId":run.thread_id,"goalId":run.goal_id}).to_string(),serde_json::to_string(&run.usage)?,ms,run.completed_at.map_or(ms,|s|s.saturating_mul(1000))])?;
        count += 1;
    }
    Ok(count)
}
