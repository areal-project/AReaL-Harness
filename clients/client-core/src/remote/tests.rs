use super::*;
use crate::{ClientEffect, SessionFreshness};

fn schema() -> Value {
    serde_json::from_str(include_str!(
        "../../../../schemas/areal-host-protocol-v1.json"
    ))
    .unwrap()
}

#[test]
fn ready_checks_host_version_and_keeps_wire_features_separate() {
    let defs = schema();
    let defs = &defs["$defs"];
    let limits: serde_json::Map<_, _> = defs["RemoteLimits"]["properties"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(k, v)| (k.clone(), v["const"].clone()))
        .collect();
    let mut wire = json!({
        "event": "ready", "apiVersion": "areal.remote.v2", "hostId": "host",
        "gatewayGeneration": "gw", "connectionId": "conn", "grantRevision": u64::MAX,
        "limits": limits, "capabilities": ["observe"],
        "methods": defs["RemoteReady"]["properties"]["methods"]["items"]["enum"],
        "negotiatedCapabilities": supported_client_negotiated_capabilities()
    });
    let ready = decode_ready(wire.clone(), Some("host")).unwrap();
    assert_eq!(ready.grant_revision, u64::MAX);
    assert_eq!(json!(ready.capabilities), json!(["observe"]));
    assert_eq!(
        json!(ready.negotiated_capabilities),
        json!(["conversationTextAppendV1"])
    );
    assert!(
        json!(ready.methods)
            .as_array()
            .unwrap()
            .contains(&json!("command.read"))
    );
    assert!(matches!(
        decode_ready(wire.clone(), Some("foreign")),
        Err(DecodeError::HostMismatch)
    ));
    wire["apiVersion"] = json!("areal.remote.v1");
    assert!(matches!(
        decode_ready(wire, None),
        Err(DecodeError::ProtocolUnsupported)
    ));
}

#[test]
fn mobile_snapshot_stream_replaces_contents_and_resolves_implicit_thread() {
    let mut baseline = schema()["$defs"]["RemoteSessionOpenResult"]["examples"][0].take();
    assert!(decode_read_result(ReadView::Conversation, baseline.clone()).is_err());
    let mut core = SessionClientCore::new();
    decode_read_result(ReadView::MobileSnapshot, baseline.clone())
        .unwrap()
        .install(&mut core)
        .unwrap();
    baseline["event"] = json!("session.updated");
    baseline["sequence"] = json!(1);
    baseline["snapshot"]["title"] = json!("updated");
    let Notification::Session(event) = decode_notification(baseline.clone(), None).unwrap() else {
        panic!()
    };
    assert!(matches!(
        &core.apply_event(event)[..],
        [ClientEffect::SnapshotReplaced { sequence: 1, .. }]
    ));
    let active = core.session.as_ref().unwrap();
    assert_eq!(active.snapshot["thread"]["title"], "updated");
    assert_eq!(
        active.snapshot["thread"]["queue"],
        baseline["snapshot"]["queue"]
    );
    let owner = active.identity.clone();
    let mut invalid = json!(owner);
    invalid.as_object_mut().unwrap().remove("threadId");
    invalid["sequence"] = json!(2);
    invalid["event"] = json!("session.invalidated");
    invalid["error"] = json!({"code":"RESYNC_REQUIRED","message":"changed"});
    invalid["history"] = json!({"unavailable":true,"truncated":true});
    for (connection, applies) in [("old", false), (owner.connection_id.as_str(), true)] {
        invalid["connectionId"] = json!(connection);
        let Notification::Session(event) =
            decode_notification(invalid.clone(), Some(&owner)).unwrap()
        else {
            panic!()
        };
        assert_eq!(!core.apply_event(event).is_empty(), applies);
    }
    assert!(matches!(core.freshness, SessionFreshness::Stale { .. }));
}

#[test]
fn shell_invalidation_is_bound_to_installed_stream() {
    let mut core = SessionClientCore::new();
    let mut event = schema()["$defs"]["ShellSubscriptionResult"]["examples"][0].take();
    let old = event["connectionId"].clone();
    event["connectionId"] = json!("new");
    decode_read_result(ReadView::Shell, event.clone())
        .unwrap()
        .install(&mut core)
        .unwrap();
    event.as_object_mut().unwrap().remove("snapshot");
    event["event"] = json!("shell.invalidated");
    event["sequence"] = json!(1);
    event["error"] = json!({"code":"RESYNC_REQUIRED","message":"invalidated"});
    for (conn, expected) in [
        (old, Err(ShellError::StaleStream)),
        (json!("new"), Ok(true)),
        (json!("new"), Ok(false)),
    ] {
        event["connectionId"] = conn;
        let Notification::ShellInvalidated { identity, .. } =
            decode_notification(event.clone(), None).unwrap()
        else {
            panic!()
        };
        assert_eq!(core.shell.invalidate(&identity), expected);
    }
    let installed = core.shell.clone();
    event["event"] = json!("shell.updated");
    event["delta"] =
        json!({"projects":{"upsert":[],"remove":[]},"navigation":{"upsert":[],"remove":[]}});
    let Notification::ShellUpdated { identity, delta } = decode_notification(event, None).unwrap()
    else {
        panic!()
    };
    assert_eq!(core.shell.apply_delta(identity, delta), Ok(false));
    assert_eq!(core.shell, installed);
}

#[test]
fn history_binds_original_read_and_rejects_late_or_repeated_pages() {
    let defs = schema();
    let mut base = defs["$defs"]["ConversationOpenResult"]["examples"][0].clone();
    base["snapshot"]["history"] = json!({"nextCursor":"c1","complete":false});
    base["access"] = json!({"kind":"persisted","readOnly":true,"snapshotId":"s"});
    base["snapshot"]["thread"]["turns"] = json!([{"id":"older","status":"completed","items":[{"id":"second","text":"live"},{"id":"third"}]}]);
    let mut core = SessionClientCore::new();
    decode_read_result(ReadView::Conversation, base.clone())
        .unwrap()
        .install(&mut core)
        .unwrap();
    let pending = PendingHistoryRead {
        identity: core.session.as_ref().unwrap().identity.clone(),
        request_cursor: Some("c1".into()),
        snapshot_id: Some("s".into()),
    };
    let mut result = json!(pending.identity);
    result["view"] = json!("conversation");
    result["page"] = json!({
        "data": [
            {"sourceThreadId": pending.identity.thread_id, "sourceTurnId": "older", "sourceItemId": "first",
             "turn": {"id":"older","status":"running"}, "item": {"id":"first","text":"from page"}},
            {"sourceThreadId": pending.identity.thread_id, "sourceTurnId": "older", "sourceItemId": "second",
             "turn": {"id":"older"}, "item": {"id":"second"}}
        ],
        "snapshotId": "s", "nextCursor": "c1", "complete": false
    });
    assert_eq!(
        core.apply_history_page(decode_history_page(result.clone(), &pending).unwrap()),
        Err("cursor_did_not_advance")
    );
    result["page"]["nextCursor"] = json!("c2");
    let page = decode_history_page(result.clone(), &pending).unwrap();
    assert_eq!(core.apply_history_page(page.clone()).unwrap().len(), 1);
    assert_eq!(
        core.session.as_ref().unwrap().snapshot["thread"]["turns"],
        json!([{"id":"older","status":"completed","items":[{"id":"first","text":"from page"},{"id":"second","text":"live"},{"id":"third"}]}])
    );
    assert_eq!(
        core.apply_history_page(page.clone()),
        Err("cursor_already_consumed")
    );
    result["page"]["snapshotId"] = json!("other");
    assert!(decode_history_page(result, &pending).is_err());
    base["subscriptionId"] = json!("new");
    decode_read_result(ReadView::Conversation, base)
        .unwrap()
        .install(&mut core)
        .unwrap();
    assert_eq!(
        core.apply_history_page(page),
        Err("stale_subscription_or_thread")
    );
    let mobile = defs["$defs"]["RemoteSessionHistoryResult"]["examples"][0].clone();
    let mut owner = mobile.clone();
    owner["sequence"] = json!(0);
    let pending = PendingHistoryRead {
        identity: SubscriptionIdentity::deserialize(&owner).unwrap(),
        request_cursor: None,
        snapshot_id: None,
    };
    let page = decode_history_page(mobile.clone(), &pending).unwrap();
    assert!(page.complete);
    assert!(page.turns.is_empty());
    let mut foreign = mobile;
    foreign["gatewayGeneration"] = json!("old");
    assert!(decode_history_page(foreign, &pending).is_err());
}

#[test]
fn classify_structured_errors() {
    use ErrorAction::*;
    for (code, retry, unknown, action) in [
        ("AUTH_REVOKED", false, false, Revoked),
        ("FORBIDDEN", false, false, Revoked),
        ("PROTOCOL_UNSUPPORTED", false, false, Blocked),
        ("HOST_MISMATCH", false, false, Blocked),
        ("GRANT_CHANGED", false, false, RefreshGrant),
        ("DISCONNECTED", true, true, SubmissionUnknown),
        ("SUBMISSION_UNKNOWN", false, false, SubmissionUnknown),
        ("CORE_UNAVAILABLE", true, false, RetryableTransport),
        ("DISCONNECTED", false, false, RetryableTransport),
        ("INVALID_PARAMS", false, false, Terminal),
    ] {
        let (actual,error)=classify_error(json!({"code":code,"message":"detail","stage":"admission","retryable":retry,"submissionUnknown":unknown})).unwrap();
        assert_eq!(actual, action);
        assert_eq!(error.code, code);
        assert_eq!(error.message, "detail");
        assert_eq!(error.stage.as_deref(), Some("admission"));
        assert_eq!(error.retryable, Some(retry));
        assert_eq!(error.submission_unknown, Some(unknown));
    }
}
