use super::*;

const GOOGLE: &str = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const OTHER: &str =
    "https://generativelanguage.googleapis.com.example.org/v1beta/openai/chat/completions";

fn decode(endpoint: &str, batches: &[Value], reason: &str) -> Result<Vec<ModelEvent>> {
    let mut decoder = Decoder::Chat(ChatDecoder::for_endpoint(
        ToolCallLimits::default(),
        endpoint,
    ));
    for calls in batches {
        let event = json!({"choices":[{"index":0,"delta":{"tool_calls":calls}}]});
        assert!(
            decoder
                .feed(format!("data: {event}\n\n").as_bytes())?
                .is_empty()
        );
    }
    let finish = json!({"choices":[{"index":0,"delta":{},"finish_reason":reason}]});
    assert!(
        decoder
            .feed(format!("data: {finish}\n\n").as_bytes())?
            .is_empty()
    );
    decoder.finish()
}

fn call(id: &str, args: &str) -> Value {
    json!({"id":id,"type":"function","function":{"name":"inspect","arguments":args}})
}

#[test]
fn parallel_calls_without_indices_accept_stop_and_follow_ids_across_frames() {
    let events = decode(
        GOOGLE,
        &[
            json!([call("a", "{"), call("b", "{}")]),
            json!([{"id":"a","function":{"arguments":"\"x\":1}"}}]),
        ],
        "stop",
    )
    .unwrap();
    assert!(
        matches!(&events[..], [ModelEvent::ToolCall(a), ModelEvent::ToolCall(b)]
        if a.id == "a" && a.name == "inspect" && a.arguments == "{\"x\":1}" && b.id == "b" && b.arguments == "{}")
    );
}

#[test]
fn only_official_google_chat_relaxes_indices_and_stop() {
    let mut indexed = call("a", "{}");
    indexed["index"] = json!(0);
    for endpoint in [
        OTHER,
        "https://api.openai.com/v1/chat/completions",
        "https://generativelanguage.googleapis.com/v1beta/other",
        "http://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        "https://generativelanguage.googleapis.com:8443/v1beta/openai/chat/completions",
    ] {
        assert!(
            decode(endpoint, &[json!([call("a", "{}")])], "tool_calls")
                .unwrap_err()
                .is::<ToolCallIndexError>()
        );
        assert!(
            decode(endpoint, &[json!([indexed])], "stop")
                .unwrap_err()
                .to_string()
                .contains("finish reason disagree")
        );
    }
    assert!(matches!(
        &decode(GOOGLE, &[json!([indexed])], "stop").unwrap()[..],
        [ModelEvent::ToolCall(_)]
    ));
}

#[test]
fn malformed_or_ambiguous_calls_fail_as_a_batch() {
    for args in ["{", "oops", "{}{}", "[]", ""] {
        for reason in ["stop", "tool_calls"] {
            let mut bad = call("b", args);
            bad["index"] = json!(1);
            let mut good = call("a", "{}");
            good["index"] = json!(0);
            assert!(decode(GOOGLE, &[json!([good, bad])], reason).is_err());
        }
    }
    for fragment in [
        json!({"function":{"arguments":"}"}}),
        json!({"index":null,"id":"b"}),
        json!({"index":"0","id":"a"}),
    ] {
        assert!(
            decode(
                GOOGLE,
                &[json!([call("a", "{"), call("b", "{")]), json!([fragment])],
                "stop"
            )
            .unwrap_err()
            .is::<ToolCallIndexError>()
        );
    }
}

#[test]
fn repeated_id_retains_metadata_once_and_conflicts_fail_closed() {
    let mut first = call("a", "{");
    first["thought_signature"] = json!("opaque");
    let last = call("a", "}");
    let events = decode(GOOGLE, &[json!([first]), json!([last])], "stop").unwrap();
    assert!(
        matches!(&events[..], [ModelEvent::ProviderContext(ctx), ModelEvent::ToolCall(tool)]
        if ctx["calls"]["a"]["thought_signature"] == "opaque" && tool.name == "inspect" && tool.arguments == "{}")
    );
    for mut conflict in [call("a", "}"), call("b", "}")] {
        conflict["index"] = json!(0);
        conflict["thought_signature"] = json!("different");
        assert!(decode(GOOGLE, &[json!([first]), json!([conflict])], "stop").is_err());
    }
    let mut decoder = ChatDecoder::for_endpoint(
        ToolCallLimits {
            max_buffer_bytes: 10,
            ..Default::default()
        },
        GOOGLE,
    );
    let frame = json!({"choices":[{"index":0,"delta":{"tool_calls":[first]}}]});
    let error = decoder
        .feed(format!("data: {frame}\n\n").as_bytes())
        .unwrap_err();
    assert_eq!(tool_error_detail(&error).unwrap()["budget"], "buffer_bytes");
}

#[tokio::test]
async fn signatures_round_trip_through_persisted_history_only_for_google_chat() -> Result<()> {
    let mut first = call("a", "{}");
    let extra = json!({"google":{"thought_signature":"opaque+/==", "other":true}});
    first["extra_content"] = extra.clone();
    let mut second = call("b", "{}");
    second["thought_signature"] = json!("second-opaque");
    let mut batch = vec![first, second, call("c", "{}")];
    for (index, item) in batch.iter_mut().enumerate() {
        item["index"] = json!(index);
    }
    assert!(
        decode(OTHER, &[json!(batch)], "tool_calls")?
            .iter()
            .all(|event| matches!(event, ModelEvent::ToolCall(_)))
    );
    for item in &mut batch {
        item.as_object_mut().unwrap().remove("index");
    }
    let events = decode(GOOGLE, &[json!(batch)], "stop")?;
    let mut items = vec![json!({"type":"agentMessage","id":"m","text":""})];
    for event in events {
        items.push(match event {
            ModelEvent::ProviderContext(value) => json!({"type":"modelContext","id":"ctx","value":value}),
            ModelEvent::ToolCall(tool) => json!({"type":"dynamicToolCall","id":tool.id,"callId":tool.id,"tool":tool.name,"arguments":{},"status":"completed","success":true,"contentItems":[{"type":"inputText","text":"ok"}],"execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"op","outcome":"succeeded"}}),
            _ => panic!("unexpected event"),
        });
    }
    let data = tempfile::tempdir()?;
    let engine = crate::Engine::open(
        data.path(),
        Arc::new(UnconfiguredModel),
        crate::Limits::default(),
    )?;
    let mut thread = engine.create("/workspace".into()).await?;
    thread.turns.push(serde_json::from_value(
        json!({"id":"turn","status":"completed","items":items}),
    )?);
    let mut later = thread.turns[0].items[2].clone();
    if let areal_protocol::Item::DynamicToolCall { id, .. } = &mut later {
        *id = "later".into();
    }
    thread.turns.push(serde_json::from_value(
        json!({"id":"next","status":"completed","items":[
            {"type":"agentMessage","id":"m2","text":""}, later
        ]}),
    )?);
    let restored = serde_json::from_slice(&serde_json::to_vec(&thread)?)?;
    let messages = crate::history::history(&restored, &engine.store)?;
    let body = |endpoint: &str, protocol| {
        HttpModel::with_protocol(
            endpoint.into(),
            "gemini-3-flash-preview".into(),
            None,
            protocol,
        )
        .unwrap()
    };
    let google = body(GOOGLE, ModelProtocol::ChatCompletions)
        .request_body(messages.clone())
        .await?;
    let calls = &google["messages"][0]["tool_calls"];
    assert_eq!(calls[0]["extra_content"], extra);
    assert_eq!(calls[1]["thought_signature"], "second-opaque");
    assert_eq!(calls[2], call("c", "{}"));
    assert_eq!(google["messages"][4]["tool_calls"][0], call("a", "{}"));
    assert!(!google.to_string().contains("_gemini"));
    for (endpoint, protocol) in [
        (OTHER, ModelProtocol::ChatCompletions),
        (GOOGLE, ModelProtocol::Responses),
    ] {
        let request = body(endpoint, protocol)
            .request_body(messages.clone())
            .await?
            .to_string();
        assert!(request.contains("inspect"));
        assert!(
            !request.contains("opaque")
                && !request.contains("extra_content")
                && !request.contains("thought_signature")
        );
    }
    Ok(())
}
