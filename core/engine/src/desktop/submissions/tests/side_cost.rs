use super::*;
use std::sync::atomic::Ordering::Relaxed;

async fn create_side(engine: &Arc<Engine>, source: &Thread) -> Thread {
    engine
        .side_create(
            "owner".into(),
            SideCreate {
                source_thread_id: source.id.clone(),
                request_id: id(),
                first_input: None,
            },
            false,
        )
        .await
        .unwrap()
        .0
}

async fn publish(engine: &Arc<Engine>, thread: &Thread) {
    let cell = engine.raw_cell(&thread.id).await.unwrap();
    let mut state = cell.state.lock().await;
    engine.persist(thread).await.unwrap();
    state.thread = thread.clone();
}

#[tokio::test]
async fn side_cost_repeated_blobs_and_hot_parent() {
    let home = tempfile::tempdir().unwrap();
    let engine = open(home.path());
    let mut source = engine.create("/fixture".into()).await.unwrap();
    let mut blobs = Vec::new();
    for byte in 0..4 {
        blobs.push(
            engine
                .store
                .save_blob("application/octet-stream".into(), vec![byte; 65536])
                .await
                .unwrap(),
        );
    }
    let text = "a".repeat(48 * 1024);
    for index in 0..28 {
        source.turns.push(serde_json::from_value(json!({
            "id":format!("turn-{index}"),"status":"completed","items":[
                {"type":"userMessage","id":format!("u-{index}"),"content":[Input::text(&text)]},
                {"type":"dynamicToolCall","id":format!("tool-{index}"),"callId":format!("call-{index}"),"tool":"edit_file","arguments":{},"status":"completed","success":true,
                 "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"operation","outcome":"succeeded","fileBefore":blobs[index % 4]}}
            ]
        })).unwrap());
    }
    publish(&engine, &source).await;
    let mut samples = vec![];
    for _ in 0..7 {
        engine.store.thread_reads.store(0, Relaxed);
        engine.store.blob_reads.store(0, Relaxed);
        let started = std::time::Instant::now();
        let side = create_side(&engine, &source).await;
        samples.push(started.elapsed().as_micros());
        assert_eq!(side.model_history_seed().unwrap().turn_count, 28);
    }
    eprintln!(
        "side create us {samples:?}, thread reads {}, blob reads {}",
        engine.store.thread_reads.load(Relaxed),
        engine.store.blob_reads.load(Relaxed)
    );
    assert_eq!(engine.store.thread_reads.load(Relaxed), 0);
    assert_eq!(engine.store.blob_reads.load(Relaxed), 4);
    let Item::DynamicToolCall { execution, .. } = &mut source.turns[4].items[1] else {
        panic!()
    };
    execution.file_before.as_mut().unwrap().size_bytes += 1;
    assert!(
        engine
            .validate_fork_replay(&source.turns, &Idle)
            .await
            .is_err()
    );
    source.turns.truncate(4);
    std::fs::write(
        engine
            .store
            .blob_path(blobs[0].uri.trim_start_matches("areal://blob/"))
            .unwrap(),
        vec![1; 65536],
    )
    .unwrap();
    assert!(
        engine
            .validate_fork_replay(&source.turns, &Idle)
            .await
            .is_err()
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn side_cost_history_matches_reference_with_one_snapshot_read() {
    let home = tempfile::tempdir().unwrap();
    let engine = open(home.path());
    let mut source = engine.create("/fixture".into()).await.unwrap();
    for index in 0..28 {
        source.turns.push(serde_json::from_value(json!({
            "id":format!("turn-{index}"),"status":"completed","items":[
                {"type":"userMessage","id":format!("u-{index}"),"content":[Input::text("a".repeat(48*1024))]},
                {"type":"agentMessage","id":format!("a-{index}"),"text":if index%2==0 {"reply"} else {""}}
            ]
        })).unwrap());
    }
    publish(&engine, &source).await;
    let mut side = create_side(&engine, &source).await;
    side.turns.push(
        serde_json::from_value(json!({"id":"local","status":"completed","items":[
            {"type":"userMessage","id":"question","content":[Input::text("side")]},
            {"type":"agentMessage","id":"answer","text":"local reply"}
        ]}))
        .unwrap(),
    );
    let mut samples = vec![];
    for _ in 0..7 {
        engine.store.snapshot_reads.store(0, Relaxed);
        let started = std::time::Instant::now();
        let _messages = crate::history::history(&side, &engine.store).unwrap();
        samples.push(started.elapsed().as_micros());
    }
    eprintln!(
        "side history us {samples:?}, snapshot reads {}",
        engine.store.snapshot_reads.load(Relaxed)
    );
    for through in [None, Some("u-24"), Some("question")] {
        side.context_checkpoint = through.map(|item| areal_protocol::ContextCheckpoint {
            app_reference_seen: None,
            through_item_id: item.into(),
            summary: "summary".into(),
            compactions: 1,
            total_duration_ms: 0,
            usage: Default::default(),
            evidence: vec!["evidence".into()],
            dehydrated_tool_media: vec![],
            retained_inputs: Some(vec![]),
        });
        let mut logical = crate::history::logical_history(&side, &engine.store).unwrap();
        let mut expected = crate::history::history(&logical, &engine.store).unwrap();
        logical.turns = source.turns.clone();
        let boundary = if through == Some("question") {
            1
        } else {
            crate::history::history(&logical, &engine.store)
                .unwrap()
                .len()
        };
        expected.insert(boundary, Message::text("system","Side conversation boundary. The inherited conversation above is frozen reference history. Do not continue its unfinished work or replay its tools. Only a new user request in this child conversation authorizes action."));
        engine.store.snapshot_reads.store(0, Relaxed);
        assert_eq!(
            crate::history::history(&side, &engine.store).unwrap(),
            expected
        );
        assert_eq!(engine.store.snapshot_reads.load(Relaxed), 1);
    }
    engine.shutdown().await;
}

#[tokio::test]
async fn side_cost_cache_key_reuses_parent_only_for_prompt_routing() {
    use axum::{Json, Router, routing::post};
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route("/",post(move |headers: axum::http::HeaderMap,Json(body): Json<Value>| {
        let tx = tx.clone();
        async move {
            if headers.contains_key("x-areal-thread-id") { tx.send((headers,body)).unwrap(); }
            ([("content-type","text/event-stream")],"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"done\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
        }
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let model = model::HttpModel::new(endpoint, "fixture".into(), None)
        .unwrap()
        .with_options(model::ModelOptions {
            chat_prompt_cache: true,
            ..Default::default()
        })
        .unwrap();
    let home = tempfile::tempdir().unwrap();
    let engine = Engine::open(home.path(), Arc::new(model), Limits::default()).unwrap();
    let parent = engine.create("/fixture".into()).await.unwrap();
    let other = engine.create("/fixture".into()).await.unwrap();
    let mut keys = Vec::new();
    for thread in [&parent, &other] {
        engine
            .start(&thread.id, vec![Input::text("hello")])
            .await
            .unwrap();
        let (headers, body) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(headers["x-areal-thread-id"], thread.id);
        keys.push(body["prompt_cache_key"].as_str().unwrap().to_owned());
    }
    let (side, _) = engine
        .side_create(
            "owner".into(),
            SideCreate {
                source_thread_id: parent.id,
                request_id: id(),
                first_input: Some(vec![Input::text("question")]),
            },
            false,
        )
        .await
        .unwrap();
    let (headers, body) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(headers["x-areal-thread-id"], side.id);
    assert_ne!(keys[0], keys[1]);
    assert_eq!(body["prompt_cache_key"], keys[0]);
    engine.shutdown().await;
    server.abort();
}

#[tokio::test]
async fn side_cost_plugin_refresh_observes_disk_changes_immediately() {
    let home = tempfile::tempdir().unwrap();
    let workspace = home.path().canonicalize().unwrap();
    for (name, body) in [
        (
            ".agents/plugins/marketplace.json",
            r#"{"name":"local","plugins":[{"name":"sample","source":"./pkg"}]}"#,
        ),
        ("pkg/.codex-plugin/plugin.json", r#"{"name":"sample"}"#),
        ("config.toml", "[features]\nhooks = true\n"),
    ] {
        let path = workspace.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
    }
    let engine = open(&workspace.join("state"));
    let store = Arc::new(
        areal_plugins::Store::open(workspace.join("plugins"), workspace.clone(), None).unwrap(),
    );
    engine
        .install_hook_configuration(workspace.clone(), None)
        .unwrap();
    engine.install_plugin_store(store.clone()).unwrap();
    engine.refresh_plugins().await.unwrap();
    let count = || engine.desktop.plugins.read().unwrap().rebuilds;
    let before = count();
    engine.refresh_plugins().await.unwrap();
    assert_eq!(count(), before);
    let info = store.read("sample@local").unwrap();
    let installed = store
        .install(
            &info.id,
            "user",
            info.revision,
            &info.source,
            &info.source_digest,
        )
        .unwrap();
    engine.refresh_plugins().await.unwrap();
    let enabled = || {
        engine
            .desktop
            .plugins
            .read()
            .unwrap()
            .enabled_plugin_ids
            .contains(&info.id)
    };
    assert!(enabled());
    let before = count();
    engine.refresh_plugins().await.unwrap();
    assert_eq!(count(), before);
    store
        .configure(&info.id, "user", false, installed.revision)
        .unwrap();
    engine.refresh_plugins().await.unwrap();
    assert!(!enabled());
    assert!(engine.plugin_hooks.sources.read().unwrap()[0].enabled);
    std::fs::write(workspace.join("config.toml"), "[features]\nhooks = false\n").unwrap();
    engine.refresh_plugins().await.unwrap();
    assert!(!engine.plugin_hooks.sources.read().unwrap()[0].enabled);
    std::fs::write(workspace.join("plugins/state.json"), b"{").unwrap();
    assert!(engine.refresh_plugins().await.is_err());
    engine.shutdown().await;
}

#[tokio::test]
async fn side_uses_committed_input_during_an_unsettled_turn() {
    let home = tempfile::tempdir().unwrap();
    let engine = open(home.path());
    let mut parent = engine.create("/fixture".into()).await.unwrap();
    let file = engine
        .store
        .save_blob("text/plain".into(), b"sample".to_vec())
        .await
        .unwrap();
    let input = Input::File {
        url: file.uri,
        mime_type: Some("text/plain".into()),
        name: None,
    };
    parent.turns.push(
        serde_json::from_value(json!({
            "id":"running","status":"inProgress","items":[
                {"type":"userMessage","id":"accepted","content":[input,input]},
                {"type":"agentMessage","id":"partial","text":"unfinished"}
            ]
        }))
        .unwrap(),
    );
    publish(&engine, &parent).await;
    let cell = engine.raw_cell(&parent.id).await.unwrap();
    cell.state.lock().await.thread.turns[0].items.clear();
    let side = create_side(&engine, &parent).await;
    assert_eq!(engine.store.blob_reads.load(Relaxed), 1);
    let frozen = engine
        .store
        .read_fork_snapshot(&side.model_history_seed().unwrap().snapshot_id)
        .unwrap();
    assert_eq!(frozen.len(), 1);
    assert_eq!(frozen[0].status, TurnStatus::Completed);
    assert_eq!(frozen[0].items.len(), 1);
    assert_eq!(frozen[0].items[0].id(), "accepted");
    engine.shutdown().await;
}
