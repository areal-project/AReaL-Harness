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
    crate::records::write(&path, &record)?;
    let busy = execute(&home, status(None)).await;
    assert_eq!(busy["outcome"], "UNKNOWN");
    assert_eq!(busy["requestId"], json!(item.request_id));
    assert!(busy["receipt"].is_null());
    drop(lock);
    assert_eq!(execute(&home, status(None)).await["outcome"], "blocked");
    record["receipt"]["generation"] = json!(Uuid::new_v4());
    crate::records::write(&path, &record)?;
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
    let preview = execute(&home, status(Some(profile.clone()))).await;
    assert_eq!(preview["requestId"], json!(item.request_id));
    assert_eq!(storage::read::<Value>(&path)?, old);
    assert!(anchor::pending(&home)?.is_empty());
    for _ in 0..2 {
        let result = execute(
            &home,
            Request {
                request_id: Some(item.request_id),
                ..status(Some(profile.clone()))
            },
        )
        .await;
        assert_eq!(result["outcome"], "blocked");
        assert_eq!(result["settled"], true);
        assert_eq!(result["requestId"], json!(item.request_id));
        assert_eq!(result["targetGeneration"], json!(item.target_generation));
        assert!(!path.exists());
        let saved = anchor::pending(&home)?;
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].update.as_ref().unwrap().prepare_id, prepare_id);
    }
    let mut prepared = json!({"receipt":{"version":1,"requestId":prepare_id,"method":"host.update",
        "action":"prepare","hostId":item.target_host_id,"generation":item.target_generation,
        "targetVersion":"0.2.0","state":"prepared"}});
    crate::records::write(
        &wire::operation_path(&home, &prepare_id.to_string()),
        &prepared,
    )?;
    let result = execute(&home, status(None)).await;
    assert_eq!(result["outcome"], "blocked");
    prepared["receipt"]["state"] = json!("blocked");
    prepared["receipt"]["blocker"] = json!({"reason":"offerExpired"});
    let path = wire::operation_path(&home, &prepare_id.to_string());
    crate::records::write(&path, &prepared)?;
    let result = execute(&home, status(None)).await;
    assert_eq!(result["blocker"]["reason"], "offerExpired");
    prepared["receipt"]["generation"] = json!(Uuid::new_v4());
    crate::records::write(&path, &prepared)?;
    assert_eq!(execute(&home, status(None)).await["outcome"], "UNKNOWN");
    crate::records::fixture::remove(&path);
    let mut settle = install_probe();
    if let Command::Settle { check_only, .. } = &mut settle.command {
        *check_only = false;
    }
    assert_eq!(execute(&home, settle).await["readiness"], "offline");
    assert!(anchor::pending(&home)?.is_empty());
    assert!(anchor::previous(&home, item.request_id)?.is_some());
    assert!(
        crate::records::modified(&wire::operation_path(&home, &item.request_id.to_string()))?
            .is_none()
    );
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

fn install_probe() -> Request {
    Request {
        command: Command::Settle {
            intent: Intent::PrepareInstall,
            strategy: StopStrategy::IfIdle,
            check_only: true,
            verify_runtime: false,
        },
        ..status(None)
    }
}

#[tokio::test]
async fn probes_never_create_a_home_or_mistake_a_starting_owner_for_absence() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = root.path().join("absent");
    for mut request in [status(None), install_probe()] {
        let path = root.path().join("host-intents.json");
        storage::write(&path, &json!({"version":1,"pending":[]}))?;
        request.profile = Some(root.path().to_owned());
        let plain = matches!(request.command, Command::Status);
        assert_eq!(execute(&home, request).await["readiness"], "offline");
        assert_eq!(path.exists(), plain);
        assert!(!home.exists());
    }
    let home = storage::prepare_host_home(&home)?;
    for with_directory in [false, true] {
        if with_directory {
            storage::private_dir(&home.join("host"))?;
        }
        for request in [status(None), install_probe()] {
            assert_eq!(execute(&home, request).await["readiness"], "offline");
            assert!(!home.join("host.lock").exists());
        }
        let lock = crate::service_run::acquire_host_lock(&home, false)
            .await?
            .unwrap();
        for request in [status(None), install_probe()] {
            let result = execute(&home, request).await;
            assert_eq!(result["outcome"], "UNKNOWN");
            assert_eq!(result["readiness"], "blocked");
        }
        drop(lock);
        std::fs::remove_file(home.join("host.lock"))?;
        assert!(!home.join("host/lifecycle.lock").exists());
    }
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn socket_closed_stop_waits_for_publication_and_named_lock_release() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    let item = anchor(&home);
    storage::private_dir(&home.join("host/operations"))?;
    let lock = crate::service_run::acquire_host_lock(&home, false)
        .await?
        .unwrap();
    storage::write(&home.join("host/identity.json"), &item.target_host_id)?;
    let recovery = recover_dispatch(&item);
    tokio::pin!(recovery);
    // 无 socket，命名锁仍忙。第一次核查必须挂起，不能提前返回或重发停止。
    tokio::select! {
        biased;
        result = &mut recovery => panic!("premature settlement: {result:?}"),
        () = std::future::ready(()) => (),
    }
    crate::records::write(
        &wire::operation_path(&home, &item.request_id.to_string()),
        &json!({"receipt":{"version":1,"requestId":item.request_id,"hostId":item.target_host_id,
        "generation":item.target_generation,"state":"completed","strategy":"ifIdle","projects":[]}}),
    )?;
    storage::write(
        &home.join("host/service-run.json"),
        &json!({"active":false,"crashes":[],"crashLoopStopped":false,"lastExitKind":"clean",
        "lastCleanExitGeneration":item.target_generation,"lastCleanExitHostId":item.target_host_id}),
    )?;
    drop(lock);
    let result = recovery.await?;
    assert_eq!(result["outcome"], "stopped");
    assert_eq!(result["requestId"], json!(item.request_id));
    Ok(())
}

#[tokio::test]
async fn read_only_import_unlocks_before_the_first_rpc_and_preserves_refusals() -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    for mut request in [status(None), install_probe()] {
        let root = tempfile::tempdir()?;
        let home = storage::prepare_host_home(&root.path().join("home"))?;
        let item = anchor(&home);
        let dir = home.join("host");
        storage::private_dir(&dir)?;
        let socket = storage::control_socket(&dir)?;
        let listener = tokio::net::UnixListener::bind(&socket)?;
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
        storage::write(&dir.join("auth.json"), &"fixture")?;
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        let identity = crate::HostIdentity {
            version: VERSION,
            host_id: item.target_host_id.to_string(),
            generation: item.target_generation.to_string(),
            pid: item.pid,
            executable_version: "0.1.32".into(),
            socket_path: socket,
            auth_file: dir.join("auth.json"),
            executable_digest: None,
        };
        storage::write(
            &dir.join("auth-binding.json"),
            &crate::auth_binding::Binding::new(&identity, &lock, "fixture")?,
        )?;
        let path = root.path().join("host-intents.json");
        let old = json!({"version":1,"pending":[{"kind":"stopHost","requestId":item.request_id,
            "home":home,"hostId":item.target_host_id,"generation":item.target_generation,
            "strategy":"ifIdle","pid":item.pid,"processInstance":item.process_instance}]});
        storage::write(&path, &old)?;
        request.profile = Some(root.path().to_owned());
        if matches!(request.command, Command::Status) {
            request.request_id = Some(item.request_id);
        }
        {
            let probe = execute(
                &home,
                Request {
                    command: request.command,
                    request_id: request.request_id,
                    ..status(request.profile.clone())
                },
            );
            tokio::pin!(probe);
            tokio::select! {
                result = &mut probe => panic!("unexpected probe: {result}"),
                socket = listener.accept() => {
                    let _connection = socket?;
                    assert!(!path.exists());
                    let lock = storage::open_private(&dir.join("lifecycle.lock"), false)?;
                    lock.try_lock_exclusive()?;
                }
            }
        }
        drop(listener);
        std::fs::remove_file(identity.socket_path)?;
        storage::open_private(&home.join("host.lock"), true)?;
        storage::private_dir(&dir.join("operations"))?;
        storage::write(&dir.join("identity.json"), &item.target_host_id)?;
        crate::records::write(
            &wire::operation_path(&home, &item.request_id.to_string()),
            &json!({"receipt":{"version":1,"requestId":item.request_id,"hostId":item.target_host_id,
            "generation":item.target_generation,"state":"blocked","hostBlocked":true,"strategy":"ifIdle","projects":[]}}),
        )?;
        storage::write(&path, &old)?;
        let result = execute(&home, request).await;
        assert_eq!(result["outcome"], "blocked", "{result}");
        assert_eq!(result["requestId"], json!(item.request_id));
        assert_eq!(anchor::pending(&home)?, vec![item]);
        assert!(!path.exists());
    }
    Ok(())
}

#[tokio::test]
async fn writer_rejects_oversize_records_replaced_locks_and_untrusted_profiles() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    let writer = Writer::acquire(&home).await?;
    let mut items = [anchor(&home)];
    let length = serde_json::to_vec(&items)?.len();
    items[0]
        .process_instance
        .push_str(&"x".repeat(256 * 1024 - length - 1));
    writer.save(&items)?;
    assert_eq!(anchor::pending(&home)?, items);
    items[0].process_instance.push('x');
    assert!(writer.save(&items).is_err());
    assert!(anchor::pending(&home).is_ok());
    let profile = root.path().join("profile");
    storage::private_dir(&profile)?;
    let path = profile.join("host-intents.json");
    storage::write(&path, &json!({"version":1,"pending":[]}))?;
    let link = root.path().join("link");
    std::os::unix::fs::symlink(&profile, &link)?;
    assert!(writer.import(&link).is_err());
    assert!(writer.import(Path::new("relative")).is_err());
    let old = anchor::DesktopIntents::open(&profile)?.unwrap();
    std::fs::rename(&path, profile.join("backup"))?;
    storage::write(&path, &json!({"version":1,"pending":[]}))?;
    assert!(old.remove().is_err());
    assert!(path.exists());
    drop(writer);
    std::fs::hard_link(home.join("host/lifecycle.lock"), root.path().join("alias"))?;
    assert!(Writer::acquire(&home).await.is_err());
    Ok(())
}

#[tokio::test]
async fn offline_damaged_history_stays_unknown_without_import_or_absence() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    storage::private_dir(&home.join("host"))?;
    let profile = root.path().to_owned();
    for (path, source) in [
        (profile.join("host-intents.json"), "desktopIntents"),
        (home.join("host/lifecycle.json"), "pending"),
    ] {
        storage::write_bytes(&path, b"{")?;
        let view = execute(&home, status(Some(profile.clone()))).await;
        assert_eq!(view["warnings"][0]["source"], source, "{view}");
        assert_eq!(view["outcome"], "UNKNOWN");
        assert_eq!(view["settled"], false);
        assert_ne!(view["state"], "absent");
        assert_ne!(view["readiness"], "offline");
        assert_ne!(view["live"], true);
        assert_eq!(std::fs::read(&path)?, b"{");
        assert!(!home.join("host/lifecycle.lock").exists());
        std::fs::remove_file(path)?;
    }
    Ok(())
}

#[tokio::test]
async fn tracked_status_ignores_obsolete_ledgers_but_never_settles_damaged_requests() -> Result<()>
{
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = tempfile::tempdir()?;
            let home = storage::prepare_host_home(&root.path().join("home"))?;
            let task = tokio::task::spawn_local(crate::server::run_local_mode(
                crate::RunOptions {
                    home: home.clone(),
                    bin_dir: root.path().into(),
                },
                false,
                false,
            ));
            let client = tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Ok(client) = Client::connect_at(home.clone()).await {
                        break client;
                    }
                    assert!(!task.is_finished());
                    tokio::task::yield_now().await;
                }
            })
            .await?;
            let healthy = execute(&home, status(None)).await;
            assert_eq!(healthy["live"], true);
            assert_eq!(healthy["settled"], false);
            let profile = root.path().to_owned();
            let id = Uuid::new_v4();
            let probe = || status(Some(profile.clone()));
            for path in [
                profile.join("host-intents.json"),
                home.join("host/lifecycle.json"),
                home.join("host/stop.json"),
                home.join("host/release.json"),
            ] {
                storage::write_bytes(&path, b"{")?;
                let view = execute(&home, probe()).await;
                assert_eq!(view["generation"], client.identity().generation);
                assert_eq!(view["live"], true);
                let result = execute(
                    &home,
                    Request {
                        command: Command::Ensure {
                            attach_only: true,
                            automatic: false,
                        },
                        ..probe()
                    },
                )
                .await;
                assert_eq!(result["outcome"], "attached", "{result}");
                let result = execute(
                    &home,
                    Request {
                        request_id: Some(id),
                        ..probe()
                    },
                )
                .await;
                assert_eq!(result["outcome"], "UNKNOWN");
                assert_eq!(std::fs::read(path)?, b"{");
                assert!(!home.join("host/lifecycle.lock").exists());
            }
            let mut item = anchor(&home);
            item.target_host_id = client.identity().host_id.parse()?;
            item.target_generation = client.identity().generation.parse()?;
            let writer = Writer::acquire(&home).await?;
            writer.save(std::slice::from_ref(&item))?;
            assert!(writer.save(std::slice::from_ref(&item)).is_err());
            let previous = home.join(format!("host/requests/{}.json", item.request_id));
            for damaged in [false, true] {
                if damaged {
                    storage::write_bytes(&previous, b"{")?;
                }
                let result = execute(
                    &home,
                    Request {
                        request_id: Some(item.request_id),
                        ..probe()
                    },
                )
                .await;
                assert_eq!(result["outcome"], "UNKNOWN");
                assert_ne!(result["settled"], true);
            }
            task.abort();
            assert!(matches!(task.await, Err(e) if e.is_cancelled()));
            Ok(())
        })
        .await
}

#[tokio::test]
async fn idle_install_forced_exit_requires_original_pid_and_fences() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let home = storage::prepare_host_home(tmp.path())?;
    let mut item = anchor(&home);
    item.intent = Intent::PrepareInstall;
    item.pid = i32::MAX as u32;
    item.process_instance = format!("{}@retired", item.pid);
    let lock = crate::service_run::acquire_host_lock(&home, false)
        .await?
        .unwrap();
    storage::private_dir(&home.join("host"))?;
    areal_local_service::inventory::initialize(&home, &[])?;
    Writer::acquire(&home)
        .await?
        .save(std::slice::from_ref(&item))?;
    storage::write(&home.join("host/identity.json"), &item.target_host_id)?;
    let receipt = json!({"version":VERSION,"requestId":item.request_id,"hostId":item.target_host_id,"generation":item.target_generation,"state":"completed","strategy":"ifIdle","projects":[],"localRelay":{"state":"completed"}});
    let path = wire::operation_path(&home, &item.request_id.to_string());
    storage::private_dir(path.parent().unwrap())?;
    crate::records::write(&path, &json!({"receipt":receipt}))?;
    areal_local_service::inventory::change(
        &home,
        |inv| {
            inv.set_stop(&receipt);
            Ok(())
        },
        || Ok(()),
    )?;
    drop(lock);
    let audit = home.join("host/install-exit.json");
    let mut foreign = item.clone();
    foreign.pid -= 1;
    storage::write(&audit, &foreign)?;
    assert!(receipt::reconcile(&item, None, None).await.is_err());
    storage::write(&audit, &item)?;
    let result = receipt::reconcile(&item, None, None).await?;
    assert_eq!(result["stopped"], true);
    Ok(())
}

#[tokio::test]
async fn post_cutover_wait_reports_only_a_live_bootstrap_as_starting() -> Result<()> {
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    let lock = crate::service_run::acquire_host_lock(&home, false)
        .await?
        .unwrap();
    let request = || Request {
        command: Command::Ensure {
            attach_only: true,
            automatic: false,
        },
        timeout: Duration::from_millis(100),
        ..status(None)
    };
    let waiting = execute(&home, request()).await;
    assert_eq!(waiting["code"], "HOST_STARTING", "{waiting}");
    drop(lock);
    let crashed = execute(&home, request()).await;
    assert_eq!(
        crashed["code"], "credentialHostRestartRequired",
        "{crashed}"
    );
    Ok(())
}

#[tokio::test]
async fn post_cutover_stale_binding_does_not_hide_startup() -> Result<()> {
    use std::{os::unix::fs::PermissionsExt, rc::Rc};
    let root = tempfile::tempdir()?;
    let home = storage::prepare_host_home(&root.path().join("home"))?;
    let dir = home.join("host");
    storage::private_dir(&dir)?;
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    let socket = storage::control_socket(&dir)?;
    let listener = tokio::net::UnixListener::bind(&socket)?;
    std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600))?;
    let identity = crate::HostIdentity {
        version: VERSION,
        host_id: Uuid::new_v4().to_string(),
        generation: Uuid::new_v4().to_string(),
        socket_path: socket.clone(),
        auth_file: dir.join("auth.json"),
        pid: std::process::id(),
        executable_version: env!("CARGO_PKG_VERSION").into(),
        executable_digest: None,
    };
    storage::write(&identity.auth_file, &"fixture")?;
    let binding = dir.join("auth-binding.json");
    storage::write(
        &binding,
        &crate::auth_binding::Binding::new(&identity, &lock, "fixture")?,
    )?;
    drop(listener);
    drop(lock);
    assert_eq!(
        tokio::net::UnixStream::connect(&socket)
            .await
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::ConnectionRefused
    );
    let entered = Rc::new(tokio::sync::Notify::new());
    let startup = crate::server::BEFORE_CUTOVER.scope(
        entered.clone(),
        crate::server::run_local_mode(
            crate::RunOptions {
                home: home.clone(),
                bin_dir: root.path().into(),
            },
            false,
            false,
        ),
    );
    tokio::pin!(startup);
    tokio::select! {
        result = &mut startup => panic!("startup exited before cutover: {:?}", result.err()),
        () = entered.notified() => (),
    }
    assert!(!crate::launch_available(&home).await?);
    let waiting = execute(
        &home,
        Request {
            command: Command::Ensure {
                attach_only: true,
                automatic: false,
            },
            timeout: Duration::from_millis(100),
            ..status(None)
        },
    )
    .await;
    ensure!(waiting["code"] == "HOST_STARTING", "{waiting}");
    assert!(!binding.try_exists()?);
    assert!(socket.try_exists()?);
    Ok(())
}
