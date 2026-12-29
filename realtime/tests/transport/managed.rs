//! 真实管道验证调用方管理时限时的握手顺序、流控和断开分类。
use super::*;
use tokio_tungstenite::tungstenite::protocol::{CloseFrame, frame::coding::CloseCode};

const PREINFER: &str = "_x_asr_candidate";

fn settings() -> Value {
    json!({
        "sm_onset_threshold":0.925, "listening_onset_threshold":"off",
        "backchannel_role":"depend_on_system_speak", "recipient_barge":0.3,
        "k_user":1, "hill_c":1.53, "k_max":9, "tail_tau":0.05, "trans_tau":0.2,
        "use_transd":true, "sp_min":4, "hangover":0, "direct_idle_k":6,
        "gate_rare_classes_on_transition":false, "pre_roll_chunks":4,
        "idle_reset_ms":0, "idle_reset_interval_ms":60000, "max_speech_duration_s":20,
        "preinfer":true, "dedup_overlapping_segments":false
    })
}

fn start(window: usize) -> Value {
    json!({"mode":"turn","max_inflight":window, "settings":{
            "preinfer":true,"listening_onset_threshold":null,"k_user":1},
        "managed":{"ping_interval_ms":1000,"ping_timeout_ms":500}})
}

async fn connected(window: usize) -> (Client, Socket, Value) {
    let (mut c, mut s) = Client::new(start(window)).await;
    assert_eq!(
        c.get().await,
        json!({"type":"connected","version":1,"mode":"turn"})
    );
    emit(
        &mut s,
        json!({"type":"session.created","session":{"id":"test","type":"transcription"}}),
    )
    .await;
    let update = receive(&mut s).await;
    let mut audio = update["session"]["audio"].clone();
    assert_eq!(
        audio["input"]["transcription"]["_x_turn_settings"],
        json!({"preinfer":true,"listening_onset_threshold":"off","k_user":1})
    );
    audio["input"]["transcription"]["_x_turn_settings"] = settings();
    let ack = json!({"type":"session.updated","session":{
            "id":"test","type":"transcription","_x_test_fixture":false,
            "_x_backend_epoch":"a".repeat(32),"_x_stream_epoch":"b".repeat(32),"audio":audio
    }});
    (c, s, ack)
}

async fn ready(window: usize) -> (Client, Socket) {
    let (mut c, mut s, ack) = connected(window).await;
    emit(&mut s, ack).await;
    let mut actual = settings();
    actual["listening_onset_threshold"] = Value::Null;
    actual["max_speech_duration_s"] = json!(20.0);
    assert_eq!(
        c.get().await,
        json!({"type":"ready","version":1,"mode":"turn",
        "backend_epoch":"a".repeat(32),"stream_epoch":"b".repeat(32),"settings":actual})
    );
    (c, s)
}

fn append(seq: u64) -> Value {
    json!({"type":"append","seq":seq,"audio":STANDARD.encode([0;5120]),"playing":seq==0})
}

#[tokio::test]
async fn rejects_duplicate_keys_in_the_handshake_even_if_the_last_value_matches() {
    let (mut c, mut s, ack) = connected(1).await;
    let duplicate = ack
        .to_string()
        .replace(r#""preinfer":true"#, r#""preinfer":false,"preinfer":true"#);
    assert_ne!(duplicate, ack.to_string());
    s.send(Message::Text(duplicate.into())).await.unwrap();
    assert_eq!(c.get().await, json!({"type":"error","code":"BAD_MESSAGE"}));
    c.exit(false).await;
}

#[tokio::test]
async fn settings_errors_are_specific_and_only_exact_admission_pressure_can_retry() {
    for (rejection, code) in [
        (
            json!({"type":"error","error":{"type":"server_error","message":"RESOURCE_EXHAUSTED: full"}}),
            "TURN_CAPACITY_BUSY",
        ),
        (
            json!({"type":"error","error":{"type":"server_error","message":"RESOURCE_EXHAUSTED: quota"}}),
            "REALTIME_REJECTED",
        ),
        (
            json!({"type":"error","error":{"type":"server_error","message":"RESOURCE_EXHAUSTED: full","extra":1}}),
            "REALTIME_REJECTED",
        ),
        (
            json!({"type":"session.failed","detail":"private"}),
            "REALTIME_REJECTED",
        ),
        (json!({"k_user":2}), "TURN_SETTINGS_MISMATCH"),
        (json!({"preinfer":1}), "BAD_TURN_SETTINGS"),
    ] {
        let (mut c, mut s, mut ack) = connected(1).await;
        if rejection.get("type").is_some() {
            ack = rejection;
        } else {
            let target = &mut ack["session"]["audio"]["input"]["transcription"]["_x_turn_settings"];
            for (key, value) in rejection.as_object().unwrap() {
                target[key] = value.clone();
            }
        }
        emit(&mut s, ack).await;
        assert_eq!(c.get().await, json!({"type":"error","code":code}));
        c.exit(false).await;
    }
}

#[tokio::test]
async fn caller_owns_all_receipt_deadlines_while_keepalive_runs() {
    let (mut c, mut s) = ready(16).await;
    for i in 0..16 {
        c.send(append(i)).await;
        assert_eq!(receive(&mut s).await["_x_client_seq_no"], i);
    }
    // 两个完整的心跳周期长于独立模式的回执期限。满窗时也必须收发控制帧。
    for _ in 0..2 {
        let ping = timeout(LIMIT, s.next()).await.unwrap().unwrap().unwrap();
        assert!(ping.is_ping(), "{ping:?}");
        s.flush().await.unwrap();
    }
    for i in 0..16 {
        let mut frame = receipt(i);
        frame[PREINFER] = json!(i % 2 == 0);
        emit(&mut s, frame.clone()).await;
        assert_eq!(c.get().await, frame);
    }
    c.send(json!({"type":"close"})).await;
    let close = timeout(LIMIT, s.next()).await.unwrap().unwrap().unwrap();
    assert!(matches!(
        close,
        Message::Close(Some(CloseFrame {
            code: CloseCode::Normal,
            ..
        }))
    ));
    s.flush().await.unwrap();
    assert_eq!(c.get().await["type"], "closed");
    c.exit(true).await;
}

#[tokio::test]
async fn still_requires_candidate_and_enforces_managed_window() {
    for (extra, code) in [(true, "TURN_BACKPRESSURE"), (false, "BAD_TURN_CANDIDATE")] {
        let (mut c, mut s) = ready(1).await;
        c.send(append(0)).await;
        let _ = receive(&mut s).await;
        if extra {
            c.send(append(1)).await;
        } else {
            emit(&mut s, receipt(0)).await;
        }
        assert_eq!(c.get().await["code"], code);
        c.exit(false).await;
    }
}

#[tokio::test]
async fn missed_heartbeat_has_a_transport_error_and_no_fabricated_receipt() {
    let (mut c, _s) = ready(1).await;
    assert_eq!(c.get().await, json!({"type":"error","code":"PING_TIMEOUT"}));
    c.exit(false).await;
}

#[tokio::test]
async fn connection_loss_is_distinct_from_peer_policy() {
    for (status, expected) in [
        (1000, "REMOTE_CLOSED"),
        (1001, "REMOTE_CLOSED"),
        (1012, "REMOTE_CLOSED"),
        (1008, "REMOTE_REJECTED"),
        (1011, "REMOTE_REJECTED"),
        (4000, "REMOTE_REJECTED"),
    ] {
        let (mut c, mut s) = ready(1).await;
        s.close(Some(CloseFrame {
            code: CloseCode::from(status),
            reason: "private".into(),
        }))
        .await
        .unwrap();
        assert_eq!(c.get().await, json!({"type":"error","code":expected}));
        c.exit(false).await;
    }
    let (mut c, mut s) = ready(1).await;
    s.close(None).await.unwrap();
    assert_eq!(c.get().await["code"], "REMOTE_REJECTED");
    c.exit(false).await;
    let (mut c, s) = ready(1).await;
    drop(s);
    assert_eq!(c.get().await["code"], "TRANSPORT_RESET");
    c.exit(false).await;
}

#[tokio::test]
async fn parent_eof_stops_handshake_and_full_window() {
    for awaiting_ready in [true, false] {
        let mut c;
        let mut s;
        if awaiting_ready {
            (c, s, _) = connected(1).await;
        } else {
            (c, s) = ready(1).await;
            c.send(append(0)).await;
            let _ = receive(&mut s).await;
        }
        drop(c.writer);
        let line = timeout(LIMIT, c.lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&line).unwrap()["code"],
            "INPUT_CLOSED"
        );
        assert!(
            !timeout(LIMIT, c.process.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        drop(s);
    }
}
