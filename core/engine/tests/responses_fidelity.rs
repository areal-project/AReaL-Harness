//! 仅 localhost SSE 夹具：端到端验证 decoder、持久历史和下一次 HTTP 请求，不调用外部模型。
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

#[tokio::test]
async fn confirmed_reasoning_summary_survives_terminal_null_and_engine_reopen_without_promoting_orphans()
 {
    for mode in ["done", "added", "summary_text_done", "genuinely_empty"] {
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
                        "summary": null,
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
            assert_eq!(settled.turns.last().unwrap().status, TurnStatus::Completed);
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
        let input = second_request["input"].as_array().unwrap();
        assert!(
            !input
                .iter()
                .any(|v| v["id"] == "rs-orphan-added" || v["id"] == "rs-orphan-stream"),
            "mode={mode}: unconfirmed orphan reasoning item leaked into replayed request: {input:?}"
        );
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
        let expected = if mode == "genuinely_empty" {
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
