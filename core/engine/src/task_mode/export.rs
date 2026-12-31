//! 仅供停机预演。跳过可重建的目录预览，读取权威正文、历史和请求索引。
use super::*;
use sha2::{Digest, Sha256};
use std::{fs, io::ErrorKind, os::unix::fs::MetadataExt, path::PathBuf};

/// Bind in-process published reads to the same Host home passed to the project service.
pub fn bind_task_host(root: &Path, home: &Path) {
    ledger::db::bind(root, home)
}
pub fn has_task_catalog(root: &Path) -> anyhow::Result<bool> {
    Ok(catalog::published_root(root)?.is_some())
}

pub enum ScheduleExport {
    Empty,
    RequiresCore,
    Snapshot {
        root_digest: String,
        workspace_available: bool,
        schedules: Vec<ExportedSchedule>,
        quarantined: Vec<CorruptedTask>,
        receipts: Vec<RequestReceipt>,
    },
}

pub struct ExportedSchedule {
    pub task: Task,
    pub usage: GoalUsage,
    pub archived_runs: Vec<TaskRun>,
    pub archived_messages: Vec<ChannelMessage>,
}

fn one(state: &Snapshot, task: &Task) -> Result<ExportedSchedule> {
    schedule::Plan::task(task)?;
    if task.id.is_empty()
        || task.owner.is_empty()
        || task.objective.trim().is_empty()
        || [task.token_budget, task.max_active_seconds, task.max_turns]
            .into_iter()
            .flatten()
            .any(|n| n == 0 || n > i64::MAX as u64)
        || task.delivery == TaskDelivery::Thread && desktop_schedules::bound_thread(task).is_none()
    {
        return Err(invalid("unrepresentable scheduled task"));
    }
    let (archived_runs, archived_messages) = state.export_history(&task.id)?;
    let mut ids = HashSet::new();
    if archived_runs.len() as u64 != task.archived_run_count
        || archived_runs
            .iter()
            .chain(&task.runs)
            .any(|r| r.id.is_empty() || !ids.insert(&r.id))
    {
        return Err(invalid("invalid archived run identities or count"));
    }
    let usage = state.usage(&task.id);
    if [
        usage.input_tokens,
        usage.cached_input_tokens,
        usage.output_tokens,
        usage.tokens_used,
        usage.reserved_tokens,
        usage.unknown_requests,
        usage.turns_started,
    ]
    .into_iter()
    .any(|n| n > i64::MAX as u64)
        || !usage.time_used_seconds.is_finite()
        || usage.time_used_seconds < 0.0
    {
        return Err(invalid("unrepresentable task usage"));
    }
    Ok(ExportedSchedule {
        task: task.clone(),
        usage,
        archived_runs,
        archived_messages,
    })
}

/// 过渡：到 0.2.0 删，完成停机切换后不再读取旧项目账本。
pub fn export_legacy_schedules_readonly(
    root: &Path,
    workspace: &Path,
) -> anyhow::Result<ScheduleExport> {
    use anyhow::ensure;
    ensure!(
        root.is_absolute() && workspace.is_absolute() && !root.starts_with(workspace),
        "invalid project paths"
    );
    let metadata = fs::symlink_metadata(root)?;
    // SAFETY: geteuid 无参数，无需访问调用方内存。
    let owner = unsafe { libc::geteuid() };
    ensure!(
        metadata.is_dir() && metadata.uid() == owner && root.canonicalize()? == root,
        "untrusted service directory"
    );
    let binding = root.join("service-workspace");
    let bytes = catalog::read_bounded_file(&binding, 65536)?
        .ok_or_else(|| invalid("missing service binding"))?;
    let bound: PathBuf = serde_json::from_slice(&bytes)?;
    ensure!(bound == workspace, "service workspace mismatch");
    let workspace_available = match fs::symlink_metadata(workspace) {
        Ok(meta) => {
            ensure!(meta.is_dir(), "invalid workspace");
            true
        }
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(e) => return Err(e.into()),
    };
    let Some(bytes) = catalog::published_root(root)? else {
        return Ok(ScheduleExport::Empty);
    };
    let mut catalog: Value = serde_json::from_slice(&bytes)?;
    if matches!(catalog["version"].as_u64(), Some(1..=4)) {
        return Ok(ScheduleExport::RequiresCore);
    }
    ensure!(bytes.len() <= 1024 * 1024, "oversized task catalog");
    let heads = catalog["tasks"]
        .as_object_mut()
        .ok_or_else(|| invalid("invalid task catalog"))?;
    ensure!(heads.len() <= MAX_TASKS, "too many tasks");
    let heads = std::mem::take(heads);
    let mut state = Snapshot::published_catalog(root, &serde_json::to_vec(&catalog)?)?;
    let receipts = state.export_receipts()?;
    let mut schedules = vec![];
    let mut quarantined = vec![];
    for (key, value) in heads {
        let body = value["body"].as_str().unwrap_or_default().to_owned();
        let mut task_id = None;
        let result = state.export_body(&key, value).and_then(|task| {
            if task.mode != TaskMode::Scheduled {
                return Ok(None);
            }
            task_id = Some(task.id.clone());
            let task = state.tasks.entry(task.id.clone()).or_insert(task);
            let id = task.id.clone();
            let export = one(&state, &state.tasks[&id]);
            state.tasks.remove(&id);
            export.map(Some)
        });
        match result {
            Ok(Some(task)) => schedules.push(task),
            Ok(None) => {}
            Err(e) => quarantined.push(CorruptedTask {
                task_key: key,
                task_id,
                body,
                reason: e.to_string(),
            }),
        }
    }
    Ok(ScheduleExport::Snapshot {
        root_digest: format!("{:x}", Sha256::digest(bytes)),
        workspace_available,
        schedules,
        quarantined,
        receipts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    // 过渡：到 0.2.0 删，随只读导出器移除。
    use super::export_legacy_schedules_readonly as export;

    fn disk(path: &Path) -> BTreeMap<PathBuf, (std::time::SystemTime, String)> {
        let mut result = BTreeMap::new();
        for entry in fs::read_dir(path).unwrap() {
            let file = entry.unwrap().path();
            let digest = if file.is_dir() {
                result.extend(disk(&file));
                String::new()
            } else {
                format!("{:x}", Sha256::digest(fs::read(&file).unwrap()))
            };
            result.insert(
                file.clone(),
                (file.metadata().unwrap().modified().unwrap(), digest),
            );
        }
        result
    }

    #[test]
    fn binding_rejects_links_and_oversized_json() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let workspace = root.join("missing");
        let binding = root.join("service-workspace");
        let target = root.join("target");
        let mut bytes = serde_json::to_vec(&workspace)?;
        fs::write(&target, &bytes)?;
        std::os::unix::fs::symlink(&target, &binding)?;
        assert!(export(&root, &workspace).is_err());
        fs::remove_file(&binding)?;
        bytes.resize(65537, b' ');
        fs::write(binding, bytes)?;
        assert!(export(&root, &workspace).is_err());
        Ok(())
    }

    #[test]
    fn full_body_history_receipts_and_exact_usage_without_disk_mutation() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let workspace = root.join("missing");
        fs::write(
            root.join("service-workspace"),
            serde_json::to_vec(&workspace)?,
        )?;
        let mut state = Snapshot {
            root: root.clone(),
            ..Default::default()
        };
        let objective = "完整的任务目标".repeat(120);
        let mut task: Task = serde_json::from_value(
            json!({"id":"healthy","revision":1,"owner":"fixture","mode":"scheduled",
          "channelSequence":0,"interactionMode":"interactive","objective":objective,"schedule":{"at":10,"intervalSeconds":10},
          "tokenBudget":500,"model":{"providerId":"p","modelId":"m"},"paused":false,"cancelled":false,"runs":[],"messages":[]}),
        )?;
        for at in [-1, 253_402_300_800] {
            let mut invalid = task.clone();
            invalid.schedule.as_mut().unwrap().at = at;
            assert!(schedule::Plan::task(&invalid).is_err());
        }
        let mut hot = new_run(None, 10);
        hot.usage.tokens_used = 400;
        task.runs.push(hot);
        state.tasks.insert(task.id.clone(), task.clone());
        task.id = "broken".into();
        state.tasks.insert(task.id.clone(), task.clone());
        task.id = "history".into();
        task.schedule = None;
        task.schedule_v2 = Some(ScheduleV2 {
            version: 1,
            rule: ScheduleRule::Once { at: 10 },
            misfire: Misfire::Coalesce,
            overlap: Overlap::Skip,
        });
        task.runs.clear();
        for i in 0..=MAX_RUNS {
            let mut run = new_run(None, i as i64);
            run.status = RunStatus::Completed;
            run.usage.tokens_used = 1;
            task.runs.push(run);
        }
        state.tasks.insert(task.id.clone(), task);
        state.receipts.push(RequestReceipt {
            identity: "fixture".into(),
            method: "create".into(),
            request_id: "r".into(),
            digest: "d".into(),
            result: json!({"taskId":"healthy"}),
        });
        state.persist(None, None)?;
        for i in 0..2 {
            let task = state.tasks.get_mut("history").unwrap();
            if i == 1 {
                task.runs.push(new_run(None, 200));
            }
            let eligible = HashSet::from([task.runs[0].id.clone()]);
            state.compact(&eligible, Some("history"))?;
        }
        state.persist(None, None)?;

        let mut catalog: Value = serde_json::from_slice(&catalog::published_root(&root)?.unwrap())?;
        catalog["index_version"] = json!(3);
        let broken = catalog["tasks"][ledger::task_key("broken")]["body"]
            .as_str()
            .unwrap();
        ledger::db::connection(&root, true)?.unwrap().execute(
            "UPDATE task_ledger SET payload=x'00' WHERE digest=?",
            [broken],
        )?;
        for version in [6, 5] {
            catalog["version"] = json!(version);
            if version == 5 {
                catalog.as_object_mut().unwrap().remove("schedules");
            }
            ledger::db::put(&root, "head", &serde_json::to_vec(&catalog)?)?;
            // Keep the Host WAL open while observing the read-only export. Opening the
            // first SQLite reader can itself create -shm and an empty -wal.
            let writer = ledger::db::connection(&root, true)?.unwrap();
            writer.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
            let before = disk(&root);
            let ScheduleExport::Snapshot {
                workspace_available,
                schedules,
                quarantined,
                receipts,
                ..
            } = export(&root, &workspace)?
            else {
                panic!()
            };
            assert_eq!(disk(&root), before);
            assert!(!workspace_available);
            assert_eq!(
                (schedules.len(), quarantined.len(), receipts.len()),
                (2, 1, 1)
            );
            let healthy = schedules.iter().find(|s| s.task.id == "healthy").unwrap();
            assert_eq!(healthy.task.objective, objective);
            assert_eq!(healthy.task.model.as_ref().unwrap().model_id, "m");
            assert_eq!(
                healthy.task.token_budget.unwrap() - healthy.usage.tokens_used,
                100
            );
            let history = schedules.iter().find(|s| s.task.id == "history").unwrap();
            assert_eq!(history.archived_runs.len(), 2);
            assert_eq!(history.usage.tokens_used, 129);
            assert!(history.task.schedule_v2.is_some());
        }
        for version in 1..=4 {
            ledger::db::put(
                &root,
                "head",
                &serde_json::to_vec(&json!({"version":version}))?,
            )?;
            // Keep the Host WAL open while observing the read-only export. Opening the
            // first SQLite reader can itself create -shm and an empty -wal.
            let writer = ledger::db::connection(&root, true)?.unwrap();
            writer.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
            let before = disk(&root);
            assert!(matches!(
                export(&root, &workspace)?,
                ScheduleExport::RequiresCore
            ));
            assert!(export(&root, &root.join("different")).is_err());
            assert_eq!(before, disk(&root));
        }
        Ok(())
    }
}

#[cfg(test)]
pub(crate) mod ledger_fixture {
    use super::ledger::db;
    use anyhow::Result;
    use rusqlite::params;
    use std::{collections::BTreeMap, os::unix::ffi::OsStrExt, path::Path};
    pub(crate) fn read(root: &Path, key: &str) -> Result<Vec<u8>> {
        db::get(root, key, i64::MAX as usize)?.ok_or_else(|| anyhow::anyhow!("missing fixture row"))
    }
    pub(crate) fn write(root: &Path, key: &str, bytes: impl AsRef<[u8]>) -> Result<()> {
        db::connection(root, true)?.unwrap().execute(
            "INSERT OR REPLACE INTO task_ledger(project,digest,payload) VALUES(?,?,?)",
            params![
                db::project(root).as_os_str().as_bytes(),
                key,
                bytes.as_ref()
            ],
        )?;
        Ok(())
    }
    pub(crate) fn delete(root: &Path, key: &str) -> Result<()> {
        assert_eq!(
            db::connection(root, true)?.unwrap().execute(
                "DELETE FROM task_ledger WHERE project=? AND digest=?",
                params![db::project(root).as_os_str().as_bytes(), key]
            )?,
            1
        );
        Ok(())
    }
    pub(crate) fn age(root: &Path, key: &str) -> Result<()> {
        db::connection(root, true)?.unwrap().execute(
            "UPDATE task_ledger SET created=100 WHERE project=? AND digest=?",
            params![db::project(root).as_os_str().as_bytes(), key],
        )?;
        Ok(())
    }
    pub(crate) fn rows(root: &Path) -> Result<BTreeMap<String, (i64, Vec<u8>)>> {
        let conn = db::connection(root, false)?.unwrap();
        let mut stmt =
            conn.prepare("SELECT digest,created,payload FROM task_ledger WHERE project=?")?;
        Ok(stmt
            .query_map([db::project(root).as_os_str().as_bytes()], |r| {
                Ok((r.get(0)?, (r.get(1)?, r.get(2)?)))
            })?
            .collect::<rusqlite::Result<_>>()?)
    }
}
