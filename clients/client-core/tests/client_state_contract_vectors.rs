use areal_client_core::{
    recovery::ScopedLocator,
    remote::{Notification, decode_notification},
    *,
};
use serde::Deserialize;
use serde_json::{Value, json};

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../schemas/client-state-contract-vectors.json"
    ))
    .unwrap()
}

#[test]
fn conversation_patch() {
    let data = vectors();
    for case in data["conversationPatch"].as_array().unwrap() {
        let mut snapshot = case.get("snapshot").unwrap_or(&data["snapshot"]).clone();
        let mut valid = true;
        for patch in case["patches"].as_array().unwrap() {
            let old = snapshot.clone();
            let full = apply_conversation_patch(&old, patch);
            let changed = apply_conversation_patch_in_place(&mut snapshot, patch);
            match full {
                Ok(out) => {
                    assert_eq!(changed, Ok(out.changed_items), "{}", case["name"]);
                    assert_eq!(snapshot, out.snapshot, "{}", case["name"]);
                }
                Err(error) => {
                    assert_eq!(changed, Err(error));
                    assert_eq!(snapshot, old);
                    valid = false;
                    break;
                }
            }
        }
        assert_eq!(valid, !case["expected"].is_null(), "{}", case["name"]);
        if valid {
            assert_eq!(snapshot, case["expected"], "{}", case["name"]);
        }
    }
}

#[test]
fn shell_delta() {
    let data = vectors();
    for case in data["shellDelta"].as_array().unwrap() {
        let mut shell = ShellState::new();
        let mut id = ShellSubscriptionIdentity::deserialize(&data["identity"]).unwrap();
        shell
            .install_snapshot(id.clone(), ShellView::deserialize(&data["shell"]).unwrap())
            .unwrap();
        id.sequence += 1;
        let change = shell.apply_delta(id, ShellDelta::deserialize(&case["delta"]).unwrap());
        assert_eq!(shell.stale, case["expected"].is_null());
        if case["expected"].is_null() {
            assert!(change.is_err(), "{}", case["name"]);
            assert_eq!(json!(shell.view), data["shell"]);
        } else {
            assert_eq!(change, Ok(true));
            assert_eq!(json!(shell.view), case["expected"]);
        }
    }
}

#[test]
fn session_stream() {
    let data = vectors();
    for case in data["sessionStream"].as_array().unwrap() {
        let mut core = SessionClientCore::new();
        let mut id = SubscriptionIdentity::deserialize(&data["identity"]).unwrap();
        id.sequence = 1;
        core.install_session(id, SessionAccess::Live, data["snapshot"].clone());
        let Notification::Session(event) =
            decode_notification(case["event"].clone(), None).unwrap()
        else {
            panic!("expected session event")
        };
        let effects = core.apply_event(event);
        assert_eq!(
            effects
                .iter()
                .any(|e| matches!(e, ClientEffect::ResubscribeSession { .. })),
            case["resubscribe"],
            "{}",
            case["name"]
        );
        assert_eq!(json!(core.freshness)["state"], case["state"]);
        let active = core.session.unwrap();
        assert_eq!(active.identity.sequence, case["sequence"]);
        assert_eq!(active.snapshot, case["expected"]);
    }
}

#[test]
fn recovery_and_receipt() {
    let data = vectors();
    for case in data["recoveryAndReceipt"].as_array().unwrap() {
        let result = case["result"].clone();
        let command = result["commandId"].as_str().unwrap();
        let revision = case["draftRevision"].as_u64();
        let current = case["current"].as_u64().unwrap();
        let mut locator: ScopedLocator = serde_json::from_value(json!({
            "hostId": "host", "commandId": command, "method": "session.send",
            "projectId": "p", "threadId": "thread", "draftRevision": revision,
            "state": {"kind": "inFlight"}
        }))
        .unwrap();
        let mut core = SessionClientCore::new();
        if let Some(rev) = revision {
            assert!(core.begin_submission(command, "p", "thread", rev));
            assert!(!core.begin_submission(command, "p", "thread", rev));
        }
        match case["interruption"].as_str().unwrap() {
            "disconnect" => {
                assert!(core.on_transport_lost("closed").is_empty());
                locator.state.mark_dispatch_uncertain("closed".into());
            }
            "restart" => {
                core = SessionClientCore::restore_with_ledger(
                    serde_json::from_value(json!(core.submissions)).unwrap(),
                );
                locator = serde_json::from_value::<ScopedLocator>(json!(locator))
                    .unwrap()
                    .restore_after_restart();
            }
            other => panic!("unknown interruption {other}"),
        }
        assert_eq!(
            json!(locator.command_read_params("host")),
            json!({"commandId":command})
        );
        let wire = serde_json::from_value(result.clone()).unwrap();
        if revision.is_some() {
            assert_eq!(
                core.on_connected(),
                vec![ClientEffect::Recovery {
                    effect: RecoveryEffect::CheckCommandReceipt {
                        request_id: command.into(),
                        project_id: "p".into(),
                        thread_id: "thread".into()
                    }
                }]
            );
            let outcome = recovery::receipt_outcome(&locator, "host", "p", &wire);
            let effects = core.settle_submission_receipt(command, outcome, current);
            assert_eq!(effects.len(), usize::from(case["clear"] == true));
            assert_eq!(
                json!(&core.submissions.get(command).unwrap().state)["kind"],
                case["state"]
            );
        }
        let effects = locator.settle_receipt("host", "p", &wire, current);
        assert_eq!(
            effects,
            if case["clear"] == true {
                vec![RecoveryEffect::ClearDraftIfRevisionMatches {
                    project_id: "p".into(),
                    thread_id: "thread".into(),
                    expected_draft_revision: current,
                }]
            } else {
                vec![]
            }
        );
        let state = json!(locator.state);
        assert_eq!(state["kind"], case["state"], "{}", case["name"]);
        if state["kind"] == "rejected" {
            assert_eq!(state["noMutation"], case["noMutation"]);
            assert_eq!(state["code"], result["error"]["code"]);
        }
        if state["kind"] == "accepted" {
            assert_eq!(state["turnId"], result["turnId"]);
        }
        assert_eq!(
            locator.command_read_params("host").is_some(),
            state["kind"] == "unknown"
        );
    }
}
