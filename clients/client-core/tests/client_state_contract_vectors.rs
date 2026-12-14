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

fn text(v: &Value) -> &str {
    v.as_str().unwrap()
}
fn contract(group: &str, input: &Value) -> Value {
    use command::*;
    let request = &input["requestId"];
    match group {
        "commandDecision" => {
            let result = &input["result"];
            match text(&input["op"]) {
                "settle" => json!(settle_host_command(result)),
                "admit" => json!(admit_host_command(result)),
                "zone" => json!(task_draft_time_zone(&input["configuration"])),
                "close" => closed_side_outcome(text(&input["threadId"])),
                "outcome" => match host_command_outcome(result, text(request)) {
                    Ok(outcome) => json!({"outcome":outcome}),
                    Err(code) => json!({"errorCode":code}),
                },
                _ => panic!("unknown operation"),
            }
        }
        "receiptSelection" => {
            let id = text(request);
            let gateway = input["gatewayOwner"].as_str();
            let state = text(&input["state"]);
            let threads = Vec::<String>::deserialize(&input["threads"]).unwrap();
            let source = if should_read_draft(state, &threads, input["tasks"] == true)
                && draft_receipt_matches(&input["draft"], id, &threads)
            {
                "draft"
            } else if should_read_native(state, gateway, input["desktop"] == true)
                && native_receipt_matches(&input["native"], id).is_some()
            {
                "native"
            } else {
                "none"
            };
            json!({"source":source,"owner":choose_receipt_owner(gateway,text(&input["fallbackOwner"])),"key":pending_owner_key(text(&input["hostId"]),id)})
        }
        "sidebarPage" | "sidebarMove" => {
            let rows = Vec::<sidebar::SidebarRow>::deserialize(&input["rows"]).unwrap();
            let limit = Option::<usize>::deserialize(&input["limit"]).unwrap();
            if group == "sidebarPage" {
                let indices = sidebar::select_displayed_rows(&rows, limit);
                json!({"hiddenCount":rows.len()-indices.len(),"indices":indices})
            } else {
                sidebar::compute_visual_move_targets(
                    &rows,
                    usize::deserialize(&input["index"]).unwrap(),
                    limit,
                )
                .unwrap_or_else(|code| json!({"errorCode":code}))
            }
        }
        "sidebarSearch" => json!(sidebar::search_sidebar_rows(
            &Vec::<sidebar::SearchRow>::deserialize(&input["rows"]).unwrap(),
            input["archived"] == true,
            text(&input["needle"])
        )),
        "findInThread" => {
            let mut index = find::ThreadIndex::default();
            index.replace("t", Vec::deserialize(&input["initial"]).unwrap(), false);
            let previous = index.search("中").hits.remove(0);
            index.replace(
                text(&input["threadId"]),
                Vec::deserialize(&input["rows"]).unwrap(),
                input["historyComplete"] == true,
            );
            json!({"previousCurrent":index.is_current(&previous),"result":index.search(text(&input["needle"]))})
        }
        "displayCache" => {
            let host = &input["host"];
            let session = &input["session"];
            json!({"read":session_read_key(host,session),"display":session_display_key(text(&host["hostId"]),session),"sanitized":sanitize_session_display(session)})
        }
        _ => panic!("unknown group"),
    }
}

#[test]
fn shared_client_decisions() {
    let data = vectors();
    for group in [
        "commandDecision",
        "receiptSelection",
        "sidebarPage",
        "sidebarMove",
        "sidebarSearch",
        "findInThread",
        "displayCache",
    ] {
        let cases = data[group].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            assert_eq!(
                contract(group, &case["input"]),
                case["expected"],
                "{group} / {}",
                case["name"]
            );
        }
    }
}
