use super::*;

fn anchor(home: &Path) -> Anchor {
    Anchor {
        home: home.into(),
        target_host_id: Uuid::new_v4(),
        target_generation: Uuid::new_v4(),
        request_id: Uuid::new_v4(),
        pid: std::process::id(),
        process_instance: format!("{}@fixture", std::process::id()),
        intent: Intent::StopHost,
        strategy: StopStrategy::IfIdle,
        update: None,
    }
}

fn status(profile: Option<PathBuf>) -> Request {
    Request {
        command: Command::Status,
        profile,
        expected: None,
        request_id: None,
        update: None,
        timeout: Duration::from_secs(2),
    }
}

#[tokio::test]
async fn offline_receipt_requires_named_lock_and_original_generation() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    let item = anchor(&home);
    Writer::acquire(&home)
        .await?
        .save(std::slice::from_ref(&item))?;
    let lock = crate::service_run::acquire_host_lock(&home, false)
        .await?
        .unwrap();
    storage::write(&home.join("host/identity.json"), &item.target_host_id)?;
    let path = wire::operation_path(&home, &item.request_id.to_string());
    storage::private_dir(path.parent().unwrap())?;
    let mut record = json!({"receipt":{"version":1,"requestId":item.request_id,
        "hostId":item.target_host_id,"generation":item.target_generation,"strategy":"ifIdle",
        "state":"blocked","hostBlocked":true,"projects":[]}});
    storage::write(&path, &record)?;
    let busy = execute(&home, status(None)).await;
    assert_eq!(busy["outcome"], "UNKNOWN");
    assert_eq!(busy["requestId"], json!(item.request_id));
    assert!(busy["receipt"].is_null());
    drop(lock);
    assert_eq!(execute(&home, status(None)).await["outcome"], "blocked");
    record["receipt"]["generation"] = json!(Uuid::new_v4());
    storage::write(&path, &record)?;
    assert_eq!(execute(&home, status(None)).await["outcome"], "UNKNOWN");
    let another = Uuid::new_v4();
    let result = execute(
        &home,
        Request {
            request_id: Some(another),
            ..status(None)
        },
    )
    .await;
    assert_eq!(result["requestId"], json!(another));
    assert!(result["operation"].is_null());
    assert_eq!(anchor::pending(&home)?, vec![item]);
    Ok(())
}

#[tokio::test]
async fn interrupted_restart_import_preserves_original_ids_and_never_applies() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    let profile = root.path().join("profile");
    storage::private_dir(&profile)?;
    let path = profile.join("host-intents.json");
    let item = anchor(&home);
    let prepare_id = Uuid::new_v4();
    let old = json!({"version":1,"pending":[{"kind":"stopHost","requestId":item.request_id,
        "home":home,"hostId":item.target_host_id,"generation":item.target_generation,
        "strategy":"ifIdle","pid":item.pid,"processInstance":item.process_instance,
        "update":{"version":"0.2.0","digest":"a".repeat(64),"prepareId":prepare_id,"action":"prepare"}}]});
    storage::write(&path, &old)?;
    storage::private_dir(&home.join("host/operations"))?;
    storage::open_private(&home.join("host.lock"), true)?;
    storage::write(&home.join("host/identity.json"), &item.target_host_id)?;
    for _ in 0..2 {
        let result = execute(&home, status(Some(profile.clone()))).await;
        assert_eq!(result["outcome"], "UNKNOWN");
        assert_eq!(result["requestId"], json!(item.request_id));
        assert_eq!(result["targetGeneration"], json!(item.target_generation));
        assert!(!path.exists());
        let saved = anchor::pending(&home)?;
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].update.as_ref().unwrap().prepare_id, prepare_id);
    }
    let prepared = json!({"receipt":{"version":1,"requestId":prepare_id,"method":"host.update",
        "action":"prepare","hostId":item.target_host_id,"generation":item.target_generation,
        "targetVersion":"0.2.0","state":"prepared"}});
    storage::write(
        &wire::operation_path(&home, &prepare_id.to_string()),
        &prepared,
    )?;
    let result = execute(&home, status(None)).await;
    assert_eq!(result["outcome"], "blocked");
    assert!(!wire::operation_path(&home, &item.request_id.to_string()).exists());
    Ok(())
}

#[tokio::test]
async fn conflicting_import_is_preserved_and_does_not_replace_pending_target() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    let item = anchor(&home);
    let writer = Writer::acquire(&home).await?;
    writer.save(std::slice::from_ref(&item))?;
    let path = root.path().join("host-intents.json");
    let old = json!({"version":1,"pending":[{"kind":"stopHost","requestId":item.request_id,
        "home":home,"hostId":item.target_host_id,"generation":Uuid::new_v4(),
        "strategy":"ifIdle","pid":item.pid,"processInstance":item.process_instance}]});
    storage::write(&path, &old)?;
    assert!(writer.import(root.path()).is_err());
    assert_eq!(storage::read::<Value>(&path)?, old);
    assert_eq!(anchor::pending(&home)?, vec![item]);
    Ok(())
}
