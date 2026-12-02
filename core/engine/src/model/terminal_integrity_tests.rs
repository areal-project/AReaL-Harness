use super::*;

#[tokio::test]
async fn default_chat_request_replays_historical_thinking() {
    let model = HttpModel::new("http://127.0.0.1:9/".into(), "fixture".into(), None).unwrap();
    let mut assistant = Message::text("assistant", "checked");
    assistant.provider_context =
        Some(json!({"type":"chat_reasoning","reasoning_content":"inspect carefully"}));
    let body = model
        .request_body(vec![
            Message::text("user", "start"),
            assistant,
            Message::text("user", "continue"),
        ])
        .await
        .unwrap();
    assert_eq!(
        body["messages"][1]["reasoning_content"],
        "inspect carefully"
    );
    assert_eq!(body["messages"][1]["content"], "checked");
}

fn function(status: Option<Value>, arguments: &str) -> Value {
    let mut item = json!({"type":"function_call","id":"item-terminal",
        "call_id":"call-terminal","name":"fs_write","arguments":arguments});
    if let Some(status) = status {
        item["status"] = status;
    }
    item
}

fn decode(
    prefix: Vec<Value>,
    output: Vec<Value>,
    with_usage: bool,
    max_calls: usize,
    chunk: usize,
) -> (Vec<ModelEvent>, Result<()>) {
    let mut response = json!({"status":"completed","output":output});
    if with_usage {
        response["usage"] = json!({"input_tokens":19,"output_tokens":7});
    }
    let wire = prefix
        .into_iter()
        .chain([json!({"type":"response.completed","response":response})])
        .map(|event| format!("data: {event}\n\n"))
        .collect::<String>();
    let mut decoder = Decoder::Responses(ResponsesDecoder::new(ToolCallLimits {
        max_calls,
        ..ToolCallLimits::default()
    }));
    let mut events = Vec::new();
    for bytes in wire.as_bytes().chunks(chunk.min(wire.len())) {
        match decoder.feed(bytes) {
            Ok(part) => events.extend(part),
            Err(error) => return (events, Err(error)),
        }
    }
    match decoder.finish() {
        Ok(part) => {
            events.extend(part);
            (events, Ok(()))
        }
        Err(error) => (events, Err(error)),
    }
}

#[test]
fn terminal_validation_errors_keep_only_observed_final_usage() {
    for chunk in [1, 17, usize::MAX] {
        for with_usage in [false, true] {
            for case in 0..4 {
                let complete = function(Some(json!("completed")), "{}");
                let (prefix, output, max_calls) = match case {
                    0 => (vec![], vec![complete.clone()], 0),
                    1 => (
                        vec![json!({"type":"response.output_item.done","item":complete})],
                        vec![function(Some(json!("completed")), "{\"other\":true}")],
                        8,
                    ),
                    2 => (
                        vec![],
                        vec![json!({"type":"function_call","name":"fs_write","arguments":"{}"})],
                        8,
                    ),
                    _ => (
                        vec![json!({"type":"response.reasoning_summary_text.delta",
                            "item_id":"reasoning-terminal","summary_index":0,"delta":"original"})],
                        vec![json!({"type":"reasoning","id":"reasoning-terminal",
                            "summary":[{"type":"summary_text","text":"conflicting"}]})],
                        8,
                    ),
                };
                let (events, result) = decode(prefix, output, with_usage, max_calls, chunk);
                let error = result.unwrap_err();
                assert_eq!(
                    error.is::<FinalUsageError>(),
                    with_usage,
                    "case={case}, chunk={chunk}, error={error:#}"
                );
                assert_eq!(
                    events
                        .iter()
                        .filter(|e| matches!(e, ModelEvent::Usage(_)))
                        .count(),
                    usize::from(with_usage)
                );
                assert!(!events.iter().any(|e| matches!(e, ModelEvent::ToolCall(_))));
            }
        }
    }
}

#[test]
fn explicit_unfinished_function_items_never_become_calls() {
    for status in [
        json!("incomplete"),
        json!("in_progress"),
        json!("failed"),
        json!(false),
    ] {
        for with_usage in [false, true] {
            for chunk in [1, 17, usize::MAX] {
                let (events, result) = decode(
                    vec![],
                    vec![function(Some(status.clone()), "{}")],
                    with_usage,
                    8,
                    chunk,
                );
                let error = result.expect_err("An unfinished item cannot authorize a tool");
                assert_eq!(error.is::<FinalUsageError>(), with_usage);
                assert!(!events.iter().any(|e| matches!(e, ModelEvent::ToolCall(_))));
            }
        }
    }
}

#[test]
fn final_function_metadata_can_confirm_a_previously_unfinished_item() {
    let item = function(Some(json!("incomplete")), "{}");
    let (events, result) = decode(
        vec![json!({"type":"response.output_item.done","item":item})],
        vec![function(Some(json!("completed")), "{}")],
        true,
        8,
        1,
    );
    result.unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e, ModelEvent::ToolCall(_)))
            .count(),
        1
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e, ModelEvent::ProviderContext(item)
        if item["items"][0]["type"] == "function_call" && item["items"][0]["status"] == "completed"))
    );
}

#[test]
fn final_unfinished_status_cannot_be_overridden_by_an_earlier_completed_item() {
    let item = function(Some(json!("completed")), "{}");
    let (events, result) = decode(
        vec![json!({"type":"response.output_item.done","item":item})],
        vec![function(Some(json!("incomplete")), "{}")],
        true,
        8,
        17,
    );
    assert!(result.unwrap_err().is::<FinalUsageError>());
    assert!(!events.iter().any(|e| matches!(e, ModelEvent::ToolCall(_))));
}

#[test]
fn legacy_function_items_with_no_status_remain_compatible() {
    for status in [None, Some(Value::Null), Some(json!("completed"))] {
        let (events, result) = decode(vec![], vec![function(status, "{}")], true, 8, 1);
        result.unwrap();
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, ModelEvent::ToolCall(_)))
                .count(),
            1
        );
    }
}

#[test]
fn completed_responses_calls_preserve_invalid_arguments_for_tool_feedback() {
    for arguments in ["{", "[]", "null", "", "{}"] {
        for status in [None, Some(Value::Null), Some(json!("completed"))] {
            for chunk in [1, 17, usize::MAX] {
                for item_done in [false, true] {
                    let call = function(status.clone(), arguments);
                    let prefix = if item_done {
                        vec![json!({"type":"response.output_item.done","item":call.clone()})]
                    } else {
                        vec![]
                    };
                    let (events, result) = decode(prefix, vec![call.clone()], true, 8, chunk);
                    result.unwrap();
                    let calls: Vec<_> = events
                        .iter()
                        .filter_map(|event| match event {
                            ModelEvent::ToolCall(call) => Some(call),
                            _ => None,
                        })
                        .collect();
                    assert_eq!(calls.len(), 1);
                    assert_eq!(calls[0].id, "call-terminal");
                    assert_eq!(calls[0].name, "fs_write");
                    assert_eq!(calls[0].arguments, arguments);
                    assert_eq!(
                        events
                            .iter()
                            .filter(|event| matches!(event, ModelEvent::Usage(_)))
                            .count(),
                        1
                    );
                    assert!(
                        events
                            .iter()
                            .any(|event| matches!(event, ModelEvent::Usage(usage)
                        if usage.input_tokens == 19 && usage.output_tokens == 7))
                    );
                    assert!(
                        events
                            .iter()
                            .any(|event| matches!(event, ModelEvent::ProviderContext(context)
                        if context["items"] == json!([call])))
                    );
                }
            }
        }
    }
}

fn message(id: &str, phase: Option<&str>, text: &str) -> Value {
    let mut item = json!({"type":"message","id":id,"role":"assistant","status":"completed",
        "content":[{"type":"output_text","text":text,"annotations":[]}]});
    if let Some(phase) = phase {
        item["phase"] = json!(phase);
    }
    item
}

#[test]
fn responses_output_preserves_phase_order_and_raw_fields_across_packet_boundaries() {
    let reasoning =
        json!({"type":"reasoning","id":"r-fidelity","summary":[],"encrypted_content":"opaque"});
    let preamble = message("m-one", Some("commentary"), "Inspect now. ");
    let answer = message("m-two", Some("final_answer"), "Done.");
    let call = function(Some(json!("completed")), "{ \"path\": \"x\" }");
    for chunk in [1, 17, usize::MAX] {
        // done 到达顺序刻意不同；终态完整数组才是原始语义顺序。
        let (events, result) = decode(
            vec![
                json!({"type":"response.output_text.delta","delta":"Inspect now. "}),
                json!({"type":"response.output_item.done","item":preamble}),
                json!({"type":"response.output_item.done","item":call}),
                json!({"type":"response.output_item.done","item":reasoning}),
            ],
            vec![
                reasoning.clone(),
                preamble.clone(),
                call.clone(),
                answer.clone(),
            ],
            true,
            8,
            chunk,
        );
        result.unwrap();
        let contexts: Vec<_> = events
            .iter()
            .filter_map(|event| match event {
                ModelEvent::ProviderContext(v) => Some(v),
                _ => None,
            })
            .collect();
        assert_eq!(contexts.len(), 1);
        assert_eq!(
            contexts[0]["items"],
            json!([reasoning, preamble, call, answer])
        );
        let text: String = events
            .iter()
            .filter_map(|event| match event {
                ModelEvent::TextDelta(s) => Some(s.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(text, "Inspect now. Done.");
        assert_eq!(
            events
                .iter()
                .filter(|e| matches!(e, ModelEvent::ToolCall(_)))
                .count(),
            1
        );
    }
}

#[test]
fn conflicting_completed_message_never_releases_tools_and_keeps_observed_usage() {
    for chunk in [1, 17, usize::MAX] {
        for phase_conflict in [false, true] {
            let prefix = if phase_conflict {
                json!({"type":"response.output_item.done","item":message("m",Some("commentary"),"same")})
            } else {
                json!({"type":"response.output_text.delta","delta":"different"})
            };
            let (events, result) = decode(
                vec![prefix],
                vec![
                    message("m", Some("final_answer"), "same"),
                    function(None, "{}"),
                ],
                true,
                8,
                chunk,
            );
            assert!(result.unwrap_err().is::<FinalUsageError>());
            assert!(events.iter().any(|e| matches!(e, ModelEvent::Usage(_))));
            assert!(
                !events
                    .iter()
                    .any(|e| matches!(e, ModelEvent::ToolCall(_) | ModelEvent::ProviderContext(_)))
            );
        }
    }
}

#[test]
fn message_without_phase_is_not_relabelled_and_terminal_only_text_is_visible() {
    let raw = message("legacy", None, "complete without delta");
    let (events, result) = decode(vec![], vec![raw.clone()], false, 8, 1);
    result.unwrap();
    assert!(
        events
            .iter()
            .any(|e| matches!(e,ModelEvent::TextDelta(s) if s=="complete without delta"))
    );
    assert!(
        events
            .iter()
            .any(|e| matches!(e,ModelEvent::ProviderContext(v) if v["items"]==json!([raw])))
    );
}

#[tokio::test]
async fn canonical_output_wire_preserves_phase_and_hook_arguments_without_duplicates() {
    let reasoning = json!({"type":"reasoning","id":"rs","summary":[],"encrypted_content":"opaque"});
    let preamble = message("msg", Some("commentary"), "Inspect");
    let call = function(Some(json!("completed")), "{ \"path\": \"x\" }");
    for rewritten in [false, true] {
        let mut m = Message::text("assistant", "Inspect");
        m.provider_context = Some(
            json!({"type":"areal_response_output","visibleMessageId":"local-only","items":[reasoning,preamble,call]}),
        );
        let mut projected = json!({"id":"call-terminal","type":"function","function":{"name":"fs_write","arguments":if rewritten {"{\"path\":\"y\"}"} else {"{ \"path\": \"x\" }"}}});
        if !rewritten {
            projected["_responsesItem"] = call.clone();
        }
        m.tool_calls.push(projected);
        let expected_call = if rewritten {
            json!({"type":"function_call","call_id":"call-terminal","name":"fs_write","arguments":"{\"path\":\"y\"}"})
        } else {
            call.clone()
        };
        let output = m.responses_output().unwrap();
        assert_eq!(
            output,
            json!([reasoning, preamble, expected_call])
                .as_array()
                .unwrap()
                .clone()
        );
        assert_eq!(
            crate::context::message_bytes(&[m.clone()]),
            output.iter().map(|x| x.to_string().len()).sum::<usize>() + 64
        );
        let responses = HttpModel::with_protocol(
            "http://127.0.0.1:1/".into(),
            "fixture".into(),
            None,
            ModelProtocol::Responses,
        )
        .unwrap()
        .request_body(vec![m.clone()])
        .await
        .unwrap();
        assert_eq!(responses["input"], json!(output));
        assert!(!responses.to_string().contains("local-only"));
        let chat_model = HttpModel::with_protocol(
            "http://127.0.0.1:1/".into(),
            "fixture".into(),
            None,
            ModelProtocol::ChatCompletions,
        )
        .unwrap();
        assert!(
            chat_model
                .request_body(vec![m.clone()])
                .await
                .unwrap_err()
                .to_string()
                .contains("encrypted Responses thinking")
        );
        let chat = chat_model
            .with_options(ModelOptions {
                history_thinking: HistoryThinking::Omit,
                ..Default::default()
            })
            .unwrap()
            .request_body(vec![m])
            .await
            .unwrap();
        let entries = chat["messages"].as_array().unwrap();
        let assistant = entries.iter().find(|v| v["role"] == "assistant").unwrap();
        assert_eq!(assistant["content"], "Inspect");
        assert_eq!(assistant["tool_calls"].as_array().unwrap().len(), 1);
        assert!(!chat.to_string().contains("encrypted_content"));
        assert!(!chat.to_string().contains("_responsesItem"));
    }
}

#[test]
fn canonical_context_counts_visible_bytes_once_without_changing_other_limits() {
    let context =
        json!({"type":"areal_response_output","items":[message("m",Some("commentary"),"检查🙂")]});
    let raw = serde_json::to_vec(&context).unwrap().len();
    for observed in [0, 1, "检查🙂".len(), 10000] {
        assert_eq!(
            provider_context_added_bytes(&context, observed).unwrap(),
            raw - observed.min("检查🙂".len())
        );
    }
    let opaque = json!({"type":"reasoning","encrypted_content":"opaque"});
    assert_eq!(
        provider_context_added_bytes(&opaque, 10000).unwrap(),
        serde_json::to_vec(&opaque).unwrap().len()
    );
}

fn response_context(events: &[ModelEvent]) -> &Value {
    let mut contexts = events.iter().filter_map(|e| match e {
        ModelEvent::ProviderContext(v) => Some(v),
        _ => None,
    });
    let context = contexts.next().unwrap();
    assert!(contexts.next().is_none());
    context
}

fn displayed(events: &[ModelEvent]) -> String {
    events
        .iter()
        .filter_map(|e| match e {
            ModelEvent::TextDelta(s) => Some(s.as_str()),
            _ => None,
        })
        .collect()
}

#[test]
fn responses_structure_boundaries_keep_native_order() {
    for count in [64, 65, 96] {
        let mut canonical: Vec<_> = (0..128)
            .map(|i| message(&format!("m{i}"), Some("commentary"), "."))
            .collect();
        let call = function(Some(json!("completed")), "{}");
        canonical.insert(0, call);
        for i in 0..count {
            canonical.push(json!({"type":"reasoning","id":format!("r{i}"),
                "summary":[{"type":"summary_text","text":format!("#{i}")}], "encrypted_content":format!("opaque-{i}")}));
        }
        canonical.push(
            json!({"type":"reasoning","id":"opaque","summary":[],"encrypted_content":"only"}),
        );
        for reverse in [false, true] {
            let mut frames: Vec<_> = canonical
                .iter()
                .map(|item| json!({"type":"response.output_item.done","item":item}))
                .collect();
            if reverse {
                frames.reverse();
            }
            frames.push(frames[0].clone());
            let (events, result) = decode(frames, canonical.clone(), true, 1, 701);
            result.unwrap();
            assert_eq!(response_context(&events)["items"], json!(canonical));
            assert_eq!(displayed(&events), ".".repeat(128));
            assert_eq!(
                events
                    .iter()
                    .filter(|v| matches!(v, ModelEvent::ToolCall(_)))
                    .count(),
                1
            );
            assert_eq!(
                events
                    .iter()
                    .filter(|v| matches!(v, ModelEvent::ReasoningDelta { .. }))
                    .count(),
                count
            );
        }
    }
    for count in [64, 65, 129] {
        let summary: Vec<_> = (0..count)
            .map(|i| json!({"type":"summary_text","text":format!("s{i}")}))
            .collect();
        let content: Vec<_> = (0..count)
            .map(|i| json!({"type":"reasoning_text","text":format!("c{i}")}))
            .collect();
        let raw = json!({"type":"reasoning","id":"many","summary":summary,"content":content,"encrypted_content":"keep"});
        let prefix = vec![
            json!({"type":"response.reasoning_summary_text.delta", "item_id":"many","summary_index":count-1,"delta":"s"}),
            json!({"type":"response.output_item.done","item":raw}),
            json!({"type":"response.output_item.done","item":raw}),
        ];
        let (events, result) = decode(prefix, vec![raw.clone()], true, 0, 113);
        result.unwrap();
        assert_eq!(response_context(&events)["items"], json!([raw]));
        for kind in [ReasoningKind::Summary, ReasoningKind::Text] {
            let mut text = vec![String::new(); count];
            for e in &events {
                if let ModelEvent::ReasoningDelta {
                    kind: k,
                    index,
                    delta,
                    ..
                } = e
                    && *k == kind
                {
                    text[*index].push_str(delta);
                }
            }
            let prefix = if kind == ReasoningKind::Summary {
                "s"
            } else {
                "c"
            };
            assert_eq!(
                text,
                (0..count)
                    .map(|i| format!("{prefix}{i}"))
                    .collect::<Vec<_>>()
            );
        }
    }
}

#[test]
fn responses_mixed_message_parts_emit_once() {
    let first = message("a", Some("commentary"), "先");
    let mut second = message("b", Some("final_answer"), "答");
    second["content"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"refusal","refusal":"复"}));
    let call = function(Some(json!("completed")), "{}");
    let done =
        |n, item: &Value| json!({"type":"response.output_item.done","output_index":n,"item":item});
    for prior_done in [false, true] {
        let mut frames = vec![
            json!({"type":"response.output_item.added","output_index":0,"item":{"type":"message","id":"a","content":[]}}),
            json!({"type":"response.refusal.delta","output_index":1,"content_index":1,"item_id":"b","delta":"复"}),
            json!({"type":"response.output_text.delta","output_index":1,"content_index":0,"item_id":"b","delta":"答"}),
        ];
        if prior_done {
            frames.push(done(1, &second));
        }
        frames.extend([
            done(0, &first),
            done(2, &call),
            done(1, &second),
            done(0, &first),
        ]);
        let ordered = vec![first.clone(), second.clone(), call.clone()];
        for chunk in [1, usize::MAX] {
            let (events, result) = decode(frames.clone(), ordered.clone(), true, 1, chunk);
            result.unwrap();
            assert_eq!(displayed(&events), "先答复");
            assert_eq!(response_context(&events)["items"], json!(ordered));
            assert_eq!(
                events
                    .iter()
                    .filter(|v| matches!(v, ModelEvent::ToolCall(_)))
                    .count(),
                1
            );
        }
    }
}

#[test]
fn responses_structure_and_snapshot_conflicts_hold_tools() {
    let call = function(Some(json!("completed")), "{}");
    let mut many: Vec<_> = (0..17_000)
        .map(|i| json!({"type":"reasoning","id":format!("r{i}"),"summary":[]}))
        .collect();
    many.insert(0, call.clone());
    let (events, result) = decode(vec![], many, true, 1, usize::MAX);
    assert!(format!("{:#}", result.unwrap_err()).contains("structure exceeds budget"));
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, ModelEvent::ToolCall(_) | ModelEvent::ProviderContext(_)))
    );

    for (frame, raw, reason) in [
        (
            json!({"type":"response.reasoning_summary_text.delta","item_id":"r","summary_index":2,"delta":"x"}),
            json!({"type":"reasoning","id":"r","summary":[]}),
            "absent from completed",
        ),
        (
            json!({"type":"response.reasoning_text.delta","item_id":"r","content_index":0,"delta":"x"}),
            json!({"type":"reasoning","id":"r","content":[{"type":"unknown","text":"x"}]}),
            "conflicting reasoning",
        ),
        (
            json!({"type":"response.output_text.delta","item_id":"a","output_index":0,"content_index":1,"delta":"x"}),
            message("a", None, "ab"),
            "absent from completion",
        ),
        (
            json!({"type":"response.refusal.delta","item_id":"a","output_index":0,"content_index":0,"delta":"a"}),
            message("a", None, "abc"),
            "conflicting completed message",
        ),
        (
            json!({"type":"response.output_item.done","item":{"type":"reasoning","id":"r","summary":[],"encrypted_content":"one"}}),
            json!({"type":"reasoning","id":"r","summary":[],"encrypted_content":"two"}),
            "conflicting encrypted",
        ),
    ] {
        let (events, result) = decode(vec![frame], vec![call.clone(), raw], true, 1, 997);
        let err = result.unwrap_err();
        assert!(
            err.is::<FinalUsageError>() && format!("{err:#}").contains(reason),
            "{err:#}"
        );
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ModelEvent::ToolCall(_) | ModelEvent::ProviderContext(_)))
        );
    }
}

#[test]
fn item_done_without_terminal_array_replays_native_indices_in_visible_order() {
    let a = message("a", Some("commentary"), "A");
    let b = message("b", Some("final_answer"), "B");
    let call = function(Some(json!("completed")), "{}");
    let mut wire = String::new();
    for event in [
        json!({"type":"response.output_item.done","output_index":2,"item":call}),
        json!({"type":"response.output_text.delta","output_index":1,"item_id":"b","content_index":0,"delta":"B"}),
        json!({"type":"response.output_item.done","output_index":1,"item":b}),
        json!({"type":"response.output_item.done","output_index":0,"item":a}),
        json!({"type":"response.completed","response":{"status":"completed"}}),
    ] {
        wire.push_str(&format!("data: {event}\n\n"));
    }
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    let mut events = decoder.feed(wire.as_bytes()).unwrap();
    events.extend(decoder.finish().unwrap());
    assert_eq!(response_context(&events)["items"], json!([a, b, call]));
    assert_eq!(displayed(&events), "AB");
    assert_eq!(
        events
            .iter()
            .filter(|v| matches!(v, ModelEvent::ToolCall(_)))
            .count(),
        1
    );
}

#[test]
fn conflicting_native_call_identity_never_authorizes_two_side_effects() {
    let first = function(Some(json!("completed")), "{}");
    let mut second = first.clone();
    second["call_id"] = json!("distinct-call");
    for conflict in ["item_id", "index"] {
        let prefix = if conflict == "index" {
            second["id"] = json!("distinct-item");
            vec![
                json!({"type":"response.output_item.done","output_index":0,"item":first}),
                json!({"type":"response.output_item.done","output_index":0,"item":second}),
            ]
        } else {
            vec![]
        };
        let (events, result) = decode(prefix, vec![first.clone(), second.clone()], true, 2, 97);
        assert!(format!("{:#}", result.unwrap_err()).contains("conflicting"));
        assert!(
            !events
                .iter()
                .any(|e| matches!(e, ModelEvent::ToolCall(_) | ModelEvent::ProviderContext(_)))
        );
    }
}

#[test]
fn unambiguous_first_visible_delta_stays_live_and_later_parts_wait_for_order() {
    let mut decoder = Decoder::Responses(ResponsesDecoder::default());
    let mut send = |event: Value| {
        decoder
            .feed(format!("data: {event}\n\n").as_bytes())
            .unwrap()
    };
    assert!(displayed(&send(json!({"type":"response.output_item.added","output_index":0,"item":{"type":"reasoning","id":"r"}}))).is_empty());
    assert!(displayed(&send(json!({"type":"response.output_item.added","output_index":1,"item":{"type":"message","id":"a","content":[]}}))).is_empty());
    assert_eq!(
        displayed(&send(
            json!({"type":"response.output_text.delta","item_id":"a","content_index":0,"delta":"A"})
        )),
        "A"
    );
    assert!(displayed(&send(json!({"type":"response.output_text.delta","output_index":2,"item_id":"b","content_index":0,"delta":"B"}))).is_empty());
    let reasoning = json!({"type":"reasoning","id":"r","summary":[],"encrypted_content":"opaque"});
    let a = message("a", Some("commentary"), "A!");
    let b = message("b", Some("final_answer"), "B.");
    assert_eq!(
        displayed(&send(
            json!({"type":"response.output_item.done","output_index":1,"item":a})
        )),
        "!"
    );
    assert_eq!(
        displayed(&send(
            json!({"type":"response.output_item.done","output_index":2,"item":b})
        )),
        "B."
    );
    let end = send(
        json!({"type":"response.completed","response":{"status":"completed","output":[reasoning,a,b]}}),
    );
    assert!(displayed(&end).is_empty());
    assert_eq!(response_context(&end)["items"], json!([reasoning, a, b]));
}
