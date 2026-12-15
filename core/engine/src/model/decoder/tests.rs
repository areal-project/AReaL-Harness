use super::*;

pub(super) fn response_frame(value: Value) -> String {
    format!("data: {value}\n\n")
}

#[test]
fn optional_counters_preserve_unknown_and_both_wire_formats() {
    let mut details = UsageDetails::default();
    details.observe(&json!({"prompt_tokens_details":{"cached_tokens":12},"completion_tokens_details":{"reasoning_tokens":3}}));
    assert_eq!((details.cached, details.reasoning), (Some(12), Some(3)));
    details.observe(&json!({"input_tokens_details":{"cached_tokens":8},"output_tokens_details":{"reasoning_tokens":2}}));
    assert_eq!((details.cached, details.reasoning), (Some(20), Some(5)));
    details.observe(&json!({}));
    assert_eq!((details.cached, details.reasoning), (None, None));
}

#[test]
fn upstream_error_categories_survive_without_echoing_sensitive_text() {
    let mut chat = Decoder::Chat(ChatDecoder::default());
    let data = format!(
        "data: {}\n\n",
        json!({"error":{
            "code":"context_length_exceeded","type":"invalid_request_error",
            "message":"Bearer secret-api-key; private prompt", "request_id":"secret-api-key"
        }})
    );
    let error = chat.feed(data.as_bytes()).unwrap_err().to_string();
    assert!(error.contains("context_length_exceeded"));
    assert!(error.contains("invalid_request_error"));
    assert!(!error.contains("secret-api-key"));
    assert!(!error.contains("private prompt"));
    for event in [
        json!({"type":"response.failed","response":{"error":{"code":"insufficient_quota","message":"secret-api-key"}}}),
        json!({"type":"error","code":"rate_limit_exceeded","message":"secret-api-key"}),
        json!({"type":"response.incomplete","response":{"error":null,"incomplete_details":{"reason":"max_output_tokens"}}}),
    ] {
        let expected = event["response"]["error"]["code"]
            .as_str()
            .or_else(|| event["code"].as_str())
            .or_else(|| event["response"]["incomplete_details"]["reason"].as_str())
            .unwrap();
        let error = ResponsesDecoder::default()
            .feed(format!("data: {event}\n\n").as_bytes())
            .unwrap_err()
            .to_string();
        assert!(error.contains(expected), "{error}");
        assert!(!error.contains("secret-api-key"));
    }
    let error = StreamError::from_value(
        &json!({"code":"secret-api-key","type":"private prompt","message":"secret"}),
        "error",
    )
    .to_string();
    assert!(!error.contains("secret"));
    assert!(!error.contains("private"));
}

#[test]
fn mixed_and_untyped_error_envelopes_cannot_release_a_completion() {
    for (body, label) in [
        (
            json!({"incomplete_details":{"reason":"max_output_tokens"}}),
            Some("max_output_tokens"),
        ),
        (
            json!({"type":"server_error","response":{"error":{"code":"unauthorized"}}}),
            Some("unauthorized"),
        ),
        (json!({"type":"server_error","error":{"code":73}}), None),
        (json!({"code":{"private":"not a known code"}}), None),
    ] {
        for mut decoder in [
            Decoder::Chat(ChatDecoder::default()),
            Decoder::Responses(ResponsesDecoder::default()),
        ] {
            let mut frame = body.clone();
            frame["usage"] = json!({"input_tokens":7,"output_tokens":1});
            let events = decoder.feed(response_frame(frame).as_bytes()).unwrap();
            assert!(
                matches!(events.as_slice(), [ModelEvent::Usage(u)] if u.input_tokens == 7 && u.output_tokens == 1)
            );
            let err = decoder.finish().unwrap_err();
            assert!(!is_network_error(&err));
            assert!(!err.is::<FinalUsageError>());
            if let Some(label) = label {
                assert!(err.to_string().contains(label));
            }
        }
    }
}

#[test]
fn watchdog_classifies_sse_network_errors_without_retrying_permanent_failures() {
    for (value, retry) in [
        (json!({"code":"rate_limit_exceeded"}), true),
        (json!({"type":"rate_limit_error"}), true),
        (json!({"type":"server_error"}), true),
        (json!({"type":"api_error"}), true),
        (json!({"type":"overloaded_error"}), true),
        (
            json!({"code":"server_is_overloaded","type":"service_unavailable_error"}),
            true,
        ),
        (json!({"code":"server_is_overloaded"}), true),
        (json!({"type":"service_unavailable_error"}), true),
        (
            json!({"code":"insufficient_quota","type":"service_unavailable_error"}),
            false,
        ),
        (
            json!({"code":"insufficient_quota","type":"server_error"}),
            false,
        ),
        (json!({"type":"authentication_error"}), false),
        (json!({"code":"invalid_api_key"}), false),
        (json!({"type":"permission_error"}), false),
        (json!({"type":"invalid_request_error"}), false),
        (json!({"code":"context_length_exceeded"}), false),
        (json!({"reason":"max_output_tokens"}), false),
        (
            json!({"message":"connection error in untrusted text"}),
            false,
        ),
    ] {
        for mut decoder in [
            Decoder::Chat(ChatDecoder::default()),
            Decoder::Responses(ResponsesDecoder::default()),
        ] {
            let event = json!({"type":"error", "error":value});
            let error = decoder
                .feed(format!("data: {event}\n\n").as_bytes())
                .unwrap_err();
            assert_eq!(is_network_error(&error), retry, "{value}");
        }
    }
    let error = ResponsesDecoder::default()
        .feed(b"data: [DONE]\n\n")
        .unwrap_err();
    assert!(is_network_error(&error));
}

#[test]
fn response_ids_are_bounded_and_missing_cache_writes_remain_unknown() {
    let mut details = UsageDetails::default();
    details.observe_response_id(Some(&json!("resp_valid-123")));
    assert_eq!(details.response_id.as_deref(), Some("resp_valid-123"));
    details.observe_response_id(Some(&json!("Bearer secret")));
    assert_eq!(details.response_id.as_deref(), Some("resp_valid-123"));
    details.observe(&json!({"input_tokens_details":{"cached_tokens":32,"cache_write_tokens":64}}));
    assert_eq!(details.cache_write, Some(64));
    details.observe(&json!({"input_tokens_details":{"cached_tokens":16}}));
    assert_eq!(details.cache_write, None);
    assert_eq!(details.cached, Some(48));
}

#[test]
fn gateway_variants_preserve_tool_identity_cache_metrics_and_normalized_reasoning() {
    let mut chat = Decoder::Chat(ChatDecoder::new(ToolCallLimits::default()));
    let wire = [
        json!({"choices":[{"index":0,"delta":{"reasoning":"step 1"}}]}),
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"ab","type":"function","function":{"name":"fn","arguments":"{"}}]}}]}),
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"ab","function":{"name":"fn","arguments":"}"}}]},"finish_reason":"tool_calls"}]}),
        json!({"usage":{"prompt_tokens":120,"completion_tokens":15,"prompt_cache_hit_tokens":96}}),
    ]
    .map(|f| format!("data: {f}\n\n"))
    .join("")
        + "data: [DONE]\n\n";
    let events = chat.feed(wire.as_bytes()).unwrap();
    assert!(
        events
            .iter()
            .any(|e| matches!(e, ModelEvent::ReasoningDelta { delta, .. } if delta == "step 1"))
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, ModelEvent::Usage(u) if u.cached_input_tokens == 96))
    );
    let call = events
        .iter()
        .find_map(|e| match e {
            ModelEvent::ToolCall(call) => Some(call),
            _ => None,
        })
        .unwrap();
    assert_eq!(call.id, "abab");
    assert_eq!(call.name, "fnfn");
    assert_eq!(call.arguments, "{}");

    let mut responses = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits::default()));
    let large_encrypted = "e".repeat(300 * 1024);
    let resp_wire = [
        json!({
            "type": "response.output_item.done",
            "output_index": 0,
            "item": {
                "type": "reasoning",
                "id": "rs_prior",
                "summary": [{"type": "summary_text", "text": "prior summary"}],
                "encrypted_content": "enc_prior"
            }
        }),
        json!({
            "type": "response.completed",
            "response": {
                "id": "resp_large_1",
                "status": "completed",
                "output": [
                    {"type": "reasoning", "id": "rs_prior", "summary": null, "encrypted_content": "enc_prior"},
                    {"type": "reasoning", "id": "rs_large", "summary": null, "encrypted_content": large_encrypted},
                    {"type": "message", "id": "msg_1", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}
                ],
                "usage": {"input_tokens": 10, "output_tokens": 2}
            }
        }),
    ]
    .map(|f| format!("data: {f}\n\n"))
    .join("")
        + "data: [DONE]\n\n";
    let resp_events = responses.feed(resp_wire.as_bytes()).unwrap();
    let ctx = resp_events
        .iter()
        .find_map(|e| match e {
            ModelEvent::ProviderContext(ctx) => Some(ctx),
            _ => None,
        })
        .unwrap();
    assert_eq!(
        ctx["items"][0]["summary"],
        json!([{"type": "summary_text", "text": "prior summary"}])
    );
    assert_eq!(ctx["items"][1]["summary"], json!([]));
}

mod tool_call_tests {
    use super::*;

    fn frame(value: Value) -> String {
        format!("data: {value}\n\n")
    }
    fn delta(calls: Value) -> Value {
        json!({"choices":[{"index":0,"delta":{"tool_calls":calls}}]})
    }
    fn fragment(index: u64, id: &str, arguments: &str) -> Value {
        json!({"index":index,"id":id,"function":{"name":"test","arguments":arguments}})
    }

    #[test]
    fn invalid_indices_keep_typed_diagnostics_and_usage_across_frames_and_eof() {
        let secret = "secret-api-key-image-prompt".repeat(1000);
        for (fragment, reason, kind) in [
            (json!({}), "missing", "missing"),
            (json!({"index":null}), "null", "null"),
            (json!({"index":secret}), "wrong_type", "string"),
            (json!({"index":true}), "wrong_type", "boolean"),
            (json!({"index":[]}), "wrong_type", "array"),
            (json!({"index":{}}), "wrong_type", "object"),
            (json!({"index":-1}), "negative", "number"),
            (json!({"index":1.5}), "non_integer", "number"),
            (json!({"index":1.0}), "non_integer", "number"),
            (json!({"index":1e30}), "out_of_range", "number"),
            (json!(secret), "fragment_not_object", "missing"),
            (Value::Null, "fragment_not_object", "missing"),
        ] {
            for prefix in [false, true] {
                for same_chunk in [false, true] {
                    for eof in [false, true] {
                        let mut decoder = Decoder::Chat(ChatDecoder::default());
                        let previous = if prefix {
                            frame(
                                json!({"choices":[{"index":0,"delta":{"content":"partial","tool_calls":[{"index":100,"id":"good","function":{"name":"test","arguments":"{}"}}]}}]}),
                            )
                        } else {
                            String::new()
                        };
                        let mut bad = delta(json!([fragment.clone()]));
                        bad["usage"] = json!({"prompt_tokens":7,"completion_tokens":3});
                        let bad = frame(bad);
                        let mut output = Vec::new();
                        if same_chunk {
                            output.extend(decoder.feed((previous + &bad).as_bytes()).unwrap());
                        } else {
                            output.extend(decoder.feed(previous.as_bytes()).unwrap());
                            output.extend(decoder.feed(bad.as_bytes()).unwrap());
                        }
                        let error = if eof {
                            decoder.finish()
                        } else {
                            decoder.feed(b"data: [DONE]\n\n")
                        }
                        .unwrap_err();
                        assert!(error.downcast_ref::<ToolCallIndexError>().is_some());
                        assert!(!is_network_error(&error));
                        let detail = tool_error_detail(&error).unwrap();
                        assert_eq!(detail["reason"], reason);
                        assert_eq!(detail["indexType"], kind);
                        assert_eq!(detail["eventNumber"], 1 + u64::from(prefix));
                        assert_eq!(detail["callCount"], usize::from(prefix));
                        assert_eq!(detail["path"], "choices[0].delta.tool_calls[0].index");
                        assert!(detail.to_string().len() < 1024);
                        assert!(!format!("{error:?}{detail}").contains("secret-api"));
                        assert_eq!(
                            output
                                .iter()
                                .filter(|e| matches!(e, ModelEvent::Usage(_)))
                                .count(),
                            1
                        );
                        assert!(output.iter().all(|e| !matches!(e, ModelEvent::ToolCall(_))));
                    }
                }
            }
        }
    }

    #[test]
    fn sparse_interleaved_calls_over_sixteen_and_over_64k_keep_identity() {
        let mut decoder = Decoder::Chat(ChatDecoder::default());
        let arguments = json!({"text":"x".repeat(40 * 1024)}).to_string();
        for n in 0..17 {
            let index = if n == 16 { u64::MAX } else { 100 + n };
            let start = frame(delta(json!([fragment(index, &format!("call{n}"), "{")])));
            assert!(decoder.feed(start.as_bytes()).unwrap().is_empty());
        }
        for n in (0..17).rev() {
            let index = if n == 16 { u64::MAX } else { 100 + n };
            let tail = if n < 2 { &arguments[1..] } else { "}" };
            let bytes = frame(delta(
                json!([{"index":index,"function":{"arguments":tail}}]),
            ));
            for chunk in bytes.as_bytes().chunks(509) {
                assert!(decoder.feed(chunk).unwrap().is_empty());
            }
        }
        assert!(
            decoder
                .feed(
                    frame(json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}))
                        .as_bytes()
                )
                .unwrap()
                .is_empty()
        );
        let events = decoder.finish().unwrap();
        assert_eq!(events.len(), 17);
        for (n, event) in events.into_iter().enumerate() {
            let ModelEvent::ToolCall(call) = event else {
                panic!()
            };
            assert_eq!(call.id, format!("call{n}"));
            assert_eq!(call.name, "test");
            assert_eq!(
                call.arguments,
                if n < 2 { arguments.as_str() } else { "{}" }
            );
        }
    }

    #[test]
    fn protocols_share_budget_boundaries_and_responses_do_not_charge_repeated_items() {
        for size in [MAX_TOOL_ARGUMENT_BYTES, MAX_TOOL_ARGUMENT_BYTES + 1] {
            let arguments = json!({"text":"x".repeat(size - 11)}).to_string();
            assert_eq!(arguments.len(), size);
            for max_calls in [0, 1] {
                for max_buffer_bytes in [size + 4, size + 5] {
                    for chat in [false, true] {
                        let limits = ToolCallLimits {
                            require_call: false,
                            max_calls,
                            max_buffer_bytes,
                        };
                        let mut decoder = if chat {
                            Decoder::Chat(ChatDecoder::new(limits))
                        } else {
                            Decoder::Responses(ResponsesDecoder::new(limits))
                        };
                        let item = json!({"type":"function_call","call_id":"c","name":"test","arguments":arguments});
                        let bytes = if chat {
                            frame(delta(json!([fragment(100, "c", &arguments)])))
                                + &frame(
                                    json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
                                )
                                + "data: [DONE]\n\n"
                        } else {
                            frame(json!({"type":"response.output_item.done","item":item}))
                                + &frame(
                                    json!({"type":"response.completed","response":{"status":"completed","output":[item]}}),
                                )
                        };
                        let expected = if max_calls == 0 {
                            Some("calls")
                        } else if size > MAX_TOOL_ARGUMENT_BYTES {
                            Some("argument_bytes")
                        } else if max_buffer_bytes < size + 5 {
                            Some("buffer_bytes")
                        } else {
                            None
                        };
                        match (decoder.feed(bytes.as_bytes()), expected) {
                            (Ok(events), None) => assert_eq!(
                                events
                                    .iter()
                                    .filter(|e| matches!(e, ModelEvent::ToolCall(_)))
                                    .count(),
                                1
                            ),
                            (Err(error), Some(kind)) => {
                                assert_eq!(tool_error_detail(&error).unwrap()["budget"], kind);
                                assert!(!is_network_error(&error));
                            }
                            (result, expected) => panic!("{result:?} != {expected:?}"),
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn high_frequency_sse_burst_coalesces_reasoning_text_and_incremental_usage_in_order() {
        let mut decoder = Decoder::Chat(ChatDecoder::new(ToolCallLimits::default()));
        let mut burst = String::new();
        let mut expected_reasoning = String::new();
        for step in 1..=300u64 {
            let token = format!("r{step} ");
            expected_reasoning.push_str(&token);
            burst.push_str(&format!(
                "data: {}\n\n",
                json!({
                    "id": "chatcmpl-burst",
                    "choices": [{"index": 0, "delta": {"reasoning_content": token}}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": step}
                })
            ));
        }
        let mut expected_text = String::new();
        for step in 1..=20u64 {
            let token = format!("t{step} ");
            expected_text.push_str(&token);
            burst.push_str(&format!(
                "data: {}\n\n",
                json!({
                    "id": "chatcmpl-burst",
                    "choices": [{"index": 0, "delta": {"content": token}}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 300 + step}
                })
            ));
        }
        let events = decoder.feed(burst.as_bytes()).unwrap();
        assert_eq!(
            events.len(),
            3,
            "320 single-token SSE frames must coalesce: {events:?}"
        );
        assert!(matches!(
            &events[0],
            ModelEvent::Usage(u) if u.input_tokens == 100 && u.output_tokens == 320
        ));
        assert!(matches!(
            &events[1],
            ModelEvent::ReasoningDelta { delta, .. } if delta == &expected_reasoning
        ));
        assert!(matches!(
            &events[2],
            ModelEvent::TextDelta(text) if text == &expected_text
        ));

        // 超过 256 KiB 的超大网络读块应按上限自动切块，同时保持完整拼接零丢字、零乱序。
        let mut large_decoder = Decoder::Chat(ChatDecoder::new(ToolCallLimits::default()));
        let chunk_piece = "思考🦀A".repeat(256); // 2560 bytes per SSE frame
        let mut large_wire = String::new();
        let mut expected_large = String::new();
        for _ in 0..120 {
            expected_large.push_str(&chunk_piece);
            large_wire.push_str(&format!(
                "data: {}\n\n",
                json!({"choices": [{"index": 0, "delta": {"reasoning_content": chunk_piece}}]})
            ));
        }
        let split_events = large_decoder.feed(large_wire.as_bytes()).unwrap();
        assert_eq!(split_events.len(), 2);
        let mut reconstructed = String::new();
        for ev in split_events {
            let ModelEvent::ReasoningDelta { delta, .. } = ev else {
                panic!("expected ReasoningDelta, got {ev:?}");
            };
            assert!(delta.len() <= 256 * 1024);
            reconstructed.push_str(&delta);
        }
        assert_eq!(reconstructed, expected_large);
    }
}
