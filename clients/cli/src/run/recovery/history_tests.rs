use super::*;
use futures_util::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use tokio_tungstenite::{accept_async, tungstenite::Message};

fn turn(id: &str, status: &str) -> Value {
    json!({"id":id,"status":status,"usage":{"inputTokens":12,"cachedInputTokens":7,"outputTokens":1},"error":null})
}
fn message(id: &str, text: &str) -> Value {
    json!({"id":id,"type":"agentMessage","text":text})
}
fn row(t: &Value, item: Value) -> Value {
    json!({"sourceThreadId":"thread","sourceTurnId":t["id"],"sourceTurnStatus":t["status"],"sourceItemId":item["id"],"turn":t,"item":item})
}
fn page(rows: Vec<Value>, next: Option<&str>) -> Value {
    json!({"data":rows,"snapshotId":"snapshot","nextCursor":next,"complete":next.is_none()})
}
fn deferred(source: &Value) -> (Value, Vec<(Option<String>, Value)>) {
    let encoded = serde_json::to_string(source).unwrap();
    let id = source["sourceItemId"].as_str().unwrap();
    let hash = format!("{:x}", Sha256::digest(encoded.as_bytes()));
    let mid = encoded
        .char_indices()
        .nth(encoded.chars().count() / 2)
        .unwrap()
        .0;
    let a = format!("fragment-{id}-1");
    let b = format!("fragment-{id}-2");
    let placeholder = json!({"type":"historyDeferred","originalType":source["item"]["type"],"id":id,"totalBytes":encoded.len(),"version":hash,"cursor":a});
    let fragments=[(0,mid,&a,Some(b.as_str())),(mid,encoded.len(),&b,None)].into_iter().map(|(start,end,cursor,next)|{
        let r=json!({"sourceThreadId":"thread","sourceTurnId":source["sourceTurnId"],"sourceTurnStatus":"completed","sourceItemId":id,"fragment":{"text":&encoded[start..end],"offsetUtf8":start,"nextOffsetUtf8":end,"totalBytes":encoded.len(),"version":hash}});
        (Some(cursor.clone()),page(vec![r],next))
    }).collect();
    (placeholder, fragments)
}

async fn serve_history(
    ws: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    cursor: Option<String>,
    response: Option<Value>,
) {
    let text = ws.next().await.unwrap().unwrap().into_text().unwrap();
    let req: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(req["method"], "areal/conversation/history");
    assert_eq!(
        req["params"],
        json!({"threadId":"thread","view":"own","maxBytes":areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES,"cursor":cursor})
    );
    let Some(response) = response else {
        return;
    };
    ws.send(Message::Text(
        json!({"id":req["id"],"result":response}).to_string().into(),
    ))
    .await
    .unwrap();
}

async fn rpc(expect: Vec<(Option<String>, Value)>) -> (Rpc, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut ws = accept_async(socket).await.unwrap();
        for (cursor, response) in expect {
            serve_history(&mut ws, cursor, Some(response)).await;
        }
    });
    (
        Rpc::connect(&format!("ws://{address}"), "fixture")
            .await
            .unwrap(),
        server,
    )
}

#[tokio::test]
async fn bounded_recovery_projects_only_admitted_turns_in_order_and_reads_versioned_fragments() {
    let a = turn("a", "completed");
    let b = turn("b", "completed");
    let old = turn("other", "completed");
    let first = json!({"id":"first-a","type":"userMessage"});
    let (early, mut fragments) = deferred(&row(&a, message("body-a", "最早✓")));
    let media = json!({"id":"tool-a","type":"dynamicToolCall","arguments":{"irrelevant":"x".repeat(1400)},"contentItems":[{"type":"inputText","text":"x".repeat(512)},{"type":"inputImage","url":"unused"}]});
    let (tool, mut tool_frags) = deferred(&row(&a, media));
    let (foreign, _) = deferred(&row(&old, message("foreign", "unrelated")));
    // 最新页仅含 B 的后缀与仍然活跃的 C；A 的回执及 B 的首项位于冷页。
    let snapshot = json!({"history":{"snapshotId":"snapshot","nextCursor":"old","complete":false},"thread":{"id":"thread","turns":[{ "id":"b","status":"completed","items":[message("body-b","最后")]},{"id":"c","status":"inProgress","items":[]}],"desktop":{"queue":{"items":[{"id":"q","turnId":"b","status":"completed"},{"id":"qc","turnId":"c","status":"running"}]},"interactions":[]}}});
    let rows = vec![
        row(&old, foreign),
        row(&a, first),
        row(&a, early),
        row(&a, tool),
        row(&b, json!({"id":"first-b","type":"userMessage"})),
    ];
    let mut expect = vec![(
        Some("old".into()),
        page(rows, Some("outside-original-turns")),
    )];
    expect.append(&mut tool_frags);
    expect.append(&mut fragments);
    let (rpc, server) = rpc(expect).await;
    let anchors = BTreeMap::from([
        ("a".into(), "first-a".into()),
        ("b".into(), "first-b".into()),
    ]);
    let state = recover(
        &rpc,
        snapshot,
        "thread",
        Tracked {
            accepted: &BTreeSet::from(["a".into()]),
            queued: &BTreeSet::from(["q".into(), "qc".into()]),
            settled: &BTreeSet::new(),
            anchors: &anchors,
        },
        false,
        true,
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert_eq!(state.active.as_deref(), Some("c"));
    assert_eq!(state.events.len(), 2);
    let ta = &state.events[0]["params"]["turn"];
    let tb = &state.events[1]["params"]["turn"];
    assert_eq!(ta["id"], "a");
    assert_eq!(tb["id"], "b");
    assert_eq!(turn_result_text(ta), "最早✓");
    assert_eq!(turn_result_text(tb), "最后");
    assert_eq!(
        ta["items"][1]["contentItems"][0]["type"],
        "unsupportedMedia"
    );
    assert_eq!(ta["usage"]["cachedInputTokens"], 7);
}

#[tokio::test]
async fn history_digest_and_snapshot_mismatch_and_missing_anchor_never_produce_success() {
    let t = turn("t", "completed");
    let anchor = BTreeMap::from([("t".into(), "u".into())]);
    for scenario in [
        "bad-digest",
        "wrong-snapshot",
        "missing-anchor",
        "other-thread",
        "gap-offset",
    ] {
        let (wrapped, mut parts) = deferred(&row(&t, message("a", "GOOD")));
        let mut entries = vec![
            row(&t, json!({"type":"userMessage","id":"u"})),
            row(&t, wrapped),
        ];
        if scenario == "missing-anchor" {
            entries.remove(0);
        }
        if scenario == "wrong-snapshot" {
            parts[0].1["snapshotId"] = json!("unrelated");
            parts.truncate(1);
        }
        if scenario == "gap-offset" {
            parts[0].1["data"][0]["fragment"]["offsetUtf8"] = json!(1);
            parts.truncate(1);
        }
        if scenario == "other-thread" {
            parts[0].1["data"][0]["sourceThreadId"] = json!("different");
            parts.truncate(1);
        }
        if scenario == "bad-digest" {
            for (_, p) in &mut parts {
                let s = p["data"][0]["fragment"]["text"]
                    .as_str()
                    .unwrap()
                    .replace("GOOD", "FAKE");
                p["data"][0]["fragment"]["text"] = json!(s);
            }
        }
        let mut expected = vec![(None, page(entries, None))];
        expected.append(&mut parts);
        let (rpc, server) = rpc(expected).await;
        assert!(
            completed_turn(&rpc, "thread", "t", &anchor, true, true)
                .await
                .is_err(),
            "{scenario}"
        );
        server.await.unwrap();
    }
}

#[test]
fn complete_hot_requires_original_user_id_not_just_any_observed_user_message() {
    let mut anchors = BTreeMap::new();
    remember_start(
        &mut anchors,
        &json!({"id":"t","items":[{"id":"u","type":"userMessage"}]}),
    );
    let hot = json!({"id":"t","items":[{"id":"u","type":"userMessage"},message("a","final")]});
    assert!(complete_hot(&hot, anchors.get("t")));
    assert!(!complete_hot(
        &json!({"id":"t","items":[{"id":"steer","type":"userMessage"}]}),
        anchors.get("t")
    ));
    assert!(!complete_hot(&hot, anchors.get("another")));
}

#[test]
fn only_structured_size_error_allows_metadata_fallback_before_submission() {
    assert!(baseline_budget_error(&anyhow::anyhow!(
        "Core: {}",
        json!({"code":-32004,"data":{"reason":"HISTORY_BUDGET_TOO_SMALL"}})
    )));
    for e in [
        "Core response deadline",
        "Core: permission denied HISTORY_BUDGET_TOO_SMALL",
        "Core: {}",
        "Core: {\"data\":{\"reason\":\"NOT_FOUND\"}}",
    ] {
        assert!(!baseline_budget_error(&anyhow::anyhow!("{e}")));
    }
}

#[tokio::test]
async fn completed_turn_recovers_via_rotated_endpoint_when_first_history_socket_drops() {
    let t = turn("turn-vpp", "completed");
    let entries = [
        row(&t, json!({"type": "userMessage", "id": "user-anchor-vpp"})),
        row(&t, message("msg-mid", "A中")),
        row(&t, message("msg-final", "🦀Z")),
    ];
    let anchors = BTreeMap::from([("turn-vpp".into(), "user-anchor-vpp".into())]);
    let (reader, server) = rpc(vec![(None, page(entries.to_vec(), None))]).await;
    let whole = completed_turn(&reader, "thread", "turn-vpp", &anchors, true, true)
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(turn_result_text(&whole), "A中\n🦀Z");
    // 页从新到旧读取，页内按时间正序。枚举两个间隙的所有切法。
    for cuts in [&[][..], &[1], &[2], &[1, 2]] {
        let mut pages = Vec::new();
        let mut end = entries.len();
        let mut cursor = None;
        for &start in cuts.iter().rev().chain([0].iter()) {
            let next = (start != 0).then(|| format!("before-{start}"));
            pages.push((cursor, page(entries[start..end].to_vec(), next.as_deref())));
            cursor = next;
            end = start;
        }
        for drop_at in 0..pages.len() {
            let recovered = rotate_after_pages(pages.clone(), drop_at, &anchors).await;
            assert_eq!(recovered, whole, "cuts={cuts:?} drop_at={drop_at}");
            if drop_at > 0 {
                let mut drift = pages[..=drop_at].to_vec();
                drift[drop_at].1["snapshotId"] = json!("drift");
                let (reader, server) = rpc(drift).await;
                let err = completed_turn(&reader, "thread", "turn-vpp", &anchors, true, true)
                    .await
                    .unwrap_err();
                assert_eq!(err.to_string(), "history snapshot changed");
                server.await.unwrap();
            }
        }
    }
}

async fn rotate_after_pages(
    pages: Vec<(Option<String>, Value)>,
    drop_at: usize,
    anchors: &BTreeMap<String, String>,
) -> Value {
    let old_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let old_addr = old_listener.local_addr().unwrap();
    let new_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let new_addr = new_listener.local_addr().unwrap();

    let endpoint_slot = std::sync::Arc::new(std::sync::Mutex::new((
        format!("ws://{old_addr}"),
        "token-old".to_owned(),
    )));
    let slot_for_old = endpoint_slot.clone();

    // 旧端点在指定页回包前断开。新端点从第一页重读，已返回的前缀不能重复投影。
    let prefix = pages[..=drop_at].to_vec();
    let old_server = tokio::spawn(async move {
        let (socket, _) = old_listener.accept().await.unwrap();
        let mut ws = accept_async(socket).await.unwrap();
        for (i, (cursor, response)) in prefix.into_iter().enumerate() {
            serve_history(&mut ws, cursor, (i != drop_at).then_some(response)).await;
        }
        *slot_for_old.lock().unwrap() = (format!("ws://{new_addr}"), "token-new".to_owned());
        drop(ws);
    });

    let new_server = tokio::spawn(async move {
        let (socket, _) = new_listener.accept().await.unwrap();
        let mut ws = accept_async(socket).await.unwrap();
        // 1. initialize
        let init_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let init_req: Value = serde_json::from_str(&init_txt).unwrap();
        assert_eq!(init_req["method"], "initialize");
        ws.send(Message::Text(
            json!({"id": init_req["id"], "result": {}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        // 2. initialized notification
        let initialized_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let initialized_msg: Value = serde_json::from_str(&initialized_txt).unwrap();
        assert_eq!(initialized_msg["method"], "initialized");
        // 3. areal/thread/observe
        let obs_txt = ws.next().await.unwrap().unwrap().into_text().unwrap();
        let obs_req: Value = serde_json::from_str(&obs_txt).unwrap();
        assert_eq!(obs_req["method"], "areal/thread/observe");
        ws.send(Message::Text(
            json!({
                "id": obs_req["id"],
                "result": {
                    "thread": {"id": "thread", "turns": []},
                    "history": {"snapshotId": "snap-rotated", "nextCursor": null, "complete": true}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
        for (cursor, response) in pages {
            serve_history(&mut ws, cursor, Some(response)).await;
        }
        while let Some(Ok(frame)) = ws.next().await {
            assert!(
                !frame.is_text(),
                "unexpected request after receipt: {frame}"
            );
        }
    });

    let local = local::Local::for_test_rotatable(endpoint_slot);
    let mut client_rpc = Rpc::connect(&format!("ws://{old_addr}"), "token-old")
        .await
        .unwrap();
    let mut total_reconnects = 0u8;

    let recovered = completed_turn_with_reobserve(
        &mut client_rpc,
        &local,
        "thread",
        "turn-vpp",
        anchors,
        true,
        true,
        &mut total_reconnects,
    )
    .await
    .expect("completed_turn_with_reobserve must recover across runtime rotation");

    client_rpc.close().await;
    old_server.await.unwrap();
    new_server.await.unwrap();
    assert_eq!(total_reconnects, 1);
    assert_eq!(recovered["id"], "turn-vpp");
    assert_eq!(recovered["status"], "completed");
    assert_eq!(recovered["items"].as_array().unwrap().len(), 2);
    recovered
}
