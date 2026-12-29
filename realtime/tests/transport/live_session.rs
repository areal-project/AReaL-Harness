use super::*;

const PROFILE: &str = "live-session-pcm16-v1";

fn session() -> Value {
    json!({"model":"example","audio":{"format":{"type":"audio/pcm","rate":16000}}})
}

async fn connect() -> (Client, Socket) {
    let (c, mut s) = Client::new(json!({
        "mode":"live","settings":{"profile":PROFILE,"model":"example"}
    }))
    .await;
    assert_eq!(
        receive(&mut s).await,
        json!({"type":"session.start","session":session()})
    );
    (c, s)
}

async fn streaming() -> (Client, Socket) {
    let (mut c, mut s) = connect().await;
    emit(
        &mut s,
        json!({"type":"session.started","session":session()}),
    )
    .await;
    assert_eq!(
        c.get().await,
        json!({
            "type":"ready","version":1,"mode":"live","profile":PROFILE,
            "model":"example","model_confirmed":true,
            "input_rate":16000,"output_rate":16000,"frame_samples":640,
            "supports_cancel":false,"supports_truncate":false,"supports_receipts":false
        })
    );
    (c, s)
}

async fn failed(mut c: Client, code: &str) {
    assert_eq!(c.get().await, json!({"type":"error","code":code}));
    c.exit(false).await;
}

#[tokio::test]
async fn streams_pcm_and_marks_only_local_writes() {
    let (mut c, mut s) = streaming().await;
    for seq in 0..3 {
        let data = STANDARD.encode([seq; 1280]);
        c.send(json!({"type":"append","seq":seq,"audio":data}))
            .await;
        assert_eq!(
            receive(&mut s).await,
            json!({"type":"session.input_audio.append","audio":data})
        );
        assert_eq!(c.get().await, json!({"type":"written","seq":seq}));
        emit(
            &mut s,
            json!({"type":"session.output_audio.delta","delta":data,"extra":"private"}),
        )
        .await;
        assert_eq!(
            c.get().await,
            json!({"type":"session.output_audio.delta","delta":data})
        );
    }
    emit(
        &mut s,
        json!({"type":"session.output_transcript.delta","delta":"hello","role":"user"}),
    )
    .await;
    assert_eq!(
        c.get().await,
        json!({"type":"session.output_transcript.delta","delta":"hello"})
    );
    c.send(json!({"type":"close"})).await;
    assert_eq!(receive(&mut s).await, json!({"type":"session.close"}));
    // 本地挂断后仍有下行在途，不能作为另一轮可用的媒体或转写交付。
    emit(
        &mut s,
        json!({"type":"session.output_audio.delta","delta":"AAA="}),
    )
    .await;
    emit(
        &mut s,
        json!({"type":"session.output_transcript.delta","delta":"late"}),
    )
    .await;
    emit(&mut s, json!({"type":"session.closed","extra":"private"})).await;
    assert_eq!(c.get().await, json!({"type":"session.closed"}));
    assert_eq!(c.get().await, json!({"type":"closed"}));
    c.exit(true).await;
}

#[tokio::test]
async fn missing_model_is_not_a_confirmation_and_early_close_fails() {
    let (mut c, mut s) = connect().await;
    emit(
        &mut s,
        json!({"type":"session.started","session":{"audio":session()["audio"]}}),
    )
    .await;
    let ready = c.get().await;
    assert_eq!(ready["type"], "ready");
    assert_eq!(ready["model_confirmed"], false);
    emit(&mut s, json!({"type":"session.closed"})).await;
    failed(c, "BAD_LIVE_STATE").await;
}

#[tokio::test]
async fn wrong_profile_rate_channels_and_model_do_not_grant_audio() {
    for session in [
        json!({}),
        json!({"audio":{"format":{"type":"audio/pcm","rate":24000}}}),
        json!({"audio":{"format":{"type":"audio/pcm","rate":16000,"channels":2}}}),
        json!({"audio":{"format":{"type":"audio/opus","rate":16000}}}),
        json!({"model":"other","audio":session()["audio"]}),
    ] {
        let (c, mut s) = connect().await;
        emit(&mut s, json!({"type":"session.started","session":session})).await;
        failed(c, "BAD_LIVE_GRANT").await;
    }
    let (c, mut s) = connect().await;
    emit(
        &mut s,
        json!({"type":"session.created","session":session()}),
    )
    .await;
    failed(c, "BAD_LIVE_GRANT").await;
}

#[tokio::test]
async fn no_implicit_control_or_missing_samples() {
    for (command, code) in [
        (json!({"type":"end"}), "BAD_COMMAND"),
        (
            json!({"type":"cancel","scope":"server_current","response_id":"r"}),
            "BAD_COMMAND",
        ),
        (
            json!({"type":"truncate","item_id":"i","audio_end_ms":1}),
            "BAD_COMMAND",
        ),
        (
            json!({"type":"append","seq":0,"audio":STANDARD.encode([0;1280]),"playing":false}),
            "BAD_COMMAND",
        ),
        (
            json!({"type":"append","seq":1,"audio":STANDARD.encode([0;1280])}),
            "BAD_LIVE_INPUT",
        ),
        (
            json!({"type":"append","seq":0,"audio":STANDARD.encode([0;2560])}),
            "BAD_LIVE_INPUT",
        ),
        (
            json!({"type":"append","seq":0,"audio":"AAA="}),
            "BAD_LIVE_INPUT",
        ),
    ] {
        let (mut c, _s) = streaming().await;
        c.send(command).await;
        failed(c, code).await;
    }
}

#[tokio::test]
async fn rejects_malformed_and_unnegotiated_output_without_disclosing_payloads() {
    for (event, code) in [
        (
            json!({"type":"error","error":{"code":"unauthorized","message":"private"}}),
            "AUTH_REJECTED",
        ),
        (
            json!({"type":"error","error":{"message":"private"}}),
            "LIVE_UPSTREAM_ERROR",
        ),
        (
            json!({"type":"session.output_audio.delta","delta":"AA=="}),
            "BAD_LIVE_AUDIO",
        ),
        (
            json!({"type":"session.output_audio.delta","delta":"bad!"}),
            "BAD_LIVE_AUDIO",
        ),
        (
            json!({"type":"session.output_transcript.delta","delta":{"text":"bad"}}),
            "BAD_LIVE_TEXT",
        ),
        (
            json!({"type":"session.started","session":session()}),
            "BAD_LIVE_STATE",
        ),
        (
            json!({"type":"session.input_transcript.delta","delta":"other"}),
            "BAD_LIVE_STATE",
        ),
        (
            json!({"type":"response.function_call_arguments.done"}),
            "BAD_LIVE_STATE",
        ),
    ] {
        let (c, mut s) = streaming().await;
        emit(&mut s, event).await;
        failed(c, code).await;
    }
}

#[tokio::test]
async fn disconnect_before_session_closed_is_incomplete() {
    let (mut c, mut s) = streaming().await;
    c.send(json!({"type":"close"})).await;
    assert_eq!(receive(&mut s).await, json!({"type":"session.close"}));
    s.close(None).await.unwrap();
    failed(c, "REMOTE_CLOSED").await;
}

#[tokio::test]
async fn accepts_session_notices_without_exposing_their_text_or_treating_them_as_audio() {
    let (mut c, mut s) = streaming().await;
    let info = json!({"type":"info","event_id":"a","code":"capabilities","message":"private"});
    let usage = json!({"type":"session.usage.updated","event_id":"b","usage":{"seconds":0.48}});
    emit(&mut s, info).await;
    emit(&mut s, usage.clone()).await;
    let audio = json!({"type":"session.output_audio.delta","delta":"AAA="});
    emit(&mut s, audio.clone()).await;
    assert_eq!(c.get().await, audio);
    c.send(json!({"type":"close"})).await;
    assert_eq!(receive(&mut s).await, json!({"type":"session.close"}));
    emit(&mut s, usage).await;
    emit(&mut s, json!({"type":"session.closed"})).await;
    assert_eq!(c.get().await, json!({"type":"session.closed"}));
    assert_eq!(c.get().await, json!({"type":"closed"}));
    c.exit(true).await;
}

#[tokio::test]
async fn rejects_unrecognized_or_invalid_session_notices() {
    for event in [
        json!({"type":"info","event_id":"a","code":"other","message":"private"}),
        json!({"type":"info","event_id":"a","code":"capabilities","message":false}),
        json!({"type":"session.usage.updated","event_id":"b","usage":{"seconds":-1}}),
        json!({"type":"session.usage.updated","event_id":"b","usage":{"seconds":"1"}}),
        json!({"type":"session.usage.updated","event_id":"b","usage":{"seconds":1}, "action":"tool"}),
    ] {
        let (c, mut s) = streaming().await;
        emit(&mut s, event).await;
        failed(c, "BAD_LIVE_STATE").await;
    }
}
