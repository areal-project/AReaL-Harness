//! 仅 localhost SSE 夹具：端到端验证 decoder、持久历史和下一次 HTTP 请求，不调用外部模型。
#[path = "support/solve_only_http.rs"]
mod solve_only_http;
use areal_engine::{
    Engine, Limits,
    model::{HttpModel, ModelProtocol},
};
use areal_protocol::{Input, TurnStatus};
use axum::{Json, Router, http::HeaderMap, routing::post};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

#[tokio::test]
async fn completed_response_order_and_phases_survive_real_http_and_engine_restart() {
    let canonical = json!([
        {"type":"reasoning","id":"rs-fixture","summary":[],"encrypted_content":"opaque-fixture"},
        {"type":"message","id":"comment-fixture","role":"assistant","status":"completed","phase":"commentary","content":[{"type":"output_text","text":"Inspect. ","annotations":[]}]},
        {"type":"message","id":"answer-fixture","role":"assistant","status":"completed","phase":"final_answer","content":[{"type":"output_text","text":"Done.","annotations":[]}]}
    ]);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let output = canonical.clone();
    let app=Router::new().route("/",post(move |headers:HeaderMap, Json(body):Json<Value>| {
        let tx=tx.clone();let output=output.clone();
        async move {
            // 命名请求可与下一轮并发；只按可信请求用途采集解题请求，不依赖到达顺序。
            if headers.get("x-areal-model-purpose").and_then(|v|v.to_str().ok()) == Some("solve") {
                tx.send(body).unwrap();
            }
            let events=[
                json!({"type":"response.output_text.delta","delta":"Inspect. "}),
                json!({"type":"response.output_item.done","item":output[1]}),
                json!({"type":"response.output_item.done","item":output[0]}),
                json!({"type":"response.completed","response":{"id":"response-fixture","status":"completed","output":output,"usage":{"input_tokens":20,"output_tokens":9}}})
            ];
            let wire=events.iter().map(|event|format!("data: {event}\n\n")).collect::<String>();
            ([("content-type","text/event-stream")],wire)
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let mut thread_id: Option<String> = None;
    for round in 0..2 {
        let model = Arc::new(
            HttpModel::with_protocol(
                endpoint.clone(),
                "fixture".into(),
                None,
                ModelProtocol::Responses,
            )
            .unwrap(),
        );
        let engine = Engine::open(data.path(), model, Limits::default()).unwrap();
        let id = if let Some(id) = &thread_id {
            id.clone()
        } else {
            engine.create("/fixture".into()).await.unwrap().id
        };
        engine
            .start(&id, vec![Input::text("Continue")])
            .await
            .unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(10), engine.wait(&id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            completed.turns.last().unwrap().status,
            TurnStatus::Completed,
            "round={round}, error={:?}",
            completed.turns.last().unwrap().error
        );
        let request = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap();
        if round == 1 {
            let raw = request["input"].as_array().unwrap();
            let start = raw
                .iter()
                .position(|v| v["id"] == "rs-fixture")
                .expect("solve request must retain the prior reasoning item");
            assert_eq!(
                raw.get(start..start + 3),
                Some(canonical.as_array().unwrap().as_slice())
            );
            let count = raw
                .iter()
                .filter(|v| {
                    v["content"].as_array().is_some_and(|parts| {
                        parts.iter().any(|part| {
                            part["text"]
                                .as_str()
                                .is_some_and(|text| text.contains("Inspect. "))
                        })
                    })
                })
                .count();
            assert_eq!(
                count, 1,
                "streaming UI text must not become a second model message"
            );
            assert!(!request.to_string().contains("visibleMessageId"));
        }
        thread_id = Some(id);
        engine.shutdown().await;
    }
    server.abort();
}

#[tokio::test]
async fn late_null_reasoning_summary_preserves_prior_summary_across_http_replay() {
    let prior_item = json!({
        "type": "reasoning",
        "id": "rs-prior-summary",
        "summary": [{"type": "summary_text", "text": "prior summary"}],
        "encrypted_content": "opaque-prior"
    });
    let late_null_item = json!({
        "type": "reasoning",
        "id": "rs-prior-summary",
        "summary": null,
        "encrypted_content": "opaque-prior"
    });
    let answer_item = json!({
        "type": "message",
        "id": "msg-prior",
        "role": "assistant",
        "status": "completed",
        "phase": "final_answer",
        "content": [{"type": "output_text", "text": "Done.", "annotations": []}]
    });
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route(
        "/",
        post(move |headers: HeaderMap, Json(body): Json<Value>| {
            let tx = tx.clone();
            let prior_item = prior_item.clone();
            let late_null_item = late_null_item.clone();
            let answer_item = answer_item.clone();
            async move {
                if headers
                    .get("x-areal-model-purpose")
                    .and_then(|v| v.to_str().ok())
                    == Some("solve")
                {
                    tx.send(body).unwrap();
                }
                let events = [
                    json!({"type": "response.output_item.done", "output_index": 0, "item": prior_item}),
                    json!({"type": "response.output_item.done", "output_index": 1, "item": answer_item}),
                    json!({"type": "response.completed", "response": {"id": "resp-null-merge", "status": "completed", "output": [late_null_item, answer_item], "usage": {"input_tokens": 12, "output_tokens": 4}}}),
                ];
                let wire = events
                    .iter()
                    .map(|event| format!("data: {event}\n\n"))
                    .collect::<String>();
                ([("content-type", "text/event-stream")], wire)
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let model = Arc::new(
        HttpModel::with_protocol(endpoint, "fixture".into(), None, ModelProtocol::Responses)
            .unwrap(),
    );
    let engine = Engine::open(data.path(), model, Limits::default()).unwrap();
    let thread = engine.create("/fixture".into()).await.unwrap();
    for round in 0..2 {
        engine
            .start(&thread.id, vec![Input::text(format!("round-{round}"))])
            .await
            .unwrap();
        let completed = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            completed.turns.last().unwrap().status,
            TurnStatus::Completed
        );
        let request = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap();
        if round == 1 {
            let replayed = request["input"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["id"] == "rs-prior-summary")
                .expect("next-round replay must contain reasoning item");
            assert_eq!(
                replayed["summary"],
                json!([{"type": "summary_text", "text": "prior summary"}]),
                "late summary:null in response.completed wiped out prior summary"
            );
        }
    }
    engine.shutdown().await;
    server.abort();
}

fn progressive_summary_frames(mode: &str) -> Vec<Value> {
    let item = |text: &str| {
        json!({"type":"response.output_item.added","item":{
        "type":"reasoning","id":"rs-confirmed","summary":[{"type":"summary_text","text":text}],
        "encrypted_content":"opaque-confirmed-cipher"}})
    };
    let part = |text: &str| {
        json!({"type":"response.reasoning_summary_part.added",
        "item_id":"rs-confirmed","summary_index":0,"part":{"type":"summary_text","text":text}})
    };
    let delta = |text: &str| {
        json!({"type":"response.reasoning_summary_text.delta",
        "item_id":"rs-confirmed","summary_index":0,"delta":text})
    };
    let mut frames = match mode {
        "growing_item_during_delta" => vec![
            item("First "),
            delta("First "),
            item("First confirmed"),
            delta("confirmed part"),
        ],
        "shorter_part_snapshot" => vec![
            item("First confirmed"),
            part("First "),
            delta("confirmed part"),
        ],
        "replayed_part_snapshot" => vec![
            item("First confirmed"),
            part("First confirmed"),
            delta("First "),
            delta("confirmed part"),
        ],
        "empty_item_before_part" => vec![
            item(""),
            part("First confirmed"),
            delta("First "),
            delta("confirmed part"),
        ],
        "part_without_item_added" => vec![
            part("First confirmed"),
            delta("First "),
            delta("confirmed part"),
        ],
        _ => unreachable!(),
    };
    frames.push(
        json!({"type":"response.reasoning_summary_text.done","item_id":"rs-confirmed",
        "summary_index":1,"text":"Second confirmed part"}),
    );
    frames
}

#[tokio::test]
async fn confirmed_reasoning_summary_survives_terminal_null_and_engine_reopen_without_promoting_orphans()
 {
    let ordinary = [
        "done",
        "added",
        "added_then_restreamed_deltas",
        "added_then_suffix",
        "added_then_suffix_done",
        "summary_text_done",
        "genuinely_empty",
        "added_empty_placeholder",
    ];
    let progressive = [
        "growing_item_during_delta",
        "shorter_part_snapshot",
        "replayed_part_snapshot",
        "empty_item_before_part",
        "part_without_item_added",
    ];
    // 两种终态都必须能在重启后的实际请求中重建同一份摘要，包括中途快照早于/晚于文本游标的情形。
    for (mode, terminal_has_text) in ordinary.into_iter().map(|mode| (mode, false)).chain(
        progressive
            .into_iter()
            .flat_map(|mode| [false, true].map(|full| (mode, full))),
    ) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let app = Router::new().route(
            "/",
            post(move |headers: HeaderMap, Json(body): Json<Value>| {
                let tx = tx.clone();
                async move {
                    if headers
                        .get("x-areal-model-purpose")
                        .and_then(|v| v.to_str().ok())
                        == Some("solve")
                    {
                        tx.send(body).unwrap();
                    }
                    let expected_summary = json!([
                        {"type": "summary_text", "text": "First confirmed part"},
                        {"type": "summary_text", "text": "Second confirmed part"}
                    ]);
                    let orphan_added = json!({
                        "type": "response.output_item.added",
                        "item": {
                            "type": "reasoning",
                            "id": "rs-orphan-added",
                            "summary": [{"type": "summary_text", "text": "must never persist or replay"}],
                            "encrypted_content": "orphan-cipher"
                        }
                    });
                    let orphan_stream = json!({
                        "type": "response.reasoning_summary_text.done",
                        "item_id": "rs-orphan-stream",
                        "summary_index": 0,
                        "text": "orphan streamed summary"
                    });
                    let answer = json!({
                        "type": "message",
                        "id": "msg-confirmed",
                        "role": "assistant",
                        "status": "completed",
                        "phase": "final_answer",
                        "content": [{"type": "output_text", "text": "OK.", "annotations": []}]
                    });
                    let terminal_reasoning = json!({
                        "type": "reasoning",
                        "id": "rs-confirmed",
                        "summary": if terminal_has_text { expected_summary.clone() } else { Value::Null },
                        "encrypted_content": "opaque-confirmed-cipher"
                    });
                    let mut events = vec![orphan_added, orphan_stream];
                    match mode {
                        "done" => events.push(json!({
                            "type": "response.output_item.done",
                            "output_index": 0,
                            "item": {
                                "type": "reasoning",
                                "id": "rs-confirmed",
                                "summary": expected_summary,
                                "encrypted_content": "opaque-confirmed-cipher"
                            }
                        })),
                        "added" => events.push(json!({
                            "type": "response.output_item.added",
                            "output_index": 0,
                            "item": {
                                "type": "reasoning",
                                "id": "rs-confirmed",
                                "summary": expected_summary,
                                "encrypted_content": "opaque-confirmed-cipher"
                            }
                        })),
                        "added_then_restreamed_deltas" | "added_then_suffix" | "added_then_suffix_done" => {
                            events.push(json!({
                                "type": "response.output_item.added",
                                "output_index": 0,
                                "item": {
                                    "type": "reasoning",
                                    "id": "rs-confirmed",
                                    "summary": [{"type": "summary_text", "text": "First confirmed"}],
                                    "encrypted_content": "opaque-confirmed-cipher"
                                }
                            }));
                            let chunks: &[&str] = if mode == "added_then_restreamed_deltas" {
                                &["First ", "confirmed part"]
                            } else {
                                &[" part"]
                            };
                            for chunk in chunks {
                                events.push(json!({
                                    "type":"response.reasoning_summary_text.delta", "item_id":"rs-confirmed",
                                    "summary_index":0, "delta":chunk
                                }));
                            }
                            if mode == "added_then_suffix_done" {
                                events.push(json!({
                                    "type":"response.reasoning_summary_text.done", "item_id":"rs-confirmed",
                                    "summary_index":0, "text":"First confirmed part"
                                }));
                            }
                            events.push(json!({
                                "type": "response.reasoning_summary_text.done",
                                "item_id": "rs-confirmed",
                                "summary_index": 1,
                                "text": "Second confirmed part"
                            }));
                        }
                        "summary_text_done" => {
                            events.push(json!({
                                "type": "response.output_item.added",
                                "output_index": 0,
                                "item": {
                                    "type": "reasoning",
                                    "id": "rs-confirmed",
                                    "summary": [],
                                    "encrypted_content": "opaque-confirmed-cipher"
                                }
                            }));
                            events.push(json!({
                                "type": "response.reasoning_summary_text.delta",
                                "item_id": "rs-confirmed",
                                "summary_index": 0,
                                "delta": "First "
                            }));
                            events.push(json!({
                                "type": "response.reasoning_summary_text.done",
                                "item_id": "rs-confirmed",
                                "summary_index": 0,
                                "text": "First confirmed part"
                            }));
                            events.push(json!({
                                "type": "response.reasoning_summary_text.done",
                                "item_id": "rs-confirmed",
                                "summary_index": 1,
                                "text": "Second confirmed part"
                            }));
                        }
                        "genuinely_empty" => events.push(json!({
                            "type": "response.reasoning_summary_part.added",
                            "item_id": "rs-confirmed",
                            "summary_index": 0,
                            "part": {"type": "summary_text", "text": ""}
                        })),
                        "added_empty_placeholder" => events.push(json!({
                            "type": "response.output_item.added",
                            "output_index": 0,
                            "item": {
                                "type": "reasoning",
                                "id": "rs-confirmed",
                                "summary": [{"type": "summary_text", "text": ""}],
                                "encrypted_content": "opaque-confirmed-cipher"
                            }
                        })),
                        mode if progressive.contains(&mode) => events.extend(progressive_summary_frames(mode)),
                        _ => unreachable!(),
                    }
                    events.push(json!({
                        "type": "response.output_item.done",
                        "output_index": 0,
                        "item": terminal_reasoning
                    }));
                    events.push(json!({
                        "type": "response.output_item.done",
                        "output_index": 1,
                        "item": answer
                    }));
                    events.push(json!({
                        "type": "response.completed",
                        "response": {
                            "id": "resp-reopen",
                            "status": "completed",
                            "output": [terminal_reasoning, answer],
                            "usage": {"input_tokens": 12, "output_tokens": 4}
                        }
                    }));
                    let wire = events
                        .iter()
                        .map(|event| format!("data: {event}\n\n"))
                        .collect::<String>();
                    ([("content-type", "text/event-stream")], wire)
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let data = tempfile::tempdir().unwrap();
        let mut thread_id = None;
        let mut second_request = Value::Null;
        for round in 0..2 {
            let model = Arc::new(
                HttpModel::with_protocol(
                    endpoint.clone(),
                    "fixture".into(),
                    None,
                    ModelProtocol::Responses,
                )
                .unwrap(),
            );
            let engine = Engine::open(data.path(), model, Limits::default()).unwrap();
            let id = match thread_id.clone() {
                None => engine.create("/fixture".into()).await.unwrap().id,
                Some(existing) => existing,
            };
            engine
                .start(&id, vec![Input::text(format!("round-{round}"))])
                .await
                .unwrap();
            let settled = tokio::time::timeout(Duration::from_secs(10), engine.wait(&id))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                settled.turns.last().unwrap().status,
                TurnStatus::Completed,
                "{mode}, full terminal={terminal_has_text}, round={round}: {:?}",
                settled.turns.last().unwrap().error
            );
            let req = tokio::time::timeout(Duration::from_secs(10), rx.recv())
                .await
                .unwrap()
                .unwrap();
            if round == 1 {
                second_request = req;
            }
            thread_id = Some(id);
            engine.shutdown().await;
        }
        server.abort();
        for unconfirmed in [
            "rs-orphan-added",
            "rs-orphan-stream",
            "must never persist or replay",
            "orphan streamed summary",
            "orphan-cipher",
        ] {
            assert!(
                !second_request.to_string().contains(unconfirmed),
                "mode={mode}: {unconfirmed} leaked"
            );
        }
        let input = second_request["input"].as_array().unwrap();
        let confirmed_pos = input
            .iter()
            .position(|v| v["id"] == "rs-confirmed")
            .expect("confirmed reasoning item missing after Engine reopen");
        let answer_pos = input
            .iter()
            .position(|v| v["id"] == "msg-confirmed")
            .expect("confirmed message item missing after Engine reopen");
        assert!(
            confirmed_pos < answer_pos,
            "mode={mode}: native item order lost"
        );
        let confirmed = &input[confirmed_pos];
        assert_eq!(confirmed["encrypted_content"], "opaque-confirmed-cipher");
        let expected = if matches!(mode, "genuinely_empty" | "added_empty_placeholder") {
            json!([])
        } else {
            json!([
                {"type": "summary_text", "text": "First confirmed part"},
                {"type": "summary_text", "text": "Second confirmed part"}
            ])
        };
        assert_eq!(
            confirmed["summary"], expected,
            "mode={mode}: replayed summary after Engine reopen was {}",
            confirmed["summary"]
        );
    }
}

#[tokio::test]
async fn unconfirmed_native_thinking_cannot_reenter_reopened_responses_as_chat_thinking() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    const ORPHAN: &str = "unconfirmed native thought 37fa";
    const VISIBLE: &str = "Visible answer 48eb.";
    for terminal in ["empty", "failed", "incomplete", "eof"] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let requests = Arc::new(AtomicUsize::new(0));
        let seen = requests.clone();
        let app = Router::new().route("/", post(move |Json(request): Json<Value>| {
            let tx = tx.clone();
            let second = seen.fetch_add(1, Ordering::SeqCst) > 0;
            async move {
                tx.send(request).unwrap();
                let mut frames = if second {
                    vec![json!({"type":"response.output_text.delta","delta":"Confirmed."})]
                } else {
                    vec![
                        json!({"type":"response.reasoning_text.done","item_id":"rs-unconfirmed-37fa","content_index":0,"text":ORPHAN}),
                        json!({"type":"response.output_text.delta","delta":VISIBLE}),
                    ]
                };
                let usage = json!({"input_tokens":5,"output_tokens":2});
                let last = match if second { "empty" } else { terminal } {
                    "empty" => Some(json!({"type":"response.completed","response":{"status":"completed","output":[],"usage":usage}})),
                    "failed" => Some(json!({"type":"response.failed","response":{"status":"failed","error":{"code":"invalid_api_key"},"usage":usage}})),
                    "incomplete" => Some(json!({"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":usage}})),
                    _ => None,
                };
                frames.extend(last);
                let wire = frames.iter().map(|ev| format!("data: {ev}\n\n")).collect::<String>();
                ([("content-type","text/event-stream")], wire)
            }
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let data = tempfile::tempdir().unwrap();
        let mut thread_id = None;
        for round in 0..2 {
            let model = HttpModel::with_protocol(
                endpoint.clone(),
                "fixture".into(),
                None,
                ModelProtocol::Responses,
            )
            .unwrap();
            let engine = Engine::open(
                data.path(),
                Arc::new(solve_only_http::SolveOnlyHttpModel(model)),
                Limits {
                    watchdog_disable: true,
                    max_completion_retries: 0,
                    ..Default::default()
                },
            )
            .unwrap();
            let id = match thread_id.take() {
                Some(id) => id,
                None => engine.create("/fixture".into()).await.unwrap().id,
            };
            let prompt = if round == 0 {
                "before reopen"
            } else {
                "after reopen"
            };
            engine.start(&id, vec![Input::text(prompt)]).await.unwrap();
            let thread = tokio::time::timeout(Duration::from_secs(5), engine.wait(&id))
                .await
                .unwrap()
                .unwrap();
            let expected = if round == 0 && terminal != "empty" {
                TurnStatus::Failed
            } else {
                TurnStatus::Completed
            };
            assert_eq!(
                thread.turns.last().unwrap().status,
                expected,
                "{terminal}, round {round}"
            );
            let wire = rx.recv().await.unwrap().to_string();
            if round == 0 {
                assert!(thread.turns[0].items.iter().any(|i| matches!(i, areal_protocol::Item::Reasoning { content, .. } if content.iter().any(|s| s == ORPHAN))));
            } else {
                assert!(
                    !wire.contains(ORPHAN) && !wire.contains("rs-unconfirmed-37fa"),
                    "{terminal}: {wire}"
                );
                assert!(wire.contains(VISIBLE), "{terminal}: visible answer lost");
            }
            thread_id = Some(id);
            engine.shutdown().await;
        }
        assert_eq!(requests.load(Ordering::SeqCst), 2, "{terminal}");
        server.abort();
        let _ = server.await;
    }
}

#[tokio::test]
async fn websocket_continuation_reuses_previous_response_id_across_null_terminal_reasoning_summary()
{
    assert_ws_continuation("ws-cipher-1".into(), 16 * 1024 * 1024, false).await;
}

#[tokio::test]
async fn websocket_continuation_keeps_small_wire_delta_when_replayed_output_exceeds_wire_limit() {
    // 服务器刚生成的原生推理不需要再发给它；完整输入超出单帧预算，实际工具回执增量远小于上限。
    assert_ws_continuation("opaque prior output ".repeat(6000), 64 * 1024, false).await;
}

#[tokio::test]
async fn websocket_final_round_replans_full_input_when_tool_policy_changes() {
    assert_ws_continuation("opaque prior output ".repeat(16000), 128 * 1024, true).await;
}

async fn assert_ws_continuation(cipher: String, max_request_bytes: usize, final_round: bool) {
    use axum::{
        extract::ws::{Message as WsMessage, WebSocketUpgrade},
        routing::get,
    };
    use futures_util::StreamExt;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let oversized_history = cipher.len() > max_request_bytes;
    let handshakes = Arc::new(AtomicUsize::new(0));
    let seen_handshakes = handshakes.clone();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let requests = Arc::new(AtomicUsize::new(0));
    let app = Router::new().route(
        "/",
        get(move |ws: WebSocketUpgrade| {
            let seen_handshakes = seen_handshakes.clone();
            let tx = tx.clone();
            let cipher = cipher.clone();
            let requests = requests.clone();
            async move {
                seen_handshakes.fetch_add(1, Ordering::SeqCst);
                ws.on_upgrade(move |mut socket| async move {
                    while let Some(Ok(WsMessage::Text(raw))) = socket.next().await {
                        let req: Value = serde_json::from_str(&raw).unwrap();
                        let summary = raw.contains("Summarize this session prefix");
                        tx.send(req).unwrap();
                        if requests.fetch_add(1, Ordering::SeqCst) == 0 {
                            let added = json!({
                                "type": "response.output_item.added",
                                "output_index": 0,
                                "item": {
                                    "type": "reasoning",
                                    "id": "rs-ws-1",
                                    "summary": [{"type": "summary_text", "text": "Plan step 1"}],
                                    "encrypted_content": cipher
                                }
                            });
                            let call = json!({
                                "type": "function_call",
                                "id": "fc-ws-1",
                                "call_id": "call-ws-1",
                                "name": "echo_probe",
                                "arguments": "{}",
                                "status": "completed"
                            });
                            let completed = json!({
                                "type": "response.completed",
                                "response": {
                                    "id": "resp_ws_1",
                                    "status": "completed",
                                    "output": [
                                        {
                                            "type": "reasoning",
                                            "id": "rs-ws-1",
                                            "summary": null,
                                            "encrypted_content": null
                                        },
                                        call
                                    ],
                                    "usage": {"input_tokens": 10, "output_tokens": 5}
                                }
                            });
                            socket
                                .send(WsMessage::Text(added.to_string().into()))
                                .await
                                .unwrap();
                            let suffix = json!({"type":"response.reasoning_summary_text.delta",
                                "item_id":"rs-ws-1","summary_index":0,"delta":" then finish"});
                            socket.send(WsMessage::Text(suffix.to_string().into())).await.unwrap();
                            let orphan = json!({"type":"response.reasoning_text.done",
                                "item_id":"rs-ws-orphan","content_index":0,"text":"ws unconfirmed thought 320c"});
                            socket.send(WsMessage::Text(orphan.to_string().into())).await.unwrap();
                            socket
                                .send(WsMessage::Text(completed.to_string().into()))
                                .await
                                .unwrap();
                        } else {
                            let completed = json!({
                                "type": "response.completed",
                                "response": {
                                    "id": "resp_ws_2",
                                    "status": "completed",
                                    "output": [{
                                        "type": "message",
                                        "id": "msg-ws-2",
                                        "role": "assistant",
                                        "status": "completed",
                                        "content": [{"type": "output_text", "text": if summary { "Checkpoint: echo completed." } else { "Done." }, "annotations": []}]
                                    }],
                                    "usage": {"input_tokens": 12, "output_tokens": 3}
                                }
                            });
                            socket
                                .send(WsMessage::Text(completed.to_string().into()))
                                .await
                                .unwrap();
                            break;
                        }
                    }
                })
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let model = Arc::new(
        HttpModel::with_protocol(endpoint, "fixture".into(), None, ModelProtocol::Responses)
            .unwrap()
            .with_options(areal_engine::model::ModelOptions {
                responses_websocket: true,
                max_request_bytes,
                context_window_tokens: Some(1_000_000),
                ..Default::default()
            })
            .unwrap(),
    );
    struct EchoHost;
    #[async_trait::async_trait]
    impl areal_engine::tools::DynamicToolHost for EchoHost {
        fn id(&self) -> &str {
            "echo-host"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn call(
            &self,
            _: Value,
            _: tokio_util::sync::CancellationToken,
        ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
            Ok(areal_protocol::DynamicToolResponse {
                raw_mcp_result: None,
                content_items: vec![areal_protocol::ToolContent::InputText {
                    text: "probe-ok".into(),
                }],
                structured_content: None,
                success: true,
            })
        }
    }
    let engine = Engine::open(data.path(), model, Limits::default()).unwrap();
    let thread = engine
        .create_with_tools(
            "/fixture".into(),
            vec![areal_protocol::ToolDefinition {
                name: "echo_probe".into(),
                description: "echo probe".into(),
                input_schema: json!({"type": "object", "properties": {}}),
                output_schema: None,
            }],
            Arc::new(EchoHost),
        )
        .await
        .unwrap();
    let mut options = json!({"automaticSessionName":false});
    if final_round {
        options["maxModelRounds"] = json!(2);
    }
    engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId":thread.id,"expectedRevision":1,"options":options
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text("ws-continuity")])
        .await
        .unwrap();
    let settled = tokio::time::timeout(Duration::from_secs(20), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        settled.turns[0].status,
        areal_protocol::TurnStatus::Completed,
        "{:?}",
        settled.turns[0].error
    );
    let frames = std::iter::from_fn(|| rx.try_recv().ok()).collect::<Vec<_>>();
    let wire_facts: Vec<_> = frames
        .iter()
        .map(|frame| {
            let text = frame.to_string();
            (
                text.len(),
                frame["previous_response_id"].as_str(),
                text.contains("Summarize this session prefix"),
            )
        })
        .collect();
    if final_round {
        assert_eq!(
            frames.len(),
            3,
            "expected solve, summary, handoff: {wire_facts:?}"
        );
        assert!(wire_facts[1].2 && !wire_facts[2].2);
        assert_eq!(frames[2]["tool_choice"], "none");
        assert!(frames[2]["previous_response_id"].is_null());
        assert!(
            frames[2]
                .to_string()
                .contains("Checkpoint: echo completed.")
        );
        assert!(
            wire_facts
                .iter()
                .all(|(len, _, _)| *len < max_request_bytes)
        );
        assert!(settled.context_checkpoint.is_some());
        engine.shutdown().await;
        server.abort();
        return;
    }
    assert_eq!(
        frames.len(),
        2,
        "expected exactly two solve frames, observed (bytes, previous, summary): {wire_facts:?}"
    );
    let first = &frames[0];
    let second = &frames[1];
    if oversized_history {
        assert!(first.to_string().len() < max_request_bytes);
        assert!(second.to_string().len() < max_request_bytes);
        assert!(
            settled.context_checkpoint.is_none(),
            "a small delta caused unnecessary compaction"
        );
    }
    assert_eq!(
        handshakes.load(Ordering::SeqCst),
        1,
        "WebSocket dropped and reconnected instead of reusing same-Turn socket"
    );
    assert_eq!(
        second["previous_response_id"], "resp_ws_1",
        "WebSocket continuation lost previous_response_id: {second}"
    );
    let wire = second.to_string();
    assert!(!wire.contains("ws unconfirmed thought 320c") && !wire.contains("rs-ws-orphan"));
    assert!(
        second["input"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["type"] == "function_call_output" && item["call_id"] == "call-ws-1")
    );
    engine.shutdown().await;
    server.abort();
}
