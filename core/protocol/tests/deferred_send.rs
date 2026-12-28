use areal_protocol::host::{RemoteDeferredReceipt, RemoteSessionSendDeferredParams};
use serde_json::{Value, json};

fn receipt(phase: &str) -> Value {
    json!({
        "commandId": "11111111-1111-4111-8111-111111111111",
        "executionProjectId": "checkout", "threadId": "thread",
        "receiptSequence": 3, "storedAtMs": 1000, "preparationPhase": phase
    })
}

fn round_trip(value: &Value) {
    let parsed: RemoteDeferredReceipt = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), *value);
}

#[test]
fn only_rejected_receipts_require_an_error() {
    let mut rejected = receipt("rejected");
    assert!(serde_json::from_value::<RemoteDeferredReceipt>(rejected.clone()).is_err());
    rejected["error"] = json!({"code":"TARGET_CHANGED","message":"Worktree changed"});
    round_trip(&rejected);
    for phase in ["stored", "preparing", "dispatching", "cancelled", "unknown"] {
        rejected["preparationPhase"] = json!(phase);
        assert!(serde_json::from_value::<RemoteDeferredReceipt>(rejected.clone()).is_err());
    }
}

#[test]
fn accepted_receipts_preserve_cancellation_intent() {
    for key in ["turnId", "queueItemId"] {
        let mut accepted = receipt("accepted");
        accepted[key] = json!("id");
        round_trip(&accepted);
        accepted["cancelRequested"] = json!(true);
        round_trip(&accepted);
        accepted["error"] = json!({"code":"TARGET_CHANGED","message":"Worktree changed"});
        assert!(serde_json::from_value::<RemoteDeferredReceipt>(accepted).is_err());
    }
}

#[test]
fn deferred_attachments_preserve_input_type_and_file_metadata() {
    let mut params = json!({
        "executionProjectId":"checkout", "threadId":"thread", "draftRevision":1, "text":"hello",
        "attachments":[
            {"type":"image","url":"areal://blob/a"},
            {"type":"audio","url":"areal://blob/b"},
            {"type":"file","url":"areal://blob/c","name":"notes.txt","mimeType":"text/plain"}
        ]
    });
    let parsed: RemoteSessionSendDeferredParams = serde_json::from_value(params.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), params);
    params["attachments"][0]["path"] = json!("/local");
    assert!(serde_json::from_value::<RemoteSessionSendDeferredParams>(params).is_err());
}
