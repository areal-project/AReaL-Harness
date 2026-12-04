use super::*;
use tempfile::TempDir;

fn fixture() -> (TempDir, HostIdentity, Active) {
    let root = TempDir::new().unwrap();
    let home = root.path().canonicalize().unwrap();
    storage::private_dir(&home.join("host")).unwrap();
    let host_id = Uuid::new_v4();
    let generation = Uuid::new_v4();
    let digest = "a".repeat(64);
    let host = HostIdentity {
        version: 1,
        host_id: host_id.to_string(),
        generation: generation.to_string(),
        socket_path: home.join("host/control.sock"),
        auth_file: home.join("host/auth.json"),
        pid: 1,
        executable_digest: Some(digest.clone()),
        executable_version: "0.1.0".into(),
    };
    storage::write(&home.join("host/host.json"), &host).unwrap();
    let active = Active {
        request_id: Uuid::new_v4(),
        stop_request_id: Some(Uuid::new_v4()),
        original_host_id: host_id,
        original_generation: generation,
        strategy: StopStrategy::Cancel,
        target_digest: digest,
        target_identity: "desktop".into(),
        phase: Phase::Stopping,
        successor: None,
    };
    (root, host, active)
}
#[test]
fn live_owner_does_not_block_reservation_but_prevents_offline_clear_and_stale_writers() {
    let (root, _, active) = fixture();
    let home = root.path().canonicalize().unwrap();
    let empty = load(&home).unwrap();
    let life = host_lock(&home).unwrap().unwrap();
    replace(
        &home,
        &empty,
        Some(active.clone()),
        Some(&active.original()),
    )
    .unwrap();
    assert!(replace(&home, &empty, None, None).is_err());
    let proof = active.proof().unwrap();
    assert_eq!(
        offline(&home, Some(&proof)).unwrap()["code"],
        "DESKTOP_HANDOFF_HOST_ALIVE"
    );
    drop(life);
    let tx = lock(&home).unwrap();
    assert!(offline(&home, Some(&proof)).is_err());
    drop(tx);
    assert_eq!(offline(&home, None).unwrap()["reason"], "admissionUnknown");
    assert!(offline(&home, Some(&proof)).is_err());
    assert_eq!(load(&home).unwrap().active.unwrap(), active);
}
#[test]
fn attachment_commit_checks_stop_gate_and_successor_and_is_idempotent() {
    let (root, mut host, mut a) = fixture();
    let home = root.path().canonicalize().unwrap();
    host.generation = Uuid::new_v4().to_string();
    a.phase = Phase::AwaitingDesktopAttach;
    a.successor = Some(target(&host).unwrap());
    let proof = a.proof();
    let input = Completion {
        handoff_id: a.request_id.to_string(),
        host_id: host.host_id.clone(),
        generation: host.generation.clone(),
    };
    replace(&home, &load(&home).unwrap(), Some(a), None).unwrap();
    assert!(commit_attachment(&home, &host, &input, || Ok(false)).is_err());
    let mut wrong = input.clone();
    wrong.generation = Uuid::new_v4().to_string();
    assert!(commit_attachment(&home, &host, &wrong, || Ok(true)).is_err());
    assert!(load(&home).unwrap().attached.is_none());
    for _ in 0..2 {
        commit_attachment(&home, &host, &input, || Ok(true)).unwrap();
    }
    let l = load(&home).unwrap();
    assert!(l.active.is_none());
    assert_eq!(l.attached.unwrap().settled_handoff, proof);
}
#[test]
fn stop_receipt_binds_child_dispatch_generation_and_strategy_before_releasing_intent() {
    let (_, _, a) = fixture();
    let proof = a.proof().unwrap();
    let mut r = json!(proof);
    r["version"] = json!(1);
    r["strategy"] = json!("cancel");
    r["state"] = json!("completed");
    let child = json!({"version":1,"projectId":"project","serviceId":"service","serviceGeneration":"generation","requestId":Uuid::new_v4(),"strategy":"cancel","state":"completed"});
    let mut p = child.clone();
    p["dispatch"] = json!("started");
    p["receipt"] = child;
    r["projects"] = json!([p]);
    assert_eq!(receipt_state(&r, &a).unwrap(), "completed");
    for key in [
        "requestId",
        "serviceId",
        "serviceGeneration",
        "projectId",
        "state",
        "strategy",
    ] {
        let mut broken = r.clone();
        broken["projects"][0]["receipt"][key] = json!("changed");
        assert!(receipt_state(&broken, &a).is_err(), "{key}");
    }
    r["projects"][0]["dispatch"] = json!("notStarted");
    assert!(receipt_state(&r, &a).is_err());
}
#[test]
fn transient_teardown_error_matches_only_dying_host_disconnects() {
    assert!(transient_teardown_error(&anyhow::anyhow!(
        "Host closed handshake"
    )));
    assert!(transient_teardown_error(&anyhow::anyhow!(
        "Host generation changed; reconnect before a new operation"
    )));
    for kind in [
        std::io::ErrorKind::ConnectionReset,
        std::io::ErrorKind::BrokenPipe,
        std::io::ErrorKind::UnexpectedEof,
    ] {
        assert!(transient_teardown_error(&anyhow::Error::new(
            std::io::Error::new(kind, "peer closing")
        )));
    }
    assert!(!transient_teardown_error(&anyhow::anyhow!(
        "invalid Host socket permissions"
    )));
    assert!(!transient_teardown_error(&anyhow::Error::new(
        std::io::Error::new(std::io::ErrorKind::TimedOut, "unresponsive")
    )));
}
