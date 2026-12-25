use super::*;

fn fixture() -> Result<(tempfile::TempDir, Roots, PathBuf)> {
    let temp = tempfile::tempdir_in("/tmp")?;
    let base = temp.path().canonicalize()?;
    let roots = Roots {
        default: base.join(".areal"),
        long: base.join("old"),
        short: base.join(".areal/spaces"),
    };
    let home = roots.short.join("0123456789abcdef");
    for dir in [&roots.long, &home] {
        storage::private_dir(dir)?;
    }
    storage::write_bytes(&roots.long.join("active.json"), b"damaged")?;
    Ok((temp, roots, home))
}

#[tokio::test]
async fn busy_or_unproved_old_owner_never_publishes_cutover() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    lock.try_lock_exclusive()?;
    assert!(roots.retire().await.is_err());
    drop(lock);
    storage::private_dir(&home.join("host"))?;
    storage::write(
        &home.join("host/service-run.json"),
        &json!({"active":false}),
    )?;
    assert!(roots.retire().await.is_err());
    storage::write(&home.join("host/service-install.json"), &json!({}))?;
    assert!(
        roots
            .retire()
            .await
            .unwrap_err()
            .to_string()
            .contains("managed")
    );
    assert!(roots.pending()?);
    assert_eq!(fs::read(roots.long.join("active.json"))?, b"damaged");
    assert!(!roots.receipt().exists());
    assert!(storage::open_private(&home.join("host.lock"), false).is_ok());
    Ok(())
}

#[tokio::test]
async fn external_store_lease_and_alias_are_not_treated_as_clean() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let external = roots.default.parent().unwrap().join("data");
    storage::private_dir(&external)?;
    let lock = storage::open_private(&external.join("owner.lock"), true)?;
    lock.try_lock_exclusive()?;
    let path = home.join("host/projects");
    storage::private_dir(&path)?;
    let mut project = ProjectRegistration {
        project_id: "p".into(),
        workspace: roots.long.join("work"),
        data_dir: external.clone(),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    };
    storage::write(&path.join("p.json"), &project)?;
    assert!(Locks::default().projects(&home).is_err());
    drop(lock);
    Locks::default().projects(&home)?;
    project.data_dir = roots.long.join("alias");
    std::os::unix::fs::symlink(&external, &project.data_dir)?;
    storage::write(&path.join("p.json"), &project)?;
    assert!(Locks::default().projects(&home).is_err());
    assert!(roots.pending()?);
    Ok(())
}

#[test]
fn replacing_named_lock_invalidates_exclusion() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let path = home.join("host.lock");
    let mut locks = Locks::default();
    locks.take(path.clone(), true)?;
    fs::rename(&path, home.join("old.lock"))?;
    storage::open_private(&path, true)?;
    assert!(locks.take(path, true).is_err());
    assert!(locks.check().is_err());
    assert!(roots.pending()?);
    Ok(())
}

#[tokio::test]
async fn unsafe_root_or_interrupted_backup_keeps_active_and_original_bytes() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let file = home.join("schedule");
    fs::write(&file, b"paused")?;
    let socket = home.join("live.sock");
    let _listener = std::os::unix::net::UnixListener::bind(&socket)?;
    assert!(roots.retire().await.is_err());
    assert_eq!(fs::read(&file)?, b"paused");
    assert!(storage::open_private(&home.join("host.lock"), false).is_ok());
    fs::remove_file(socket)?;
    std::os::unix::fs::symlink(&home, roots.short.join("alias"))?;
    assert!(roots.retire().await.is_err());
    assert_eq!(fs::read(roots.long.join("active.json"))?, b"damaged");
    assert!(!roots.receipt().exists());
    Ok(())
}

#[tokio::test]
async fn retirement_reuses_project_locks_across_cleanly_stopped_homes() -> Result<()> {
    let (_temp, roots, old) = fixture()?;
    let base = roots.default.parent().unwrap();
    let data = base.join("shared");
    let workspace = base.join("work");
    storage::private_dir(&data)?;
    storage::private_dir(&workspace)?;
    for name in ["service.lock", "owner.lock"] {
        storage::open_private(&data.join(name), true)?;
    }
    tokio::task::LocalSet::new().run_until(async {
        for home in [&old, &roots.default] {
            let task = tokio::task::spawn_local(crate::server::run_local_mode(
                crate::RunOptions { home: home.clone(), bin_dir: base.to_owned() },
                false, false,
            ));
            let client = loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client;
                }
                ensure!(!task.is_finished(), "fixture Host exited before registration");
                tokio::task::yield_now().await;
            };
            client.register(&Uuid::new_v4().to_string(), ProjectRegistration {
                project_id: "shared".into(),
                workspace: workspace.clone(),
                data_dir: data.clone(),
                source: crate::ProjectSource::Cli,
                default_binding: false,
            }).await?;
            client.stop(&Uuid::new_v4().to_string(), &client.identity().generation, StopStrategy::IfIdle).await?;
            assert!(matches!(task.await??, crate::HostExit::Stopped));
            // 登记本身只创建启动锁，补上已停服务及匹配的清理证明。
            let id = &storage::digest(data.as_os_str().as_encoded_bytes())[..24];
            let dir = storage::registry(home, id)?;
            let service: areal_protocol::service::Service = serde_json::from_value(json!({
                "protocolVersion":1,"serviceId":id,"generation":Uuid::new_v4(),
                "workspace":workspace,"dataDir":data,"configFingerprint":"fixture",
                "owner":{"kind":"host","hostId":client.identity().host_id,"generation":client.identity().generation},
                "endpoint":"","webUrl":"","authFile":dir.join("auth.json"),
                "logFile":dir.join("log"),"hostPid":1,"corePid":1,"state":"stopped"
            }))?;
            storage::write(&dir.join("service.json"), &service)?;
            storage::write(&dir.join("cleanup.json"), &storage::CleanupReceipt {
                version: crate::VERSION, identity: service.identity, owner: service.owner,
                components: Default::default(), cleanup_confirmed: true,
            })?;
        }
        Ok::<_, anyhow::Error>(())
    }).await?;
    let result = roots.retire().await?;
    assert_eq!(result["status"], "ready");
    assert!(!roots.pending()?);
    fs::set_permissions(old.join("host"), Permissions::from_mode(0o700))?;
    Ok(())
}
