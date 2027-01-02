//! The request key belongs to a library source. The checkout and its slot
//! belong to the Host, independently of aliases and V1 request IDs.
use super::*;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

pub(super) fn scope(home: &Path) -> Result<String> {
    let path = match home.canonicalize() {
        Ok(path) => path,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => home.to_owned(),
        Err(e) => return Err(e.into()),
    };
    Ok(path.to_str().context("invalid library path")?.to_owned())
}

fn open(root: &Path) -> Result<Connection> {
    crate::host_db::open(&root.join("host"))
}

pub(super) fn load(db: &Connection, scope: &str, id: &str, logical: &str) -> Result<Option<Value>> {
    let row:Option<String>=db.query_row("SELECT result_json FROM worktree_requests WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=?",params![scope,logical,id], |r|r.get(0)).optional()?;
    row.map(|s| Ok(serde_json::from_str(&s)?)).transpose()
}

fn import(db: &mut Connection, home: &Path, scope: &str, rows: Vec<Value>) -> Result<()> {
    if rows.is_empty() {
        return Ok(());
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    for row in rows {
        ensure!(row.get("domainScope").is_none(), "invalid legacy source");
        if load(
            &tx,
            scope,
            required(&row, "requestId")?,
            required(&row, "projectId")?,
        )?
        .is_none()
        {
            write(&tx, scope, &row, true, None)?;
        }
    }
    tx.commit()
        .with_context(|| format!("import worktrees from {}", home.display()))
}

// Native registrations share a read view with domain checkouts. Keep command
// receipts out of that view and retain the exact owner key for all writes.
const VISIBLE: &str = "(r.source_scope_key=?1 OR
    (?2 AND r.source_scope_key LIKE 'domain:%' AND
     (r.worktree_id IS NOT NULL OR json_extract(r.result_json,'$.kind') IN ('checkout','thread'))))";

fn reader(root: &Path, home: &Path) -> Result<(String, bool)> {
    let key = scope(home)?;
    let native = key == scope(&root.join("workbench/native"))?;
    Ok((key, native))
}

pub(crate) fn display_row(
    db: &Connection,
    root: &Path,
    home: &Path,
    logical: &str,
    id: &str,
    execution: &str,
) -> Result<Option<(String, bool)>> {
    let (key, native) = reader(root, home)?;
    Ok(db
        .query_row(
            &format!(
                "SELECT r.result_json,w.lifecycle_state='removed'
        FROM worktree_requests r JOIN worktrees w USING(worktree_id)
        WHERE {VISIBLE} AND r.logical_project_id=?3 AND r.external_request_id=?4
        AND w.execution_project_id=?5"
            ),
            params![key, native, logical, id, execution],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

pub(crate) fn catalog_revision(root: &Path, home: &Path) -> Result<i64> {
    let (key, native) = reader(root, home)?;
    Ok(open(root)?.query_row(
        &format!("SELECT coalesce(sum(revision),0) FROM worktree_requests r WHERE {VISIBLE}"),
        params![key, native],
        |r| r.get(0),
    )?)
}

pub(super) fn request_exists(root: &Path, home: &Path, id: &str) -> Result<bool> {
    let (key, native) = reader(root, home)?;
    Ok(open(root)?.query_row(&format!("SELECT EXISTS(SELECT 1 FROM worktree_requests r WHERE {VISIBLE} AND external_request_id=?3)"),
        params![key,native,uuid::Uuid::parse_str(id)?.to_string()],|r|r.get(0))?)
}

pub(super) fn lookup(root: &Path, home: &Path, id: &str, logical: &str) -> Result<Option<Value>> {
    let id = uuid::Uuid::parse_str(id)?.to_string();
    let mut db = open(root)?;
    let (key, native) = reader(root, home)?;
    {
        let mut query = db.prepare(&format!(
            "SELECT result_json FROM worktree_requests r
            WHERE {VISIBLE} AND external_request_id=?3 AND logical_project_id=?4 LIMIT 2"
        ))?;
        let mut rows = query.query(params![key, native, id, logical])?;
        if let Some(row) = rows.next()? {
            let value = serde_json::from_str(&row.get::<_, String>(0)?)?;
            ensure!(rows.next()?.is_none(), "ambiguous worktree request");
            return Ok(Some(value));
        }
    }
    if db.query_row("SELECT EXISTS(SELECT 1 FROM worktree_requests WHERE source_scope_key=? AND external_request_id=? AND engine_receipt_json IS NULL)",params![key,id],|r|r.get::<_,bool>(0))?{return Ok(None)}
    let dir = home.join("worktree-requests");
    if !dir.try_exists()? {
        return Ok(None);
    }
    ensure!(dir.symlink_metadata()?.is_dir(), "unsafe worktree catalog");
    let Some(bytes) = storage::read_bytes(&dir.join(format!("{id}.json")))? else {
        return Ok(None);
    };
    ensure!(bytes.len() <= 1024 * 1024, "LIMIT_EXCEEDED");
    let row: Value = serde_json::from_slice(&bytes)?;
    ensure!(
        row["requestId"] == id && row["state"].is_string(),
        "invalid worktree record"
    );
    import(&mut db, home, &key, vec![row])?;
    load(&db, &key, &id, logical)
}

pub(crate) fn record(root: &Path, home: &Path, id: &str, logical: &str) -> Result<Value> {
    lookup(root, home, id, logical)?.context("RESOURCE_UNAVAILABLE")
}

pub(crate) fn operations(root: &Path, home: &Path) -> Result<Vec<Value>> {
    let mut db = open(root)?;
    let (key, native) = reader(root, home)?;
    if home.join("worktree-requests").try_exists()? {
        let known=db.prepare("SELECT external_request_id FROM worktree_requests WHERE source_scope_key=? AND engine_receipt_json IS NULL")?
          .query_map([&key],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<BTreeSet<_>>>()?;
        import(&mut db, home, &key, file_operations(home, &known)?)?;
    }
    let mut statement=db.prepare(&format!("SELECT result_json FROM worktree_requests r WHERE {VISIBLE} ORDER BY external_request_id,logical_project_id"))?;
    statement
        .query_map(params![key, native], |r| r.get::<_, String>(0))?
        .map(|row| Ok(serde_json::from_str(&row?)?))
        .collect()
}

pub(super) fn origin(home: &Path, v: &Value) -> Result<String> {
    if let Some(key) = v["domainScope"].as_str() {
        ensure!(key.starts_with("domain:"), "invalid domain scope");
        return Ok(key.to_owned());
    }
    scope(home)
}

pub(crate) fn persist(root: &Path, home: &Path, value: &mut Value) -> Result<()> {
    let mut db = open(root)?;
    let scope = origin(home, value)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let id = required(value, "requestId")?;
    uuid::Uuid::parse_str(id)?;
    let logical = required(value, "projectId")?;
    let expected = value["recordRevision"].as_u64().unwrap_or(0);
    let prior = load(&tx, &scope, id, logical)?;
    let actual = prior
        .as_ref()
        .and_then(|v| v["recordRevision"].as_u64())
        .unwrap_or(0);
    ensure!(
        actual == expected,
        "WORKTREE_RECORD_CONFLICT: original lifecycle changed; observe the original request"
    );
    if let Some(prior) = prior {
        ensure!(
            prior["deleted"] != true || prior == *value,
            "worktree removed"
        );
        if matches!(
            prior["deletion"]["status"].as_str(),
            Some("running" | "unknown")
        ) {
            ensure!(
                value["deletion"]["requestId"] == prior["deletion"]["requestId"]
                    && value["state"] == prior["state"],
                "worktree deletion pending"
            );
        }
    }
    let mut next = value.clone();
    next["recordRevision"] = json!(expected.checked_add(1).context("revision exhausted")?);
    // Keep Engine-only evidence out of the desktop contract.
    let receipt = next.as_object_mut().unwrap().remove("engineReceipt");
    let held = next.as_object_mut().unwrap().remove("heldFirstSend");
    let tail = next.as_object_mut().unwrap().remove("setupOutputTail");
    write(&tx, &scope, &next, false, receipt.as_ref())?;
    if held.is_some() || tail.is_some() {
        tx.execute("UPDATE worktrees SET held_first_send_json=CASE WHEN ? THEN ? ELSE held_first_send_json END,
            setup_output_tail=CASE WHEN ? THEN ? ELSE setup_output_tail END
            WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=?",
            params![held.is_some(),held.filter(|v|!v.is_null()).map(|v|v.to_string()),tail.is_some(),tail.as_ref().and_then(Value::as_str),scope,logical,id])?;
    }
    tx.commit()?;
    *value = next;
    Ok(())
}

fn write(
    db: &Connection,
    key: &str,
    v: &Value,
    imported: bool,
    receipt: Option<&Value>,
) -> Result<()> {
    let request = required(v, "requestId")?;
    let logical = required(v, "projectId")?;
    let now = chrono::Utc::now().timestamp_millis();
    let status = match v["state"].as_str() {
        Some("cancelled") => "cancelled",
        Some("failed") => "failed",
        Some("unknown") => "unknown",
        Some("creating") => "pending",
        _ => "created",
    };
    let revision = i64::try_from(v["recordRevision"].as_u64().unwrap_or(0))?;
    db.execute("INSERT INTO worktree_requests(source_scope_key,logical_project_id,external_request_id,params_digest,uses_source,status,revision,engine_receipt_json,result_json,created_at_ms,updated_at_ms)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_scope_key,logical_project_id,external_request_id) DO UPDATE SET
        status=excluded.status,revision=excluded.revision,engine_receipt_json=coalesce(excluded.engine_receipt_json,engine_receipt_json),
        result_json=excluded.result_json,updated_at_ms=excluded.updated_at_ms",
        params![key,logical,request,storage::digest(&serde_json::to_vec(&v["parameters"])?),v["usesSource"]==true,status,revision,receipt.map(Value::to_string),v.to_string(),now,now])?;
    let r = &v["record"];
    let (Some(path), Some(target), Some(branch), Some(base)) = (
        r["directory"].as_str(),
        r["target"].as_str(),
        r["branch"].as_str(),
        r["base"].as_str(),
    ) else {
        return Ok(());
    };
    let state = if v["deleted"] == true {
        "removed"
    } else if matches!(
        v["deletion"]["status"].as_str(),
        Some("running" | "unknown")
    ) {
        "deleting"
    } else if matches!(status, "pending" | "unknown") {
        "provisioning"
    } else {
        "active"
    };
    let tree:Option<String>=db.query_row("SELECT worktree_id FROM worktree_requests WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=?",params![key,logical,request],|r|r.get(0))?;
    let tree = if let Some(tree) = tree {
        tree
    } else {
        let tree = uuid::Uuid::new_v4().to_string();
        let slot: Option<i64> = db.query_row(
            "WITH RECURSIVE slots(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM slots WHERE i<64)
            SELECT min(i) FROM slots WHERE NOT EXISTS(SELECT 1 FROM worktrees WHERE slot_index=i)",
            [],
            |r| r.get(0),
        )?;
        let info = receipt.unwrap_or(&Value::Null);
        let managed = !imported && info["managed"] == true;
        db.execute("INSERT INTO worktrees(worktree_id,source_scope_key,logical_project_id,external_request_id,source_root,worktree_path,base_ref,base_commit,branch_name,branch_created_oid,branch_managed,slot_index,copied_files_json,skipped_files_json,created_at_ms,updated_at_ms)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",params![tree,key,logical,request,target,path,info["baseRef"].as_str().or(r["sourceRef"].as_str()),base,branch,base,managed,slot,
                info.get("copiedFiles").map(Value::to_string).unwrap_or_else(||"[]".into()),info.get("skippedFiles").map(Value::to_string).unwrap_or_else(||"[]".into()),now,now])?;
        db.execute("UPDATE worktree_requests SET worktree_id=? WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=?",params![tree,key,logical,request])?;
        tree
    };
    let setup = &v["setup"];
    let setup_state = match setup["status"].as_str() {
        Some("running" | "unknown") => "running",
        Some("succeeded") => "succeeded",
        Some("failed") => "failed",
        Some("cancelled") => "cancelled",
        _ => "none",
    };
    db.execute("UPDATE worktrees SET lifecycle_state=?,execution_project_id=coalesce(?,execution_project_id),slot_index=CASE WHEN ?='removed' THEN NULL ELSE slot_index END,
       environment_id=?,setup_state=?,setup_request_id=?,setup_process_id=?,setup_exit_code=?,delete_receipt_json=?,updated_at_ms=? WHERE worktree_id=? AND logical_project_id=?",
       params![state,v["executionProjectId"].as_str(),state,v["environment"]["id"].as_str(),setup_state,setup["requestId"].as_str(),setup["processId"].as_str(),setup["exitCode"].as_i64(),v.get("deletion").map(Value::to_string),now,tree,logical])?;
    Ok(())
}

pub(super) fn evidence(root: &Path, home: &Path, v: &Value) -> Result<Value> {
    let db = open(root)?;
    let info:Option<String>=db.query_row("SELECT engine_receipt_json FROM worktree_requests WHERE source_scope_key=? AND logical_project_id=? AND external_request_id=?",params![origin(home,v)?,required(v,"projectId")?,required(v,"requestId")?],|r|r.get(0))?;
    Ok(info
        .map(|v| serde_json::from_str(&v))
        .transpose()?
        .unwrap_or_else(|| json!({})))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_native_readers_see_domain_checkouts_without_command_receipts() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path();
        let home = root.join("workbench/native");
        let other = root.join("other");
        let id = uuid::Uuid::new_v4().to_string();
        let command = uuid::Uuid::new_v4().to_string();
        let mut v = json!({"domainScope":"domain:test:p","requestId":id,"projectId":"p","kind":"checkout","state":"creating"});
        persist(root, &home, &mut v)?;
        open(root)?.execute("INSERT INTO worktree_requests(source_scope_key,logical_project_id,external_request_id,params_digest,status,result_json,created_at_ms,updated_at_ms) VALUES('domain:test:p','p',?,'x','created','{}',0,0)",[&command])?;
        assert_eq!(operations(root, &home)?, vec![v.clone()]);
        assert_eq!(record(root, &home, &id, "p")?, v);
        assert!(lookup(root, &home, &command, "p")?.is_none());
        assert!(operations(root, &other)?.is_empty());
        assert!(lookup(root, &other, &id, "p")?.is_none());
        assert_eq!(catalog_revision(root, &home)?, 1);
        assert_eq!(catalog_revision(root, &other)?, 0);
        Ok(())
    }

    #[test]
    fn composite_ids_reentrant_import_and_slots() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let a = root.join("a");
        let b = root.join("b");
        let dir = a.join("worktree-requests");
        storage::private_dir(&dir)?;
        storage::private_dir(&b)?;
        let id = uuid::Uuid::new_v4().to_string();
        let old = json!({"projectId":"p","requestId":id,"state":"created","recordRevision":9,"record":{"directory":root.join("old"),"target":root,"base":"base","branch":"wt-0123456789ab"}});
        storage::write(&dir.join(format!("{id}.json")), &old)?;
        assert_eq!(operations(&root, &a)?, vec![old.clone()]);
        let mut current = record(&root, &a, &id, "p")?;
        current["intent"] = json!("cancel");
        persist(&root, &a, &mut current)?;
        assert_eq!(operations(&root, &a)?, vec![current]);
        for (home, logical) in [(&a, "q"), (&b, "p")] {
            let mut v =
                json!({"projectId":logical,"requestId":id,"state":"created","usesSource":true});
            persist(&root, home, &mut v)?;
            assert_eq!(record(&root, home, &id, logical)?, v);
        }
        let db = open(&root)?;
        assert_eq!(
            db.query_row("SELECT count(*) FROM worktree_requests", [], |r| r
                .get::<_, i64>(0))?,
            3
        );
        assert!(
            !db.query_row("SELECT branch_managed FROM worktrees", [], |r| r
                .get::<_, bool>(0))?
        );
        for i in 0..64 {
            let mut v = json!({"projectId":"p","requestId":uuid::Uuid::new_v4().to_string(),"state":"created","record":{"directory":root.join(i.to_string()),"target":root,"base":"base","branch":format!("test-{i}")}});
            persist(&root, &a, &mut v)?;
        }
        let counts = db.query_row(
            "SELECT count(*),count(slot_index),count(distinct slot_index) FROM worktrees",
            [],
            |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            },
        )?;
        assert_eq!(counts, (65, 64, 64));
        Ok(())
    }

    #[test]
    fn worktree_scheduling_prefers_imported_sql_and_never_recreates_removed_checkout() -> Result<()>
    {
        let root = tempfile::tempdir()?;
        let host = crate::server::schedules::tests::fixture(root.path());
        let registration = host.registrations().remove(0);
        let home = host.home.join("workbench/native");
        let dir = home.join("worktree-requests");
        storage::private_dir(&dir)?;
        storage::write(
            &host.home.join("host/cutover-v2.json"),
            &json!({"phase":"committed","version":2,"host_owner_id":uuid::Uuid::new_v4()}),
        )?;
        let id = uuid::Uuid::new_v4().to_string();
        let path = dir.join(format!("{id}.json"));
        let mut old = json!({"projectId":"parent","executionProjectId":registration.project_id,
        "requestId":id,"state":"created","record":{"directory":registration.workspace,
        "target":host.home,"base":"base","branch":"branch"}});
        storage::write(&path, &old)?;
        operations(&host.home, &home)?;
        old["deleted"] = json!(true);
        storage::write(&path, &old)?;
        host.registry.assert_scheduling_available(&registration)?;
        let db = open(&host.home)?;
        for state in ["deleting", "removed"] {
            assert_eq!(
                db.execute(
                    "UPDATE worktrees SET lifecycle_state=? WHERE external_request_id=?",
                    params![state, id]
                )?,
                1
            );
            if state == "removed" {
                std::fs::remove_dir(&registration.workspace)?;
            }
            old["deleted"] = json!(false);
            storage::write(&path, &old)?;
            assert!(
                host.registry
                    .assert_scheduling_available(&registration)
                    .is_err()
            );
            assert!(
                crate::server::worktree_catalog::lifecycle::allow_activation(
                    &host,
                    &registration.project_id
                )
                .is_err()
            );
        }
        assert!(!registration.workspace.exists());
        Ok(())
    }
}
