use super::*;
use areal_client_core::{
    self as core,
    remote::{Notification, decode_notification},
};

fn text(v: &Value) -> String {
    v.as_str().unwrap().to_owned()
}
fn decode(raw: String) -> Value {
    parse(&raw).unwrap()
}

#[test]
fn shared_vectors() {
    let data: Value = parse(include_str!(
        "../../../../../schemas/client-state-contract-vectors.json"
    ))
    .unwrap();
    let mut count = 0;
    for (group, cases) in data.as_object().unwrap() {
        let Some(cases) = cases.as_array() else {
            continue;
        };
        for case in cases {
            let mut b = SessionBridge::new();
            let i = &case["input"];
            let raw = i["result"].to_string();
            let rows = i["rows"].to_string();
            let limit = i["limit"].as_u64().map(|n| n as u32);
            let mut id = data["identity"].clone();
            let actual = match group.as_str() {
                "commandDecision" => match i["op"].as_str().unwrap() {
                    "settle" => decode(b.settle_command(raw).unwrap()),
                    "admit" => decode(b.admit_command(raw).unwrap()),
                    "outcome" => {
                        match command::host_command_outcome(&i["result"], &text(&i["requestId"])) {
                            Ok(v) => json!({"outcome":v}),
                            Err(code) => json!({"errorCode":code}),
                        }
                    }
                    "zone" => json!(command::task_draft_time_zone(&i["configuration"])),
                    "close" => command::closed_side_outcome(&text(&i["threadId"])),
                    _ => panic!(),
                },
                "receiptSelection" => decode(b.select_receipt(i.to_string()).unwrap()),
                "sidebarPage" => decode(b.sidebar_page(rows, limit).unwrap()),
                "sidebarMove" => decode(
                    b.sidebar_move(rows, i["index"].as_u64().unwrap() as u32, limit)
                        .unwrap(),
                ),
                "sidebarSearch" => decode(
                    b.sidebar_search(rows, i["archived"] == true, text(&i["needle"]))
                        .unwrap(),
                ),
                "findInThread" => {
                    b.replace_find_rows("t".into(), i["initial"].to_string(), false)
                        .unwrap();
                    let old = decode(b.find_in_thread("中".into()));
                    let hit = &old["hits"][0];
                    b.replace_find_rows(text(&i["threadId"]), rows, i["historyComplete"] == true)
                        .unwrap();
                    json!({"previousCurrent":b.is_current_hit(text(&hit["rowKey"]),hit["revision"].as_f64().unwrap()),"result":decode(b.find_in_thread(text(&i["needle"])))})
                }
                "displayCache" => {
                    let (h, s) = (&i["host"], &i["session"]);
                    json!({"read":core::session_read_key(h,s),"display":core::session_display_key(&text(&h["hostId"]),s),"sanitized":core::sanitize_session_display(s)})
                }
                "shellDelta" => {
                    b.install_shell_snapshot(id.to_string(), data["shell"].to_string())
                        .unwrap();
                    id["sequence"] = json!(1);
                    match b.apply_shell_delta(id.to_string(), case["delta"].to_string()) {
                        Ok(true) => json!(b.core.shell.view),
                        Err(_) => Value::Null,
                        _ => panic!(),
                    }
                }
                "sessionStream" => {
                    id["sequence"] = json!(1);
                    b.install_session(
                        id.to_string(),
                        json!({"kind":"live"}).to_string(),
                        data["snapshot"].to_string(),
                    )
                    .unwrap();
                    let Notification::Session(e) =
                        decode_notification(case["event"].clone(), None).unwrap()
                    else {
                        panic!()
                    };
                    let effects = b.apply_event(json!(e).to_string()).unwrap();
                    assert_eq!(effects.contains("resubscribeSession"), case["resubscribe"]);
                    assert_eq!(b.freshness(), text(&case["state"]));
                    decode(b.snapshot_json())
                }
                "conversationPatch" => {
                    let mut snap = case.get("snapshot").unwrap_or(&data["snapshot"]).clone();
                    for patch in case["patches"].as_array().unwrap() {
                        if core::apply_conversation_patch_in_place(&mut snap, patch).is_err() {
                            snap = Value::Null;
                            break;
                        }
                    }
                    snap
                }
                "recoveryAndReceipt" => {
                    let result = &case["result"];
                    let outcome = decode(
                        b.send_receipt(
                            "host".into(),
                            "p".into(),
                            "thread".into(),
                            text(&result["commandId"]),
                            result.to_string(),
                        )
                        .unwrap(),
                    );
                    let state = if outcome["outcome"] == "stillUnknown" {
                        json!("unknown")
                    } else {
                        outcome["outcome"].clone()
                    };
                    assert_eq!(state, case["state"]);
                    if state == "rejected" {
                        assert_eq!(outcome["noMutation"], case["noMutation"])
                    }
                    count += 1;
                    continue;
                }
                _ => panic!("{group}"),
            };
            assert_eq!(actual, case["expected"], "{group} {}", case["name"]);
            count += 1;
        }
    }
    assert_eq!(count, 111);
}

#[test]
fn reject_malformed_and_wrong_project() {
    let b = SessionBridge::new();
    assert!(b.sidebar_page("{}".into(), None).is_err());
    assert!(b.select_receipt("{}".into()).is_err());
    assert!(b.admit_command("[".into()).is_err());
    let raw = json!({"commandId":"id","method":"session.send","admissionState":"accepted","submissionUnknown":false,"target":{"threadId":"thread","projectId":"other"}});
    assert_eq!(
        decode(
            b.send_receipt(
                "h".into(),
                "p".into(),
                "thread".into(),
                "id".into(),
                raw.to_string()
            )
            .unwrap()
        )["outcome"],
        "stillUnknown"
    );
}
