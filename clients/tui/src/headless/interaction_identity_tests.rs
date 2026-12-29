use super::*;
use tokio::sync::mpsc;

async fn early_interactions(goal: bool, own: bool) {
    let (tx, mut requests) = mpsc::channel(16);
    let (events, rx) = mpsc::channel(16);
    let mut client = Client::for_test(tx, rx);
    let peer = tokio::spawn(async move {
        let observe = requests.recv().await.unwrap();
        events
            .send(json!({"id":observe["id"],"result":{"thread":{"id":"shared"}}}))
            .await
            .unwrap();
        let start = requests.recv().await.unwrap();
        let method = if goal {
            "areal/goal/create"
        } else {
            "areal/turn/start"
        };
        assert_eq!(start["method"], method);
        let pending = |id| json!({"threadId":"shared","turnId":id,"status":"pending"});
        for &id in if own {
            &["other", "own"][..]
        } else {
            &["other"][..]
        } {
            events
                .send(json!({"method":"areal/interaction/requested","params":{"interaction":pending(id)}}))
                .await
                .unwrap();
        }
        let view = |seq, turn: Option<&str>, status| json!({"threadId":"shared","eventSequence":seq,"goal":{"id":"g","activeTurnId":turn,"status":status}});
        let result = if goal {
            view(2, Some("own"), "active")
        } else {
            json!({"turn":{"id":"own"}})
        };
        events
            .send(json!({"id":start["id"],"result":result}))
            .await
            .unwrap();
        if goal {
            let get = requests.recv().await.unwrap();
            assert_eq!(get["method"], "areal/goal/get");
            // 旧快照里的活动 Turn 不得覆盖该 Goal 较新的所有者。
            events
                .send(json!({"id":get["id"],"result":view(1,Some("other"),"active")}))
                .await
                .unwrap();
        }
        let lookup = requests.recv().await.unwrap();
        assert_eq!(
            lookup["method"], "areal/interaction/list",
            "cannot interrupt before binding the submitted operation"
        );
        let mut list = vec![pending("other")];
        if own {
            list.push(pending("own"));
        }
        events
            .send(json!({"id":lookup["id"],"result":{"revision":1,"data":list}}))
            .await
            .unwrap();
        if own {
            let stop = requests.recv().await.unwrap();
            assert_eq!(stop["method"], "turn/interrupt");
            assert_eq!(stop["params"], json!({"threadId":"shared","turnId":"own"}));
        }
        let terminal = if goal {
            json!({"method":"areal/goal/updated","params":view(3,None,"completed")})
        } else {
            json!({"method":"turn/completed","params":{"threadId":"shared","turn":{"id":"own","status":"completed"}}})
        };
        events.send(terminal).await.unwrap();
        assert!(requests.recv().await.is_none());
    });
    let result = if goal {
        goal_with_profile(
            &mut client,
            Some("shared".into()),
            "fixture".into(),
            None,
            None,
        )
        .await
    } else {
        run(
            &mut client,
            Some("shared".into()),
            vec![Input::text("fixture")],
        )
        .await
    };
    drop(client);
    peer.await.unwrap();
    result.unwrap();
}

#[tokio::test]
async fn resumed_turn_checks_pending_owner_before_interrupting_early_approvals() {
    for own in [false, true] {
        early_interactions(false, own).await;
    }
}

#[tokio::test]
async fn resumed_goal_never_interrupts_another_turn_of_the_thread() {
    for own in [false, true] {
        early_interactions(true, own).await;
    }
}

#[test]
fn failed_turn_reports_classified_cause_without_projecting_turn_contents() {
    let turn = json!({"id":"private-id","status":"interrupted","items":[{"text":"private prompt and model output"}],
        "error":{"message":"private path","outcome":{"code":"HARNESS_INTERRUPTED","details":{"reason":"core_shutdown_observed","other":"private detail"}}}});
    assert_eq!(
        turn_failure(&turn),
        "turn ended: interrupted; outcome=HARNESS_INTERRUPTED; reason=core_shutdown_observed"
    );
    let turn = json!({"status":"failed","error":{"outcome":{"code":"PRIVATE_TOKEN","details":{"reason":"private data","httpStatus":429}}}});
    assert_eq!(
        turn_failure(&turn),
        "turn ended: failed; outcome=unknown; HTTP 429"
    );
}

const STREAM: &str = "A中🦀Z";

#[tokio::test(start_paused = true)]
async fn headless_recovers_from_lagged_disconnect_without_replaying_turn_start() {
    for capacity in [1, 2, 16] {
        for cut in (0..=STREAM.len()).filter(|&i| STREAM.is_char_boundary(i)) {
            lagged_disconnect(capacity, cut).await;
        }
    }
}

async fn lagged_disconnect(capacity: usize, cut: usize) {
    let (tx1, mut req1) = mpsc::channel(capacity);
    let (ev1, rx1) = mpsc::channel(capacity);
    let mut client = Client::for_test(tx1, rx1);

    let (tx2, mut req2) = mpsc::channel(capacity);
    let (ev2, rx2) = mpsc::channel(capacity);
    let mut next_client = Some(Client::for_test(tx2, rx2));
    let mut reconnect = || -> ReconnectFuture<'_> {
        let taken = next_client.take().context("exhausted mock reconnects");
        Box::pin(async move { taken })
    };

    let peer1 = tokio::spawn(async move {
        let start_thread = req1.recv().await.unwrap();
        assert_eq!(start_thread["method"], "thread/start");
        ev1.send(json!({"id":start_thread["id"],"result":{"thread":{"id":"t-lag"}}}))
            .await
            .unwrap();
        let start_turn = req1.recv().await.unwrap();
        assert_eq!(start_turn["method"], "areal/turn/start");
        ev1.send(json!({"id":start_turn["id"],"result":{"turn":{"id":"turn-1"}}}))
            .await
            .unwrap();
        for ch in STREAM[..cut].chars() {
            ev1.send(json!({
                "method":"item/agentMessage/delta",
                "params":{"threadId":"t-lag","turnId":"turn-1","itemId":"msg-1","delta":ch.to_string()}
            })).await.unwrap();
        }
        // 模拟 1013 SUBSCRIPTION_LAGGED 导致首条连接断开。
        drop(ev1);
        assert!(req1.recv().await.is_none());
    });

    let peer2 = tokio::spawn(async move {
        let observe = req2.recv().await.unwrap();
        assert_eq!(observe["method"], "areal/thread/observe");
        assert!(observe["params"].get("mode").is_none());
        ev2.send(json!({
            "id": observe["id"],
            "result": {
                "thread": {
                    "id": "t-lag",
                    "turns": [{
                        "id": "turn-1",
                        "status": "inProgress",
                        "items": [{"id": "msg-1", "type": "agentMessage", "text": &STREAM[..cut]}]
                    }]
                }
            }
        }))
        .await
        .unwrap();
        ev2.send(json!({
            "method":"item/agentMessage/delta",
            "params":{"threadId":"t-lag","turnId":"turn-1","itemId":"msg-1","delta":&STREAM[cut..]}
        }))
        .await
        .unwrap();
        ev2.send(json!({
            "method":"turn/completed",
            "params":{"threadId":"t-lag","turn":{"id":"turn-1","status":"completed"}}
        }))
        .await
        .unwrap();
        // 恢复期间绝不能重发 areal/turn/start。
        while let Some(extra) = req2.recv().await {
            assert_ne!(extra["method"], "areal/turn/start");
        }
    });

    run_with_profile_and_reconnect(
        &mut client,
        None,
        vec![Input::text("fixture")],
        None,
        false,
        Some(&mut reconnect),
    )
    .await
    .unwrap();
    drop(client);
    peer1.await.unwrap();
    peer2.await.unwrap();
}

#[tokio::test]
async fn headless_reconciles_lost_turn_start_reply_via_receipt_and_keeps_missing_unknown() {
    for has_receipt in [true, false] {
        let (tx1, mut req1) = mpsc::channel(16);
        let (ev1, rx1) = mpsc::channel(16);
        let mut client = Client::for_test(tx1, rx1);

        let (tx2, mut req2) = mpsc::channel(16);
        let (ev2, rx2) = mpsc::channel(16);
        let mut next_client = Some(Client::for_test(tx2, rx2));
        let mut reconnect = || -> ReconnectFuture<'_> {
            let taken = next_client.take().context("exhausted mock reconnects");
            Box::pin(async move { taken })
        };

        let peer = tokio::spawn(async move {
            let start_thread = req1.recv().await.unwrap();
            ev1.send(json!({"id":start_thread["id"],"result":{"thread":{"id":"t-lost"}}}))
                .await
                .unwrap();
            let start_turn = req1.recv().await.unwrap();
            assert_eq!(start_turn["method"], "areal/turn/start");
            let submitted_req_id = start_turn["params"]["requestId"]
                .as_str()
                .unwrap()
                .to_owned();
            // 在返回 areal/turn/start 响应之前断开连接。
            drop(ev1);

            let lookup = req2.recv().await.unwrap();
            assert_eq!(lookup["method"], "areal/request/read");
            assert_eq!(lookup["params"]["requestId"], submitted_req_id);
            let data = if has_receipt {
                json!([{
                    "method": "areal/turn/start",
                    "requestId": submitted_req_id,
                    "result": {"turnId": "turn-admitted"}
                }])
            } else {
                json!([])
            };
            ev2.send(json!({"id": lookup["id"], "result": {"data": data}}))
                .await
                .unwrap();
            if has_receipt {
                let observe = req2.recv().await.unwrap();
                assert_eq!(observe["method"], "areal/thread/observe");
                ev2.send(json!({
                    "id": observe["id"],
                    "result": {
                        "thread": {
                            "id": "t-lost",
                            "turns": [{"id": "turn-admitted", "status": "completed", "items": []}]
                        }
                    }
                }))
                .await
                .unwrap();
            }
            while let Some(extra) = req2.recv().await {
                assert_ne!(extra["method"], "areal/turn/start");
            }
        });

        let result = run_with_profile_and_reconnect(
            &mut client,
            None,
            vec![Input::text("fixture")],
            None,
            false,
            Some(&mut reconnect),
        )
        .await;
        drop(client);
        peer.await.unwrap();
        if has_receipt {
            result.unwrap();
        } else {
            let err = result.unwrap_err().to_string();
            assert!(err.contains("turn outcome unknown"), "{err}");
        }
    }
}

#[tokio::test]
async fn headless_goal_recovers_from_disconnect_via_observe_and_goal_get() {
    let (tx1, mut req1) = mpsc::channel(16);
    let (ev1, rx1) = mpsc::channel(16);
    let mut client = Client::for_test(tx1, rx1);

    let (tx2, mut req2) = mpsc::channel(16);
    let (ev2, rx2) = mpsc::channel(16);
    let mut next_client = Some(Client::for_test(tx2, rx2));
    let mut reconnect = || -> ReconnectFuture<'_> {
        let taken = next_client.take().context("exhausted mock reconnects");
        Box::pin(async move { taken })
    };

    let peer = tokio::spawn(async move {
        let start = req1.recv().await.unwrap();
        ev1.send(json!({"id":start["id"],"result":{"thread":{"id":"t-goal"}}}))
            .await
            .unwrap();
        let create = req1.recv().await.unwrap();
        assert_eq!(create["method"], "areal/goal/create");
        ev1.send(json!({
            "id": create["id"],
            "result": {
                "threadId": "t-goal",
                "eventSequence": 1,
                "goal": {"id": "g-1", "status": "active", "activeTurnId": "turn-1"}
            }
        }))
        .await
        .unwrap();
        let _initial_get = req1.recv().await.unwrap();
        drop(ev1);

        let observe = req2.recv().await.unwrap();
        assert_eq!(observe["method"], "areal/thread/observe");
        ev2.send(json!({"id":observe["id"],"result":{"thread":{"id":"t-goal","turns":[]}}}))
            .await
            .unwrap();
        let goal_get = req2.recv().await.unwrap();
        assert_eq!(goal_get["method"], "areal/goal/get");
        ev2.send(json!({
            "id": goal_get["id"],
            "result": {
                "threadId": "t-goal",
                "eventSequence": 2,
                "goal": {"id": "g-1", "status": "completed", "activeTurnId": null}
            }
        }))
        .await
        .unwrap();
        while let Some(extra) = req2.recv().await {
            assert_ne!(extra["method"], "areal/goal/create");
        }
    });

    goal_with_profile_and_reconnect(
        &mut client,
        None,
        "ship fix".into(),
        None,
        None,
        Some(&mut reconnect),
    )
    .await
    .unwrap();
    drop(client);
    peer.await.unwrap();
}

#[test]
fn reconnect_shorter_duplicate_prefix_never_rewinds_printed_bytes() {
    let whole = collect_agent_delta(Some("msg"), STREAM, &mut HashMap::new());
    let snapshot =
        |end| json!({"items":[{"id":"msg","type":"agentMessage","text":&STREAM[..end]}]});
    let cuts: Vec<_> = (0..=STREAM.len())
        .filter(|&i| STREAM.is_char_boundary(i))
        .collect();
    for &cut in &cuts {
        for &prefix in cuts.iter().take_while(|&&i| i <= cut) {
            for &resume in cuts.iter().filter(|&&i| i >= cut) {
                let mut printed = HashMap::new();
                let mut output = collect_agent_delta(Some("msg"), &STREAM[..cut], &mut printed);
                output += &collect_snapshot_turn_messages(&snapshot(prefix), &mut printed);
                output += &collect_snapshot_turn_messages(&snapshot(resume), &mut printed);
                output += &collect_agent_delta(Some("msg"), &STREAM[resume..], &mut printed);
                assert_eq!(output, whole, "{cut} {prefix} {resume}");
                assert_eq!(
                    collect_snapshot_turn_messages(&snapshot(STREAM.len()), &mut printed),
                    ""
                );
            }
        }
    }
}

#[test]
fn reconnect_concatenation_preserves_exact_multibyte_utf8_without_gaps_or_duplicates() {
    let mut printed = HashMap::new();
    let mut rendered = String::new();
    // 断连前收到多字节 UTF-8 增量。
    rendered.push_str(&collect_agent_delta(
        Some("msg-utf8"),
        "思考🦀第一段\n",
        &mut printed,
    ));
    rendered.push_str(&collect_agent_delta(Some("msg-utf8"), "", &mut printed));
    // 模拟断连期间 Core 又生成了 "第二段\t\"引号\"✨"，重连原子快照包含前两段全量。
    let snapshot_turn = json!({
        "id": "turn-1",
        "status": "inProgress",
        "items": [
            {"id": "rs-1", "type": "reasoning", "content": ["ignored reasoning"]},
            {"id": "msg-utf8", "type": "agentMessage", "text": "思考🦀第一段\n第二段\t\"引号\"✨"}
        ]
    });
    rendered.push_str(&collect_snapshot_turn_messages(
        &snapshot_turn,
        &mut printed,
    ));
    // 同一快照再次对账必须幂等零输出。
    assert_eq!(
        collect_snapshot_turn_messages(&snapshot_turn, &mut printed),
        ""
    );
    // 重连后继续收到实时流式增量，再经历第二次断连并在终态快照包含第四段。
    rendered.push_str(&collect_agent_delta(
        Some("msg-utf8"),
        " + 第三段",
        &mut printed,
    ));
    let final_turn = json!({
        "id": "turn-1",
        "status": "completed",
        "items": [
            {"id": "msg-utf8", "type": "agentMessage", "text": "思考🦀第一段\n第二段\t\"引号\"✨ + 第三段✅终态"}
        ]
    });
    rendered.push_str(&collect_snapshot_turn_messages(&final_turn, &mut printed));
    assert_eq!(rendered, "思考🦀第一段\n第二段\t\"引号\"✨ + 第三段✅终态");
}

#[tokio::test]
async fn headless_recovery_falls_back_to_bounded_observe_when_response_too_large() {
    let (tx1, mut req1) = mpsc::channel(16);
    let (ev1, rx1) = mpsc::channel(16);
    let mut client = Client::for_test(tx1, rx1);

    let (tx2, mut req2) = mpsc::channel(16);
    let (ev2, rx2) = mpsc::channel(16);
    let mut next_client = Some(Client::for_test(tx2, rx2));
    let mut reconnect = || -> ReconnectFuture<'_> {
        let taken = next_client.take().context("exhausted mock reconnects");
        Box::pin(async move { taken })
    };

    let peer1 = tokio::spawn(async move {
        let start_thread = req1.recv().await.unwrap();
        ev1.send(json!({"id":start_thread["id"],"result":{"thread":{"id":"t-huge"}}}))
            .await
            .unwrap();
        let start_turn = req1.recv().await.unwrap();
        ev1.send(json!({"id":start_turn["id"],"result":{"turn":{"id":"turn-huge"}}}))
            .await
            .unwrap();
        drop(ev1);
    });

    let peer2 = tokio::spawn(async move {
        let full_observe = req2.recv().await.unwrap();
        assert_eq!(full_observe["method"], "areal/thread/observe");
        assert!(full_observe["params"].get("mode").is_none());
        ev2.send(json!({
            "id": full_observe["id"],
            "error": {
                "code": -32001,
                "message": "Core response exceeds the supported loading size",
                "data": {"reason": "RESPONSE_TOO_LARGE"}
            }
        }))
        .await
        .unwrap();

        let bounded_observe = req2.recv().await.unwrap();
        assert_eq!(bounded_observe["method"], "areal/thread/observe");
        assert_eq!(bounded_observe["params"]["mode"], "bounded");
        ev2.send(json!({
            "id": bounded_observe["id"],
            "result": {
                "thread": {
                    "id": "t-huge",
                    "turns": [{"id": "turn-huge", "status": "completed", "items": []}]
                }
            }
        }))
        .await
        .unwrap();
    });

    run_with_profile_and_reconnect(
        &mut client,
        None,
        vec![Input::text("fixture")],
        None,
        false,
        Some(&mut reconnect),
    )
    .await
    .unwrap();
    drop(client);
    peer1.await.unwrap();
    peer2.await.unwrap();
}
