use super::*;
use areal_engine::{ExportedSchedule, ScheduleExport};
use areal_protocol::tasks::{
    Misfire, Overlap, RunStatus, RunTrigger, ScheduleRule, ScheduleV2, TaskDelivery,
};
use fs2::FileExt;

pub(super) fn binding(r: &ProjectRegistration) -> Result<String> {
    crate::workbench_cutover::binding(r)
}

// 冻结键由原授权产生，只有经离线持锁验证的同一登记可继续使用。
pub(super) fn execution(db: &rusqlite::Connection, r: &ProjectRegistration) -> Result<String> {
    let live = binding(r)?;
    Ok(db
        .query_row(
            "SELECT value FROM meta WHERE key=?",
            [format!("execution:{live}")],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or(live))
}

fn verify_import_source(dir: &std::path::Path, r: &ProjectRegistration) -> Result<()> {
    areal_local_service::retirement::verify_cutover_registry(
        dir,
        &Host::service_id(r),
        &r.data_dir,
        &r.workspace,
    )
    .context("unconfirmed schedule shutdown")
}

fn verify_source(dir: &std::path::Path, r: &ProjectRegistration) -> Result<()> {
    areal_local_service::retirement::verify_registry(
        dir,
        Some((&Host::service_id(r), &r.data_dir, &r.workspace)),
    )
    .context("unconfirmed schedule shutdown")
}

impl Host {
    // 同一检出的别名项目可能未启动。只在三把锁内证明整个任务根为空时，
    // 才可回答第一页。非空、无法核实或换代时仍须由该项目的 Core 核对。
    pub(in crate::server) async fn cold_peer_catalog(
        &self,
        id: &str,
        method: &str,
        params: &Value,
    ) -> Result<Option<Value>> {
        if method != "areal/task/list"
            || params != &json!({"limit":100,"after":null})
            || self.schedules.connections.shared_identity(self, id).is_ok()
            || self.schedules.import_blocked(id)
        {
            return Ok(None);
        }
        let gate = self.gate(id)?;
        let Ok(_guard) = gate.try_read() else {
            return Ok(None);
        };
        let Some(registration) = self
            .slots
            .borrow()
            .get(id)
            .filter(|slot| {
                slot.service.is_none() && !slot.uncertain_start && slot.live_ensure.is_none()
            })
            .map(|slot| slot.registration.clone())
        else {
            return Ok(None);
        };
        let home = self.home.clone();
        let empty = tokio::task::spawn_blocking(move || -> Result<bool> {
            let dir = storage::registry(&home, &Host::service_id(&registration))?;
            let data = &registration.data_dir;
            ensure!(data.canonicalize()? == *data && dir.canonicalize()? == dir);
            let mut locks = Vec::new();
            for path in [
                dir.join("start.lock"),
                data.join("service.lock"),
                data.join("owner.lock"),
            ] {
                let file = storage::open_private(&path, false)?;
                file.try_lock_exclusive()?;
                storage::check_lock_identity(&file, &path)?;
                locks.push((file, path));
            }
            verify_source(&dir, &registration)?;
            let workspace: std::path::PathBuf = storage::read(&data.join("service-workspace"))?;
            ensure!(workspace == registration.workspace);
            let empty = matches!(
                areal_engine::read_published_task_catalog(data, None, 1)?,
                areal_engine::PublishedTaskCatalog::Empty
            );
            for (file, path) in &locks {
                storage::check_lock_identity(file, path)?;
            }
            verify_source(&dir, &registration)?;
            Ok(empty)
        })
        .await??;
        Ok(empty.then(|| json!({"data":[],"nextCursor":null,"hasMore":false})))
    }

    pub(in crate::server) fn import_schedules(&self, rs: &[ProjectRegistration]) -> Result<()> {
        if self.schedules.store.is_none() {
            return Ok(());
        }
        if !self.home.join("host/cutover-v2.json").try_exists()? {
            self.schedules.import(&self.registry, rs)?;
        }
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
        let mut store = self.schedules.store()?.borrow_mut();
        // 恢复后的空库无法证明历史运行已结算，绝不从项目旧快照重新导入。
        if store.db.query_row(
            "SELECT EXISTS(SELECT 1 FROM meta WHERE key IN (?, 'schedulesRecovery', 'schedulesReset'))",
            [format!("import-complete:{binding}")],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(());
        }
        let execution = execution(&store.db, r)?;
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
            verify_import_source(&dir, r)?;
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
        tx.execute("INSERT INTO migration_sources(source_key,source_id,registration_id,canonical_data_dir,registration_generation,status,diagnostics_json,migrated_at_ms) VALUES(?,'local',?,?,?,'skipped_empty','{}',?) ON CONFLICT(source_key) DO UPDATE SET status='skipped_empty', migrated_at_ms=excluded.migrated_at_ms WHERE cutover_completed=0",params![source,binding,data.to_str(),generation,ms])?;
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
                    match import_task(&sp, &source, id, &execution, t, workspace_available, ms) {
                        Ok(n) => {
                            sp.commit()?;
                            tasks += 1;
                            runs += n;
                        }
                        Err(e)
                            if e.downcast_ref::<rusqlite::Error>().is_none_or(|e| {
                                e.sqlite_error_code()
                                    == Some(rusqlite::ErrorCode::ConstraintViolation)
                            }) =>
                        {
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
        if !locks.is_empty() {
            verify_import_source(&storage::registry(&self.home, &Host::service_id(r))?, r)?;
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
    tx.execute("INSERT INTO scheduled_tasks(task_id,owner_principal,source_id,scope_kind,logical_project_id,execution_registration_id,source_thread_id,title,objective,delivery_mode,bound_thread_id,schedule_json,paused,recovery_mode,health_state,budget_scope,max_turns,max_active_seconds,token_budget,model_json,next_run_at_s,revision,created_at_ms,updated_at_ms) VALUES(?,'desktop-owner','local','project',?,?,?,?,?,?,?,?,?,'legacy_offline_skip',?,'cumulative_legacy',?,?,?,?,?,?,?,?)",params![id,project,binding,source_thread,t.objective.trim().lines().next().unwrap_or("Task"),t.objective,if thread.is_some(){"thread"}else{"new_thread"},thread,serde_json::to_string(&plan)?,t.paused||t.cancelled,if available{"healthy"}else{"orphan"},i64::try_from(t.max_turns.unwrap_or(20))?,i64::try_from(t.max_active_seconds.unwrap_or(600))?,i64::try_from(t.token_budget.unwrap_or(200000))?,model,t.next_run_at,i64::try_from(t.revision)?,ms,ms])?;
    if t.cancelled {
        tx.execute(
            "UPDATE scheduled_tasks SET delete_requested_at_ms=?,deleted_at_ms=? WHERE task_id=?",
            params![ms, ms, id],
        )?;
    }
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
    // 手动运行不推进日历水位，历史裁剪和时钟回拨也不能重新受理已决时隙。
    tx.execute("INSERT INTO schedule_watermarks(task_id,plan_revision,last_decision_seq,last_decided_through_s,last_outcome,updated_at_ms)
      SELECT task_id,?,count(*),max(scheduled_for_s),'admitted',? FROM scheduled_task_runs WHERE task_id=? AND trigger_kind='scheduled' GROUP BY task_id",params![i64::try_from(t.revision)?,ms,id])?;
    if let Some(last) = tx
        .query_row(
            "SELECT last_decided_through_s FROM schedule_watermarks WHERE task_id=?",
            [&id],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        && t.next_run_at.is_some_and(|n| n <= last)
    {
        let next = areal_engine::schedule::Plan::versioned(&plan)?
            .next(last.checked_add(1).context("slot overflow")?, &mut vec![])?;
        tx.execute(
            "UPDATE scheduled_tasks SET next_run_at_s=? WHERE task_id=?",
            params![next, id],
        )?;
    }
    Ok(count)
}
