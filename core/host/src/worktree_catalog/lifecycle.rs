use super::*;
use areal_engine::Engine;
use rusqlite::{OptionalExtension, params};

/// Bind a retained registration to both its execution identity and original
/// workspace. A GUI alias can differ from the canonical Host project ID.
pub(crate) fn registration_state(
    host: &Host,
    registration: &ProjectRegistration,
) -> Result<Option<String>> {
    registration_state_at(&host.home, registration)
}

pub(crate) fn registration_state_at(
    home: &Path,
    registration: &ProjectRegistration,
) -> Result<Option<String>> {
    let alias = match &registration.source {
        // 过渡：到 0.2.0 删；迁移的桌面登记仍使用来源别名。
        ProjectSource::Gui {
            legacy_project_id, ..
        } => legacy_project_id,
        _ => &registration.project_id,
    };
    let db = crate::host_db::open(&home.join("host"))?;
    let workspace = registration
        .workspace
        .to_str()
        .context("invalid workspace")?;
    Ok(db.query_row("SELECT w.lifecycle_state FROM worktrees w JOIN worktree_requests r USING(worktree_id)
        WHERE w.execution_project_id IN (?,?) AND (w.worktree_path=? OR json_extract(r.result_json,'$.record.cwd')=?)",
        params![registration.project_id,alias,workspace,workspace],|r|r.get(0)).optional()?)
}

pub(crate) fn allow_activation(host: &Host, id: &str) -> Result<()> {
    let slots = host.slots.borrow();
    if let Some(slot) = slots.get(id) {
        ensure!(
            !matches!(
                registration_state(host, &slot.registration)?.as_deref(),
                Some("removed" | "deleting")
            ),
            crate::wire::error(
                "worktreeUnavailable",
                "worktree removed or deletion pending"
            )
        );
    }
    Ok(())
}

pub(super) fn stopped(host: &Host, v: &Value) -> Result<()> {
    ensure!(
        !setup_unsettled(v)
            && !matches!(v["cleanup"]["status"].as_str(), Some("running" | "unknown")),
        "unsettled worktree process"
    );
    if let Some(execution) = v["executionProjectId"].as_str() {
        let receipt = &v["deletion"]["stopReceipt"];
        let target = &receipt["targets"][0];
        let operation = &target["hostReceipt"];
        ensure!(
            receipt["phase"] == "completed"
                && target["projectId"] == execution
                && operation["state"] == "completed"
                && receipt["requestId"] == v["deletion"]["stopRequestId"]
                && operation["requestId"] == receipt["requestId"]
                && target["generation"] == operation["serviceGeneration"]
                && target["serviceId"] == operation["serviceId"],
            "worktree stop not confirmed"
        );
        let slots = host.slots.borrow();
        let slot = slots
            .get(required(operation, "projectId")?)
            .context("missing retained worktree registration")?;
        ensure!(
            slot.state == "stopped"
                && target["dataDir"] == json!(slot.registration.data_dir)
                && operation["serviceId"] == Host::service_id(&slot.registration)
                && slot
                    .service
                    .as_ref()
                    .is_none_or(|s| s.state == areal_protocol::service::State::Stopped),
            "worktree service still running"
        );
        ensure!(
            storage::store_available(&slot.registration.data_dir)?,
            "worktree store still open"
        );
    }
    Ok(())
}

pub(super) async fn finish_branch(root: &Path, home: &Path, v: &Value) -> Result<()> {
    let db = crate::host_db::open(&root.join("host"))?;
    let row=db.query_row("SELECT w.base_ref,json_extract(r.engine_receipt_json,'$.deleteHead') FROM worktrees w JOIN worktree_requests r USING(worktree_id)
        WHERE w.source_scope_key=? AND w.logical_project_id=? AND w.external_request_id=? AND w.lifecycle_state='removed'
        AND w.branch_managed=1 AND w.slot_index IS NULL AND w.base_ref IS NOT NULL AND json_extract(r.engine_receipt_json,'$.deleteHead') IS NOT NULL",
        params![db::origin(home,v)?,required(v,"projectId")?,required(v,"requestId")?],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional()?;
    drop(db);
    if let Some((base, expected)) = row {
        Engine::remove_merged_worktree_branch(&v["record"], &base, &expected).await?;
    }
    Ok(())
}

pub(super) async fn reconcile(host: &Host, home: &Path, v: &mut Value) -> Result<()> {
    let request = required(v, "requestId")?.to_owned();
    let deletion = required(&v["deletion"], "requestId")?.to_owned();
    let info = db::evidence(&host.home, home, v)?;
    ensure!(
        info["removing"] == deletion && v["record"]["gitDir"].is_string(),
        "no original removal evidence"
    );
    stopped(host, v)?;
    ensure!(
        Engine::worktree_gone(&v["record"]).await?,
        "worktree removal incomplete"
    );
    stopped(host, v)?;
    ensure!(!host.swarm_protects(&request)?, "worktree protected");
    v["deleted"] = json!(true);
    v["deletedAt"] = json!(timestamp());
    v["deletion"]["status"] = json!("succeeded");
    v["deletion"]["blockers"] = json!([]);
    v["deletion"]["result"] = json!({"requestId":deletion,"creationId":request,"directory":v["record"]["directory"],"target":v["record"]["target"],"branch":v["record"]["branch"],"removed":true});
    persist_and_notify(host, home, v)?;
    // The durable receipt and free slot precede any change to a ref.
    let _ = finish_branch(&host.home, home, v).await;
    Ok(())
}

pub(crate) async fn recover(host: &Rc<Host>) -> Result<()> {
    let mut sources = host
        .registry
        .power_sources()?
        .into_values()
        .collect::<BTreeSet<_>>();
    sources.insert(host.home.join("workbench/native"));
    for home in sources {
        // An invalid source catalog cannot block settlement of another one.
        let _ = operations(&host.home, &home);
    }
    domain::recover_setup(host)?;
    let rows = {
        let db = crate::host_db::open(&host.home.join("host"))?;
        let mut query=db.prepare("SELECT w.source_scope_key,r.result_json FROM worktrees w JOIN worktree_requests r USING(worktree_id) WHERE w.lifecycle_state='deleting'")?;
        query
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?
    };
    for (scope, row) in rows {
        if let Ok(mut v) = serde_json::from_str::<Value>(&row) {
            let _ = reconcile(host, Path::new(&scope), &mut v).await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn deleting_recovery_requires_both_absences_then_releases_slot_before_ref() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let host = Rc::new(crate::server::schedules::tests::fixture(tmp.path()));
        let root = host.slots.borrow()["project"]
            .registration
            .workspace
            .clone();
        let home = host.home.join("workbench/native");
        let git = |args: &[&str]| -> Result<String> {
            let output = std::process::Command::new("git")
                .current_dir(&root)
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "core.hooksPath=/dev/null",
                ])
                .args(args)
                .output()?;
            ensure!(output.status.success(), "fixture git failed");
            Ok(String::from_utf8(output.stdout)?.trim().to_owned())
        };
        git(&["init", "-q"])?;
        git(&["commit", "--allow-empty", "-qm", "base"])?;
        let head = git(&["rev-parse", "HEAD"])?;
        let base = git(&["symbolic-ref", "HEAD"])?;
        let path = root.with_file_name("tree");
        let branch = "wt-abcdef012345";
        git(&["worktree", "add", "-b", branch, path.to_str().unwrap()])?;
        let id = uuid::Uuid::new_v4().to_string();
        let deletion = uuid::Uuid::new_v4().to_string();
        let common = root.join(".git");
        let mut v = json!({"requestId":id,"projectId":"project","state":"created",
            "record":{"branch":branch,"directory":path,"target":root,"commonDir":common,"gitDir":common.join("worktrees/tree"),"base":head},
            "engineReceipt":{"baseRef":base,"managed":true,"deleteHead":head,"removing":deletion},
            "deletion":{"requestId":deletion,"status":"running"}});
        persist(&host.home, &home, &mut v)?;
        let db = crate::host_db::open(&host.home.join("host"))?;
        let state = || {
            db.query_row(
                "SELECT lifecycle_state,slot_index FROM worktrees",
                [],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<i64>>(1)?)),
            )
        };
        recover(&host).await?;
        assert_eq!(state()?, ("deleting".into(), Some(1)));
        let backup = path.with_file_name("moved");
        std::fs::rename(&path, &backup)?;
        recover(&host).await?;
        assert_eq!(state()?, ("deleting".into(), Some(1)));
        assert_eq!(git(&["rev-parse", branch])?, head);
        std::fs::rename(&backup, &path)?;
        git(&["worktree", "remove", "--force", path.to_str().unwrap()])?;
        recover(&host).await?;
        assert_eq!(state()?, ("removed".into(), None));
        let result = record(&host.home, &home, &id, "project")?;
        assert_eq!(result["deletion"]["result"]["requestId"], deletion);
        assert_eq!(result["deletion"]["status"], "succeeded");
        assert!(git(&["rev-parse", "--verify", branch]).is_err());
        Ok(())
    }
}
