//! 子进程、独立管道和真实 loopback WebSocket，只有上游模型是合成的。
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    net::{TcpListener, TcpStream},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};
use tokio_tungstenite::{WebSocketStream, accept_async, tungstenite::Message};

#[path = "transport/live_session.rs"]
mod live_session;
#[path = "transport/managed.rs"]
mod managed;

type Socket = WebSocketStream<TcpStream>;
const LIMIT: Duration = Duration::from_secs(4);

struct Client {
    process: Child,
    writer: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
}
impl Client {
    async fn new(mut start: Value) -> (Self, Socket) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        start["url"] = json!(format!("ws://{}", listener.local_addr().unwrap()));
        start["type"] = json!("start");
        start["version"] = json!(1);
        let binary = env!("CARGO_BIN_EXE_areal-realtime");
        let mut cli = match std::env::var_os("AREAL_REALTIME_TEST_RUNNER") {
            Some(path) => {
                let mut cmd = Command::new(path);
                cmd.arg(binary);
                cmd
            }
            None => Command::new(binary),
        };
        cli.env_clear()
            .arg("--loopback-test")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut process = {
            // macOS 上并发 spawn 可能在另一条管道设置 close-on-exec 前继承其写端，
            // 导致父端关闭后收不到 EOF。仅保护创建管道的过程，连接和收发仍然并发。
            #[cfg(target_os = "macos")]
            static SPAWN: std::sync::Mutex<()> = std::sync::Mutex::new(());
            #[cfg(target_os = "macos")]
            let _guard = SPAWN.lock().unwrap();
            cli.spawn().unwrap()
        };
        let lines = BufReader::new(process.stdout.take().unwrap()).lines();
        let writer = process.stdin.take().unwrap();
        let mut client = Self {
            process,
            lines,
            writer,
        };
        client.send(start).await;
        let socket = timeout(LIMIT, async {
            let (io, _) = tokio::select! {
                stream = listener.accept() => stream.unwrap(),
                exit = client.process.wait() => panic!("client exited before connecting: {exit:?}"),
            };
            accept_async(io).await.unwrap()
        })
        .await
        .unwrap();
        (client, socket)
    }
    async fn send(&mut self, cmd: Value) {
        self.writer
            .write_all(format!("{cmd}\n").as_bytes())
            .await
            .unwrap();
    }
    async fn get(&mut self) -> Value {
        let line = timeout(LIMIT, self.lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    }
    async fn exit(mut self, success: bool) {
        let status = timeout(LIMIT, self.process.wait()).await.unwrap().unwrap();
        assert_eq!(status.success(), success);
        assert!(self.lines.next_line().await.unwrap().is_none());
    }
}
async fn emit(s: &mut Socket, v: Value) {
    s.send(Message::Text(v.to_string().into())).await.unwrap()
}
async fn receive(s: &mut Socket) -> Value {
    let msg = timeout(LIMIT, s.next()).await.unwrap().unwrap().unwrap();
    serde_json::from_str(msg.to_text().unwrap()).unwrap()
}
async fn turn() -> (Client, Socket) {
    let (mut c, mut s) =
        Client::new(json!({"mode":"turn","max_inflight":2,"receipt_timeout_ms":800})).await;
    emit(
        &mut s,
        json!({"type":"session.created","session":{"id":"one","type":"transcription"}}),
    )
    .await;
    let update = receive(&mut s).await;
    assert_eq!(update["type"], "session.update");
    let audio = &update["session"]["audio"];
    assert_eq!(
        audio["input"]["transcription"]["_x_turn_receipts"],
        "x2-turn-160-v1"
    );
    emit(
        &mut s,
        json!({"type":"session.updated","session":{
            "id":"one","type":"transcription","_x_test_fixture":false,
            "_x_backend_epoch":"a".repeat(32),"_x_stream_epoch":"b".repeat(32),"audio":audio
        }}),
    )
    .await;
    assert_eq!(c.get().await["type"], "ready");
    (c, s)
}
fn receipt(i: u64) -> Value {
    json!({"type":"antduplex.frame","seq":i,"fed_ms":(i+1)*160,"_x_is_system_speak":i==0,
           "_x_backend_epoch":"a".repeat(32),"_x_stream_epoch":"b".repeat(32),
           "speech_start":i==0,"barge_confirmed":i==0,"speech_end":i==2,
           "segment_end":false,"continuation":false})
}

#[tokio::test]
async fn turn_full_window_and_same_socket_after_interruption() {
    let (mut c, mut s) = turn().await;
    for i in 0..3 {
        c.send(json!({"type":"append","seq":i,"audio":STANDARD.encode([0;5120]),"playing":i==0}))
            .await;
    }
    for i in 0..2 {
        assert_eq!(receive(&mut s).await["_x_client_seq_no"], i)
    }
    emit(&mut s, json!({"type":"input_audio_buffer.speech_started"})).await;
    emit(&mut s, receipt(0)).await;
    assert_eq!(c.get().await, receipt(0));
    assert_eq!(receive(&mut s).await["_x_client_seq_no"], 2);
    for i in 1..3 {
        emit(&mut s, receipt(i)).await;
        assert_eq!(c.get().await, receipt(i));
    }
    c.send(json!({"type":"close"})).await;
    assert_eq!(c.get().await["type"], "closed");
    c.exit(true).await;
}

#[tokio::test]
async fn invalid_epoch_and_missing_receipt_fail_closed() {
    for corrupt in [true, false] {
        let (mut c, mut s) = turn().await;
        c.send(json!({"type":"append","seq":0,"audio":STANDARD.encode([0;5120]),"playing":true}))
            .await;
        let _ = receive(&mut s).await;
        if corrupt {
            let mut event = receipt(0);
            event["_x_stream_epoch"] = json!("c".repeat(32));
            emit(&mut s, event).await;
        }
        let err = c.get().await;
        assert_eq!(
            err["code"],
            if corrupt {
                "BAD_TURN_RESULT"
            } else {
                "RECEIPT_TIMEOUT"
            }
        );
        c.exit(false).await;
    }
}

#[tokio::test]
async fn application_auth_failure_never_exposes_upstream_body() {
    let (mut c, mut s) = Client::new(json!({"mode":"turn"})).await;
    emit(
        &mut s,
        json!({"type":"error","error":{"code":"unauthorized","message":"redacted"}}),
    )
    .await;
    assert_eq!(
        c.get().await,
        json!({"type":"error","code":"AUTH_REJECTED"})
    );
    c.exit(false).await;
}

async fn live() -> (Client, Socket) {
    let (mut c,mut s)=Client::new(json!({"mode":"live","settings":{
        "profile":areal_realtime::live::PROFILE, "model":"example", "input_rate":16000,"output_rate":24000}})).await;
    let mut session = json!({"id":"s","type":"realtime","object":"realtime.session",
        "model":"example","sglang":{"granted":null}});
    emit(
        &mut s,
        json!({"type":"session.created","event_id":"e0","session":session}),
    )
    .await;
    let update = receive(&mut s).await;
    assert_eq!(update["type"], "session.update");
    session["output_modalities"] = json!(["audio"]);
    session["sglang"]["granted"] = json!({
        "interaction":"native","native_full_duplex":true,"client_commit":false,"strict_order":true,
        "input_modalities":["audio"],"output_modalities":["audio"],
        "input_audio_format":{"type":"audio/pcm","rate":16000},
        "output_audio_format":{"type":"audio/pcm","rate":24000},
        "supports_cancel":true,"supports_truncate":true,"rejections":[]
    });
    emit(&mut s,json!({"type":"session.updated","event_id":"e1","client_event_id":update["event_id"],"session":session})).await;
    let ready = c.get().await;
    assert_eq!(ready["supports_cancel"], true, "{ready}");
    assert_eq!(ready["output_rate"], 24000);
    assert_eq!(ready["supports_targeted_cancel"], false);
    assert_eq!(ready["cancel_scope"], "server_current");
    assert_eq!(ready["truncate_ack"], false);
    (c, s)
}

#[tokio::test]
async fn live_input_continues_during_output_and_closes_after_drain() {
    let (mut c, mut s) = live().await;
    let audio = STANDARD.encode([0; 2560]);
    for i in 0..2 {
        c.send(json!({"type":"append","seq":i,"audio":audio})).await;
        let packet = receive(&mut s).await;
        assert_eq!(packet["type"], "input_audio_buffer.append");
        assert_eq!(packet["audio"], audio);
        assert_eq!(packet["sglang"]["seq"], i);
        assert_eq!(
            packet["sglang"]["t_start_ms"].as_f64(),
            Some(f64::from(i * 80))
        );
        emit(
            &mut s,
            json!({"type":"sglang.input_audio.accepted","event_id":format!("a{i}"),
            "client_event_id":packet["event_id"],"seq":i,"accepted_end_ms":80*(i+1)}),
        )
        .await;
        assert_eq!(c.get().await["seq"], i);
        if i == 0 {
            emit(
                &mut s,
                json!({"type":"response.created","event_id":"r0","response":{
                "id":"r","object":"realtime.response","status":"in_progress","output":[]}}),
            )
            .await;
            assert_eq!(c.get().await["type"], "response.created");
            emit(&mut s,json!({"type":"response.output_audio.delta","event_id":"r1","response_id":"r","item_id":"it",
                "output_index":0,"content_index":0,"delta":STANDARD.encode([0;960])})).await;
            assert_eq!(c.get().await["type"], "response.output_audio.delta");
        }
    }
    c.send(json!({"type":"cancel","response_id":"r","scope":"server_current"}))
        .await;
    let cancel = receive(&mut s).await;
    assert_eq!(cancel["type"], "response.cancel");
    assert!(cancel.get("response_id").is_none());
    emit(&mut s,json!({"type":"response.output_audio.delta","event_id":"r2","response_id":"r","item_id":"it",
        "output_index":0,"content_index":0,"delta":STANDARD.encode([0;960])})).await;
    emit(&mut s,json!({"type":"response.done","event_id":"r3","response":{
        "id":"r","object":"realtime.response","status":"cancelled","status_details":{"reason":"interrupted"},"usage":null,
        "output":[{"id":"it","object":"realtime.item","type":"message","role":"assistant",
            "content":[{"type":"output_audio","transcript":""}]}]}})).await;
    let done = c.get().await;
    assert_eq!(done["type"], "response.done", "{done}");
    c.send(json!({"type":"end"})).await;
    let end = receive(&mut s).await;
    assert_eq!(end["type"], "sglang.input_audio.end");
    emit(&mut s,json!({"type":"sglang.input_audio.ended","event_id":"end1","client_event_id":end["event_id"],
        "accepted_end_ms":160,"tail_policy":"pad"})).await;
    emit(&mut s,json!({"type":"sglang.input_audio.drained","event_id":"end2","client_event_id":end["event_id"],
        "accepted_end_ms":160,"consumed_ms":160,"discarded_ms":0,"padding_ms":0})).await;
    assert_eq!(c.get().await["type"], "sglang.input_audio.ended");
    assert_eq!(c.get().await["type"], "sglang.input_audio.drained");
    c.send(json!({"type":"close"})).await;
    let close = receive(&mut s).await;
    assert_eq!(close["type"], "session.close");
    emit(
        &mut s,
        json!({"type":"session.closed","event_id":"closed","client_event_id":close["event_id"],
        "reason":"client_closed"}),
    )
    .await;
    assert_eq!(c.get().await["type"], "session.closed");
    assert_eq!(c.get().await["type"], "closed");
    c.exit(true).await;
}

#[tokio::test]
async fn lost_transport_and_invalid_input_are_terminal() {
    let (mut c, mut s) = turn().await;
    s.close(None).await.unwrap();
    assert_eq!(c.get().await["code"], "REMOTE_CLOSED");
    c.exit(false).await;

    let (mut c, _s) = turn().await;
    c.send(json!({"type":"append","seq":0,"audio":"?","playing":true}))
        .await;
    assert_eq!(c.get().await["code"], "BAD_BASE64");
    c.exit(false).await;
}

#[tokio::test]
async fn live_session_refuses_silent_downgrade_and_early_success() {
    let (mut c, _s) = live().await;
    c.send(json!({"type":"close"})).await;
    assert_eq!(c.get().await["code"], "BAD_LIVE_STATE");
    c.exit(false).await;
    let (mut c, mut s) = live().await;
    emit(
        &mut s,
        json!({"type":"response.function_call_arguments.done","event_id":"exec"}),
    )
    .await;
    assert_eq!(c.get().await["code"], "UNSUPPORTED_LIVE_EVENT");
    c.exit(false).await;
}

#[tokio::test]
async fn no_implicit_connection_wide_cancellation_or_unacknowledged_turn_close() {
    let (mut c, mut s) = live().await;
    emit(
        &mut s,
        json!({"type":"response.created","event_id":"r0","response":{
        "id":"r","object":"realtime.response","status":"in_progress","output":[]}}),
    )
    .await;
    assert_eq!(c.get().await["type"], "response.created");
    c.send(json!({"type":"cancel","response_id":"r"})).await;
    assert_eq!(c.get().await["code"], "BAD_COMMAND");
    c.exit(false).await;

    let (mut c, mut s) = turn().await;
    c.send(json!({"type":"append","seq":0,"audio":STANDARD.encode([0;5120]),"playing":true}))
        .await;
    let _ = receive(&mut s).await;
    c.send(json!({"type":"close"})).await;
    assert_eq!(c.get().await["code"], "TURN_INCOMPLETE");
    c.exit(false).await;
}
