use super::*;
use crate::{server::schedules, service_run::ServiceRun};

fn record(host: &Host, id: &str, action: &str, state: &str, dispatch: &str, target: &Value) {
    host.write_operation(id,&Operation{
        digest:"fixture".into(),
        receipt:json!({"version":VERSION,"method":"host.update","requestId":id,"action":action,"state":state,
        "hostId":host.identity.host_id,"generation":host.identity.generation,"targetVersion":target["version"],"stopRequestId":"stop"}),
        evidence:json!({"stopDispatch":dispatch,"target":target})
    }).unwrap();
}
fn pointer(host: &Host, apply: bool) {
    storage::write(
        &host.home.join("host/update.json"),
        &Pending {
            prepare_request_id: "prepare".into(),
            apply_request_id: apply.then(|| "apply".into()),
        },
    )
    .unwrap();
}

#[tokio::test]
async fn cancelled_prepare_or_refused_apply_allows_stop_and_staged_restart() {
    for apply in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let mut host = schedules::tests::fixture(root.path());
        host.slots.borrow_mut().clear();
        let target = json!({"version":"99.0.0"});
        record(
            &host,
            "prepare",
            "prepare",
            "prepared",
            "notStarted",
            &target,
        );
        if apply {
            record(&host, "apply", "apply", "blocked", "notStarted", &target);
        }
        pointer(&host, apply);
        let stop = host
            .stop_host_new(Stop {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: host.identity.generation.clone(),
                strategy: StopStrategy::Cancel,
                suppress_scheduling: true,
                project_id: None,
                service_generation: None,
            })
            .await
            .unwrap();
        assert!(super::super::completed_stop(&stop));
        assert!(!unsettled_update(&host.home).unwrap(), "apply={apply}");
        crate::staged_runtime::eligible(&host.home).unwrap();
        host.identity.generation = uuid::Uuid::new_v4().to_string();
        host.identity.executable_version = "1.0.0".into();
        host.settle_update_start(None).unwrap();
        assert!(!host.home.join("host/update.json").exists());
    }
}

#[tokio::test]
async fn cold_launch_cannot_settle_apply_after_crash_in_service_prepare() {
    let root = tempfile::tempdir().unwrap();
    let mut host = schedules::tests::fixture(root.path());
    let home = &host.home;
    let upgrade = crate::staged_runtime::fixture_upgrade(home);
    let exe = upgrade.executable();
    let bundle = exe.ancestors().nth(2).unwrap().to_owned();
    let target = serde_json::to_value(Target {
        installation: bundle.clone(),
        entry: exe.clone(),
        bundle,
        version: "1.2.3".into(),
        manifest_digest: String::new(),
        homebrew: false,
        staged: Some(upgrade),
    })
    .unwrap();
    record(
        &host,
        "prepare",
        "prepare",
        "prepared",
        "notStarted",
        &target,
    );
    record(
        &host,
        "apply",
        "apply",
        "acceptedPending",
        "started",
        &target,
    );
    pointer(&host, true);
    let lock = crate::service_run::acquire_host_lock(home, false)
        .await
        .unwrap()
        .unwrap();
    let publication = crate::publication::Publication::new(home, &lock).unwrap();
    ServiceRun::prepare(home, false, &publication, false, None).unwrap();
    let stop = json!({"version":VERSION,"requestId":"stop","hostId":host.identity.host_id,"generation":host.identity.generation,"state":"completed","strategy":"cancel","projects":[]});
    storage::write(&home.join("host/identity.json"), &host.identity.host_id).unwrap();
    storage::write(&home.join("host/stop.json"), &stop).unwrap();
    host.write_operation(
        "stop",
        &Operation {
            digest: "fixture".into(),
            receipt: stop.clone(),
            evidence: Value::Null,
        },
    )
    .unwrap();
    ServiceRun::finish(
        &publication,
        home,
        &host.identity.host_id,
        &host.identity.generation,
    )
    .unwrap();
    ServiceRun::verify_controlled_exit(home, &stop).unwrap();
    assert!(unsettled_update(home).unwrap());
    ServiceRun::prepare(home, false, &publication, true, None).unwrap();
    drop(publication);
    drop(lock);
    host.identity.generation = uuid::Uuid::new_v4().to_string();
    host.identity.executable_version = "1.2.3".into();
    host.settle_update_start(None).unwrap();
    assert!(home.join("host/update.json").exists());
    assert_eq!(
        host.receipt("apply").unwrap().unwrap().receipt["state"],
        "acceptedPending"
    );
}

#[tokio::test]
async fn pointer_diagnosis_rejects_bad_stop_fields() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    for (key, bad) in [
        ("requestId", ""),
        ("hostId", ""),
        ("generation", ""),
        ("strategy", "force"),
        ("state", "bad"),
    ] {
        let mut value = json!({"version":VERSION,"hostId":"h","generation":"g","requestId":"s","state":"completed","strategy":"cancel","projects":[]});
        value[key] = json!(bad);
        storage::write(&host.home.join("host/stop.json"), &value).unwrap();
        assert_eq!(
            recover_pointer(&host.home, "stop", None).await.unwrap()["corrupt"],
            true,
            "{key}"
        );
    }
}
#[tokio::test]
async fn pointer_recovery_refuses_spoofed_terminal_operations() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    storage::write_bytes(&host.home.join("host/update.json"), b"{").unwrap();
    let diagnosis = recover_pointer(&host.home, "update", None).await.unwrap();
    for receipt in [
        json!({"method":"host.update","state":"completed"}),
        json!({"method":"host.stop","state":"completed","projects":[]}),
        json!({"method":"host.update","requestId":"other","action":"apply","state":"completed","hostId":"h","generation":"g"}),
    ] {
        host.write_operation(
            "id",
            &Operation {
                digest: "fixture".into(),
                receipt,
                evidence: Value::Null,
            },
        )
        .unwrap();
        assert!(
            recover_pointer(&host.home, "update", diagnosis["sha256"].as_str())
                .await
                .is_err()
        );
    }
}

#[tokio::test]
async fn damaged_matching_identities_do_not_bind_an_update_to_a_stop() -> Result<()> {
    let root = tempfile::tempdir()?;
    let host = schedules::tests::fixture(root.path());
    let target = json!({"version":"99.0.0"});
    record(
        &host,
        "prepare",
        "prepare",
        "prepared",
        "notStarted",
        &target,
    );
    record(
        &host,
        "apply",
        "apply",
        "acceptedPending",
        "started",
        &target,
    );
    pointer(&host, true);
    let mut apply = host.receipt("apply")?.unwrap();
    let mut stop = Operation {
        digest: "fixture".into(),
        receipt: json!({"version":VERSION,"requestId":"stop","method":"host.stop",
            "state":"acceptedPending","hostId":host.identity.host_id,
            "generation":host.identity.generation}),
        evidence: Value::Null,
    };
    for key in ["hostId", "generation"] {
        let original = apply.receipt[key].clone();
        for value in [
            None,
            Some(Value::Null),
            Some(json!("")),
            Some(json!(" ")),
            Some(json!(42)),
        ] {
            for receipt in [&mut apply.receipt, &mut stop.receipt] {
                if let Some(value) = &value {
                    receipt[key] = value.clone();
                } else {
                    receipt.as_object_mut().unwrap().remove(key);
                }
            }
            host.write_operation("apply", &apply)?;
            host.write_operation("stop", &stop)?;
            assert!(!protected_update_operation_ids(&host.home).complete);
            assert_eq!(
                host.reserved_update_stop()?,
                UpdateStopReservation::BlockedUnknown
            );
            assert_eq!(
                host.update_status()?["operation"]["state"],
                "admissionUnknown"
            );
            assert!(host.reconcile_update("apply").await.is_err());
        }
        apply.receipt[key] = original.clone();
        stop.receipt[key] = original;
    }
    Ok(())
}

#[tokio::test]
async fn unverified_stop_cannot_replay_apply_stop_or_switch_generations() -> Result<()> {
    let root = tempfile::tempdir()?;
    let host = schedules::tests::fixture(root.path());
    let target = json!({"version":"99.0.0"});
    record(
        &host,
        "prepare",
        "prepare",
        "prepared",
        "notStarted",
        &target,
    );
    record(
        &host,
        "apply",
        "apply",
        "acceptedPending",
        "started",
        &target,
    );
    pointer(&host, true);
    let home = &host.home;
    let path = home.join("host/update.json");
    let index = std::fs::read(&path)?;
    let apply = wire::operation_path(home, "apply");
    let original = crate::records::fixture::read(&apply);
    let stop = wire::operation_path(home, "stop");
    for stale in [false, true] {
        if stale {
            host.write_operation("stop",&Operation {
                digest:"other".into(),
                receipt:json!({"version":VERSION,"requestId":"stop","hostId":host.identity.host_id,
                    "generation":"other","state":"completed","strategy":"ifIdle","projects":[]}),
                evidence:Value::Null,
            })?;
        }
        let saved = crate::records::optional::<Value>(&stop)?;
        assert_eq!(
            host.reserved_update_stop()?,
            UpdateStopReservation::BlockedUnknown
        );
        assert!(!protected_update_operation_ids(home).complete);
        let status = host.update_status()?;
        assert_eq!(status["operation"]["state"], "admissionUnknown");
        assert_eq!(status["operation"]["stopRequestId"], "stop");
        assert!(host.reconcile_update("apply").await.is_err());
        for request_id in ["stop", "new-stop"] {
            assert!(
                host.stop_host(Stop {
                    request_id: request_id.into(),
                    expected_generation: host.identity.generation.clone(),
                    strategy: StopStrategy::Cancel,
                    suppress_scheduling: true,
                    project_id: None,
                    service_generation: None,
                })
                .await
                .is_err()
            );
        }
        let fresh = uuid::Uuid::new_v4().to_string();
        assert!(
            host.update(Request {
                request_id: fresh.clone(),
                expected_generation: host.identity.generation.clone(),
                action: Action::Apply,
                target_version: "99.0.0".into(),
                strategy: Some(StopStrategy::Cancel)
            })
            .await
            .is_err()
        );
        assert!(host.receipt(&fresh)?.is_none());
        assert!(host.receipt("new-stop")?.is_none());
        assert!(
            recover_pointer(home, "update", Some(&storage::digest(&index)))
                .await
                .is_err()
        );
        host.exec_update(false)?;
        assert!(handoff::inherit(home, false)?.is_none());
        assert!(!home.join("host/stop.json").exists());
        assert_eq!(crate::records::fixture::read(&apply), original);
        assert_eq!(std::fs::read(&path)?, index);
        assert_eq!(crate::records::optional::<Value>(&stop)?, saved);
    }
    Ok(())
}

#[tokio::test]
async fn only_retired_update_without_live_leases_releases_new_stop_and_staged_admission()
-> Result<()> {
    use fs2::FileExt;
    let root = tempfile::tempdir()?;
    let mut host = schedules::tests::fixture(root.path());

    let home = &host.home;
    let lease = storage::open_private(&home.join("host.lock"), true)?;
    lease.try_lock_exclusive()?;
    storage::write(&home.join("host/identity.json"), &host.identity.host_id)?;
    super::super::lifecycle_v2::bootstrap(home, &host.slots.borrow())?;
    let target = json!({"version":"99.0.0"});
    record(
        &host,
        "prepare",
        "prepare",
        "prepared",
        "notStarted",
        &target,
    );
    record(
        &host,
        "apply",
        "apply",
        "acceptedPending",
        "started",
        &target,
    );
    host.write_operation("stop",&Operation{digest:"fixture".into(),receipt:json!({
        "requestId":"stop","version":1,"hostId":host.identity.host_id,"generation":host.identity.generation,
        "state":"admissionUnknown","strategy":"ifIdle","projects":[],"localRelay":{"state":"settlementIncomplete"}
    }),evidence:Value::Null})?;
    pointer(&host, true);
    assert!(matches!(
        host.reserved_update_stop()?,
        UpdateStopReservation::ExistingStop(_)
    ));
    let old = crate::records::fixture::read(&wire::operation_path(home, "apply"));
    host.identity.generation = uuid::Uuid::new_v4().to_string();
    let relay = storage::open_private(&home.join("host/local-relay/writer.lock"), false)?;
    relay.try_lock_exclusive()?;
    assert!(matches!(
        host.reserved_update_stop()?,
        UpdateStopReservation::ExistingStop(_)
    ));
    assert!(!historical_locked(home, &lease)?);
    drop(relay);
    drop(lease);
    let stop_path = wire::operation_path(home, "stop");
    let original = crate::records::fixture::read(&stop_path);
    let operations = home.join("host/operations");
    let before = crate::records::list(&operations)?;
    for field in ["generation", "requestId", "hostId"] {
        let mut stop: Operation = serde_json::from_slice(&original)?;
        stop.receipt[field] = json!(uuid::Uuid::new_v4());
        crate::records::fixture::seed(&stop_path, &serde_json::to_vec(&stop)?, 0);
        let damaged = crate::records::fixture::read(&stop_path);
        assert_eq!(
            host.update_status()?["operation"]["state"],
            "admissionUnknown",
            "{field}"
        );
        assert_eq!(
            host.reserved_update_stop()?,
            UpdateStopReservation::BlockedUnknown,
            "{field}"
        );
        assert!(crate::staged_runtime::eligible(home).is_err(), "{field}");
        assert!(host.reconcile_update("apply").await.is_err());
        let result = host
            .stop_host(Stop {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: host.identity.generation.clone(),
                strategy: StopStrategy::IfIdle,
                suppress_scheduling: true,
                project_id: None,
                service_generation: None,
            })
            .await
            .unwrap_err();
        assert_eq!(
            result.downcast_ref::<wire::Error>().unwrap().code,
            "stopInProgress"
        );
        assert_eq!(
            host.project_status("project").await.registration.project_id,
            "project"
        );
        assert_eq!(crate::records::list(&operations)?, before);
        assert_eq!(crate::records::fixture::read(&stop_path), damaged);
        assert_eq!(
            crate::records::fixture::read(&wire::operation_path(home, "apply")),
            old
        );
        assert!(!home.join("host/stop.json").exists());
    }
    crate::records::fixture::seed(&stop_path, &original, 0);
    let lease = storage::open_private(&home.join("host.lock"), false)?;
    lease.try_lock_exclusive()?;
    assert!(matches!(
        host.reserved_update_stop()?,
        UpdateStopReservation::None
    ));
    assert!(historical_locked(home, &lease)?);
    drop(lease);
    crate::staged_runtime::eligible(home)?;
    assert_eq!(
        crate::records::fixture::read(&wire::operation_path(home, "apply")),
        old
    );
    Ok(())
}

#[tokio::test]
#[ignore = "仅由隔离的升级测试子进程运行"]
async fn apply_server_peer() -> Result<()> {
    let root = PathBuf::from(std::env::var_os("AREAL_TEST_UPDATE_ROOT").unwrap());
    crate::server::run(crate::server::RunOptions {
        home: root.join("home"),
        bin_dir: root.join("current"),
    })
    .await?;
    anyhow::bail!("expected controlled exec")
}

fn installed_target(root: &Path) -> Result<PathBuf> {
    installed_target_with_reader(root, 41)
}

fn installed_target_with_reader(root: &Path, reader: u32) -> Result<PathBuf> {
    use std::{
        fs,
        os::unix::fs::{PermissionsExt, symlink},
    };
    let suffix = if cfg!(target_os = "macos") {
        "macos-arm64"
    } else {
        "linux-x86_64"
    };
    let versions = root.join("lib/areal");
    let current = versions.join(format!("{}-{suffix}/bin", env!("CARGO_PKG_VERSION")));
    fs::create_dir_all(&current)?;
    fs::write(current.join("areal"), "old")?;
    symlink(&current, root.join("current"))?;
    let bundle = versions.join(format!("9.0.0-{suffix}"));
    super::tests::write_target_bundle(&bundle);
    let entry = bundle.join("bin/areal");
    fs::write(
        &entry,
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo 'areal 9.0.0'; exit 0; fi
if [ "$1" = "build-info" ]; then
  echo '{"stateVersion":READER_VERSION,"apiVersion":"areal.core.v1","sourceRevision":"abc","inputHash":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","workingTree":"false"}'
  exit 0
fi
[ "$1 $2" = "host run" ] || exit 2
umask 077
echo $$ > "$AREAL_HARNESS_HOME/after-exec"
"#.replace("READER_VERSION", &reader.to_string()),
    )?;
    fs::set_permissions(&entry, fs::Permissions::from_mode(0o700))?;
    let path = bundle.join("manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&path)?)?;
    manifest["files"]["bin/areal"] = json!(storage::file_digest(&entry)?);
    storage::write(&path, &manifest)?;
    fs::create_dir(root.join("bin"))?;
    symlink(entry, root.join("bin/areal"))?;
    Ok(current)
}

#[tokio::test]
async fn if_idle_apply_crosses_server_shutdown_and_execs_target() -> Result<()> {
    let tmp = tempfile::tempdir_in("/tmp")?;
    let root = tmp.path().canonicalize()?;
    let home = root.join("home");
    installed_target(&root)?;
    let mut child = tokio::process::Command::new(std::env::current_exe()?)
        .env_clear()
        .env("HOME", &root)
        .env("AREAL_TEST_UPDATE_ROOT", &root)
        .env("AREAL_HARNESS_HOME", &home)
        .env("AREAL_HARNESS_SERVICE_HOME", &home)
        .args([
            "--exact",
            "server::updates::recovery_tests::apply_server_peer",
            "--ignored",
            "--nocapture",
        ])
        .kill_on_drop(true)
        .spawn()?;
    let pid = child.id().unwrap();
    let client = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(client) = crate::Client::connect_at(home.clone()).await {
                return Ok::<_, anyhow::Error>(client);
            }
            ensure!(child.try_wait()?.is_none(), "Host exited before serving");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await??;
    let generation = &client.identity().generation;
    let prepare = uuid::Uuid::new_v4().to_string();
    let apply = uuid::Uuid::new_v4().to_string();
    let prepared = client.prepare_update(&prepare, generation, "9.0.0").await?;
    assert_eq!(prepared["state"], "prepared");
    let applied = client
        .apply_update(&apply, generation, "9.0.0", StopStrategy::IfIdle)
        .await?;
    assert_eq!(applied["state"], "acceptedPending", "{applied}");
    let status = tokio::time::timeout(Duration::from_secs(30), child.wait()).await??;
    assert!(status.success(), "{status}");
    assert_eq!(storage::read::<u32>(&home.join("after-exec"))?, pid);
    let op: Operation = crate::records::read(&wire::operation_path(&home, &apply))?;
    assert_eq!(
        op.evidence["upgradeTransition"]["original_request_id"],
        apply
    );
    assert_eq!(
        op.evidence["upgradeTransition"]["old_boot_uuid"],
        *generation
    );
    assert!(super::super::clean_stop_exit(
        &home,
        &client.identity().host_id,
        generation,
        applied["stopRequestId"].as_str().unwrap()
    ));
    assert!(storage::available(&home.join("host.lock"))?);
    Ok(())
}

#[tokio::test]
async fn if_idle_apply_refuses_in_flight_vault_work() -> Result<()> {
    busy_vault_apply(StopStrategy::IfIdle, false).await
}

#[tokio::test]
async fn if_idle_apply_rechecks_vault_after_activity() -> Result<()> {
    busy_vault_apply(StopStrategy::IfIdle, true).await
}

#[tokio::test]
async fn cancel_apply_refuses_in_flight_vault_work() -> Result<()> {
    busy_vault_apply(StopStrategy::Cancel, false).await
}

async fn busy_vault_apply(strategy: StopStrategy, during_activity: bool) -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let mut host = schedules::tests::fixture(&root);
    host.bin = installed_target(&root)?;
    host.identity.executable_version = env!("CARGO_PKG_VERSION").into();
    storage::open_private(&host.home.join("host.lock"), true)?;
    super::super::lifecycle_v2::bootstrap(&host.home, &host.slots.borrow())?;
    let prepare = || Request {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        action: Action::Prepare,
        target_version: "9.0.0".into(),
        strategy: None,
    };
    host.update(prepare()).await?;
    let pointer = host.home.join("host/update.json");
    let prepared = std::fs::read(&pointer)?;
    let apply = uuid::Uuid::new_v4().to_string();
    let update = host.update(Request {
        request_id: apply.clone(),
        expected_generation: host.identity.generation.clone(),
        action: Action::Apply,
        target_version: "9.0.0".into(),
        strategy: Some(strategy),
    });
    tokio::pin!(update);
    let gate = if during_activity {
        // 项目写锁阻塞 activity 的读锁，确保首次空闲检查和 apply 落盘都已完成。
        let gate = host.gate("project")?.write_owned().await;
        assert!(futures_util::poll!(&mut update).is_pending());
        let op = host.receipt(&apply)?.unwrap();
        assert_eq!(op.receipt["state"], "acceptedPending");
        assert_eq!(op.evidence["stopDispatch"], "notStarted");
        Some(gate)
    } else {
        None
    };
    let (entered, waiting) = tokio::sync::oneshot::channel();
    let (release, resume) = std::sync::mpsc::channel();
    let work = host.registry.vault.run(json!({}), move |_| {
        let _ = entered.send(());
        resume.recv()?;
        Ok(())
    });
    let (work, result) = tokio::join!(work, async {
        waiting.await.unwrap();
        drop(gate);
        let result = update.await;
        release.send(()).unwrap();
        result
    });
    work?;
    assert_eq!(
        host.reserved_update_stop()?,
        UpdateStopReservation::None,
        "apply pointer={:?}, result={result:?}",
        pending(&host.home)?.unwrap().apply_request_id
    );
    assert_eq!(std::fs::read(pointer)?, prepared);
    let err = result.unwrap_err();
    assert_eq!(
        err.downcast_ref::<wire::Error>().unwrap().code,
        "storageBusy"
    );
    if during_activity || strategy.cancel() {
        let op = host.receipt(&apply)?.unwrap();
        assert_eq!(op.receipt["state"], "blocked");
        assert_eq!(op.evidence["stopDispatch"], "notStarted");
        assert!(
            host.receipt(op.receipt["stopRequestId"].as_str().unwrap())?
                .is_none()
        );
    } else {
        assert!(host.receipt(&apply)?.is_none());
    }
    assert!(host.stop.borrow().is_none());
    assert_eq!(host.update(prepare()).await?["state"], "prepared");
    let stop = host
        .stop_host(Stop {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            strategy,
            suppress_scheduling: true,
            project_id: None,
            service_generation: None,
        })
        .await?;
    assert!(super::super::completed_stop(&stop), "{stop}");
    Ok(())
}

#[tokio::test]
async fn apply_checks_verified_reader_before_admitting_any_stop() -> Result<()> {
    use std::fs;
    let local = areal_engine::state_version();
    // 目标可以比本机旧或新。v1 也必须比对二进制自报版本，不能只信清单。
    for (case, real, declared, version, accepted) in [
        ("busy", 41, 41, 40, false),
        ("lockless", 41, 41, 40, false),
        ("oversize", 41, 41, 40, false),
        ("inactive", 41, 41, 42, false),
        ("registered", 41, 41, 42, false),
        ("disk-registration", 41, 41, 42, false),
        ("during-activity", 41, 41, 40, false),
        ("missing", 41, 41, 40, false),
        ("unverified", 41, 99, 42, false),
        ("equal", 41, 41, 41, true),
        ("above", 41, 41, 40, true),
        ("older-at-cap", local - 1, local - 1, local - 1, true),
        ("older-over-cap", local - 1, local - 1, local, false),
        ("newer-at-cap", local + 1, local + 1, local + 1, true),
        ("newer-over-cap", local + 1, local + 1, local + 2, false),
        ("overstated", local, local + 1, local + 1, false),
        ("understated", local + 1, local, local, false),
    ] {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().canonicalize()?;
        let mut host = schedules::tests::fixture(&root);
        host.bin = installed_target_with_reader(&root, real)?;
        host.identity.executable_version = env!("CARGO_PKG_VERSION").into();
        storage::open_private(&host.home.join("host.lock"), true)?;
        super::super::lifecycle_v2::bootstrap(&host.home, &host.slots.borrow())?;
        let entry = root.join("bin/areal").canonicalize()?;
        let manifest = entry.ancestors().nth(2).unwrap().join("manifest.json");
        let mut m: Value = storage::read(&manifest)?;
        m["stateVersion"] = json!(declared);
        if case == "missing" {
            m.as_object_mut().unwrap().remove("stateVersion");
        } else if !matches!(case, "equal" | "overstated" | "understated") {
            m["manifestVersion"] = json!(2);
            m["apiVersion"] = json!("areal.core.v1");
            m["workingTree"] = json!(false);
            m["sourceRevision"] = json!("abc");
            m["coreBuild"] = json!({"stateVersion":declared,"apiVersion":"areal.core.v1",
                "inputHash":"a".repeat(64),"sourceRevision":"abc","workingTree":"false"});
        }
        storage::write(&manifest, &m)?;
        let request = |action, strategy| Request {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            action,
            target_version: "9.0.0".into(),
            strategy,
        };
        host.update(request(Action::Prepare, None)).await?;
        let inactive = host.home.join("projects/unloaded/state");
        fs::create_dir_all(&inactive)?;
        let owner = inactive.join("owner.lock");
        let writer = (case != "lockless")
            .then(|| fs::File::create(&owner))
            .transpose()?;
        if case == "busy" {
            fs2::FileExt::try_lock_exclusive(writer.as_ref().unwrap())?;
        }
        if case == "oversize" {
            fs::File::create(inactive.join("oversize.json"))?.set_len(65 << 20)?;
        }
        fs::write(inactive.join("bad.json"), b"{")?;
        fs::write(inactive.join(".tmp-sentinel"), b"untouched")?;
        fs::write(
            inactive.join("healthy.json"),
            serde_json::to_vec(&json!({"version":local.min(real),"thread":{"version":99}}))?,
        )?;
        let data = if case == "disk-registration" {
            let mut registration = host.registrations().remove(0);
            registration.project_id = "offline".into();
            registration.data_dir = root.join("custom");
            storage::private_dir(&registration.data_dir)?;
            fs::write(registration.data_dir.join("owner.lock"), [])?;
            storage::private_dir(&host.home.join("host/projects"))?;
            storage::write(&host.home.join("host/projects/offline.json"), &registration)?;
            registration.data_dir
        } else if case == "registered" {
            host.home.join("data")
        } else {
            inactive.clone()
        };
        let record = data.join("thread.json");
        fs::write(&record, format!(r#"{{"thread":null,"version":{version}}}"#))?;
        let paths = [
            record,
            inactive.join(".tmp-sentinel"),
            inactive.join("bad.json"),
            inactive.join("healthy.json"),
            manifest,
            entry,
            host.home.join("host/update.json"),
        ];
        let snapshot = || {
            let listing = |dir: &Path| {
                fs::read_dir(dir)
                    .unwrap()
                    .map(|entry| entry.unwrap().file_name())
                    .collect::<std::collections::BTreeSet<_>>()
            };
            (
                paths.each_ref().map(|p| fs::read(p).unwrap()),
                listing(&inactive),
                listing(&data),
                listing(&host.home.join("host/operations")),
            )
        };
        let before = snapshot();
        if case == "during-activity" {
            let gate = host.gate("project")?.write_owned().await;
            let apply = request(Action::Apply, Some(StopStrategy::IfIdle));
            let id = apply.request_id.clone();
            let update = host.update(apply);
            tokio::pin!(update);
            assert!(futures_util::poll!(&mut update).is_pending());
            assert_eq!(
                host.receipt(&id)?.unwrap().evidence["stopDispatch"],
                "notStarted"
            );
            fs::write(&paths[0], br#"{"version":42}"#)?;
            drop(gate);
            assert!(update.await.unwrap_err().to_string().contains("42"));
            assert_eq!(host.receipt(&id)?.unwrap().receipt["state"], "blocked");
            assert!(host.stop.borrow().is_none());
            assert_eq!(snapshot().0[1..], before.0[1..]);
            continue;
        }
        let apply = request(Action::Apply, Some(StopStrategy::Cancel));
        let id = apply.request_id.clone();
        let result = host.update(apply).await;
        if accepted {
            assert_eq!(result?["state"], "acceptedPending", "{case}");
        } else {
            let err = result.expect_err(case);
            assert_eq!(
                err.downcast_ref::<wire::Error>().unwrap().code,
                match case {
                    "busy" => "storageBusy",
                    "lockless" => "storageMissing",
                    _ => "invalidUpdateTarget",
                },
                "{case}"
            );
            assert_eq!(owner.exists(), case != "lockless");
            assert!(host.receipt(&id)?.is_none() && host.stop.borrow().is_none());
            assert!(!host.home.join("host/stop.json").exists());
            assert_eq!(snapshot(), before, "{case}");
            assert!(!inactive.join("blobs").exists());
        }
    }
    Ok(())
}
