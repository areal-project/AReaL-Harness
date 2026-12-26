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
        host.settle_update_start().unwrap();
        assert!(!host.home.join("host/update.json").exists());
    }
}

#[tokio::test]
async fn controlled_target_survives_crash_after_service_prepare() {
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
    ServiceRun::acknowledge_controlled_stop(home, "stop").unwrap();
    ServiceRun::verify_controlled_exit(home, &stop).unwrap();
    let candidate = controlled_start(home).unwrap().unwrap();
    assert!(candidate.clone().activate(home).is_err());
    assert!(unsettled_update(home).unwrap());
    assert_eq!(candidate.executable(), exe);
    ServiceRun::prepare(home, false, &publication, true, None).unwrap();
    drop(publication);
    drop(lock);
    crate::staged_runtime::exercise_reentry(home, &exe).await;
    let lock = crate::service_run::acquire_host_lock(home, false)
        .await
        .unwrap()
        .unwrap();
    let publication = crate::publication::Publication::new(home, &lock).unwrap();
    let recovered = controlled_start(home).unwrap().unwrap();
    recovered.verify(&exe, "1.2.3").unwrap();
    assert!(
        recovered
            .verify(&std::env::current_exe().unwrap(), "1.2.3")
            .is_err()
    );
    ServiceRun::prepare(home, false, &publication, true, None).unwrap();
    ServiceRun::verify_controlled_exit(home, &stop).unwrap();
    host.identity.generation = uuid::Uuid::new_v4().to_string();
    host.identity.executable_version = "1.2.3".into();
    host.settle_update_start_at(&exe).unwrap();
    assert!(!home.join("host/update.json").exists());
    assert_eq!(
        host.receipt("apply").unwrap().unwrap().receipt["state"],
        "completed"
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
    let original = std::fs::read(&apply)?;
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
        let saved = std::fs::read(&stop).ok();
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
        assert!(controlled_start(home)?.is_none());
        assert!(!home.join("host/stop.json").exists());
        assert_eq!(std::fs::read(&apply)?, original);
        assert_eq!(std::fs::read(&path)?, index);
        assert_eq!(std::fs::read(&stop).ok(), saved);
    }
    Ok(())
}

#[tokio::test]
async fn only_retired_update_without_live_leases_releases_new_stop_and_staged_admission()
-> Result<()> {
    use fs2::FileExt;
    let root = tempfile::tempdir()?;
    let mut host = schedules::tests::fixture(root.path());
    host.slots.borrow_mut().clear();
    let home = &host.home;
    let lease = storage::open_private(&home.join("host.lock"), true)?;
    lease.try_lock_exclusive()?;
    storage::write(&home.join("host/identity.json"), &host.identity.host_id)?;
    areal_local_service::inventory::initialize(home, &[])?;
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
        "admissionUnknown",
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
    let old = std::fs::read(wire::operation_path(home, "apply"))?;
    host.identity.generation = uuid::Uuid::new_v4().to_string();
    let relay = storage::open_private(&home.join("host/local-relay/writer.lock"), false)?;
    relay.try_lock_exclusive()?;
    assert!(matches!(
        host.reserved_update_stop()?,
        UpdateStopReservation::ExistingStop(_)
    ));
    assert!(!historical_locked(home, &lease)?);
    drop(relay);
    assert!(matches!(
        host.reserved_update_stop()?,
        UpdateStopReservation::None
    ));
    assert!(historical_locked(home, &lease)?);
    drop(lease);
    crate::staged_runtime::eligible(home)?;
    assert_eq!(std::fs::read(wire::operation_path(home, "apply"))?, old);
    Ok(())
}
