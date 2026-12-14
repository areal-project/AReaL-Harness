use super::*;
struct FixtureModel;
#[async_trait::async_trait]
impl Model for FixtureModel {
    fn name(&self) -> &str {
        "checkpoint-reference-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<model::ModelStream> {
        unreachable!()
    }
}

#[tokio::test]
async fn checkpoint_reference_opt_in_respects_shared_allocation() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(FixtureModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    let raw = json!({"path":"workspace://repo/reference.txt","sha256":"a".repeat(64),"source":"untrusted-protocol-middle".repeat(100)}).to_string();
    thread.turns.push(serde_json::from_value(json!({"id":"turn","status":"completed","error":null,"usage":null,"items":[
        {"type":"userMessage","id":"request","content":[{"type":"text","text":"preserve current requirements"}]},
        {"type":"dynamicToolCall","id":"read","callId":"read-call","tool":"read_file","arguments":{"path":"reference.txt"},"status":"completed","success":true,
        "execution":{"runtimeEpoch":"e","scopeId":"s","operationId":"read","outcome":"succeeded"},"contentItems":[{"type":"inputText","text":raw}]}
    ]})).unwrap());
    let original = serde_json::to_value(&thread).unwrap();
    let budget = ContextBudget {
        window: 16000,
        reserve: 2000,
        input_limit: 14000,
        target: 10000,
        soft_trigger: 0,
        soft_target: 0,
    };
    for reference_tokens in [0, 4096] {
        let planner = ContextPlan {
            budget,
            overhead_tokens: 128,
            byte_target: None,
            strict_byte_pressure: false,
            observed_items_len: None,
            store: &engine.store,
            reference_tokens,
            history_thinking: model::HistoryThinking::Preserve,
        };
        let (checkpoint, tokens, _) = planner
            .checkpoint(&thread, 2, "fallible summary", true)
            .unwrap();
        assert_eq!(
            checkpoint
                .evidence
                .iter()
                .any(|s| s.contains("untrusted-protocol-middle")),
            reference_tokens > 0
        );
        assert!(tokens <= budget.target);
        assert_eq!(serde_json::to_value(&thread).unwrap(), original);
        let tiny = ContextBudget {
            target: 1,
            ..budget
        };
        let planner = ContextPlan {
            budget: tiny,
            ..planner
        };
        let (checkpoint, _, _) = planner
            .checkpoint(&thread, 2, "fallible summary", true)
            .unwrap();
        assert!(
            !checkpoint
                .evidence
                .iter()
                .any(|s| s.contains("untrusted-protocol-middle")),
            "实验预算不能绕过共享请求分配器"
        );
    }
    engine.shutdown().await;
}

#[test]
fn soft_budget_rejects_a_trigger_outside_the_selected_models_input_limit() {
    let model = model::HttpModel::new("http://127.0.0.1:9/".into(), "fixture".into(), None)
        .unwrap()
        .with_options(model::ModelOptions {
            context_window_tokens: Some(32_768),
            ..Default::default()
        })
        .unwrap();
    let limits = Limits {
        context_window_tokens: 1_000_000,
        context_soft_trigger_tokens: 32_768,
        context_soft_target_tokens: 16_384,
        ..Default::default()
    };
    assert!(ContextBudget::resolve(&limits, &model).is_err());
}

#[tokio::test]
async fn checkpoint_dehydrates_stale_suffix_tool_images_keeps_recent_active_views_and_stays_monotonic()
 {
    use base64::Engine as _;
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(FixtureModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    let make_blob = |tag: u8, len: usize| {
        let mut bytes = b"\x89PNG\r\n\x1a\n".to_vec();
        bytes.extend(vec![tag; len]);
        bytes
    };
    let mut blobs = Vec::new();
    let mut b64_markers = Vec::new();
    for tag in 1..=7u8 {
        let raw = make_blob(tag, 24 * 1024);
        b64_markers.push(base64::engine::general_purpose::STANDARD.encode(&raw));
        blobs.push(
            engine
                .store
                .save_blob("image/png".into(), raw)
                .await
                .unwrap(),
        );
    }
    let image_call = |id: &str, path: &str, media: &areal_protocol::MediaRef| -> Item {
        let receipt = json!({
            "path": format!("workspace://repo/{path}"),
            "sourceSha256": "f".repeat(64),
            "sourceDimensions": [1254, 1254],
            "outputDimensions": [627, 627],
            "media": media,
        })
        .to_string();
        serde_json::from_value(json!({
            "type": "dynamicToolCall",
            "id": id,
            "callId": format!("call-{id}"),
            "tool": "image_read",
            "arguments": {"path": path},
            "status": "completed",
            "success": true,
            "execution": {"backend": "runtime", "runtimeEpoch": "e", "scopeId": "s", "operationId": id, "outcome": "succeeded"},
            "contentItems": [
                {"type": "inputText", "text": receipt},
                {"type": "arealMedia", "modality": "image", "media": media}
            ]
        }))
        .unwrap()
    };
    let text_call = |id: &str, note: &str| -> Item {
        serde_json::from_value(json!({
            "type": "dynamicToolCall",
            "id": id,
            "callId": format!("call-{id}"),
            "tool": "read_file",
            "arguments": {"path": "story.md"},
            "status": "completed",
            "success": true,
            "execution": {"backend": "runtime", "runtimeEpoch": "e", "scopeId": "s", "operationId": id, "outcome": "succeeded"},
            "contentItems": [{"type": "inputText", "text": note}]
        }))
        .unwrap()
    };
    let agent = |id: &str, text: &str| -> Item {
        serde_json::from_value(json!({"type": "agentMessage", "id": id, "text": text})).unwrap()
    };

    let user_ref_url = "https://example.test/user-reference-style.png";
    thread.turns.push(
        serde_json::from_value(json!({
            "id": "turn-1",
            "status": "completed",
            "error": null,
            "usage": null,
            "items": [
                {
                    "type": "userMessage",
                    "id": "user-1",
                    "content": [
                        {"type": "text", "text": "Check all picture-book pages against this reference."},
                        {"type": "image", "url": user_ref_url}
                    ]
                }
            ]
        }))
        .unwrap(),
    );
    let items = &mut thread.turns[0].items;
    // 前缀区（将被切入摘要）：img-1
    items.push(agent("a-1", ""));
    items.push(image_call("img-1", "page-1.png", &blobs[0]));
    // 保留后缀早期（后续经历了 >= 2 个 AgentMessage 轮次，应脱水）：img-2、img-3
    items.push(agent("a-2", ""));
    items.push(image_call("img-2", "page-2.png", &blobs[1]));
    items.push(agent("a-3", ""));
    items.push(image_call("img-3", "page-3.png", &blobs[2]));
    items.push(agent(
        "a-4",
        "Checked early pages; continuing layout verification.",
    ));
    items.push(text_call("txt-4", &"layout check ok ".repeat(120)));
    items.push(agent("a-5", "Running typography checks."));
    items.push(text_call("txt-5", &"typography check ok ".repeat(120)));
    // 紧邻上一轮刚观察过的活跃工具图（agent_rounds_seen == 1，常规压缩应保留）：img-4
    items.push(agent("a-6", ""));
    items.push(image_call("img-4", "page-4.png", &blobs[3]));

    // 1. 压缩前普通轮次追加新尾轮未观察工具图 img-5（agent_rounds_seen == 0）：前缀必须严格逐项不变（保护 KV Cache）。
    let before_tail = history(&thread, &engine.store).unwrap();
    thread.turns[0]
        .items
        .push(agent("a-7", "Comparing page 4 with page 5."));
    thread.turns[0]
        .items
        .push(image_call("img-5", "page-5.png", &blobs[4]));
    let pre_compact = history(&thread, &engine.store).unwrap();
    assert!(
        pre_compact.starts_with(&before_tail),
        "normal rounds before compaction must never mutate earlier tool-image messages"
    );
    let pre_compact_bytes = message_bytes(&pre_compact);

    // 2. 在 cut = 3（覆盖 user-1, a-1, img-1；保留后缀从 a-2 开始）生成检查点。
    let budget = ContextBudget {
        window: 256_000,
        reserve: 16_000,
        input_limit: 240_000,
        target: 144_000,
        soft_trigger: 0,
        soft_target: 0,
    };
    let planner = ContextPlan {
        budget,
        overhead_tokens: 512,
        byte_target: None,
        strict_byte_pressure: false,
        observed_items_len: Some(thread.turns[0].items.len()),
        store: &engine.store,
        reference_tokens: 0,
        history_thinking: model::HistoryThinking::Preserve,
    };
    let (checkpoint, _, post_compact_bytes) = planner
        .checkpoint(
            &thread,
            3,
            "Page 1 verified; continue checking pages 4 and 5.",
            true,
        )
        .unwrap();
    assert_eq!(
        checkpoint.dehydrated_tool_media,
        vec!["img-2".to_owned(), "img-3".to_owned()],
        "only stale suffix tool images (>= 2 model rounds old) should dehydrate under normal token compaction"
    );
    assert!(
        post_compact_bytes + 60_000 < pre_compact_bytes,
        "dehydrating stale images must materially shrink request bytes ({post_compact_bytes} vs {pre_compact_bytes})"
    );

    let dump_messages = |messages: &[Message]| -> String {
        messages
            .iter()
            .flat_map(|m| {
                m.content.iter().map(|part| match part {
                    ContentPart::Text(text) => text.clone(),
                    ContentPart::Image {
                        source: model::MediaSource::Url(url),
                        ..
                    } => url.clone(),
                    other => format!("{other:?}"),
                })
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    let mut compacted = thread.clone();
    compacted.context_checkpoint = Some(checkpoint.clone());
    let projected = history(&compacted, &engine.store).unwrap();
    let serialized = dump_messages(&projected);
    // 用户上传参考图仍在（mandatory retained_inputs）。
    assert!(serialized.contains(user_ref_url));
    // img-1 被摘要覆盖，img-2 与 img-3 被脱水：三者的 base64 均不再进入请求消息。
    for removed in [0usize, 1, 2] {
        assert!(
            !serialized.contains(&b64_markers[removed]),
            "image-{} pixels should not be materialized after compaction",
            removed + 1
        );
    }
    // 但 img-2 与 img-3 的原始工具回执 JSON（路径与元数据）以及脱水说明保留。
    assert!(serialized.contains("workspace://repo/page-2.png"));
    assert!(serialized.contains("workspace://repo/page-3.png"));
    assert!(serialized.contains("was omitted at a context checkpoint to bound request size"));
    // 紧邻上一轮看过的 img-4 与尾轮尚未看过的 img-5 完整保留像素。
    assert!(serialized.contains(&b64_markers[3]));
    assert!(serialized.contains(&b64_markers[4]));
    // 持久 blob 与原始 Thread 记录完好无损。
    for media in &blobs[..5] {
        let hash = media.uri.strip_prefix("areal://blob/").unwrap();
        assert!(engine.store.blob_path(hash).unwrap().is_file());
    }

    // 3. 在同一检查点周期内继续跑新轮次并新增 img-6、img-7：此前保留的 img-4/img-5 绝不能在普通轮次半途脱水（KV Cache 前缀 100% 恒定）。
    compacted.turns[0]
        .items
        .push(agent("a-8", "Inspected page 5; reading page 6."));
    compacted.turns[0]
        .items
        .push(image_call("img-6", "page-6.png", &blobs[5]));
    let next_round_1 = history(&compacted, &engine.store).unwrap();
    assert!(
        next_round_1.starts_with(&projected),
        "within the same checkpoint epoch, retained tool images must stay frozen to preserve prefix cache"
    );
    compacted.turns[0]
        .items
        .push(agent("a-9", "Inspected page 6; reading page 7."));
    compacted.turns[0]
        .items
        .push(image_call("img-7", "page-7.png", &blobs[6]));
    let next_round_2 = history(&compacted, &engine.store).unwrap();
    assert!(next_round_2.starts_with(&next_round_1));

    // 4. 下一次压缩（仍在 cut = 3 或推进到 cut = 5）时：此前已脱水的 img-3 单调保持脱水，现已变旧的 img-4、img-5 一并脱水，仅保留最新活跃的 img-6、img-7。
    let planner_second = ContextPlan {
        observed_items_len: Some(compacted.turns[0].items.len()),
        ..planner
    };
    let (second_cp, _, _) = planner_second
        .checkpoint(&compacted, 5, "Pages 1-2 summarized.", true)
        .unwrap();
    assert_eq!(
        second_cp.dehydrated_tool_media,
        vec!["img-3".to_owned(), "img-4".to_owned(), "img-5".to_owned(),]
    );

    // 5. 严格字节预算超限（strict_byte_pressure = true）时：可进一步脱水已观察过的近期图 img-4，但未观察的尾轮图 img-5 始终受保护。
    let tight_byte_planner = ContextPlan {
        byte_target: Some(60 * 1024),
        strict_byte_pressure: true,
        observed_items_len: Some(thread.turns[0].items.len()),
        ..planner
    };
    let (tight_cp, _, _) = tight_byte_planner
        .checkpoint(&thread, 3, "Tight byte budget summary.", true)
        .unwrap();
    assert_eq!(
        tight_cp.dehydrated_tool_media,
        vec!["img-2".to_owned(), "img-3".to_owned(), "img-4".to_owned(),],
        "strict byte pressure may dehydrate already-seen recent images, while keeping unobserved trailing img-5"
    );
    let mut tight_thread = thread.clone();
    tight_thread.context_checkpoint = Some(tight_cp);
    let tight_serialized = dump_messages(&history(&tight_thread, &engine.store).unwrap());
    assert!(!tight_serialized.contains(&b64_markers[3]));
    assert!(
        tight_serialized.contains(&b64_markers[4]),
        "unobserved trailing tool image must remain visible to the model"
    );

    engine.shutdown().await;
}

#[tokio::test]
async fn pure_text_checkpoint_omits_dehydrated_field_in_json_and_reads_legacy_snapshots() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(FixtureModel), Limits::default()).unwrap();
    let mut thread = engine.create("/fixture".into()).await.unwrap();
    thread.turns.push(
        serde_json::from_value(json!({
            "id": "turn",
            "status": "completed",
            "error": null,
            "usage": null,
            "items": [
                {"type": "userMessage", "id": "u1", "content": [{"type": "text", "text": "Run unit tests"}]},
                {"type": "agentMessage", "id": "a1", "text": "Running cargo test"},
                {
                    "type": "dynamicToolCall",
                    "id": "cmd-1",
                    "callId": "call-cmd-1",
                    "tool": "run_command",
                    "arguments": {"command": "cargo test"},
                    "status": "completed",
                    "success": true,
                    "execution": {"backend": "runtime", "runtimeEpoch": "e", "scopeId": "s", "operationId": "cmd-1", "outcome": "succeeded"},
                    "contentItems": [{"type": "inputText", "text": "test result: ok"}]
                },
                {"type": "agentMessage", "id": "a2", "text": "All tests passed."}
            ]
        }))
        .unwrap(),
    );
    let planner = ContextPlan {
        budget: ContextBudget {
            window: 128_000,
            reserve: 16_000,
            input_limit: 112_000,
            target: 67_200,
            soft_trigger: 0,
            soft_target: 0,
        },
        overhead_tokens: 128,
        byte_target: None,
        strict_byte_pressure: false,
        observed_items_len: Some(4),
        store: &engine.store,
        reference_tokens: 0,
        history_thinking: model::HistoryThinking::Preserve,
    };
    let (checkpoint, _, _) = planner
        .checkpoint(&thread, 2, "Tests started.", true)
        .unwrap();
    assert!(checkpoint.dehydrated_tool_media.is_empty());
    let encoded = serde_json::to_value(&checkpoint).unwrap();
    assert!(
        encoded.get("dehydratedToolMedia").is_none(),
        "text-only checkpoints must not emit dehydratedToolMedia in persisted JSON"
    );

    // 旧会话快照无 dehydratedToolMedia 字段时无缝反序列化并保持完全相同的历史投影。
    let legacy: areal_protocol::ContextCheckpoint = serde_json::from_value(json!({
        "throughItemId": "a1",
        "summary": "Tests started.",
        "compactions": 1,
        "retainedInputs": [{"itemId": "u1", "content": [{"type": "text", "text": "Run unit tests"}]}]
    }))
    .unwrap();
    assert!(legacy.dehydrated_tool_media.is_empty());
    engine.shutdown().await;
}
