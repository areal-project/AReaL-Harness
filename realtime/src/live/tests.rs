use super::*;

fn settings() -> Value {
    json!({"profile":PROFILE,"model":"fixture","input_rate":16000,"output_rate":24000,"max_inflight":2})
}

fn created() -> Value {
    json!({"type":"session.created","event_id":"evt_0","session":{
        "id":"s1","object":"realtime.session","type":"realtime","model":"fixture",
        "sglang":{"granted":null}}})
}

fn updated() -> Value {
    json!({"type":"session.updated","event_id":"evt_1","client_event_id":"config",
    "session":{"id":"s1","object":"realtime.session","type":"realtime","model":"fixture",
        "output_modalities":["audio"],"sglang":{"finish_mode":"input_end","granted":{
            "interaction":"native","native_full_duplex":true,"strict_order":true,
            "client_commit":false,"input_modalities":["audio","image"],"output_modalities":["audio"],
            "input_audio_format":{"type":"audio/pcm","rate":16000},
            "output_audio_format":{"type":"audio/pcm","rate":24000},
            "supports_truncate":true,"supports_cancel":true,"tail_policy":"pad","rejections":[]
        }}}})
}

fn negotiating() -> LiveSession {
    let mut live = LiveSession::new(settings()).unwrap();
    let config = live.created(&created()).unwrap();
    assert_eq!(
        config,
        json!({"type":"session.update","event_id":"config",
        "session":{"output_modalities":["audio"]}})
    );
    live
}

fn streaming() -> LiveSession {
    let mut live = negotiating();
    live.updated(&updated()).unwrap();
    assert_eq!(
        (
            live.session_id(),
            live.input_rate(),
            live.output_rate(),
            live.max_inflight()
        ),
        ("s1", 16_000, 24_000, 2)
    );
    live
}

fn accepted(seq: u64, end: f64) -> Value {
    json!({"type":"sglang.input_audio.accepted","event_id":format!("ack_{seq}"),
        "client_event_id":format!("pcm_{seq}"),"accepted_end_ms":end,"seq":seq})
}

fn ended(end: f64) -> Value {
    json!({"type":"sglang.input_audio.ended","event_id":"ended","client_event_id":"end",
        "accepted_end_ms":end,"tail_policy":"pad"})
}

fn drained(end: f64) -> Value {
    json!({"type":"sglang.input_audio.drained","event_id":"drained","client_event_id":"end",
        "accepted_end_ms":end,"consumed_ms":end,"padding_ms":1000.0-end,"discarded_ms":0.0})
}

fn start(n: u64) -> Value {
    json!({"type":"response.created","event_id":format!("created_{n}"),"response":{
        "id":format!("r{n}"),"object":"realtime.response","status":"in_progress","output":[]}})
}

fn part(n: u64, kind: &str) -> Value {
    json!({"type":kind,"event_id":format!("{kind}_{n}"),"response_id":format!("r{n}"),
        "item_id":format!("it{n}"),"output_index":0,"content_index":0})
}

fn audio(n: u64) -> Value {
    let mut v = part(n, "response.output_audio.delta");
    v["delta"] = json!(STANDARD.encode([0; 480]));
    v
}

fn finish(n: u64, status: &str, reason: &str) -> Value {
    json!({"type":"response.done","event_id":format!("finished_{n}"),"response":{
        "id":format!("r{n}"),"object":"realtime.response","status":status,
        "status_details":{"reason":reason},"usage":null,"output":[{"id":format!("it{n}"),
        "object":"realtime.item","type":"message","role":"assistant",
        "content":[{"type":"output_audio","transcript":"问候"}]}]}})
}

fn replying() -> LiveSession {
    let mut live = streaming();
    live.receipt(start(0)).unwrap();
    live.receipt(audio(0)).unwrap();
    live
}

#[test]
fn settings_require_explicit_profile_model_supported_rates_and_bounded_window() {
    for (key, value) in [
        ("profile", json!("other")),
        ("model", json!(" ")),
        ("input_rate", json!(8000)),
        ("output_rate", json!(16000)),
        ("max_inflight", json!(0)),
        ("max_inflight", json!(65)),
        ("tools", json!([])),
    ] {
        let mut cfg = settings();
        cfg[key] = value;
        assert!(LiveSession::new(cfg).is_err(), "{key}");
    }
    for (input, output) in [
        (16000, 22050),
        (16000, 24000),
        (16000, 48000),
        (24000, 24000),
    ] {
        let mut cfg = settings();
        cfg["input_rate"] = json!(input);
        cfg["output_rate"] = json!(output);
        let mut live = LiveSession::new(cfg).unwrap();
        assert!(live.append(0, &[0; 2]).is_err());
        live.created(&created()).unwrap();
        assert!(live.append(0, &[0; 2]).is_err());
        let mut ack = updated();
        ack["session"]["sglang"]["granted"]["input_audio_format"]["rate"] = json!(input);
        ack["session"]["sglang"]["granted"]["output_audio_format"]["rate"] = json!(output);
        live.updated(&ack).unwrap();
        live.append(0, &vec![0; input * 80 / 1000 * 2]).unwrap();
        assert!(live.append(1, &vec![0; input * 80 / 1000 * 2 + 2]).is_err());
    }
}

#[test]
fn rejects_session_substitution_and_unsupported_negotiation_without_downgrade() {
    let mut live = LiveSession::new(settings()).unwrap();
    let mut hello = created();
    hello["session"]["model"] = json!("other");
    assert_eq!(live.created(&hello), Err("BAD_LIVE_SESSION"));
    assert!(live.created(&created()).is_err());
    for (path, value) in [
        ("/session/model", json!("other")),
        ("/session/id", json!("s2")),
        ("/client_event_id", json!("x")),
        ("/session/type", json!("transcription")),
        ("/session/sglang/finish_mode", json!("natural")),
        ("/session/sglang/granted/interaction", json!("turn_based")),
        ("/session/sglang/granted/native_full_duplex", json!(false)),
        ("/session/sglang/granted/client_commit", json!(true)),
        ("/session/sglang/granted/supports_cancel", Value::Null),
        ("/session/sglang/granted/strict_order", json!(false)),
        ("/session/sglang/granted/rejections", json!([{}])),
        (
            "/session/sglang/granted/input_audio_format/rate",
            json!(8000),
        ),
        (
            "/session/sglang/granted/output_audio_format/type",
            json!("audio/mp3"),
        ),
        (
            "/session/sglang/granted/output_audio_format/rate",
            json!(48000),
        ),
        ("/session/sglang/granted/output_modalities", json!(["text"])),
        ("/session/sglang/granted/input_modalities", json!(["image"])),
    ] {
        let mut live = negotiating();
        let mut ack = updated();
        *ack.pointer_mut(path).unwrap() = value;
        assert!(live.updated(&ack).is_err(), "{path}");
        assert!(live.append(0, &[0; 2]).is_err());
        assert!(live.updated(&updated()).is_err());
    }
    for field in ["input_audio_format", "output_audio_format"] {
        let mut ack = updated();
        ack["session"]["sglang"]["granted"][field]["channels"] = json!(2);
        assert!(negotiating().updated(&ack).is_err());
    }
}

#[test]
fn append_uses_sample_clock_and_accepted_reopens_exactly_one_slot() {
    let mut live = streaming();
    for bad in [&[][..], &[1], &[1; 2562]] {
        assert!(live.append(0, bad).is_err());
    }
    assert!(live.append(1, &[0; 2]).is_err());
    let first = live.append(0, &[1, 2]).unwrap();
    assert_eq!(
        first,
        json!({"type":"input_audio_buffer.append","event_id":"pcm_0",
        "audio":"AQI=","sglang":{"seq":0,"t_start_ms":0.0}})
    );
    assert_eq!(
        live.append(1, &[0; 2560]).unwrap()["sglang"]["t_start_ms"],
        0.0625
    );
    assert_eq!(live.append(2, &[0; 32]), Err("LIVE_WINDOW_FULL"));
    live.receipt(accepted(0, 0.0625)).unwrap();
    assert_eq!(
        live.append(2, &[0; 32]).unwrap()["sglang"]["t_start_ms"],
        80.0625
    );
    assert_eq!(live.inflight(), 2);
    assert_eq!(
        live.end().unwrap(),
        json!({"type":"sglang.input_audio.end","event_id":"end"})
    );
    assert!(live.append(3, &[0; 2]).is_err());
    assert!(live.end().is_err());
    live.receipt(accepted(1, 80.0625)).unwrap();
    live.receipt(accepted(2, 81.0625)).unwrap();
    assert_eq!(live.inflight(), 0);
}

#[test]
fn receipt_rejects_replay_gaps_false_clock_and_foreign_event_ids() {
    let mut bad_id = accepted(0, 10.0);
    bad_id["client_event_id"] = json!("pcm_1");
    let mut replay = accepted(0, 10.0);
    replay["event_id"] = json!("evt_1");
    for event in [
        bad_id,
        replay,
        accepted(0, 9.0),
        accepted(1, 10.0),
        json!({"type":"sglang.unit.done","event_id":"u","unit_id":"unit_1"}),
    ] {
        let mut live = streaming();
        live.append(0, &[0; 320]).unwrap();
        assert!(live.receipt(event).is_err());
        assert!(live.append(1, &[0; 320]).is_err());
        assert!(live.end().is_err());
    }
    let mut live = streaming();
    assert_eq!(live.receipt(accepted(0, 0.0)), Err("BAD_LIVE_RECEIPT"));
}

#[test]
fn multiple_replies_then_drain_and_close_require_authoritative_receipts() {
    let mut live = streaming();
    for (n, status, reason) in [
        (0, "completed", "stop"),
        (1, "incomplete", "input_end"),
        (2, "failed", "speech_error"),
    ] {
        live.append(n, &[0; 320]).unwrap();
        live.receipt(start(n)).unwrap();
        live.receipt(accepted(n, 10.0 * (n + 1) as f64)).unwrap();
        let mut words = part(n, "response.output_audio_transcript.delta");
        words["delta"] = json!("问候");
        words["tools"] = json!([{}]);
        let projected = live.receipt(words).unwrap().unwrap();
        assert_eq!(projected["delta"], "问候");
        assert!(projected.get("tools").is_none());
        assert_eq!(
            live.receipt(audio(n)).unwrap().unwrap()["delta"],
            STANDARD.encode([0; 480])
        );
        let mut text = part(n, "response.output_audio_transcript.done");
        text["transcript"] = json!("问候");
        assert_eq!(live.receipt(text).unwrap().unwrap()["transcript"], "问候");
        live.receipt(part(n, "response.output_audio.done")).unwrap();
        let done = live.receipt(finish(n, status, reason)).unwrap().unwrap();
        assert_eq!(done["response"]["status"], status);
        assert_eq!(done["response"]["status_details"]["reason"], reason);
        assert_eq!(
            done["response"]["output"][0]["content"][0]["transcript"],
            "问候"
        );
        assert!(live.cancel(&format!("r{n}")).is_err());
    }
    assert!(live.close().is_err());
    live.end().unwrap();
    live.receipt(ended(30.0)).unwrap();
    assert!(live.close().is_err());
    live.receipt(json!({"type":"sglang.unit.done","event_id":"unit","unit_id":"unit_0"}))
        .unwrap();
    live.receipt(drained(30.0)).unwrap();
    assert_eq!(
        live.close().unwrap(),
        json!({"type":"session.close","event_id":"close"})
    );
    assert!(live.close().is_err());
    let terminal = json!({"type":"session.closed","event_id":"bye","reason":"client_closed","client_event_id":"close"});
    assert_eq!(
        live.receipt(terminal).unwrap().unwrap()["type"],
        "session.closed"
    );
    assert!(live.append(3, &[0; 2]).is_err());
}

#[test]
fn premature_unaccounted_or_wrong_terminal_is_never_success() {
    let mut live = streaming();
    live.append(0, &[0; 320]).unwrap();
    live.end().unwrap();
    assert!(live.receipt(ended(10.0)).is_err());
    for mut event in [drained(0.0), drained(1.0)] {
        event["consumed_ms"] = json!(2.0);
        let mut live = streaming();
        live.end().unwrap();
        live.receipt(ended(0.0)).unwrap();
        assert!(live.receipt(event).is_err());
        assert!(live.close().is_err());
    }
    let mut live = replying();
    live.end().unwrap();
    live.receipt(ended(0.0)).unwrap();
    assert_eq!(live.receipt(drained(0.0)), Err("BAD_LIVE_DRAIN"));
    let mut live = streaming();
    live.end().unwrap();
    assert!(live.receipt(drained(0.0)).is_err());
    let mut live = streaming();
    live.end().unwrap();
    live.receipt(ended(0.0)).unwrap();
    live.receipt(drained(0.0)).unwrap();
    live.close().unwrap();
    assert!(live.receipt(json!({"type":"session.closed","event_id":"bye","reason":"idle_timeout","client_event_id":"close"})).is_err());
}

#[test]
fn cancellation_is_local_target_checked_and_never_fabricates_server_success() {
    for (status, reason) in [("cancelled", "interrupted"), ("completed", "stop")] {
        let mut live = replying();
        assert!(live.cancel("wrong").is_err());
        assert_eq!(
            live.cancel("r0").unwrap(),
            json!({"type":"response.cancel","event_id":"cancel_1"})
        );
        assert!(live.cancel("r0").is_err());
        let mut late = audio(0);
        late["event_id"] = json!("late");
        assert_eq!(live.receipt(late), Ok(None));
        assert!(live.truncate("it0", 11).is_err());
        assert!(live.truncate("wrong", 0).is_err());
        let done = live.receipt(finish(0, status, reason)).unwrap().unwrap();
        assert_eq!(done["response"]["status"], status);
        assert_eq!(done["response"]["output"][0]["content"], json!([]));
        live.receipt(start(1)).unwrap();
        assert!(live.cancel("r0").is_err());
        assert_eq!(
            live.truncate("it0", 10).unwrap(),
            json!({"type":"conversation.item.truncate",
            "event_id":"truncate_1","item_id":"it0","content_index":0,"audio_end_ms":10})
        );
        assert!(live.truncate("it0", 9).is_err());
        let mut heard = part(0, "sglang.response.heard");
        heard["text_end"] = json!(1);
        assert_eq!(live.receipt(heard).unwrap().unwrap()["text_end"], 1);
        assert!(live.receipt(audio(1)).unwrap().is_some());
    }
}

#[test]
fn ungranted_cancel_or_truncate_are_disabled() {
    let mut ack = updated();
    let g = &mut ack["session"]["sglang"]["granted"];
    g["supports_cancel"] = json!(false);
    g["supports_truncate"] = json!(false);
    let mut live = negotiating();
    live.updated(&ack).unwrap();
    assert!(!live.supports_cancel() && !live.supports_truncate());
    live.receipt(start(0)).unwrap();
    live.receipt(audio(0)).unwrap();
    assert_eq!(live.cancel("r0"), Err("LIVE_CANCEL_UNAVAILABLE"));
    assert_eq!(live.truncate("it0", 1), Err("LIVE_TRUNCATE_UNAVAILABLE"));
}

#[test]
fn malformed_pcm_wrong_ownership_and_late_media_are_rejected() {
    for (key, value) in [
        ("response_id", json!("other")),
        ("item_id", json!("another")),
        ("content_index", json!(1)),
        ("output_index", json!(-1)),
        ("delta", json!("AA==")),
        ("delta", json!("@@")),
        ("delta", json!("")),
    ] {
        let mut event = audio(0);
        event["event_id"] = json!("more");
        event[key] = value;
        assert!(replying().receipt(event).is_err(), "{key}");
    }
    let mut live = replying();
    live.receipt(part(0, "response.output_audio.done")).unwrap();
    let mut late = audio(0);
    late["event_id"] = json!("late");
    assert!(live.receipt(late.clone()).is_err());
    let mut live = replying();
    live.receipt(finish(0, "completed", "stop")).unwrap();
    live.receipt(start(1)).unwrap();
    assert!(live.receipt(late).is_err());
}

#[test]
fn reject_tool_calls_reused_identifiers_and_unsolicited_heard_reports() {
    for kind in [
        "response.function_call_arguments.done",
        "sglang.output_chunk",
        "sglang.response.heard",
    ] {
        assert!(replying().receipt(part(0, kind)).is_err());
    }
    for (path, value) in [
        ("/response/output/0/type", json!("function_call")),
        ("/response/output/0/role", json!("user")),
        ("/response/status", json!("ok")),
        ("/response/id", json!("r1")),
        ("/response/output/0/id", json!("it1")),
    ] {
        let mut done = finish(0, "completed", "stop");
        *done.pointer_mut(path).unwrap() = value;
        assert!(replying().receipt(done).is_err(), "{path}");
    }
    let mut live = replying();
    live.receipt(finish(0, "completed", "stop")).unwrap();
    let mut duplicate = start(0);
    duplicate["event_id"] = json!("reuse");
    assert!(live.receipt(duplicate).is_err());
    let mut live = replying();
    live.receipt(finish(0, "completed", "stop")).unwrap();
    live.receipt(start(1)).unwrap();
    let mut other = audio(1);
    other["item_id"] = json!("it0");
    assert!(live.receipt(other).is_err());
}

#[test]
fn rejects_incompatible_extensions_and_verifies_end_policy() {
    for (path, key, value) in [
        (
            "/session",
            "tools",
            json!([{"type":"function","name":"unknown"}]),
        ),
        ("/session/sglang", "priority_output_control", json!(true)),
        ("/session/sglang/granted", "tentative_barge_in", json!(true)),
        (
            "/session/sglang/granted",
            "plugin_output_ports",
            json!([{"modality":"motion"}]),
        ),
        ("/session/sglang/granted", "tail_policy", json!("drop")),
    ] {
        let mut ack = updated();
        ack.pointer_mut(path).unwrap()[key] = value;
        assert!(negotiating().updated(&ack).is_err(), "{key}");
    }
    let mut live = streaming();
    live.end().unwrap();
    let mut event = ended(0.0);
    event["tail_policy"] = json!("flush");
    assert_eq!(live.receipt(event.clone()), Err("BAD_LIVE_END"));
    let mut live = negotiating();
    let mut ack = updated();
    ack["session"]["sglang"]["granted"]["tail_policy"] = json!("flush");
    live.updated(&ack).unwrap();
    live.end().unwrap();
    live.receipt(event).unwrap();
    assert_eq!(live.receipt(drained(0.0)), Err("BAD_LIVE_DRAIN"));
}

#[test]
fn late_alignment_requires_completed_response_and_delivered_audio() {
    let mut event = part(0, "sglang.response.progress");
    event["aligned"] = json!(true);
    event["text_end"] = json!(1);
    event["audio_ms"] = json!(10.0);
    let mut live = replying();
    live.receipt(finish(0, "completed", "stop")).unwrap();
    assert_eq!(
        live.receipt(event.clone()).unwrap().unwrap()["audio_ms"],
        10.0
    );
    let mut live = replying();
    live.receipt(finish(0, "cancelled", "interrupted")).unwrap();
    assert!(live.receipt(event.clone()).is_err());
    event["audio_ms"] = json!(10.1);
    assert!(replying().receipt(event).is_err());
}
