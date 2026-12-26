use super::*;
use rusqlite::{OptionalExtension, Transaction, params};

fn put(tx: &Transaction<'_>, key: &str, value: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )?;
    Ok(())
}
fn get(tx: &Transaction<'_>, key: &str) -> Result<Option<String>> {
    Ok(tx
        .query_row("SELECT value FROM meta WHERE key=?", [key], |r| r.get(0))
        .optional()?)
}
fn route(tx: &Transaction<'_>, r: &Route) -> Result<()> {
    let id = &r.old.project_id;
    let (old, new) = (&r.old_binding, &r.new_binding);
    if old != new {
        put(tx, &format!("execution:{new}"), old)?;
        // 只为持有旧三锁时已在途、且代际与原服务匹配的运行证明退出。
        tx.execute("INSERT INTO meta SELECT 'retired:'||run_id,json_array(core_service_id,core_generation,?1)
 FROM active_runs JOIN scheduled_tasks USING(task_id) WHERE logical_project_id=?2 AND execution_registration_id=?3
 AND core_service_id=?4 AND core_generation IS NOT NULL",params![r.new_service_id,id,old,r.old_service_id])?;
    }
    let key = format!("registration:{id}");
    let Some(previous) = get(tx, &key)? else {
        return Ok(());
    };
    let (registered, generation): (String, i64) = serde_json::from_str(&previous)?;
    ensure!(registered == *old, "schedule registration drift for {id}");
    let from = format!("{old}:{generation}");
    let to = format!("{new}:{generation}");
    let complete = tx
        .query_row(
            "SELECT cutover_completed FROM migration_sources WHERE source_key=?",
            [&from],
            |row| row.get::<_, bool>(0),
        )
        .optional()?;
    if old != new {
        tx.execute("UPDATE migration_sources SET source_key=?,registration_id=?,canonical_data_dir=? WHERE source_key=?",params![to,new,r.new.data_dir.to_str(),from])?;
        for table in ["migration_id_map", "migration_quarantined_tasks"] {
            tx.execute(
                &format!("UPDATE {table} SET source_key=? WHERE source_key=?"),
                params![to, from],
            )?;
        }
        put(tx, &key, &json!([new, generation]).to_string())?;
    }
    if complete == Some(true) {
        put(tx, &format!("import-complete:{new}"), &to)?;
    }
    Ok(())
}
pub(super) fn record_job(tx: &Transaction<'_>, job: &str) -> Result<()> {
    tx.execute_batch(
        "PRAGMA user_version=2; UPDATE meta SET value='2' WHERE key='schema_version';",
    )?;
    put(tx, "workbench-cutover", job)
}

pub(super) fn migrate(plan: &Plan) -> Result<()> {
    let host = plan.home.join("host");
    let mut store = crate::schedule_store::ScheduleStore::open(&host, plan.job.clone())?;
    let tx = store
        .db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if let Some(job) = get(&tx, "workbench-cutover")? {
        ensure!(job == plan.job, "different schedule cutover");
        return Ok(());
    }
    tx.execute_batch("PRAGMA defer_foreign_keys=ON;")?;
    let mut controls: Value = match get(&tx, "controls")? {
        Some(raw) => serde_json::from_str(&raw)?,
        None => disk::read(&host.join("scheduling.json"))?
            .unwrap_or_else(|| json!({"projects":{},"importedSources":[]})),
    };
    let now = chrono::Utc::now().timestamp_millis();
    for r in &plan.routes {
        route(&tx, r)?;
    }
    if let Some(source) = &plan.source {
        let id = source.id.as_deref().unwrap_or(&plan.host_owner_id);
        if !controls["importedSources"]
            .as_array()
            .context("invalid controls")?
            .iter()
            .any(|v| v == id)
        {
            for project in &plan.suppressed {
                let p = &mut controls["projects"][project];
                if p["suppressed"].is_null() {
                    p["suppressed"] = json!(true);
                }
            }
            controls["importedSources"]
                .as_array_mut()
                .unwrap()
                .push(json!(id));
            tx.execute(
                "INSERT OR IGNORE INTO imported_suppression_sources VALUES(?,?)",
                params![id, now],
            )?;
        }
    }
    for id in &plan.quarantine.projects {
        controls["projects"][id]["suppressed"] = json!(true);
        controls["projects"][id]["importBlocked"] = json!(true);
    }
    for (id, p) in controls["projects"]
        .as_object_mut()
        .context("invalid projects")?
    {
        if p["error"] == "GUI_SOURCE_PENDING" {
            p.as_object_mut().unwrap().remove("error");
        }
        tx.execute("INSERT INTO project_schedule_controls VALUES(?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET suppressed=excluded.suppressed, import_blocked=excluded.import_blocked,pending_request_id=excluded.pending_request_id,updated_at_ms=excluded.updated_at_ms",params![id,p["suppressed"].as_bool(),p["importBlocked"]==true||p["cutoverBlocked"]==true,p["requestId"].as_str(),now])?;
    }
    put(&tx, "controls", &controls.to_string())?;
    record_job(&tx, &plan.job)?;
    checkpoint("before-sql");
    crate::schedule_store::commit(tx)?;
    checkpoint("after-sql");
    Ok(())
}

pub(super) fn inventory(home: &Path) -> Result<BTreeMap<PathBuf, disk::Stamp>> {
    let mut files = BTreeMap::new();
    for suffix in ["", "-wal", "-shm", "-journal"] {
        let path = home.join(format!("host/schedules.db{suffix}"));
        if let Some(stamp) = disk::stamp(&path)? {
            files.insert(path, stamp);
        }
    }
    Ok(files)
}

// SQLite 提交与计划文件分属两个原子域。断电后只接受同一作业的回执，不能用空库替代。
pub(super) fn preflight(plan: &Plan) -> Result<()> {
    let current = inventory(&plan.home)?;
    if plan.schedule_started {
        // WAL 和共享内存可由 SQLite 自身恢复，主库身份必须连续。
        let path = plan.home.join("host/schedules.db");
        if let Some(original) = plan.schedule_files.get(&path) {
            ensure!(
                current.get(&path).is_some_and(|s| s.pin == original.pin),
                "schedule database replaced"
            );
        }
    } else {
        ensure!(current == plan.schedule_files, "schedule inventory changed");
    }
    Ok(())
}

pub(super) fn verify(plan: &Plan) -> Result<disk::Pin> {
    let path = plan.home.join("host/schedules.db");
    let pin = inventory(&plan.home)?
        .get(&path)
        .context("schedule database missing")?
        .pin;
    let expected = plan
        .schedule_pin
        .or_else(|| plan.schedule_files.get(&path).map(|s| s.pin));
    ensure!(
        expected.is_none_or(|p| pin == p),
        "schedule database replaced"
    );
    check_job(&plan.home, &plan.job)?;
    ensure!(
        disk::stamp(&path)?.is_some_and(|s| s.pin == pin),
        "schedule database changed"
    );
    Ok(pin)
}

pub(super) fn check_job(home: &Path, job: &str) -> Result<()> {
    use rusqlite::{Connection, OpenFlags};
    crate::schedule_store::ScheduleStore::check_headers(&home.join("host"))?;
    let path = home.join("host/schedules.db");
    let db = Connection::open_with_flags(
        &path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    let valid: bool = db.query_row(
        "SELECT (SELECT application_id FROM pragma_application_id)=0x41524C53
           AND (SELECT user_version FROM pragma_user_version)=2
           AND EXISTS(SELECT 1 FROM meta WHERE key='schema_version' AND value='2')
           AND EXISTS(SELECT 1 FROM meta WHERE key='workbench-cutover' AND value=?)
           AND (SELECT count(*) FROM sqlite_schema WHERE type='trigger'
                AND name IN ('immutable_task_identity','immutable_run_intent'))=2",
        [job],
        |r| r.get(0),
    )?;
    ensure!(valid, "incomplete schedule migration");
    Ok(())
}
