use super::*;

#[test]
fn unresolved_steer_preserves_idle_tool_preparation_but_still_guards_queue_edits() {
    let queued = json!({"method":"areal/queue/steer","params":{
        "requestId":"old","threadId":"thread","queueItemId":"item","expectedTurnId":"turn"
    }});
    let mut snapshot = json!({"pending":[queued],"outcomes":{}});
    let attach = json!({"method":"areal/thread/tools/attach","params":{
        "requestId":"attach","threadId":"thread","expectedToolsetRevision":1,
        "bundleId":"areal.browser.v1"
    }});
    let start = json!({"method":"areal/turn/start","params":{
        "requestId":"start","threadId":"thread","admissionGuard":{"ordinarySession":true}
    }});
    let submit = json!({"method":"areal/turn/submit","params":{
        "requestId":"submit","threadId":"thread","intent":{"type":"message"}
    },"remote":{"method":"session.send"},"priorSteerRequestId":"old"});
    for entry in [&attach, &start, &submit] {
        assert!(check_admission(&snapshot, entry, true).is_ok());
        snapshot["pending"][0]["params"]["expectedTurnId"] = json!("idle");
        assert_eq!(
            check_admission(&snapshot, entry, true)
                .unwrap_err()
                .to_string(),
            "SUBMISSION_UNKNOWN"
        );
        snapshot["pending"][0]["params"]["expectedTurnId"] = json!("turn");
    }
    let mut concurrent = submit.clone();
    concurrent["priorSteerRequestId"] = Value::Null;
    assert_eq!(
        check_admission(&snapshot, &concurrent, true)
            .unwrap_err()
            .to_string(),
        "SUBMISSION_UNKNOWN"
    );
    let edit = json!({"method":"areal/queue/update","params":{
        "requestId":"edit","threadId":"thread","queueItemId":"item"
    }});
    assert!(check_admission(&snapshot, &edit, true).is_err());
    snapshot["pending"][0]["method"] = json!("areal/turn/start");
    assert!(check_admission(&snapshot, &attach, true).is_err());
}
