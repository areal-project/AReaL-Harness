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
