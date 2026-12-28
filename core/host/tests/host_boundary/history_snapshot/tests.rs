use areal_host::read_history_snapshot;
use areal_local_service::storage;
use fs2::FileExt;
use serde_json::json;
#[test]
fn standalone_snapshot_rejects_owner_and_preserves_unknown_and_source() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let root = base.join("state");
    storage::private_dir(&root).unwrap();
    let service_id = storage::digest(root.as_os_str().as_encoded_bytes())[..24].to_string();
    let directory = base.join(&service_id);
    storage::private_dir(&directory).unwrap();
    for path in [
        directory.join("start.lock"),
        root.join("service.lock"),
        root.join("owner.lock"),
    ] {
        drop(storage::open_private(&path, true).unwrap());
    }
    storage::write(&root.join("service-workspace"), &base).unwrap();
    let descriptor = directory.join("service.json");
    storage::write(&descriptor, &json!({"protocolVersion":1,"serviceId":service_id,"generation":"original-generation","workspace":base,"dataDir":root,"configFingerprint":"fixture","endpoint":"ws://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":99999999,"corePid":99999998,"state":"stopped"})).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let record = root.join(format!("{id}.json"));
    storage::write(&record,&json!({"version":17,"thread":{"id":id,"sessionId":id,"parentThreadId":null,"preview":"fixture","modelProvider":"fixture","createdAt":1,"updatedAt":2,"status":{"type":"active","activeFlags":[]},"cwd":base,"cliVersion":"fixture","source":"cli","ephemeral":false,"turns":[{"id":"pending","status":"inProgress","items":[{"type":"agentMessage","id":"message","text":"recorded"}]}]}})).unwrap();
    let receipt = directory.join("original-stop.json");
    storage::write(
        &receipt,
        &json!({"requestId":"original","state":"admissionUnknown"}),
    )
    .unwrap();
    let original = std::fs::read(&record).unwrap();
    let original_receipt = std::fs::read(&receipt).unwrap();
    let owned = storage::open_private(&root.join("owner.lock"), false).unwrap();
    owned.try_lock_exclusive().unwrap();
    assert!(
        read_history_snapshot(&descriptor, &id)
            .err()
            .unwrap()
            .to_string()
            .contains("currently owned")
    );
    drop(owned);
    let result = read_history_snapshot(&descriptor, &id).unwrap();
    assert_eq!(
        result.conversation.thread().turns[0].status,
        areal_protocol::TurnStatus::InProgress
    );
    assert_eq!(std::fs::read(&record).unwrap(), original);
    assert_eq!(std::fs::read(&receipt).unwrap(), original_receipt);
    assert!(!directory.join("auth.json").exists());
    storage::write(&root.join("service-workspace"), &root).unwrap();
    assert!(read_history_snapshot(&descriptor, &id).is_err());
}
