use super::*;
use fs2::FileExt;
use serde_json::json;

#[test]
fn staged_import_retries_and_does_not_replay_legacy_files() -> Result<()> {
    for version in [1, 2] {
        let tmp = tempfile::tempdir()?;
        let home = tmp.path().canonicalize()?;
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        lock.try_lock_exclusive()?;
        let dir = home.join("host");
        storage::private_dir(&dir)?;
        let project = home.join("data");
        storage::private_dir(&project.join("desktop/task-ledger"))?;
        let leaf = b"task body";
        let digest = storage::digest(leaf);
        fs::write(project.join("desktop/task-ledger").join(&digest), leaf)?;
        storage::write(
            &project.join("desktop/task-mode.json"),
            &json!({"version":3,"tasks":{},"receipts":[]}),
        )?;
        storage::private_dir(&dir.join("projects"))?;
        let alias = home.join("alias");
        std::os::unix::fs::symlink(&project, &alias)?;
        let reg = crate::ProjectRegistration {
            project_id: "project".into(),
            workspace: home.join("workspace"),
            data_dir: alias,
            source: crate::ProjectSource::Cli,
            default_binding: false,
        };
        let file = dir
            .join("projects")
            .join(format!("{}.json", storage::digest(b"project")));
        storage::write(&file, &reg)?;
        let source = Connection::open(dir.join("schedules.db"))?;
        source.execute_batch(include_str!("../schedule_store/schema.sql"))?;
        source.execute_batch(&format!("PRAGMA application_id=0x41524C53; PRAGMA user_version={version}; INSERT INTO project_schedule_controls VALUES('project',1,0,NULL,42)"))?;
        drop(source);
        let domains = Connection::open(dir.join("domains.db"))?;
        domains.execute_batch(include_str!("domains.sql"))?;
        domains.execute_batch(
            "CREATE TABLE nsh_browser(key TEXT, payload BLOB); INSERT INTO nsh_browser VALUES('view',x'00'); INSERT INTO domain_bookmarks VALUES('project','bm','src/lib.rs',1,'label','note',1,1)",
        )?;
        drop(domains);
        fs::write(dir.join("host.db.tmp"), b"interrupted")?;
        fs::write(dir.join("host.db.tmp-wal"), b"interrupted")?;
        assert!(!activate(&home, &lock)?);
        let backup = fs::read_dir(dir.join("backups"))?.next().unwrap()?.path();
        assert!(
            backup
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("pre-host-db-")
        );
        assert_eq!(
            fs::read(backup.join("schedules.db"))?,
            fs::read(dir.join("schedules.db"))?
        );
        assert!(!dir.join("host.db.tmp").exists());
        let db = open(&dir)?;
        assert_schedule_v2(&db)?;
        assert_eq!(
            db.query_row("SELECT key FROM nsh_browser", [], |r| r.get::<_, String>(0))?,
            "view"
        );
        assert_eq!(
            db.query_row(
                "SELECT suppressed FROM project_schedule_controls",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            1
        );
        assert_eq!(
            db.query_row("SELECT label FROM domain_bookmarks", [], |r| r
                .get::<_, String>(0))?,
            "label"
        );
        assert_eq!(
            db.query_row(
                "SELECT payload FROM task_ledger WHERE digest=? AND project=?",
                rusqlite::params![digest, project.as_os_str().as_encoded_bytes()],
                |r| r.get::<_, Vec<u8>>(0)
            )?,
            leaf
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM projects", [], |r| r.get::<_, i64>(0))?,
            1
        );
        db.execute("DELETE FROM domain_bookmarks", [])?;
        drop(db);
        fs::write(file, b"changed legacy")?;
        assert!(!activate(&home, &lock)?);
        assert_eq!(
            open(&dir)?.query_row("SELECT count(*) FROM domain_bookmarks", [], |r| r
                .get::<_, i64>(0))?,
            0
        );
        assert_eq!(fs::read_dir(dir.join("backups"))?.count(), 1);
    }
    Ok(())
}

#[test]
fn plain_text_swarm_plan_survives_domain_check() -> Result<()> {
    let root = tempfile::tempdir()?;
    let dir = root.path().join("host");
    let db = open(&dir)?;
    db.execute_batch("INSERT INTO swarms(swarm_id,logical_project_id,store_binding,parent_thread_id,title,status,plan_json,host_generation,created_at_ms,updated_at_ms) VALUES('s','p','b','t','review','open','Review files','g',1,1)")?;
    assert!(check_domains(&dir)?.is_empty());
    db.execute("UPDATE swarms SET plan_json=x'FF'", [])?;
    assert_eq!(check_domains(&dir)?, ["swarm"]);
    Ok(())
}

#[test]
fn domain_failures_do_not_replace_the_database() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let dir = tmp.path().join("host");
    let db = open(&dir)?;
    assert!(check_domains(&dir)?.is_empty());
    db.execute_batch(
        "INSERT INTO projects VALUES('p.json',x'7B7D',1);
    INSERT INTO domain_bookmarks VALUES('project','bad','file',1,'label','note',1,-1);
    DROP TABLE swarm_members; DROP TABLE swarm_messages; DROP TABLE scheduled_tasks",
    )?;
    assert_eq!(check_domains(&dir)?, ["bookmarks", "swarm"]);
    assert!(domain(&dir, "schedules").is_err());
    assert_eq!(
        db.query_row("SELECT name FROM projects", [], |r| r.get::<_, String>(0))?,
        "p.json"
    );
    assert!(!dir.join("backups").exists());
    Ok(())
}

#[test]
fn offline_reads_switch_to_published_rows_without_merging_namespaces() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let home = tmp.path().canonicalize()?;
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    lock.try_lock_exclusive()?;
    let dir = home.join("host");
    let kinds = ["operations", "journals/operations", "journals/records"];
    for kind in kinds {
        let folder = dir.join(kind);
        storage::private_dir(&folder)?;
        let file = folder.join("same.json");
        storage::write(&file, &kind)?;
        assert_eq!(crate::records::read::<String>(&file)?, kind);
        assert_eq!(crate::records::list(&folder)?, [file]);
    }
    assert!(!dir.join("host.db").exists());
    assert!(!activate(&home, &lock)?);
    let backup = fs::read_dir(dir.join("backups"))?.next().unwrap()?.path();
    for kind in kinds {
        let folder = dir.join(kind);
        let file = folder.join("same.json");
        assert_eq!(
            fs::read(backup.join(kind).join("same.json"))?,
            fs::read(&file)?
        );
        storage::write(&file, &"retired")?;
        storage::write(&folder.join("stale.json"), &"unpublished")?;
        assert_eq!(crate::records::read::<String>(&file)?, kind);
        assert_eq!(crate::records::list(&folder)?, [file]);
        assert!(crate::records::optional::<String>(&folder.join("stale.json"))?.is_none());
    }
    Ok(())
}

fn assert_schedule_v2(db: &Connection) -> Result<()> {
    assert_eq!(
        db.query_row(
            "SELECT value FROM meta WHERE key='schedules_feature_version'",
            [],
            |r| r.get::<_, String>(0)
        )?,
        "2"
    );
    db.prepare("SELECT tracking_generation, window_closes_at_s, injected_turn_id FROM scheduled_tasks, scheduled_task_runs, schedule_postbacks INDEXED BY idx_schedule_postbacks_thread")?;
    Ok(())
}

#[test]
fn upgrade_existing_host_before_returning_under_lock() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let home = tmp.path().canonicalize()?;
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    lock.try_lock_exclusive()?;
    let dir = home.join("host");
    storage::private_dir(&dir)?;
    let db = Connection::open(dir.join("host.db"))?;
    db.execute_batch(include_str!("schema.sql"))?;
    db.execute_batch(include_str!("../schedule_store/schema.sql"))?;
    db.execute_batch("INSERT INTO cutover_state VALUES(1,0); INSERT INTO meta VALUES('schedules_feature_version','1')")?;
    drop(db);
    for _ in 0..2 {
        assert!(!activate(&home, &lock)?);
        assert_schedule_v2(&open(&dir)?)?;
    }
    Ok(())
}

#[test]
fn credentials_upgrade_secures_database_and_live_wal_files() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let home = tmp.path();
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    let dir = home.join("host");
    activate(home, &lock)?;
    let path = dir.join("host.db");
    assert_eq!(dir.metadata()?.mode() & 0o777, 0o700);
    assert_eq!(path.metadata()?.mode() & 0o777, 0o600);
    open(&dir)?.execute_batch("DROP TABLE credentials; DROP TABLE credential_migrations;")?;
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644))?;
    assert!(open(&dir).is_err());
    activate(home, &lock)?;
    let db = open(&dir)?;
    db.execute(
        "INSERT INTO credentials VALUES ('entry','slot','provider_api_key',x'01',42)",
        [],
    )?;
    for suffix in ["", "-wal", "-shm"] {
        assert_eq!(
            dir.join(format!("host.db{suffix}")).metadata()?.mode() & 0o777,
            0o600
        );
    }
    Ok(())
}
