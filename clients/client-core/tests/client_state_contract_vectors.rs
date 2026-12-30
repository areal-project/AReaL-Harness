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

#[test]
fn domain_command_locator_cross_repo_vectors() {
    let fixture: Value = serde_json::from_str(include_str!("domain-command-locator-vectors.json"))
        .expect("valid domain command locator vectors");
    let cases = fixture["vectors"].as_array().expect("non-empty vectors");
    assert!(!cases.is_empty());

    for case in cases {
        let name = case["name"].as_str().unwrap();
        let raw_locator = &case["locator"];
        let scope: DomainCommandScope =
            serde_json::from_value(raw_locator["scope"].clone()).unwrap();
        let mut locator = DomainCommandLocator::new(
            raw_locator["hostId"].as_str().unwrap(),
            raw_locator["domain"].as_str().unwrap(),
            raw_locator["method"].as_str().unwrap(),
            raw_locator["commandId"].as_str().unwrap(),
            scope,
        );
        if let Some(target) = raw_locator["target"].as_str() {
            locator = locator.with_target(target);
        }
        if let Some(digest) = raw_locator["payloadSha256"].as_str() {
            locator = locator.with_payload_sha256(digest);
        }
        if let Some(rev) = raw_locator["revision"].as_u64() {
            locator = locator.with_revision(rev);
        }

        let mut ledger = DomainCommandLedger::new();
        assert!(ledger.begin(locator.clone()), "{name}: initial begin");
        assert!(
            !ledger.begin(locator.clone()),
            "{name}: duplicate begin rejected"
        );

        match case["interruption"].as_str().unwrap() {
            "disconnect" => {
                locator.mark_transport_lost("socket_closed");
                assert_eq!(
                    ledger.mark_transport_lost("socket_closed"),
                    vec![locator.command_id.clone()],
                    "{name}"
                );
            }
            "restart" => {
                let persisted = serde_json::to_string(&ledger).unwrap();
                ledger = serde_json::from_str::<DomainCommandLedger>(&persisted)
                    .unwrap()
                    .restore_after_restart();
                locator = serde_json::from_value::<DomainCommandLocator>(json!(locator))
                    .unwrap()
                    .restore_after_restart();
            }
            other => panic!("unexpected interruption {other}"),
        }

        let connected_host = case["connectedHostId"].as_str().unwrap();
        assert!(
            locator.domain_receipt_request("foreign-host").is_none(),
            "{name}: foreign host must not poll receipt"
        );
        assert_eq!(
            json!(locator.domain_receipt_request(connected_host)),
            case["expectedReceiptRequest"],
            "{name}: receipt request"
        );
        assert_eq!(
            ledger.reconcile_effects(connected_host),
            vec![DomainRecoveryEffect::CheckDomainReceipt {
                request: serde_json::from_value(case["expectedReceiptRequest"].clone()).unwrap(),
            }],
            "{name}: ledger reconcile effects"
        );

        let auth_scope: DomainCommandScope =
            serde_json::from_value(case["authenticatedScope"].clone()).unwrap();
        let current_rev = case["currentRevision"].as_u64();

        let effects = if !case["lookupError"].is_null() {
            let code = case["lookupError"]["code"].as_str().unwrap();
            let message = case["lookupError"]["message"].as_str().unwrap();
            let _ = locator.on_receipt_lookup_error(connected_host, code, message);
            ledger.on_receipt_lookup_error(&locator.command_id, connected_host, code, message)
        } else {
            let wire: DomainReceiptWire =
                serde_json::from_value(case["receiptWire"].clone()).unwrap();
            if case["expectedState"] == "unknown" && case["expectedHalted"].is_null() {
                assert_eq!(
                    domain_receipt_outcome(&locator, connected_host, &auth_scope, &wire),
                    DomainReceiptOutcome::StillUnknown,
                    "{name}: outcome"
                );
            }
            let _ = locator.settle_receipt(connected_host, &auth_scope, &wire, current_rev);
            ledger.settle_receipt(
                &locator.command_id,
                connected_host,
                &auth_scope,
                &wire,
                current_rev,
            )
        };

        let stored = ledger.get(&locator.command_id).unwrap();
        assert_eq!(
            stored, &locator,
            "{name}: ledger and standalone locator parity"
        );
        let state_json = json!(stored.state);
        assert_eq!(state_json["kind"], case["expectedState"], "{name}: state");
        assert_eq!(
            json!(stored.recovery_halted_reason),
            case["expectedHalted"],
            "{name}: halted reason"
        );

        if let Some(expected_rev) = case["expectedClearRevision"].as_u64() {
            assert_eq!(
                effects,
                vec![DomainRecoveryEffect::ClearPendingIfRevisionMatches {
                    command_id: locator.command_id.clone(),
                    domain: locator.domain.clone(),
                    method: locator.method.clone(),
                    scope: locator.scope.clone(),
                    expected_revision: expected_rev,
                }],
                "{name}: clear revision effect"
            );
        } else if let Some(halted_code) = case["expectedHalted"].as_str() {
            assert_eq!(
                effects,
                vec![DomainRecoveryEffect::HaltRecoveryForRevokedPeer {
                    command_id: locator.command_id.clone(),
                    code: halted_code.to_owned(),
                }],
                "{name}: halt effect"
            );
            // Once peer is revoked, automatic reconnect must not spin polling domain.receipt.
            assert!(
                ledger.reconcile_effects(connected_host).is_empty(),
                "{name}: revoked peer halts auto polling"
            );
        } else {
            assert!(effects.is_empty(), "{name}: no unexpected effects");
        }

        if state_json["kind"] == "rejected" {
            assert_eq!(
                state_json["code"], case["expectedRejectedCode"],
                "{name}: rejected code"
            );
            assert_eq!(
                state_json["noMutation"], case["expectedNoMutation"],
                "{name}: noMutation"
            );
        }
    }
}

#[test]
fn domain_command_locator_rejects_stale_mismatched_and_late_local_errors() {
    let mut local = DomainCommandLocator::new(
        "host-1",
        "bookmarks",
        "pin",
        "4d3f9c10-6a21-4e77-9b14-100000000099",
        DomainCommandScope::Project {
            project_id: "proj-a".into(),
        },
    )
    .with_target("bm-1")
    .with_payload_sha256("aaaa");

    // Pre-enqueue failure settles locally with no_mutation=true.
    let mut not_sent = local.clone();
    not_sent.local_not_sent("socket_closed_before_write".into());
    assert!(matches!(
        not_sent.state,
        SubmissionState::Rejected {
            no_mutation: true,
            ..
        }
    ));
    assert!(not_sent.domain_receipt_request("host-1").is_none());

    // Once uncertain, late local_not_sent must NEVER overwrite Unknown!
    local.mark_transport_lost("eof_after_flush");
    local.local_not_sent("late_local_error".into());
    assert!(matches!(local.state, SubmissionState::Unknown { .. }));

    let valid = json!({
        "commandId": "4d3f9c10-6a21-4e77-9b14-100000000099",
        "domain": "bookmarks",
        "method": "pin",
        "scope": { "kind": "project", "projectId": "proj-a" },
        "target": "bm-1",
        "payloadSha256": "aaaa",
        "admissionState": "accepted",
        "submissionUnknown": false,
        "result": { "ok": true }
    });
    for (field, bad_val) in [
        ("commandId", json!("other-id")),
        ("domain", json!("other-domain")),
        ("method", json!("unpin")),
        ("scope", json!({"kind": "host"})),
        ("scope", json!({"kind": "project", "projectId": "proj-b"})),
        ("projectId", json!("proj-b")),
        ("target", json!("bm-wrong")),
        ("target", Value::Null),
        ("payloadSha256", json!("bbbb")),
        ("payloadSha256", Value::Null),
        ("payloadSha256", json!("")),
        ("submissionUnknown", json!(true)),
        ("admissionState", json!("pending")),
        ("admissionState", json!("notFound")),
        ("admissionState", json!("rejected")),
    ] {
        let mut mutated = valid.clone();
        mutated[field] = bad_val;
        let wire: DomainReceiptWire = serde_json::from_value(mutated).unwrap();
        assert_eq!(
            domain_receipt_outcome(
                &local,
                "host-1",
                &DomainCommandScope::Project {
                    project_id: "proj-a".into()
                },
                &wire
            ),
            DomainReceiptOutcome::StillUnknown,
            "mismatched {field} must stay StillUnknown"
        );
    }
}
