use super::super::tests::response_frame;
use super::*;

#[test]
fn partial_responses_call_waits_for_terminal_usage_without_becoming_a_tool() {
    for chunk_bytes in [1, 17, usize::MAX] {
        for terminal in ["response.incomplete", "response.completed"] {
            let call = json!({"type":"function_call","id":"item-partial",
                "call_id":"call-partial","name":"fs_write","status":"incomplete",
                "arguments":"{\"path\":\"notes/output.txt\""});
            let mut response = json!({"status":"completed","output":[call.clone()],
                "usage":{"input_tokens":12331,"output_tokens":32000}});
            if terminal == "response.incomplete" {
                response["status"] = json!("incomplete");
                response["incomplete_details"] = json!({"reason":"max_output_tokens"});
            }
            let wire = format!(
                "data: {}\n\ndata: {}\n\n",
                json!({"type":"response.output_item.done","item":call}),
                json!({"type":terminal,"response":response})
            );
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            let mut events = Vec::new();
            let mut error = None;
            for chunk in wire.as_bytes().chunks(chunk_bytes.min(wire.len())) {
                match decoder.feed(chunk) {
                    Ok(part) => events.extend(part),
                    Err(err) => {
                        error = Some(err);
                        break;
                    }
                }
            }
            let error = error.unwrap_or_else(|| decoder.finish().unwrap_err());
            assert!(error.is::<FinalUsageError>());
            assert_eq!(
                events
                    .iter()
                    .filter(|e| matches!(e, ModelEvent::Usage(_)))
                    .count(),
                1
            );
            assert!(events.iter().any(|e| matches!(e, ModelEvent::Usage(u)
                if u.input_tokens == 12331 && u.output_tokens == 32000)));
            assert!(!events.iter().any(|e| matches!(e, ModelEvent::ToolCall(_))));
            if terminal == "response.incomplete" {
                assert_eq!(
                    error
                        .downcast_ref::<StreamError>()
                        .unwrap()
                        .reason
                        .as_deref(),
                    Some("max_output_tokens")
                );
            } else {
                assert_eq!(
                    error.downcast_ref::<ModelFailure>(),
                    Some(&ModelFailure::Incomplete)
                );
            }
        }
    }
}

#[test]
fn partial_responses_call_without_terminal_keeps_usage_unknown() {
    let call = json!({"type":"response.output_item.done","item":{
        "type":"function_call","call_id":"call-partial","name":"fs_write",
        "arguments":"{\"path\":\"notes/output.txt\""}});
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    assert!(
        decoder
            .feed(format!("data: {call}\n\n").as_bytes())
            .unwrap()
            .is_empty()
    );
    let error = decoder.finish().unwrap_err();
    assert!(!error.is::<FinalUsageError>());
    assert_eq!(
        error.downcast_ref::<ModelFailure>(),
        Some(&ModelFailure::Incomplete)
    );
}

#[test]
fn zero_usage_is_known_but_missing_or_scalar_usage_is_not() {
    assert!(parse_usage(Some(&json!({"input_tokens":0,"output_tokens":0}))).is_some());
    assert!(parse_usage(Some(&json!({"prompt_tokens":0,"completion_tokens":0}))).is_some());
    for value in [json!(0), json!(null), json!({}), json!({"input_tokens":0})] {
        assert!(parse_usage(Some(&value)).is_none());
    }
    for (kind, known) in [("response.failed", true), ("error", false)] {
        let event = json!({"type":kind,"response":{
            "usage":{"input_tokens":0,"output_tokens":0},
            "error":{"code":"server_error"}
        }});
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        let events = decoder
            .feed(format!("data: {event}\n\n").as_bytes())
            .unwrap();
        assert!(events.iter().any(
            |e| matches!(e, ModelEvent::Usage(u) if u.input_tokens == 0 && u.output_tokens == 0)
        ));
        assert_eq!(decoder.finish().unwrap_err().is::<FinalUsageError>(), known);
    }
}

#[test]
fn local_budget_rejection_is_known_zero_usage_and_agent_limit() {
    let event = json!({"type":"response.failed","response":{
        "status":"failed","output":[],
        "usage":{"input_tokens":0,"output_tokens":0,"total_tokens":0},
        "error":{"code":"budget_exhausted","type":"budget_exhausted"}
    }});
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    let events = decoder
        .feed(format!("data: {event}\n\n").as_bytes())
        .unwrap();
    assert!(
        matches!(events.as_slice(), [ModelEvent::Usage(u)] if u.input_tokens == 0 && u.output_tokens == 0)
    );
    let error = decoder.finish().unwrap_err();
    assert!(error.is::<FinalUsageError>());
    let outcome = terminal_outcome(&error).unwrap();
    assert_eq!(outcome.code, "MODEL_SHARED_BUDGET_EXHAUSTED");
    assert_eq!(outcome.class, "agent");
}

#[test]
fn responses_final_usage_marker_excludes_generic_errors_and_missing_usage() {
    for kind in ["response.failed", "response.incomplete", "error"] {
        for with_usage in [false, true] {
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            let mut event = json!({"type":kind, "response":{"error":{"code":"server_error"}}});
            if with_usage {
                event["response"]["usage"] = json!({"input_tokens":10,"output_tokens":20});
            }
            let result = decoder.feed(format!("data: {event}\n\n").as_bytes());
            let error = if with_usage {
                assert!(
                    result
                        .unwrap()
                        .iter()
                        .any(|event| matches!(event, ModelEvent::Usage(_)))
                );
                decoder.finish().unwrap_err()
            } else {
                result.unwrap_err()
            };
            assert_eq!(error.is::<FinalUsageError>(), with_usage && kind != "error");
            assert!(error.downcast_ref::<StreamError>().is_some());
        }
    }
}

#[test]
fn responses_late_empty_part_added_and_non_summary_parts_do_not_conflict() {
    let mut d = Decoder::Responses(ResponsesDecoder::default());
    for frame in [
        json!({"type":"response.reasoning_summary_text.delta","item_id":"rs_1","summary_index":0,"delta":"step 1"}),
        json!({"type":"response.reasoning_summary_part.added","item_id":"rs_1","summary_index":0,"part":{"type":"summary_text","text":""}}),
        json!({"type":"response.reasoning_summary_part.added","item_id":"rs_1","summary_index":1,"part":{"type":"other_part"}}),
        json!({"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"reasoning","id":"rs_1","summary":[{"type":"summary_text","text":"step 1"}]}]}}),
    ] {
        d.feed(format!("data: {frame}\n\n").as_bytes()).unwrap();
    }
    assert!(d.done());

    let mut conflict = Decoder::Responses(ResponsesDecoder::default());
    conflict
        .feed(b"data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"rs_1\",\"summary_index\":0,\"delta\":\"step 1\"}\n\n")
        .unwrap();
    let err = conflict
        .feed(b"data: {\"type\":\"response.reasoning_summary_part.done\",\"item_id\":\"rs_1\",\"summary_index\":0,\"part\":{\"type\":\"summary_text\",\"text\":\"different\"}}\n\n")
        .unwrap_err();
    assert!(format!("{err:#}").contains("conflicting reasoning snapshot"));
}

#[test]
fn untyped_responses_error_preserves_category_and_private_detail() {
    for (kind, retry) in [("api_error", true), ("authentication_error", false)] {
        let event = json!({"error":{"type":kind,"message":"private-provider-detail"}});
        let error = ResponsesDecoder::default()
            .feed(format!("data: {event}\n\n").as_bytes())
            .unwrap_err();
        assert_eq!(is_network_error(&error), retry);
        let detail = error.downcast_ref::<StreamError>().unwrap();
        assert_eq!(detail.error_type.as_deref(), Some(kind));
        assert!(
            detail
                .private_detail
                .0
                .to_string()
                .contains("private-provider-detail")
        );
        assert!(
            !serde_json::to_string(detail)
                .unwrap()
                .contains("private-provider-detail")
        );
        assert!(!error.to_string().contains("private-provider-detail"));
    }
}

#[test]
fn response_error_framing_keeps_known_usage_separate_from_confirmed_final_usage() {
    for (header, status, final_usage) in [
        ("message", Value::Null, false),
        ("response.failed", json!("failed"), true),
        ("response.completed", json!("completed"), true),
        ("response.completed", json!("in_progress"), false),
    ] {
        let event = json!({"response":{"status":status,"error":{"code":"invalid_api_key","type":"server_error"},
            "usage":{"input_tokens":8,"output_tokens":3}}});
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        let events = decoder
            .feed(format!("event: {header}\ndata: {event}\n\n").as_bytes())
            .unwrap();
        assert!(
            matches!(events.as_slice(), [ModelEvent::Usage(u)] if u.input_tokens==8 && u.output_tokens==3)
        );
        let err = decoder.finish().unwrap_err();
        assert!(!is_network_error(&err));
        assert_eq!(err.is::<FinalUsageError>(), final_usage);
        assert_eq!(
            terminal_outcome(&err).unwrap().details.unwrap()["code"],
            "invalid_api_key"
        );
    }
}

#[test]
fn response_error_diagnostics_keep_event_kind_and_bound_provider_labels() {
    for kind in ["response.failed", "response.incomplete", "error"] {
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        let event = json!({"type":kind,"error":null,"response":{"error":{
            "code":"x".repeat(65),"type":"unsafe\nprivate-input","message":"fixture-secret"
        }}});
        let error = decoder
            .feed(format!("data: {event}\n\n").as_bytes())
            .unwrap_err();
        let detail = serde_json::to_value(error.downcast_ref::<StreamError>().unwrap()).unwrap();
        assert_eq!(detail["eventType"], kind);
        assert_eq!(detail["errorShape"], "object");
        assert!(detail["code"].is_null() && detail["errorType"].is_null());
        assert!(!detail.to_string().contains("fixture-secret"));
    }
}

#[test]
fn responses_reasoning_keeps_items_parts_and_kinds_without_repeating_snapshots() {
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    let item = json!({"type":"reasoning","id":"rs1","summary":[{"type":"summary_text","text":"检查依赖"},{"type":"summary_text","text":"再验证"}],"content":[{"type":"reasoning_text","text":"raw text"}],"encrypted_content":"private-opaque"});
    let frames = [
        json!({"type":"response.reasoning_summary_part.added","item_id":"rs1","summary_index":0,"part":{"type":"summary_text","text":""}}),
        json!({"type":"response.reasoning_summary_text.delta","item_id":"rs1","summary_index":0,"delta":"检查"}),
        json!({"type":"response.reasoning_summary_text.done","item_id":"rs1","summary_index":0,"text":"检查依赖"}),
        json!({"type":"response.reasoning_summary_part.done","item_id":"rs1","summary_index":0,"part":{"type":"summary_text","text":"检查依赖"}}),
        json!({"type":"response.reasoning_text.delta","item_id":"rs1","content_index":0,"delta":"raw "}),
        json!({"type":"response.reasoning_text.done","item_id":"rs1","content_index":0,"text":"raw text"}),
        json!({"type":"response.output_item.done","item":item}),
        json!({"type":"response.completed","response":{"status":"completed","output":[item, {"type":"reasoning","id":"rs2","summary":[{"type":"summary_text","text":"第二项"}]}]}}),
    ];
    let mut parts = std::collections::BTreeMap::<_, String>::new();
    let mut contexts = Vec::new();
    for (n, frame) in frames.into_iter().enumerate() {
        let bytes = response_frame(frame);
        let mut events = Vec::new();
        // 每字节分包覆盖非 ASCII 字符；分帧完成前不产生语义增量。
        for byte in bytes.bytes() {
            events.extend(decoder.feed(&[byte]).unwrap());
        }
        if n == 1 {
            assert!(
                matches!(events.as_slice(), [ModelEvent::ReasoningDelta { delta, .. }] if delta == "检查")
            );
        }
        for event in events {
            match event {
                ModelEvent::ReasoningDelta {
                    item_id,
                    kind,
                    index,
                    delta,
                } => parts
                    .entry((item_id, kind, index))
                    .or_default()
                    .push_str(&delta),
                ModelEvent::ProviderContext(context) => contexts.push(context),
                _ => panic!("unexpected reasoning event"),
            }
        }
    }
    assert_eq!(parts.len(), 4);
    assert_eq!(
        parts[&("rs1".into(), ReasoningKind::Summary, 0)],
        "检查依赖"
    );
    assert_eq!(parts[&("rs1".into(), ReasoningKind::Summary, 1)], "再验证");
    assert_eq!(parts[&("rs1".into(), ReasoningKind::Text, 0)], "raw text");
    assert_eq!(parts[&("rs2".into(), ReasoningKind::Summary, 0)], "第二项");
    assert_eq!(contexts.len(), 1);
    assert_eq!(contexts[0]["items"].as_array().unwrap().len(), 2);
    assert_eq!(contexts[0]["items"][0], item);
    assert!(decoder.done());
}

#[test]
fn responses_opaque_reasoning_is_context_only_and_failure_keeps_emitted_prefix() {
    let opaque =
        json!({"type":"reasoning","id":"opaque","summary":[],"encrypted_content":"private"});
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    assert!(
        decoder
            .feed(
                response_frame(json!({"type":"response.output_item.done","item":opaque}))
                    .as_bytes()
            )
            .unwrap()
            .is_empty()
    );
    let events = decoder.feed(response_frame(json!({"type":"response.completed","response":{"status":"completed","output":[opaque]}})).as_bytes()).unwrap();
    assert!(
        matches!(events.as_slice(), [ModelEvent::ProviderContext(v)] if v["items"] == json!([opaque]))
    );

    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    let frames = response_frame(
        json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"partial"}),
    ) + &response_frame(
        json!({"type":"response.failed","response":{"error":{"code":"server_error"}}}),
    );
    let events = decoder.feed(frames.as_bytes()).unwrap();
    assert!(
        matches!(events.as_slice(), [ModelEvent::ReasoningDelta {delta,..}] if delta == "partial")
    );
    assert!(decoder.finish().is_err());
}

#[test]
fn responses_reasoning_rejects_conflicts_and_unbounded_indices() {
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    decoder.feed(response_frame(json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"prefix"})).as_bytes()).unwrap();
    assert!(decoder.feed(response_frame(json!({"type":"response.reasoning_summary_text.done","item_id":"r","summary_index":0,"text":"different"})).as_bytes()).is_err());
    for index in [
        json!(-1),
        json!(usize::MAX / 2),
        json!(u64::MAX),
        json!(null),
    ] {
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        assert!(decoder.feed(response_frame(json!({"type":"response.reasoning_text.delta","item_id":"r","content_index":index,"delta":"x"})).as_bytes()).is_err());
    }
}

#[test]
fn progressive_added_snapshots_do_not_repeat_or_replace_the_same_part() {
    let added = |s: &str| {
        json!({"type":"response.output_item.added","item":{
        "type":"reasoning","id":"r","summary":[{"type":"summary_text","text":s}]}})
    };
    let delta = |s: &str| json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":s});
    let completed = json!({"type":"response.completed","response":{"status":"completed","output":[
        {"type":"reasoning","id":"r","summary":null}]}});
    let mut d = Decoder::Responses(ResponsesDecoder::default());
    for f in [added("A"), delta("B"), added("AB"), delta("C")] {
        assert!(d.feed(response_frame(f).as_bytes()).unwrap().is_empty());
    }
    let out = d.feed(response_frame(completed).as_bytes()).unwrap();
    assert!(out.iter().any(|e| matches!(e, ModelEvent::ProviderContext(ctx) if ctx["items"][0]["summary"][0]["text"]=="ABC")));
    let mut d = Decoder::Responses(ResponsesDecoder::default());
    d.feed(response_frame(added("one")).as_bytes()).unwrap();
    let err = d.feed(response_frame(added("two")).as_bytes()).unwrap_err();
    assert_eq!(terminal_outcome(&err).unwrap().source, "provider_stream");
    assert!(!is_network_error(&err));
    let mut d = Decoder::Responses(ResponsesDecoder::default());
    for cipher in ["one", "two"] {
        let mut frame = added("A");
        frame["item"]["encrypted_content"] = json!(cipher);
        let outcome = d.feed(response_frame(frame).as_bytes());
        if cipher == "one" {
            assert!(outcome.unwrap().is_empty());
        } else {
            assert_eq!(
                terminal_outcome(&outcome.unwrap_err()).unwrap().source,
                "provider_stream"
            );
        }
    }
}

#[test]
fn item_done_without_text_waits_for_the_actual_final_snapshot() {
    let added = json!({"type":"response.output_item.added","output_index":0,"item":{
        "type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"A"}]}});
    let delta = json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"ABA"});
    let item = |summary: Value| json!({"type":"reasoning","id":"r","summary":summary});
    let opened =
        json!({"type":"response.output_item.done","output_index":0,"item":item(Value::Null)});
    let text = |events: &[ModelEvent]| {
        events
            .iter()
            .filter_map(|e| match e {
                ModelEvent::ReasoningDelta { delta, .. } => Some(delta.as_str()),
                _ => None,
            })
            .collect::<String>()
    };
    for expected in ["ABA", "AABA"] {
        let mut d = Decoder::Responses(ResponsesDecoder::default());
        let mut events = Vec::new();
        for frame in [&added, &delta, &opened] {
            events.extend(d.feed(response_frame(frame.clone()).as_bytes()).unwrap());
        }
        let visible = text(&events);
        assert!("ABA".starts_with(&visible) && "AABA".starts_with(&visible));
        let terminal = item(json!([{"type":"summary_text","text":expected}]));
        let frame = json!({"type":"response.completed","response":{"status":"completed","output":[terminal]}});
        events.extend(d.feed(response_frame(frame).as_bytes()).unwrap());
        assert!(d.finish().unwrap().is_empty());
        assert_eq!(text(&events), expected);
        assert!(
            events
                .iter()
                .any(|e| matches!(e,ModelEvent::ProviderContext(v) if v["items"][0]==terminal))
        );
    }
}

#[test]
fn completed_part_text_checks_prior_deltas_before_releasing_a_tool() {
    let call = json!({"type":"function_call","id":"tool","call_id":"call","name":"echo","arguments":"{}","status":"completed"});
    let reasoning = |summary: Value| json!({"type":"reasoning","id":"r","summary":summary});
    for wrapper in [false, true] {
        for done in ["A", "AX"] {
            let complete = if wrapper {
                json!({"type":"response.reasoning_summary_part.done","item_id":"r","summary_index":0,
                    "part":{"type":"summary_text","text":done}})
            } else {
                json!({"type":"response.reasoning_summary_text.done","item_id":"r","summary_index":0,"text":done})
            };
            let frames = [
                json!({"type":"response.output_item.done","output_index":1,"item":call}),
                json!({"type":"response.output_item.added","output_index":0,"item":reasoning(json!([{"type":"summary_text","text":"A"}]))}),
                json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"X"}),
                complete,
                json!({"type":"response.completed","response":{"status":"completed","output":[reasoning(Value::Null),call]}}),
            ];
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            let mut events = Vec::new();
            let result = frames
                .into_iter()
                .try_for_each(|f| -> anyhow::Result<()> {
                    events.extend(decoder.feed(response_frame(f).as_bytes())?);
                    if let Some(err) = decoder.take_pending_error() {
                        return Err(err);
                    }
                    Ok(())
                })
                .and_then(|()| decoder.finish());
            let dispatched = events
                .iter()
                .filter(|e| matches!(e, ModelEvent::ToolCall(_)))
                .count();
            if done == "A" {
                assert_eq!(
                    terminal_outcome(&result.unwrap_err()).unwrap().source,
                    "provider_stream"
                );
                assert_eq!(dispatched, 0);
            } else {
                assert!(result.unwrap().is_empty());
                assert_eq!(dispatched, 1);
                assert!(events.iter().any(|e| matches!(e,ModelEvent::ProviderContext(v) if v["items"][0]["summary"][0]["text"]=="AX")));
            }
        }
    }
}

#[test]
fn incompatible_restream_preserves_terminal_usage_without_dispatching_the_staged_tool() {
    let call = json!({"type":"function_call","id":"tool","call_id":"call","name":"echo","arguments":"{}","status":"completed"});
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    let mut seen = Vec::new();
    for frame in [
        json!({"type":"response.output_item.done","output_index":1,"item":call}),
        json!({"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"First confirmed"}]}}),
        json!({"type":"response.reasoning_summary_part.added","item_id":"r","summary_index":0,"part":{"type":"summary_text","text":"First "}}),
        json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":0,"delta":"absent from the confirmed reasoning"}),
        json!({"type":"response.completed","response":{"status":"completed","output":[
            {"type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"First confirmed part"}]},call
        ],"usage":{"input_tokens":5,"output_tokens":2}}}),
    ] {
        seen.extend(decoder.feed(response_frame(frame).as_bytes()).unwrap());
    }
    let err = decoder.finish().unwrap_err();
    assert_eq!(terminal_outcome(&err).unwrap().source, "provider_stream");
    assert!(
        seen.iter().any(
            |e| matches!(e, ModelEvent::Usage(u) if u.input_tokens == 5 && u.output_tokens == 2)
        )
    );
    assert!(
        !seen
            .iter()
            .any(|e| matches!(e, ModelEvent::ToolCall(_) | ModelEvent::ProviderContext(_)))
    );
}

#[test]
fn responses_final_reasoning_and_usage_survive_a_tool_budget_error() {
    let mut decoder = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits {
        require_call: false,
        max_calls: 0,
        ..ToolCallLimits::default()
    }));
    let events = decoder.feed(response_frame(json!({
        "type":"response.completed",
        "response":{"status":"completed","usage":{"input_tokens":7,"output_tokens":3},"output":[
            {"type":"reasoning","id":"r","summary":[{"type":"summary_text","text":"checked"}]},
            {"type":"function_call","call_id":"c","name":"test","arguments":"{}"}
        ]}
    })).as_bytes()).unwrap();
    assert!(
        matches!(events.as_slice(), [ModelEvent::Usage(usage), ModelEvent::ReasoningDelta {delta, ..}] if usage.input_tokens == 7 && usage.output_tokens == 3 && delta == "checked")
    );
    assert_eq!(
        tool_error_detail(&decoder.take_pending_error().unwrap()).unwrap()["budget"],
        "calls"
    );
    assert!(!decoder.done());
}

#[test]
fn responses_sse_emits_text_media_and_usage() {
    let image = STANDARD.encode(b"png");
    let input = format!(
        "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"hello\"}}\n\ndata: {{\"type\":\"response.output_item.done\",\"item\":{{\"type\":\"image_generation_call\",\"result\":\"{image}\"}}}}\n\ndata: {{\"type\":\"response.completed\",\"response\":{{\"status\":\"completed\",\"usage\":{{\"input_tokens\":3,\"output_tokens\":2}}}}}}\n\n"
    );
    let events = ResponsesDecoder::default().feed(input.as_bytes()).unwrap();
    assert!(matches!(&events[0], ModelEvent::TextDelta(v) if v == "hello"));
    assert!(matches!(&events[1], ModelEvent::Binary { data, .. } if data == b"png"));
    assert!(matches!(&events[2], ModelEvent::Usage(v) if v.input_tokens == 3));
}

#[test]
fn responses_never_release_tools_from_incomplete_or_failed_streams() {
    let call = json!({"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_test","name":"fs_write","arguments":"{}"}});
    for end in ["response.failed", "response.incomplete", "error"] {
        let mut decoder = ResponsesDecoder::default();
        assert!(
            decoder
                .feed(format!("data: {call}\n\n").as_bytes())
                .unwrap()
                .is_empty()
        );
        assert!(
            decoder
                .feed(format!("data: {}\n\n", json!({"type":end})).as_bytes())
                .is_err()
        );
    }
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    assert!(
        decoder
            .feed(format!("data: {call}\n\n").as_bytes())
            .unwrap()
            .is_empty()
    );
    assert!(decoder.finish().is_err());
}

#[test]
fn service_tier_records_only_exact_terminal_response_labels() {
    for tier in [
        "auto",
        "default",
        "flex",
        "priority",
        "fast",
        "scale",
        "ultrafast",
    ] {
        for terminal in [
            "response.completed",
            "response.failed",
            "response.incomplete",
        ] {
            let mut decoder = Decoder::Responses(ResponsesDecoder::default());
            let mut response = json!({"type":terminal,"response":{
                "status":terminal.strip_prefix("response.").unwrap(), "service_tier":tier
            }});
            match terminal {
                "response.failed" => response["response"]["error"] = json!({"code":"server_error"}),
                "response.incomplete" => {
                    response["response"]["incomplete_details"] =
                        json!({"reason":"max_output_tokens"})
                }
                _ => {}
            }
            let result = decoder.feed(format!("data: {response}\n\n").as_bytes());
            assert_eq!(result.is_ok(), terminal == "response.completed");
            assert_eq!(decoder.usage_details()["serviceTier"], tier, "{terminal}");
        }
    }
}

#[test]
fn service_tier_omits_missing_unsafe_and_nonterminal_response_values() {
    for tier in [
        None,
        Some(Value::Null),
        Some(json!("")),
        Some(json!("PRIORITY")),
        Some(json!(" priority ")),
        Some(json!("Bearer fixture-secret")),
        Some(json!("unknown")),
        Some(json!(42)),
        Some(json!({"service_tier":"priority"})),
        Some(json!(["priority"])),
    ] {
        let mut decoder = Decoder::Responses(ResponsesDecoder::default());
        decoder.feed(b"data: {\"type\":\"response.created\",\"response\":{\"service_tier\":\"priority\"}}\n\n").unwrap();
        assert!(decoder.usage_details().get("serviceTier").is_none());
        let mut response = json!({"type":"response.completed","response":{"status":"completed"}});
        if let Some(tier) = tier {
            response["response"]["service_tier"] = tier;
        }
        decoder
            .feed(format!("data: {response}\n\n").as_bytes())
            .unwrap();
        assert!(decoder.usage_details().get("serviceTier").is_none());
    }
}

#[test]
fn reasoning_added_empty_or_interim_encrypted_content_defers_to_confirmed_snapshot() {
    for (added_cipher, done_cipher, completed_cipher, expected) in [
        (
            json!(""),
            json!("opaque-final"),
            json!("opaque-final"),
            "opaque-final",
        ),
        (
            json!("opaque-interim"),
            json!("opaque-final"),
            json!("opaque-final"),
            "opaque-final",
        ),
        (
            json!("opaque-from-added"),
            json!(""),
            json!(""),
            "opaque-from-added",
        ),
        (json!(""), json!("opaque-done"), json!(""), "opaque-done"),
    ] {
        let mut d = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits::default()));
        let wire = [
            json!({
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {
                    "type": "reasoning",
                    "id": "rs_1",
                    "summary": [],
                    "encrypted_content": added_cipher
                }
            }),
            json!({
                "type": "response.output_item.done",
                "output_index": 0,
                "item": {
                    "type": "reasoning",
                    "id": "rs_1",
                    "summary": [{"type": "summary_text", "text": "done summary"}],
                    "encrypted_content": done_cipher
                }
            }),
            json!({
                "type": "response.completed",
                "response": {
                    "id": "resp_1",
                    "status": "completed",
                    "output": [
                        {
                            "type": "reasoning",
                            "id": "rs_1",
                            "summary": [{"type": "summary_text", "text": "done summary"}],
                            "encrypted_content": completed_cipher
                        },
                        {
                            "type": "message",
                            "id": "msg_1",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "ok"}]
                        }
                    ],
                    "usage": {"input_tokens": 10, "output_tokens": 2}
                }
            }),
        ]
        .map(|f| format!("data: {f}\n\n"))
        .join("")
            + "data: [DONE]\n\n";
        let events = d.feed(wire.as_bytes()).unwrap();
        assert!(d.finish().unwrap().is_empty());
        let ctx = events
            .iter()
            .find_map(|e| match e {
                ModelEvent::ProviderContext(ctx) => Some(ctx),
                _ => None,
            })
            .unwrap();
        assert_eq!(ctx["items"][0]["encrypted_content"], json!(expected));
    }

    // 两个已确认快照给出不同非空密文时，仍必须按冲突拒绝。
    let mut d = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits::default()));
    let conflict_wire = [
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "one"}
        }),
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_2",
                "status": "completed",
                "output": [
                    {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "two"}
                ],
                "usage": {"input_tokens": 10, "output_tokens": 2}
            }
        }),
    ]
    .map(|f| format!("data: {f}\n\n"))
    .join("");
    let events = d.feed(conflict_wire.as_bytes()).unwrap();
    assert!(events.iter().any(|e| matches!(e, ModelEvent::Usage(_))));
    let err = d.take_pending_error().unwrap();
    assert_eq!(
        terminal_outcome(&err).unwrap().details.unwrap()["reason"],
        json!("conflicting_reasoning_snapshot")
    );
}
