use super::*;

#[test]
fn final_usage_marker_requires_terminal_framing() {
    for (tail, known) in [("data: [DONE]\n\n", true), ("", true), ("data: {", false)] {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let wire = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":20}}\n\n"
        )
        .to_owned()
            + tail;
        let events = decoder.feed(wire.as_bytes()).unwrap();
        assert!(events.iter().any(|e| matches!(e, ModelEvent::Usage(_))));
        let error = decoder.finish().unwrap_err();
        assert_eq!(error.is::<FinalUsageError>(), known);
    }
}

#[test]
fn chat_cumulative_usage_counts_each_request_once_even_with_duplicate_trailers() {
    let mut d = Decoder::Chat(ChatDecoder::default());
    let mut total = ModelUsage::default();
    for value in [
        json!({"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":1}}),
        json!({"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}),
        json!({"choices":[],"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80},"completion_tokens":2}}),
        json!({"choices":[],"usage":{"prompt_tokens":100,"prompt_tokens_details":{"cached_tokens":80},"completion_tokens":2}}),
    ] {
        for event in d.feed(format!("data: {value}\n\n").as_bytes()).unwrap() {
            if let ModelEvent::Usage(u) = event {
                total.add_assign(&u);
            }
        }
    }
    d.finish().unwrap();
    assert_eq!(
        (
            total.input_tokens,
            total.cached_input_tokens,
            total.output_tokens
        ),
        (100, 80, 2)
    );
    assert_eq!(d.usage_details()["cachedInputTokens"], 80);
}

#[test]
fn intermediate_usage_before_length_is_not_final_consumption() {
    let mut decoder = Decoder::Chat(ChatDecoder::default());
    decoder
        .feed(
            b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":1}}\n\n",
        )
        .unwrap();
    let error = decoder.feed(b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n\n").unwrap_err();
    assert!(!error.is::<FinalUsageError>());
    assert_eq!(
        error.downcast_ref::<ModelFailure>(),
        Some(&ModelFailure::Truncated)
    );
}

#[test]
fn malformed_or_partial_usage_tail_preserves_truncated_reason_and_known_usage() {
    for tail in [
        b"data: not-json\n\n".as_slice(),
        b"data: {\"usage\":".as_slice(),
    ] {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let prefix = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":3}}\n\n"
        );
        let events = decoder.feed(prefix.as_bytes()).unwrap();
        assert!(
            matches!(events.as_slice(), [ModelEvent::Usage(usage)] if usage.input_tokens == 7 && usage.output_tokens == 3)
        );
        if let Err(error) = decoder.feed(tail) {
            assert_eq!(
                error.downcast_ref::<ModelFailure>(),
                Some(&ModelFailure::Truncated)
            );
        }
        assert_eq!(
            decoder.finish().unwrap_err().downcast_ref::<ModelFailure>(),
            Some(&ModelFailure::Truncated)
        );
        assert!(
            matches!(decoder, Decoder::Chat(ref chat) if chat.stop_reason.as_deref() == Some("length"))
        );
    }
}

#[test]
fn chat_trailing_empty_fields_succeed_while_nonempty_post_completion_fails() {
    let mut ok = Decoder::Chat(ChatDecoder::default());
    for frame in [
        json!({"choices":[{"index":0,"delta":{"reasoning_content":"plan"},"finish_reason":null}]}),
        json!({"choices":[{"index":0,"delta":{"content":"done"},"finish_reason":"stop"}]}),
        json!({"choices":[{"index":0,"delta":{"content":"","reasoning_content":"","tool_calls":[]},"finish_reason":null}],"usage":{"prompt_tokens":9,"completion_tokens":3}}),
    ] {
        ok.feed(format!("data: {frame}\n\n").as_bytes()).unwrap();
    }
    ok.feed(b"data: [DONE]\n\n").unwrap();
    assert!(ok.done());

    for (bad_delta, expected) in [
        (
            json!({"reasoning_content":"late"}),
            "reasoning after completion",
        ),
        (
            json!({"content":"","refusal":"late","reasoning_content":"","tool_calls":[]}),
            "text received after model completion",
        ),
        (
            json!({"reasoning_content":["late"]}),
            "invalid reasoning_content after completion",
        ),
        (
            json!({"content":"","refusal":{"text":"late"}}),
            "invalid refusal after completion",
        ),
        (
            json!({"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]}),
            "tool data after completion",
        ),
        (json!({"tool_calls":"bad"}), "invalid tool_calls"),
    ] {
        let mut d = Decoder::Chat(ChatDecoder::default());
        d.feed(b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\n")
            .unwrap();
        let err = d
            .feed(
                format!(
                    "data: {}\n\n",
                    json!({"choices":[{"index":0,"delta":bad_delta,"finish_reason":null}]})
                )
                .as_bytes(),
            )
            .unwrap_err();
        assert!(
            format!("{err:#}").contains(expected),
            "expected {expected}, got {err:#}"
        );
    }
}

#[test]
fn chat_text_prefers_nonempty_content_then_refusal() {
    for (content, expected) in [("", "refused"), ("answer", "answer")] {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let frame = json!({"choices":[{"index":0,"delta":{"content":content,"refusal":"refused"},"finish_reason":"stop"}]});
        let events = decoder
            .feed(format!("data: {frame}\n\n").as_bytes())
            .unwrap();
        assert!(matches!(events.as_slice(), [ModelEvent::TextDelta(text)] if text == expected));
        decoder.finish().unwrap();
    }
}

#[test]
fn a_late_upstream_error_preserves_classification_and_never_releases_tools() {
    let mut decoder = Decoder::Chat(ChatDecoder::default());
    let input = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"partial\"}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"x\",\"function\":{\"name\":\"fs_write\",\"arguments\":\"{}\"}}]}}]}\n\n",
        "data: {\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"secret\"}}\n\n"
    );
    let events = decoder.feed(input.as_bytes()).unwrap();
    assert!(matches!(events.as_slice(), [ModelEvent::TextDelta(_)]));
    let error = decoder.finish().unwrap_err();
    assert!(is_network_error(&error));
    let error = error.to_string();
    assert!(error.contains("rate_limit_exceeded"));
    assert!(!error.contains("secret"));
}

#[test]
fn tool_markup_in_content_stays_text_even_when_native_calls_are_present() {
    let text = "<think>notes</think><tool_call><function=fs_write><parameter=path>marker</parameter></function></tool_call>";
    for native in [false, true] {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let mut delta = json!({"content":text});
        if native {
            delta["tool_calls"] = json!([{"index":0,"id":"native-call",
                "type":"function","function":{"name":"fs_stat","arguments":"{}"}}]);
        }
        let event = json!({"choices":[{"index":0,"delta":delta,
            "finish_reason":if native {"tool_calls"} else {"stop"}}]});
        let events = decoder
            .feed(format!("data: {event}\n\ndata: [DONE]\n\n").as_bytes())
            .unwrap();
        let visible: String = events
            .iter()
            .filter_map(|event| match event {
                ModelEvent::TextDelta(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(visible, text);
        let calls: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                ModelEvent::ToolCall(call) => Some(call),
                _ => None,
            })
            .collect();
        assert_eq!(calls.len(), usize::from(native));
        assert!(
            calls
                .iter()
                .all(|call| call.id == "native-call" && call.name == "fs_stat")
        );
    }
}

#[test]
fn chat_reasoning_is_preserved_separately_from_visible_text() {
    let mut decoder = Decoder::Chat(ChatDecoder::default());
    let bytes = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"inspect \"}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"then test\",\"content\":\"done\"}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
        "data: [DONE]\n\n"
    );
    let events = decoder.feed(bytes.as_bytes()).unwrap();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, ModelEvent::TextDelta(text) if text == "done"))
    );
    assert_eq!(
        events
            .iter()
            .filter_map(|e| match e {
                ModelEvent::ReasoningDelta { delta, .. } => Some(delta.as_str()),
                _ => None,
            })
            .collect::<String>(),
        "inspect then test"
    );
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, ModelEvent::ProviderContext(_)))
    );
}

#[test]
fn reasoning_is_emitted_before_completion_across_utf8_frame_boundaries() {
    let frame = "data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"思考🙂\",\"content\":null}}]}\n\n";
    for split in 0..=frame.len() {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let mut events = decoder.feed(&frame.as_bytes()[..split]).unwrap();
        events.extend(decoder.feed(&frame.as_bytes()[split..]).unwrap());
        assert_eq!(events, vec![ModelEvent::reasoning("思考🙂")]);
        assert!(!decoder.done());
    }
    let mut decoder = Decoder::Chat(ChatDecoder::default());
    let empty = b"data: {\"choices\":[{\"index\":0,\"delta\":{\"reasoning_content\":\"\"}}]}\n\n";
    assert!(decoder.feed(empty).unwrap().is_empty());
}

#[test]
fn typed_truncation_survives_prior_events_without_releasing_partial_tools() {
    let bytes = concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"working\"}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"x\",\"function\":{\"name\":\"run_command\",\"arguments\":\"{\"}}]}}]}\n\n",
        "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"length\"}]}\n\n"
    );
    let mut decoder = Decoder::Chat(ChatDecoder::default());
    let events = decoder.feed(bytes.as_bytes()).unwrap();
    assert!(events.iter().all(|e| !matches!(e, ModelEvent::ToolCall(_))));
    assert_eq!(
        decoder.finish().unwrap_err().downcast_ref::<ModelFailure>(),
        Some(&ModelFailure::Truncated)
    );
    assert_eq!(
        decoder
            .feed(b"data: [DONE]\n\n")
            .unwrap_err()
            .downcast_ref::<ModelFailure>(),
        Some(&ModelFailure::Truncated)
    );
    let mut incomplete = Decoder::Chat(ChatDecoder::default());
    assert_eq!(
        incomplete
            .finish()
            .unwrap_err()
            .downcast_ref::<ModelFailure>(),
        Some(&ModelFailure::Incomplete)
    );
}

#[test]
fn tool_fragments_are_emitted_only_after_verified_completion() {
    let mut decoder = ChatDecoder::default();
    let mut events = Vec::new();
    for delta in [
        json!({"tool_calls":[{"index":0,"id":"call_","type":"function","function":{"name":"fs_","arguments":"{\"path\":"}}]}),
        json!({"tool_calls":[{"index":0,"id":"1","function":{"name":"stat","arguments":"\"workspace://repo\"}"}}]}),
    ] {
        for byte in format!(
            "data: {}\n\n",
            json!({"choices":[{"index":0,"delta":delta,"finish_reason":null}]})
        )
        .bytes()
        {
            events.extend(decoder.feed(&[byte]).unwrap());
        }
    }
    assert!(events.is_empty());
    assert!(decoder.feed(b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n").unwrap().is_empty());
    let events = decoder.feed(b"data: [DONE]\n\n").unwrap();
    let ModelEvent::ToolCall(call) = events.into_iter().next().unwrap() else {
        panic!("missing tool")
    };
    assert_eq!(call.id, "call_1");
    assert_eq!(call.name, "fs_stat");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&call.arguments).unwrap()["path"],
        "workspace://repo"
    );
}

#[test]
fn truncated_or_inconsistent_tool_completions_do_not_release_calls() {
    for reason in ["stop", "length"] {
        let mut decoder = ChatDecoder::default();
        let input = format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"fs_stat","arguments":"{"}}]}}]}),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":reason}]})
        );
        assert!(decoder.feed(input.as_bytes()).is_err());
        assert!(Decoder::Chat(decoder).finish().is_err());
    }
}

#[test]
fn completed_invalid_arguments_reach_the_tool_rejection_boundary() {
    let mut decoder = ChatDecoder::default();
    let input = format!(
        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"fs_stat","arguments":"{"}}]}}]}),
        json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]})
    );
    let events = decoder.feed(input.as_bytes()).unwrap();
    assert!(matches!(&events[..], [ModelEvent::ToolCall(call)] if call.arguments == "{"));
    assert!(Decoder::Chat(decoder).finish().is_ok());
}

#[test]
fn chat_sse_accepts_byte_split_utf8_and_crlf() {
    let input = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"你好\"},\"finish_reason\":null}]}\r\n\r\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n";
    let mut decoder = ChatDecoder::default();
    let mut text = String::new();
    for byte in input.bytes() {
        for event in decoder.feed(&[byte]).unwrap() {
            if let ModelEvent::TextDelta(delta) = event {
                text.push_str(&delta);
            }
        }
    }
    assert_eq!(text, "你好");
    assert!(decoder.done);
}

#[test]
fn done_without_finish_is_not_success() {
    assert!(ChatDecoder::default().feed(b"data: [DONE]\n\n").is_err());
}

#[test]
fn clean_eof_releases_validated_tools_once_and_preserves_usage() {
    for done_marker in [true, false] {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        for event in [
            json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call","function":{"name":"fs_stat","arguments":"{}"}}]}}]}),
            json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
        ] {
            assert!(
                decoder
                    .feed(format!("data: {event}\n\n").as_bytes())
                    .unwrap()
                    .is_empty()
            );
        }
        assert!(!decoder.done());
        let usage = decoder.feed(b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":2}}\n\n").unwrap();
        assert!(
            matches!(usage.as_slice(), [ModelEvent::Usage(v)] if v.input_tokens == 5 && v.output_tokens == 2)
        );
        let calls = if done_marker {
            decoder.feed(b"data: [DONE]\n\n").unwrap()
        } else {
            decoder.finish().unwrap()
        };
        assert!(
            matches!(calls.as_slice(), [ModelEvent::ToolCall(call)] if call.id == "call" && call.name == "fs_stat" && call.arguments == "{}")
        );
        assert!(decoder.done());
        assert!(decoder.finish().unwrap().is_empty());
    }
}

#[test]
fn clean_eof_rejects_missing_finish_and_partial_sse_after_finish() {
    let finish = b"data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n";
    assert!(Decoder::Chat(ChatDecoder::default()).finish().is_err());
    for tail in [
        &b"data: {\"choices\":[],\"usage\":"[..],
        &b"data: {\"error\":{}}\n"[..],
        &b"data: [DONE]\n"[..],
        &b"data: "[..],
    ] {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        decoder.feed(finish).unwrap();
        decoder.feed(tail).unwrap();
        assert!(decoder.finish().is_err());
        assert!(!decoder.done());
    }
    let mut decoder = Decoder::Chat(ChatDecoder::default());
    decoder.feed(&finish[..finish.len() - 1]).unwrap();
    assert!(decoder.finish().is_err());
}

#[test]
fn clean_eof_does_not_hide_pending_error_after_finish() {
    let mut decoder = Decoder::Chat(ChatDecoder::default());
    let events = decoder.feed(concat!(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"prefix\"},\"finish_reason\":\"stop\"}]}\n\n",
        "data: {\"error\":{\"message\":\"late error\"}}\n\n"
    ).as_bytes()).unwrap();
    assert!(matches!(events.as_slice(), [ModelEvent::TextDelta(text)] if text == "prefix"));
    assert!(
        decoder
            .finish()
            .unwrap_err()
            .to_string()
            .contains("streaming error")
    );
}

mod gemini;
