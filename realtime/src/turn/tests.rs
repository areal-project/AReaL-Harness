use super::*;

fn created() -> Value {
    json!({"type":"session.created","session":{"type":"transcription","id":"call-a"}})
}

fn updated() -> Value {
    json!({"type":"session.updated","session":{
        "type":"transcription","id":"call-a","_x_test_fixture":false,
        "_x_backend_epoch":"a".repeat(32),"_x_stream_epoch":"b".repeat(32),
        "audio":{"input":{
            "format":{"type":"audio/pcm","rate":16000},"turn_detection":null,
            "transcription":{"_x_turn_receipts":"x2-turn-160-v1"}
        }}
    }})
}

fn frame(seq: u64, playing: bool) -> Value {
    json!({
        "type":"antduplex.frame","seq":seq,"fed_ms":(seq+1)*160,
        "_x_is_system_speak":playing,"_x_backend_epoch":"a".repeat(32),"_x_stream_epoch":"b".repeat(32),
        "speech_start":false,"speech_end":false,"continuation":false,"barge_confirmed":false,"segment_end":false
    })
}

fn effective() -> Value {
    json!({
        "sm_onset_threshold":0.925, "listening_onset_threshold":"off",
        "backchannel_role":"depend_on_system_speak", "recipient_barge":0.3,
        "k_user":1,"hill_c":1.53,"k_max":9,"tail_tau":0.05,"trans_tau":0.2,
        "use_transd":true,"sp_min":4,"hangover":0,"direct_idle_k":6,
        "gate_rare_classes_on_transition":false,"pre_roll_chunks":4,
        "idle_reset_ms":0,"idle_reset_interval_ms":60000,"max_speech_duration_s":20,
        "preinfer":false,"dedup_overlapping_segments":false
    })
}

fn negotiating() -> TurnProtocol {
    let mut protocol = TurnProtocol::new(None, None, 4).unwrap();
    protocol.created(&created()).unwrap();
    protocol
}

fn ready() -> TurnProtocol {
    let mut protocol = negotiating();
    protocol.updated(&updated()).unwrap();
    protocol
}

fn transcription(event: &mut Value) -> &mut Value {
    &mut event["session"]["audio"]["input"]["transcription"]
}

#[test]
fn handshake_precedes_all_audio_and_exact_append_preserves_client_seq() {
    let mut protocol = TurnProtocol::new(None, None, 4).unwrap();
    let pcm: Vec<_> = (0..=255u8).cycle().take(5120).collect();
    assert_eq!(protocol.append(0, &pcm, true), Err("BAD_TURN_STATE"));
    let first = protocol.created(&created()).unwrap();
    assert_eq!(
        first,
        json!({
            "type":"session.update","session":{"type":"transcription","audio":{"input":{
                "format":{"type":"audio/pcm","rate":16000},"turn_detection":null,
                "transcription":{"_x_turn_receipts":"x2-turn-160-v1"}
            }}}
        })
    );
    assert_eq!(protocol.epochs(), ("", ""));
    assert_eq!(protocol.append(0, &pcm, true), Err("BAD_TURN_STATE"));
    protocol.updated(&updated()).unwrap();
    assert_eq!(protocol.epochs().0, "a".repeat(32));
    assert_eq!(protocol.epochs().1, "b".repeat(32));
    assert!(protocol.effective_settings().is_none());
    assert_eq!(
        protocol.append(0, &pcm, true).unwrap(),
        json!({
            "type":"input_audio_buffer.append","event_id":"af_0","_x_seq_no":0,"_x_client_seq_no":0,
            "_x_is_system_speak":true,"audio":STANDARD.encode(&pcm)
        })
    );
    assert_eq!(protocol.inflight(), 1);
}

#[test]
fn missing_or_wrong_session_must_never_open_the_audio_gate() {
    for invalid in [
        Value::Null,
        json!({"type":"error"}),
        json!({"type":"session.created","session":{"id":"x","type":"other"}}),
        json!({"type":"session.created","session":{"id":"","type":"transcription"}}),
        json!({"type":"session.created","session":{"id":42,"type":"transcription"}}),
    ] {
        let mut protocol = TurnProtocol::new(None, None, 1).unwrap();
        assert_eq!(protocol.created(&invalid), Err("BAD_TURN_SESSION"));
        assert!(protocol.updated(&updated()).is_err());
        assert!(protocol.append(0, &[0; 5120], false).is_err());
    }
    for (path, value) in [
        ("/type", json!("session.created")),
        ("/session/id", json!("call-b")),
        ("/session/type", json!("other")),
        ("/session/_x_test_fixture", json!(true)),
        ("/session/_x_test_fixture", json!(0)),
        ("/session/audio/input/format/type", json!("audio/wav")),
        ("/session/audio/input/format/rate", json!(8000)),
        (
            "/session/audio/input/transcription/_x_turn_receipts",
            json!("invalid"),
        ),
        ("/session/_x_backend_epoch", json!("a".repeat(31))),
        ("/session/_x_stream_epoch", json!("F".repeat(32))),
        ("/session/_x_stream_epoch", json!("g".repeat(32))),
    ] {
        let mut ack = updated();
        *ack.pointer_mut(path).unwrap() = value;
        let mut protocol = negotiating();
        assert!(protocol.updated(&ack).is_err(), "{path}");
        assert!(protocol.updated(&updated()).is_err());
        assert!(protocol.append(0, &[0; 5120], false).is_err());
        assert_eq!(protocol.epochs(), ("", ""));
    }
    let mut ack = updated();
    ack["session"]
        .as_object_mut()
        .unwrap()
        .remove("_x_test_fixture");
    assert_eq!(negotiating().updated(&ack), Err("BAD_TURN_CONFIG"));
    for channels in [json!(2), json!(true), Value::Null, json!(1.0)] {
        let mut ack = updated();
        ack["session"]["audio"]["input"]["format"]["channels"] = channels;
        assert_eq!(negotiating().updated(&ack), Err("BAD_TURN_CONFIG"));
    }
}

#[test]
fn dropped_null_requires_unambiguous_vad_disable_marker() {
    for marker in [
        None,
        Some(json!(false)),
        Some(json!(1)),
        Some(json!("true")),
        Some(json!(null)),
        Some(json!(true)),
    ] {
        for vad in [None, Some(json!(null)), Some(json!({"type":"server_vad"}))] {
            let mut ack = updated();
            let input = &mut ack["session"]["audio"]["input"];
            if let Some(value) = &vad {
                input["turn_detection"] = value.clone();
            } else {
                input.as_object_mut().unwrap().remove("turn_detection");
            }
            if let Some(value) = &marker {
                input["transcription"]["_x_turn_detection_disabled"] = value.clone();
            }
            let allowed = vad.as_ref().is_none_or(Value::is_null)
                && marker.as_ref().map_or(vad.is_some(), |x| x == true);
            assert_eq!(
                negotiating().updated(&ack).is_ok(),
                allowed,
                "{marker:?}, {vad:?}"
            );
        }
    }
}

#[test]
fn capacity_signal_is_limited_to_the_exact_handshake_rejection() {
    let mut busy = json!({"type":"error","error":{"type":"server_error","message":"RESOURCE_EXHAUSTED: full"}});
    assert_eq!(negotiating().updated(&busy), Err("TURN_CAPACITY_BUSY"));
    assert_eq!(ready().receipt(busy.clone()), Err("BAD_TURN_RESULT"));
    busy["error"]["message"] = json!("RESOURCE_EXHAUSTED: quota");
    assert_eq!(negotiating().updated(&busy), Err("BAD_TURN_CONFIG"));
}

#[test]
fn backpressure_and_input_rejection_leave_sequence_unchanged() {
    for limit in [0, 17, usize::MAX] {
        assert!(TurnProtocol::new(None, None, limit).is_err());
    }
    let mut protocol = ready();
    assert!(protocol.append(0, &[0; 5119], false).is_err());
    assert!(protocol.append(0, &[0; 5121], false).is_err());
    assert!(protocol.append(1, &[0; 5120], false).is_err());
    for seq in 0..4 {
        protocol.append(seq, &[0; 5120], false).unwrap();
    }
    assert_eq!(
        protocol.append(4, &[0; 5120], true),
        Err("TURN_BACKPRESSURE")
    );
    for kind in [
        "input_audio_buffer.speech_started",
        "input_audio_buffer.speech_stopped",
    ] {
        assert_eq!(protocol.receipt(json!({"type":kind})), Ok(None));
        assert_eq!(protocol.inflight(), 4);
    }
    let receipt = frame(0, false);
    assert_eq!(protocol.receipt(receipt.clone()), Ok(Some(receipt)));
    assert!(protocol.append(3, &[0; 5120], false).is_err());
    protocol.append(4, &[0; 5120], true).unwrap();
    for seq in 1..5 {
        let receipt = frame(seq, seq == 4);
        assert_eq!(protocol.receipt(receipt.clone()), Ok(Some(receipt)));
    }
    assert_eq!(protocol.inflight(), 0);
    assert_eq!(protocol.receipt(frame(5, false)), Err("BAD_TURN_RESULT"));
}

#[test]
fn incomplete_malformed_or_cross_stream_receipts_cannot_move_the_window() {
    let mut invalid = vec![Value::Null, frame(1, true), frame(0, false)];
    for key in frame(0, true).as_object().unwrap().keys() {
        let mut event = frame(0, true);
        event.as_object_mut().unwrap().remove(key);
        invalid.push(event);
    }
    for (key, value) in [
        ("type", json!("other")),
        ("seq", json!(false)),
        ("seq", json!(0.0)),
        ("fed_ms", json!(160.0)),
        ("fed_ms", json!(161)),
        ("_x_backend_epoch", json!("c".repeat(32))),
        ("_x_stream_epoch", json!("a".repeat(32))),
        ("_x_is_system_speak", json!(1)),
        ("speech_start", json!(1)),
        ("speech_end", json!(null)),
        ("segment_end", json!(true)),
        ("continuation", json!(true)),
        ("barge_confirmed", json!(true)),
    ] {
        let mut event = frame(0, true);
        event[key] = value;
        invalid.push(event);
    }
    for event in invalid {
        let mut p = ready();
        p.append(0, &[0; 5120], true).unwrap();
        p.append(1, &[0; 5120], true).unwrap();
        assert_eq!(p.receipt(event), Err("BAD_TURN_RESULT"));
        assert_eq!(p.inflight(), 2);
        assert_eq!(p.receipt(frame(0, true)), Err("BAD_TURN_STATE"));
        assert_eq!(p.append(2, &[0; 5120], false), Err("BAD_TURN_STATE"));
    }
}

#[test]
fn receipt_whitelist_discards_untrusted_extensions_and_rejects_duplicates() {
    let mut p = ready();
    p.append(0, &[0; 5120], true).unwrap();
    p.append(1, &[0; 5120], false).unwrap();
    let mut allowed = frame(0, true);
    allowed["speech_start"] = json!(true);
    allowed["barge_confirmed"] = json!(true);
    let mut event = allowed.clone();
    event["audio"] = json!("untrusted");
    event["commands"] = json!([{"action":"interrupt"}]);
    event["transcript"] = json!("untrusted");
    assert_eq!(p.receipt(event), Ok(Some(allowed.clone())));
    assert_eq!(p.receipt(allowed), Err("BAD_TURN_RESULT"));
    assert_eq!(p.inflight(), 1);
}

#[test]
fn a_cut_can_only_be_continued_immediately_without_another_barge() {
    for (with_cut, gap, start, barge) in [
        (false, false, true, false),
        (true, true, true, false),
        (true, false, false, false),
        (true, false, true, true),
        (true, false, true, false),
    ] {
        let mut p = ready();
        p.append(0, &[0; 5120], true).unwrap();
        let mut first = frame(0, true);
        first["speech_end"] = json!(true);
        first["segment_end"] = json!(with_cut);
        p.receipt(first).unwrap();
        let seq = if gap {
            p.append(1, &[0; 5120], true).unwrap();
            p.receipt(frame(1, true)).unwrap();
            2
        } else {
            1
        };
        p.append(seq, &[0; 5120], true).unwrap();
        let mut next = frame(seq, true);
        next["continuation"] = json!(true);
        next["speech_start"] = json!(start);
        next["barge_confirmed"] = json!(barge);
        assert_eq!(p.receipt(next).is_ok(), with_cut && !gap && start && !barge);
    }
    let mut p = ready();
    p.append(0, &[0; 5120], false).unwrap();
    let mut candidate = frame(0, false);
    candidate["speech_start"] = json!(true);
    candidate["barge_confirmed"] = json!(true);
    assert_eq!(p.receipt(candidate), Err("BAD_TURN_RESULT"));
}

#[test]
fn invalid_or_ambiguous_overrides_fail_before_dial() {
    for values in [
        Value::Null,
        json!([]),
        json!({"endpoint":"invalid"}),
        json!({"k_user":false}),
        json!({"k_user":2.0}),
        json!({"k_user":0}),
        json!({"direct_idle_k":376}),
        json!({"pre_roll_chunks":33}),
        json!({"preinfer":1}),
        json!({"recipient_barge":-0.01}),
        json!({"trans_tau":1.1}),
        json!({"hill_c":0}),
        json!({"listening_onset_threshold":"off"}),
        json!({"backchannel_role":"other"}),
        json!({"idle_reset_ms":123}),
        json!({"idle_reset_interval_ms":3600001}),
        json!({"max_speech_duration_s":0.15}),
        json!({"max_speech_duration_s":61}),
        json!({"endpoint_latency_extent":"4","hill_c":0.25}),
        json!({"endpoint_latency_extent":2}),
        json!({"max_current_audio_buffer_second":2,"max_speech_duration_s":1}),
    ] {
        assert!(TurnProtocol::new(Some(values), None, 4).is_err());
    }
    assert!(TurnProtocol::new(None, Some("0.7".into()), 4).is_err());
    assert!(
        TurnProtocol::new(
            Some(json!({"sm_onset_threshold":null})),
            Some("compare".into()),
            4
        )
        .is_err()
    );
}

#[test]
fn aliases_and_explicit_disables_have_canonical_wire_values() {
    for (extent, factor) in [
        ("1", 3.0),
        ("2", 0.95),
        ("3", 0.25),
        ("4", 0.15),
        ("5", 0.1),
    ] {
        let settings = json!({"endpoint_latency_extent":extent,"sm_onset_threshold":null,
            "max_current_audio_buffer_second":30,"idle_reset_ms":160});
        let mut p = TurnProtocol::new(Some(settings), None, 4).unwrap();
        let mut update = p.created(&created()).unwrap();
        assert_eq!(
            transcription(&mut update)["_x_turn_settings"],
            json!({
                "hill_c":factor,"sm_onset_threshold":"off","max_speech_duration_s":30.0,"idle_reset_ms":160
            })
        );
        let mut actual = effective();
        actual["hill_c"] = json!(factor);
        actual["sm_onset_threshold"] = json!("off");
        actual["max_speech_duration_s"] = json!(30);
        actual["idle_reset_ms"] = json!(160);
        let mut ack = updated();
        transcription(&mut ack)["_x_turn_settings"] = actual;
        p.updated(&ack).unwrap();
        let confirmed = p.effective_settings().unwrap();
        assert_eq!(confirmed["sm_onset_threshold"], Value::Null);
        assert_eq!(confirmed["listening_onset_threshold"], Value::Null);
        assert_eq!(confirmed["max_speech_duration_s"], 30.0);
    }
}

#[test]
fn explicit_settings_require_a_complete_exact_ack() {
    let mut missing = effective();
    missing.as_object_mut().unwrap().remove("preinfer");
    let mut extra = effective();
    extra["extra"] = json!(true);
    let mut bad = effective();
    bad["preinfer"] = json!(1);
    let mut changed = effective();
    changed["k_user"] = json!(2);
    let mut alias = effective();
    let duration = alias
        .as_object_mut()
        .unwrap()
        .remove("max_speech_duration_s")
        .unwrap();
    alias["max_current_audio_buffer_second"] = duration;
    for (values, code) in [Value::Null, json!({}), missing, extra, bad, alias]
        .into_iter()
        .map(|values| (values, "BAD_TURN_SETTINGS"))
        .chain([(changed, "TURN_SETTINGS_MISMATCH")])
    {
        let mut p = TurnProtocol::new(Some(json!({"k_user":1})), None, 4).unwrap();
        p.created(&created()).unwrap();
        let mut ack = updated();
        transcription(&mut ack)["_x_turn_settings"] = values;
        assert_eq!(p.updated(&ack), Err(code));
        assert!(p.append(0, &[0; 5120], false).is_err());
        assert!(p.effective_settings().is_none());
    }
    let mut p = TurnProtocol::new(Some(json!({})), None, 4).unwrap();
    p.created(&created()).unwrap();
    assert_eq!(p.updated(&updated()), Err("BAD_TURN_SETTINGS"));
}

#[test]
fn profile_selection_is_bound_to_the_effective_threshold() {
    for (profile, selected, threshold, ok) in [
        ("compare", "0.925", json!(0.925), true),
        ("compare", "other", json!(0.925), false),
        ("0.85", "0.90", json!(0.90), false),
        ("0.85", "0.85", json!(0.90), false),
        ("0.80", "0.80", json!(0.80), true),
        ("off", "off", json!("off"), true),
    ] {
        let mut p = TurnProtocol::new(Some(json!({})), Some(profile.to_owned()), 4).unwrap();
        let mut update = p.created(&created()).unwrap();
        assert_eq!(transcription(&mut update)["_x_onset_profile"], profile);
        let mut ack = updated();
        let echoed = transcription(&mut ack);
        echoed["_x_onset_profile"] = json!(profile);
        echoed["_x_onset_selected"] = json!(selected);
        echoed["_x_turn_settings"] = effective();
        echoed["_x_turn_settings"]["sm_onset_threshold"] = threshold;
        assert_eq!(p.updated(&ack).is_ok(), ok);
    }
}

#[test]
fn preinfer_requires_an_explicit_boolean_receipt() {
    for candidate in [None, Some(json!(0)), Some(json!(true)), Some(json!(false))] {
        let mut p = TurnProtocol::new(Some(json!({"preinfer":true})), None, 4).unwrap();
        p.created(&created()).unwrap();
        let mut ack = updated();
        let echoed = transcription(&mut ack);
        echoed["_x_turn_settings"] = effective();
        echoed["_x_turn_settings"]["preinfer"] = json!(true);
        p.updated(&ack).unwrap();
        p.append(0, &[0; 5120], false).unwrap();
        let mut result = frame(0, false);
        if let Some(v) = candidate {
            result["_x_asr_candidate"] = v;
        }
        if result["_x_asr_candidate"].is_boolean() {
            assert_eq!(p.receipt(result.clone()), Ok(Some(result)));
        } else {
            assert_eq!(p.receipt(result), Err("BAD_TURN_CANDIDATE"));
            assert_eq!(p.inflight(), 1);
        }
    }
}
