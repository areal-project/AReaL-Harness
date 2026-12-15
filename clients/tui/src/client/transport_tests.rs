use super::*;
use std::path::Path;
use tempfile::tempdir;
use tokio::io::{AsyncWriteExt, DuplexStream};
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, Role, WebSocketConfig};

async fn fixture(
    pipe_size: usize,
    config: Option<WebSocketConfig>,
    path: Option<&Path>,
) -> (Client, WebSocketStream<DuplexStream>) {
    let (left, right) = tokio::io::duplex(pipe_size);
    let (a, b) = tokio::join!(
        WebSocketStream::from_raw_socket(left, Role::Client, config),
        WebSocketStream::from_raw_socket(right, Role::Server, None),
    );
    (
        Client::from_socket(a, Diagnostics::at(path.map(Path::to_owned))),
        b,
    )
}

fn close(code: u16, reason: &'static str) -> Message {
    Message::Close(Some(CloseFrame {
        code: code.into(),
        reason: reason.into(),
    }))
}

fn record(path: &Path) -> Value {
    let text = std::fs::read_to_string(path).unwrap();
    assert_eq!(text.lines().count(), 1);
    let event: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(event["schema"], "areal.transport-event/v1");
    assert!(event["observedAtMs"].as_u64().is_some());
    event
}

#[tokio::test]
async fn peer_close_exposes_only_the_code_and_exact_known_pairs() {
    let dir = tempdir().unwrap();
    for (code, reason, expected) in [
        (
            1013,
            "SUBSCRIPTION_LAGGED",
            "peer_reported_subscription_lagged",
        ),
        (
            1013,
            "CORE_SEND_QUEUE_FULL",
            "peer_reported_send_queue_full",
        ),
        (
            1011,
            "SUBSCRIPTION_CLOSED",
            "peer_reported_subscription_closed",
        ),
        (
            1009,
            "RESPONSE_TOO_LARGE",
            "peer_reported_response_too_large",
        ),
        (1008, "SUBSCRIPTION_LAGGED", "close_frame"),
        (
            1013,
            "SUBSCRIPTION_LAGGED secret-fixture\u{001b}[5m",
            "close_frame",
        ),
    ] {
        let path = dir.path().join("transport.jsonl");
        let (mut client, mut peer) = fixture(1024, None, Some(&path)).await;
        peer.send(close(code, reason)).await.unwrap();
        let error = client.recv().await.unwrap_err().to_string();
        assert!(error.contains(expected) && error.contains(&code.to_string()));
        assert!(!error.contains(reason));
        assert_eq!(client.recv().await.unwrap_err().to_string(), error);
        let mut event = record(&path);
        event.as_object_mut().unwrap().remove("observedAtMs");
        assert_eq!(
            event,
            json!({
                "schema":"areal.transport-event/v1", "code":"peer_closed", "operation":"read",
                "detail":expected, "closeCode":code,
            })
        );
        std::fs::remove_file(path).unwrap();
    }
}

#[tokio::test]
async fn full_event_queue_drains_in_socket_order_and_retains_its_own_error() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("transport.jsonl");
    let (mut client, mut peer) = fixture(65536, None, Some(&path)).await;
    let capacity = client.rx.max_capacity();
    for index in 0..capacity {
        peer.send(Message::Text(json!({"index":index}).to_string().into()))
            .await
            .unwrap();
    }
    let terminal = json!({"method":"turn/completed", "params":{"threadId":"thread","turn":{"id":"turn","status":"completed"}}});
    peer.send(Message::Text(terminal.to_string().into()))
        .await
        .unwrap();
    // 读者未排空队列时，写端已停止，首因也不依赖在满队列里再次 try_send。
    tokio::time::timeout(Duration::from_secs(2), client.tx.closed())
        .await
        .unwrap();
    assert!(!path.exists());
    for index in 0..capacity {
        assert_eq!(client.recv().await.unwrap()["index"], index);
    }
    assert_eq!(client.recv().await.unwrap(), terminal);
    assert!(
        client
            .recv()
            .await
            .unwrap_err()
            .to_string()
            .contains("event_queue_full")
    );
    assert_eq!(record(&path)["code"], "event_stream_closed");
    assert_eq!(record(&path)["detail"], "event_queue_full");
    assert_eq!(record(&path)["queueCapacity"], capacity);
}

async fn recv_json(peer: &mut WebSocketStream<DuplexStream>) -> Value {
    serde_json::from_str(peer.next().await.unwrap().unwrap().to_text().unwrap()).unwrap()
}
async fn send_json(peer: &mut WebSocketStream<DuplexStream>, value: Value) {
    peer.send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

#[tokio::test(start_paused = true)]
async fn normal_exit_only_closes_the_observer_after_queued_requests() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("events");
    let (mut client, mut peer) = fixture(1024, None, Some(&path)).await;
    client.send("areal/capabilities", json!({})).unwrap();
    let before = tokio::time::Instant::now();
    let (_, ()) = tokio::join!(client.close(), async {
        assert_eq!(recv_json(&mut peer).await["method"], "areal/capabilities");
        assert!(matches!(peer.next().await, Some(Ok(Message::Close(None)))));
    });
    assert!(before.elapsed() < CLOSE_TIMEOUT);
    assert!(!path.exists());
}

#[tokio::test]
async fn headless_preserves_completed_turn_before_close_and_keeps_missing_outcome_unknown() {
    let dir = tempdir().unwrap();
    for terminal in [true, false] {
        let path = dir.path().join("events");
        let (mut client, mut peer) = fixture(1024, None, Some(&path)).await;
        let server = tokio::spawn(async move {
            let start = recv_json(&mut peer).await;
            assert_eq!(start["method"], "thread/start");
            send_json(
                &mut peer,
                json!({"id":start["id"],"result":{"thread":{"id":"thread"}}}),
            )
            .await;
            let start = recv_json(&mut peer).await;
            assert_eq!(start["method"], "areal/turn/start");
            send_json(
                &mut peer,
                json!({"id":start["id"],"result":{"turn":{"id":"target"}}}),
            )
            .await;
            if terminal {
                send_json(&mut peer, json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"target","status":"completed"}}})).await;
            }
            peer.send(close(1013, "private-fixture")).await.unwrap();
            while let Some(Ok(message)) = peer.next().await {
                // 观察者掉线不应自动发 turn/interrupt，也不重放刚才的请求。
                assert!(!message.is_text());
            }
        });
        let result = crate::headless::run(
            &mut client,
            None,
            vec![areal_protocol::Input::text("fixture")],
        )
        .await;
        client.tx.closed().await;
        server.await.unwrap();
        if terminal {
            result.unwrap();
            assert!(!path.exists());
        } else {
            let err = result.unwrap_err().to_string();
            assert!(err.contains("peer_closed") && err.contains("turn outcome unknown"));
            assert!(!err.contains("private-fixture"));
            assert_eq!(record(&path)["code"], "peer_closed");
        }
    }
}

#[tokio::test]
async fn different_wire_failures_survive_a_missing_diagnostics_directory() {
    let dir = tempdir().unwrap();
    let bad_dest = dir.path().join("fixture-private-path/events");
    let good_dest = dir.path().join("events");
    for (injection, expected) in [
        ("invalid_json", "invalid_json"),
        ("oversize", "frame_capacity"),
        ("nontext_opcode", "websocket_protocol"),
        ("eof", "stream_eof"),
    ] {
        let config = WebSocketConfig::default().max_message_size(Some(16));
        let dest = if injection == "oversize" {
            &good_dest
        } else {
            &bad_dest
        };
        let (mut client, mut peer) = fixture(1024, Some(config), Some(dest)).await;
        match injection {
            "invalid_json" => peer
                .send(Message::Text("private input".into()))
                .await
                .unwrap(),
            "oversize" => peer
                .send(Message::Text(".".repeat(32).into()))
                .await
                .unwrap(),
            "nontext_opcode" => peer.get_mut().write_all(&[0x83, 0]).await.unwrap(),
            "eof" => drop(peer),
            _ => unreachable!(),
        }
        let err = client.recv().await.unwrap_err().to_string();
        assert!(err.contains(expected), "{err}");
        assert!(!err.contains("private"));
        if injection == "oversize" {
            let event = record(&good_dest);
            assert_eq!(event["messageBytes"], 32);
            assert_eq!(event["limitBytes"], 16);
        }
    }
}

#[tokio::test(start_paused = true)]
async fn stalled_request_reply_and_pong_writes_have_a_bounded_specific_error() {
    for operation in ["request", "rpc_reply", "pong"] {
        let (mut client, mut peer) = fixture(24, None, None).await;
        match operation {
            "request" => {
                client
                    .send("fixture", json!({"private": "x".repeat(100)}))
                    .unwrap();
            }
            "rpc_reply" => send_json(&mut peer, json!({"id":1,"method":"fixture"})).await,
            "pong" => peer.send(Message::Ping(vec![1; 80].into())).await.unwrap(),
            _ => unreachable!(),
        }
        let err = client.recv().await.unwrap_err().to_string();
        let code = if operation == "pong" {
            "pong_send_failed"
        } else {
            "request_send_failed"
        };
        assert!(
            err.contains(code) && err.contains(operation) && err.contains("write_timeout"),
            "{err}"
        );
        assert!(!err.contains("private"));
    }
}

#[tokio::test]
async fn websocket_io_details_distinguish_read_and_write_without_error_text() {
    let error = WsError::Io(std::io::Error::new(
        std::io::ErrorKind::ConnectionReset,
        "private fixture",
    ));
    let err = Failure::websocket("read", &error).to_string();
    assert!(err.contains("websocket_io") && err.contains("connection_reset"));
    assert!(!err.contains("private"));
    let mut broken = futures_util::sink::unfold((), |_, _: Message| {
        std::future::ready(Err::<(), _>(WsError::Io(std::io::Error::new(
            std::io::ErrorKind::BrokenPipe,
            "private fixture",
        ))))
    });
    let err = write_frame(
        &mut broken,
        Message::Text("private request".into()),
        "request",
    )
    .await
    .unwrap_err()
    .to_string();
    assert!(err.contains("request_send_failed") && err.contains("broken_pipe"));
    assert!(!err.contains("private"));
}

#[tokio::test]
async fn closed_request_channel_cannot_hide_a_queued_terminal_after_interaction() {
    let (tx, mut requests) = mpsc::channel(8);
    let (events, rx) = mpsc::channel(8);
    let mut client = Client::for_test(tx, rx);
    let peer = tokio::spawn(async move {
        let req = requests.recv().await.unwrap();
        events
            .send(json!({"id":req["id"],"result":{"thread":{"id":"t"}}}))
            .await
            .unwrap();
        let req = requests.recv().await.unwrap();
        assert_eq!(req["method"], "areal/turn/start");
        requests.close();
        for event in [
            json!({"id":req["id"],"result":{"turn":{"id":"own"}}}),
            json!({"method":"areal/interaction/requested","params":{"interaction":{"threadId":"t","turnId":"own"}}}),
            json!({"method":"turn/completed","params":{"threadId":"t","turn":{"id":"own","status":"completed"}}}),
        ] {
            events.send(event).await.unwrap();
        }
        assert!(requests.recv().await.is_none());
    });
    crate::headless::run(
        &mut client,
        None,
        vec![areal_protocol::Input::text("fixture")],
    )
    .await
    .unwrap();
    peer.await.unwrap();
}

#[tokio::test]
async fn coalescing_event_queue_absorbs_thousand_token_reasoning_burst_without_overflow() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("transport.jsonl");
    let (mut client, mut peer) = fixture(512 * 1024, None, Some(&path)).await;
    let mut expected_reasoning = String::new();
    for idx in 0..1200 {
        let token = format!("r{idx} ");
        expected_reasoning.push_str(&token);
        send_json(
            &mut peer,
            json!({
                "method": "item/reasoning/textDelta",
                "params": {
                    "threadId": "t1",
                    "turnId": "u1",
                    "itemId": "r1",
                    "contentIndex": 0,
                    "delta": token,
                }
            }),
        )
        .await;
    }
    let mut expected_text = String::new();
    for idx in 0..300 {
        let token = format!("m{idx} ");
        expected_text.push_str(&token);
        send_json(
            &mut peer,
            json!({
                "method": "item/agentMessage/delta",
                "params": {
                    "threadId": "t1",
                    "turnId": "u1",
                    "itemId": "a1",
                    "delta": token,
                }
            }),
        )
        .await;
    }
    send_json(
        &mut peer,
        json!({
            "method": "turn/completed",
            "params": {"threadId": "t1", "turn": {"id": "u1", "status": "completed"}}
        }),
    )
    .await;
    // 给后台 socket 读协程排空帧并执行队尾合并的机会。
    tokio::time::sleep(Duration::from_millis(50)).await;
    let mut got_reasoning = String::new();
    let mut got_text = String::new();
    loop {
        let event = client.recv().await.unwrap();
        match event["method"].as_str() {
            Some("item/reasoning/textDelta") => {
                got_reasoning.push_str(event["params"]["delta"].as_str().unwrap());
            }
            Some("item/agentMessage/delta") => {
                got_text.push_str(event["params"]["delta"].as_str().unwrap());
            }
            Some("turn/completed") => break,
            other => panic!("unexpected method {other:?}"),
        }
    }
    assert_eq!(got_reasoning, expected_reasoning);
    assert_eq!(got_text, expected_text);
    assert!(!path.exists(), "burst must not trigger event_queue_full");
}

#[tokio::test]
async fn connect_with_opt_out_declares_suppressed_methods_and_accepts_large_responses_over_4mib() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}", listener.local_addr().unwrap());
    let large_payload = "x".repeat(5 * 1024 * 1024);
    let expected_payload = large_payload.clone();
    let server = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let config = WebSocketConfig::default()
            .max_message_size(Some(areal_protocol::MAX_RESPONSE_BYTES))
            .max_frame_size(Some(areal_protocol::MAX_RESPONSE_BYTES));
        let mut ws = tokio_tungstenite::accept_async_with_config(tcp, Some(config))
            .await
            .unwrap();
        let init: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(init["method"], "initialize");
        assert_eq!(
            init["params"]["capabilities"]["optOutNotificationMethods"],
            json!([
                "item/reasoning/textDelta",
                "item/reasoning/summaryTextDelta"
            ])
        );
        ws.send(Message::Text(
            json!({"id": init["id"], "result": {"userAgent": "fixture"}})
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
        let initialized: Value =
            serde_json::from_str(ws.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(initialized["method"], "initialized");
        ws.send(Message::Text(
            json!({
                "method": "turn/completed",
                "params": {
                    "threadId": "t1",
                    "turn": {"id": "u1", "status": "completed", "large": large_payload}
                }
            })
            .to_string()
            .into(),
        ))
        .await
        .unwrap();
    });
    let mut client =
        Client::connect_with_opt_out(&endpoint, None, crate::headless::OPT_OUT_NOTIFICATIONS)
            .await
            .unwrap();
    let completed = client.recv().await.unwrap();
    assert_eq!(completed["method"], "turn/completed");
    assert_eq!(
        completed["params"]["turn"]["large"].as_str().unwrap().len(),
        expected_payload.len()
    );
    server.await.unwrap();
}
