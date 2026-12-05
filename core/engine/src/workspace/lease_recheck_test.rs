use super::*;
use crate::model::{Message, Model, ModelEvent, ModelStream, ToolCall};
use std::{
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

struct Writer {
    round: AtomicUsize,
    sampling: tokio::sync::Semaphore,
    resume: tokio::sync::Semaphore,
}

#[async_trait::async_trait]
impl Model for Writer {
    fn name(&self) -> &str {
        "workspace-recheck-test"
    }
    async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        if messages
            .iter()
            .any(|m| m.role == "user" && m.text_content() == "hold-parent")
        {
            return Ok(Box::pin(futures_util::stream::pending()));
        }
        let make = |id: &str, name: &str, args: Value| {
            Ok(ModelEvent::ToolCall(ToolCall {
                id: id.into(),
                name: name.into(),
                arguments: args.to_string(),
            }))
        };
        let events = match self.round.fetch_add(1, Ordering::SeqCst) {
            0 => {
                self.sampling.add_permits(1);
                self.resume.acquire().await?.forget();
                vec![
                    make(
                        "wrapper",
                        "tool_program",
                        json!({"code":"tools.fs_create({path:'stale',text:'stale'})"}),
                    ),
                    make(
                        "same-response",
                        "fs_create",
                        json!({"path":"tail","text":"stale"}),
                    ),
                ]
            }
            1 => vec![make(
                "before-read",
                "fs_create",
                json!({"path":"unobserved","text":"stale"}),
            )],
            2 => vec![
                make("read", "fs_read", json!({"path":"input"})),
                make(
                    "same-read-round",
                    "fs_create",
                    json!({"path":"premature","text":"x"}),
                ),
            ],
            3 => {
                anyhow::ensure!(
                    messages.iter().any(|m| m.role == "tool"
                        && m.tool_call_id.as_deref() == Some("read")
                        && m.text_content().contains("new-data")),
                    "new filesystem observation missing from accepted request"
                );
                vec![make(
                    "new-decision",
                    "fs_create",
                    json!({"path":"delivered","text":"fresh"}),
                )]
            }
            4 => vec![Ok(ModelEvent::text("done"))],
            _ => anyhow::bail!("unexpected retry"),
        };
        Ok(Box::pin(futures_util::stream::iter(events)))
    }
}

#[tokio::test]
async fn unversionable_writer_requires_model_to_receive_fresh_read_before_a_new_write()
-> anyhow::Result<()> {
    check_new_observation(true).await
}

#[tokio::test]
async fn writer_losing_version_while_model_waits_also_requires_new_observation()
-> anyhow::Result<()> {
    check_new_observation(false).await
}

async fn check_new_observation(initially_unversionable: bool) -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("repo");
    std::fs::create_dir(&workspace)?;
    let workspace = workspace.canonicalize()?;
    if initially_unversionable {
        std::fs::write(workspace.join(".git"), "gitdir: /outside/worktree")?;
    }
    std::fs::write(workspace.join("input"), "old-data")?;
    let bin = PathBuf::from(std::env::var_os("AREAL_TEST_BIN_DIR").expect("native test binaries"))
        .canonicalize()?;
    let client = areal_runtime_client::Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &workspace,
        true,
    )
    .await?;
    let model = Arc::new(Writer {
        round: AtomicUsize::new(0),
        sampling: tokio::sync::Semaphore::new(0),
        resume: tokio::sync::Semaphore::new(0),
    });
    let engine = Engine::open_with_runtime(
        &temp.path().join("data"),
        model.clone(),
        Limits::default(),
        tools::RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )?;
    let result=tokio::time::timeout(std::time::Duration::from_secs(20),async {
        let parent=engine.create(workspace.display().to_string()).await?;
        let parent_turn=engine.start(&parent.id,vec![Input::text("hold-parent")]).await?;
        let record=engine.delegate(serde_json::from_value(json!({"requestId":"recheck","parentThreadId":parent.id,"input":[{"type":"text","text":"inspect-write"}],"intent":"modify","delivery":"changes","writes":["delivered"],"requiresCurrentEnvironment":true}))?).await?;
        model.sampling.acquire().await?.forget();
        {
            let _another_writer=engine.workspace_gate.try_write().map_err(|_|anyhow::anyhow!("idle writer pinned the workspace"))?;
            if !initially_unversionable { std::fs::write(workspace.join(".git"), "gitdir: /outside/worktree")?; }
            std::fs::write(workspace.join("input"),"new-data")?;
        }
        model.resume.add_permits(1);
        let done=engine.wait(record["threadId"].as_str().unwrap()).await?;
        for file in ["stale","tail","unobserved","premature"] {anyhow::ensure!(!workspace.join(file).exists(),"stale decision wrote {file}");}
        let receipts:Vec<_>=done.turns[0].items.iter().filter_map(|i| if let Item::DynamicToolCall{call_id,tool,execution,..}=i{Some((call_id.as_str(),tool.as_str(),execution.outcome.clone()))}else{None}).collect();
        anyhow::ensure!(receipts.iter().any(|(id,_,o)|*id=="new-decision" && *o==areal_protocol::ToolOutcome::Succeeded),"fresh decision denied: {receipts:?}");
        anyhow::ensure!(std::fs::read(workspace.join("delivered"))?==b"fresh");
        engine.interrupt(&parent.id,&parent_turn.id).await?;
        Ok::<_,anyhow::Error>(())
    }).await;
    model.resume.add_permits(1);
    engine.shutdown().await;
    client.shutdown().await?;
    result?
}

#[derive(Clone, Copy, PartialEq)]
enum HistoryPressure {
    None,
    Storage,
    Semantic,
}

struct ArchivingWriter {
    pressure: HistoryPressure,
    round: AtomicUsize,
    sampled: tokio::sync::mpsc::UnboundedSender<usize>,
    resume: tokio::sync::Semaphore,
}

#[async_trait::async_trait]
impl Model for ArchivingWriter {
    fn name(&self) -> &str {
        "workspace-archive-recheck-test"
    }

    fn capabilities(&self) -> model::ModelCapabilities {
        let mut caps = model::ModelCapabilities::text();
        caps.context_window_tokens = Some(128_000);
        caps
    }

    fn history_thinking(&self) -> model::HistoryThinking {
        model::HistoryThinking::Omit
    }

    async fn chat_for(
        &self,
        messages: Vec<Message>,
        _tools: Vec<Value>,
        purpose: model::RequestPurpose,
    ) -> anyhow::Result<ModelStream> {
        if purpose == model::RequestPurpose::Summary {
            return Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("Checkpoint summary preserving task goal."),
            )])));
        }
        self.stream(messages).await
    }

    async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        if messages
            .iter()
            .any(|m| m.role == "user" && m.text_content() == "hold-parent")
        {
            return Ok(Box::pin(futures_util::stream::pending()));
        }
        let make = |id: &str, name: &str, args: Value| {
            ModelEvent::ToolCall(ToolCall {
                id: id.into(),
                name: name.into(),
                arguments: args.to_string(),
            })
        };
        let saw = |role: &str, call_id: Option<&str>, evidence: &str| {
            messages.iter().any(|m| {
                m.role == role
                    && m.tool_call_id.as_deref() == call_id
                    && m.text_content().contains(evidence)
            })
        };
        let round = self.round.fetch_add(1, Ordering::SeqCst);
        let mut events = vec![];
        if (1..=3).contains(&round) {
            self.sampled.send(round)?;
            self.resume.acquire().await?.forget();
        }
        if round <= 2 {
            // 两轮不可回放推理才触发热存储滚动；可见正文则触发真正的模型上下文压缩。
            match self.pressure {
                HistoryPressure::Storage => events.push(ModelEvent::reasoning("r".repeat(580_000))),
                HistoryPressure::Semantic => events.push(ModelEvent::text("padding ".repeat(2000))),
                HistoryPressure::None => {}
            }
        }
        match round {
            0 => events.push(make("warm", "fs_read", json!({"path":"input"}))),
            1 => events.push(make(
                "first-conflict",
                "fs_create",
                json!({"path":"stale","text":"stale"}),
            )),
            2 => {
                anyhow::ensure!(
                    saw("user", None, "inspect-after-conflict")
                        && saw(
                            "tool",
                            Some("first-conflict"),
                            "WORKSPACE_CHANGED_BEFORE_EXECUTION"
                        ),
                    "model request missing conflict or steer"
                );
                events.extend([
                    make("fresh-read", "fs_read", json!({"path":"input"})),
                    make(
                        "same-read-round",
                        "fs_create",
                        json!({"path":"premature","text":"blocked"}),
                    ),
                ]);
            }
            3 => {
                anyhow::ensure!(
                    saw("user", None, "inspect-after-read")
                        && saw("tool", Some("fresh-read"), "new-data"),
                    "model request missing fresh read or steer"
                );
                events.push(make(
                    "post-read-write",
                    "fs_create",
                    json!({"path":"delivered","text":"fresh"}),
                ));
            }
            4 => events.push(ModelEvent::text("done")),
            _ => anyhow::bail!("unexpected solve round {round}"),
        }
        Ok(Box::pin(futures_util::stream::iter(
            events.into_iter().map(Ok),
        )))
    }
}

#[tokio::test]
async fn workspace_recovery_crosses_storage_roll_and_steer() -> anyhow::Result<()> {
    run_archiving_writer(HistoryPressure::Storage).await
}

#[tokio::test]
async fn workspace_recovery_crosses_semantic_compaction_and_steer() -> anyhow::Result<()> {
    run_archiving_writer(HistoryPressure::Semantic).await
}

#[tokio::test]
async fn workspace_recovery_without_compaction_with_steer() -> anyhow::Result<()> {
    run_archiving_writer(HistoryPressure::None).await
}

async fn run_archiving_writer(pressure: HistoryPressure) -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let workspace = temp.path().join("repo");
    std::fs::create_dir(&workspace)?;
    let workspace = workspace.canonicalize()?;
    std::fs::write(workspace.join(".git"), "gitdir: /outside/worktree")?;
    std::fs::write(workspace.join("input"), "old-data")?;
    let bin = PathBuf::from(std::env::var_os("AREAL_TEST_BIN_DIR").expect("native test binaries"))
        .canonicalize()?;
    let client = areal_runtime_client::Client::launch(
        &bin.join("areal-runtime"),
        &bin.join("areal-runtime-fs"),
        &workspace,
        true,
    )
    .await?;
    let (sampled, mut rounds) = tokio::sync::mpsc::unbounded_channel();
    let model = Arc::new(ArchivingWriter {
        pressure,
        round: AtomicUsize::new(0),
        sampled,
        resume: tokio::sync::Semaphore::new(0),
    });
    let limits = Limits {
        context_compaction_enabled: pressure != HistoryPressure::None,
        context_auto_compaction: pressure != HistoryPressure::None,
        context_window_bytes: if pressure == HistoryPressure::Semantic {
            6_000
        } else {
            0
        },
        context_recent_bytes: 256,
        max_completion_retries: 0,
        max_empty_completion_retries: 0,
        ..Limits::default()
    };
    let engine = Engine::open_with_runtime(
        &temp.path().join("data"),
        model.clone(),
        limits,
        tools::RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )?;
    let scenario = async {
        let parent = engine.create(workspace.display().to_string()).await?;
        let parent_turn = engine
            .start(&parent.id, vec![Input::text("hold-parent")])
            .await?;
        let record = engine
            .delegate(serde_json::from_value(json!({
                "requestId": "recheck-archive",
                "parentThreadId": parent.id,
                "input": [{"type":"text","text":"inspect-and-write"}],
                "intent": "modify",
                "delivery": "changes",
                "writes": ["delivered"],
                "requiresCurrentEnvironment": true
            }))?)
            .await?;
        let child_id = record["threadId"].as_str().unwrap();
        let cell = engine.raw_cell(child_id).await?;
        let mut events = engine.subscribe(child_id).await?;
        let mut after_conflict = 0;
        for (round, call_id, steer) in [
            (1, "first-conflict", "inspect-after-conflict"),
            (2, "same-read-round", "inspect-after-read"),
        ] {
            anyhow::ensure!(rounds.recv().await == Some(round), "round {round} missing");
            if round == 1 {
                std::fs::write(workspace.join("input"), "new-data")?;
            } else {
                let state = cell.state.lock().await;
                after_conflict = state.thread.history_archive.as_ref().map_or(0, |a| a.items);
                anyhow::ensure!(
                    (after_conflict > 0) == (pressure != HistoryPressure::None),
                    "wrong archive trigger before conflict observation: {after_conflict}"
                );
                anyhow::ensure!(
                    state.thread.context_checkpoint.is_some()
                        == (pressure == HistoryPressure::Semantic)
                );
                anyhow::ensure!(
                    state
                        .active
                        .as_ref()
                        .unwrap()
                        .workspace_conflict_call
                        .as_deref()
                        == Some("first-conflict"),
                    "dispatched but not yet accepted solve request consumed the conflict"
                );
            }
            // 将 steer 排在写意图之后和结果确认之前；依赖真实 journal 事件，而不是时序延迟。
            let transition = cell.workspace_transition.lock().await;
            model.resume.add_permits(1);
            let turn_id = loop {
                let event = events.recv().await?;
                if event["method"] == "item/started" && event["params"]["item"]["callId"] == call_id
                {
                    break event["params"]["turnId"]
                        .as_str()
                        .context("missing started Turn")?
                        .to_owned();
                }
            };
            engine
                .steer(child_id, &turn_id, vec![Input::text(steer)])
                .await?;
            drop(transition);
        }
        anyhow::ensure!(rounds.recv().await == Some(3));
        {
            let state = cell.state.lock().await;
            let active = state.active.as_ref().unwrap();
            anyhow::ensure!(
                active.workspace_conflict_call.is_none() && active.workspace_recheck.is_some(),
                "the successful request must consume the conflict, not the next fresh read"
            );
            if pressure != HistoryPressure::None {
                let count = state.thread.history_archive.as_ref().map_or(0, |a| a.items);
                let hot = &state.thread.turns.last().unwrap().items;
                let has_conflict = hot.iter().any(|item| {
                    matches!(
                        item,
                        Item::DynamicToolCall { call_id, .. } if call_id == "first-conflict"
                    )
                });
                anyhow::ensure!(
                    count > after_conflict && !has_conflict,
                    "acknowledged conflict did not move to cold history: {after_conflict} -> {count}"
                );
            }
        }
        model.resume.add_permits(1);
        let done = engine.wait(child_id).await?;
        let receipts = &done.turns.last().unwrap().items;
        for (id, succeeded) in [
            ("first-conflict", false),
            ("fresh-read", true),
            ("same-read-round", false),
            ("post-read-write", true),
        ] {
            anyhow::ensure!(
                receipts.iter().any(|item| matches!(
                    item,
                    Item::DynamicToolCall {call_id, success, ..} if call_id == id && *success == Some(succeeded)
                )), "missing expected receipt: {id} success={succeeded}"
            );
        }
        anyhow::ensure!(
            !workspace.join("stale").exists() && !workspace.join("premature").exists(),
            "a write before the recovery observation touched disk"
        );
        anyhow::ensure!(std::fs::read(workspace.join("delivered"))? == b"fresh");
        engine.interrupt(&parent.id, &parent_turn.id).await?;
        Ok::<_, anyhow::Error>(())
    };
    let result = tokio::time::timeout(std::time::Duration::from_secs(35), scenario).await;
    model.resume.add_permits(3);
    engine.shutdown().await;
    client.shutdown().await?;
    result?
}
