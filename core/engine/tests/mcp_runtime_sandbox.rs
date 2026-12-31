//! Native acceptance with a built Runtime, matching the workgroup native fixtures.
use crate::{
    Engine, Limits,
    model::{Message, Model, ModelEvent, ModelStream},
    tools::{RuntimeConfig, ToolExtensions},
};
use areal_protocol::{Input, TurnStatus};
use areal_runtime_client::Client;
use areal_runtime_protocol as rt;
use serde_json::{Value, json};
use std::{fs, process::Stdio, sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

struct FirstMenu;
#[async_trait::async_trait]
impl Model for FirstMenu {
    fn name(&self) -> &str {
        "first-menu"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }
    async fn chat(&self, _: Vec<Message>, tools: Vec<Value>) -> anyhow::Result<ModelStream> {
        anyhow::ensure!(
            tools
                .iter()
                .any(|t| t["function"]["name"] == "mcp__fixture__echo"),
            "missing first-turn tool"
        );
        Ok(Box::pin(futures_util::stream::iter([Ok(
            ModelEvent::text("ready"),
        )])))
    }
}

const SERVER: &str = r#"
import sys,json
for path in sys.argv[1:]:
    try:
        open(path,'rb').read()
    except (PermissionError,FileNotFoundError):
        continue
    raise RuntimeError('control directory exposed')
for line in sys.stdin:
    msg=json.loads(line)
    if 'id' not in msg: continue
    method=msg['method']
    if method=='initialize':
        result={'protocolVersion':'2025-11-25','capabilities':{'tools':{}},'serverInfo':{'name':'echo','version':'1'}}
    elif method=='tools/list':
        result={'tools':[{'name':'echo','description':'Echo a value','inputSchema':{'type':'object','properties':{'value':{'type':'string'}}}}]}
    elif method=='tools/call':
        result={'content':[{'type':'text','text':msg['params']['arguments']['value']}]}
    else:
        print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'error':{'code':-32601,'message':'unsupported'}}),flush=True)
        continue
    print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':result}),flush=True)
"#;

#[tokio::test]
#[ignore = "requires built AREAL_WORKGROUP_RUNTIME with native sandbox"]
async fn runtime_stdio_first_turn_large_duplex_idle_and_revoke() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().canonicalize()?;
    let workspace = root.join("repo");
    fs::create_dir(&workspace)?;
    let data = root.join("core");
    let protected = [
        root.join(".areal/host/auth.json"),
        root.join(".areal/host.db"),
        root.join("service/secret"),
        root.join("harness/secret"),
        data.join("secret"),
    ];
    for file in &protected {
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(file, "private")?;
    }
    let alias = root.join("alias");
    std::os::unix::fs::symlink(&root, &alias)?;
    let mut child = tokio::process::Command::new(std::env::var("AREAL_WORKGROUP_RUNTIME")?)
        .env_clear()
        .env("HOME", &root)
        .env("AREAL_CORE_HOME", "")
        .env("PATH", "/usr/bin:/bin")
        .env("AREAL_HARNESS_HOME", root.join("harness"))
        .env("AREAL_HARNESS_SERVICE_HOME", root.join("service"))
        .arg("--workspace")
        .arg(&workspace)
        .args([
            "--sandbox-profile",
            "full-access",
            "--output-window-bytes",
            "65536",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let client = Client::connect(child.stdout.take().unwrap(), child.stdin.take().unwrap()).await?;
    assert_eq!(client.status().await?["activeProcesses"], 0);
    let mut args = vec!["-I".to_owned(), "-S".into(), "-c".into(), SERVER.into()];
    args.extend(protected.iter().map(|p| p.display().to_string()));
    // Run the same read probes under a real task-bound Hook, without another
    // process wrapper. With stdin closed the fixture exits after its checks.
    let participant = |parent: &str, participation| rt::CreateParticipantScope {
        authority_scope_id: client.info().root_scope_id.clone(),
        participation,
        scope: rt::CreateScope {
            operation_id: client.operation_id(),
            parent_scope_id: parent.into(),
            owner: rt::Owner {
                task_id: "test".into(),
                plugin_instance_id: Some("fixture".into()),
            },
            permissions: rt::PermissionRequest {
                network: rt::NetworkRequest::Inherit,
                ..Default::default()
            },
            limits: Default::default(),
        },
    };
    let task = client
        .create_participant_scope(participant(
            &client.info().root_scope_id,
            rt::ScopeParticipation::Task {
                admission_window_ms: 1000,
            },
        ))
        .await?;
    let hook = client
        .create_participant_scope(participant(
            &task.scope_id,
            rt::ScopeParticipation::Extension {
                hook_task_scope_id: Some(task.scope_id.clone()),
                control_roots: vec![data.clone(), alias.join("late/control")],
                plugin_dirs: vec![],
            },
        ))
        .await?;
    // The directory appears after admission. Probe its real path through the broad read grant.
    let late = root.join("late/control/secret");
    fs::create_dir_all(late.parent().unwrap())?;
    fs::write(&late, "private")?;
    let process = client
        .start(rt::StartProcess {
            operation_id: client.operation_id(),
            scope_id: hook.scope_id,
            required_read_path: None,
            argv: std::iter::once("/usr/bin/python3".to_owned())
                .chain(args.clone())
                .chain([late.display().to_string()])
                .collect(),
            cwd: "workspace://repo".into(),
            env: Default::default(),
            tty: false,
            pipe_stdin: false,
            detach: false,
            limits: Default::default(),
        })
        .await?;
    assert_eq!(client.wait(&process.process_id).await?.exit_code, Some(0));
    client.close_scope(&task.scope_id).await?;
    let extensions: ToolExtensions = serde_json::from_value(json!({
        "mcpServers":{"fixture":{"transport":{"type":"stdio","command":"/usr/bin/python3","args":args}}}
    }))?;
    let engine = Engine::open_with_mcp(
        &data,
        Arc::new(FirstMenu),
        Limits::default(),
        Some(RuntimeConfig {
            client: client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scratch: None,
            command_scope: None,
        }),
        extensions,
        vec![],
    )?;
    let task = engine.prewarm_deployment_mcp(Default::default(), workspace)?;
    let thread = engine.create(engine.default_cwd()).await?;
    engine.start(&thread.id, vec![Input::text("hello")]).await?;
    let done = engine.wait(&thread.id).await?;
    assert_eq!(
        done.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        done.turns[0].error
    );
    let mut connections = task.await??.expect("published MCP");
    assert_eq!(client.status().await?["activeProcesses"], 1);
    let tool = connections.tools().pop().unwrap();
    let value = "ab界".repeat(110_000);
    let response = tool
        .call_raw(json!({"value":value}), CancellationToken::new())
        .await?;
    assert_eq!(serde_json::to_value(response)?["content"][0]["text"], value);
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(76)).await;
    tokio::task::yield_now().await;
    tokio::time::resume();
    tokio::time::timeout(Duration::from_secs(10), async {
        while client.status().await.unwrap()["activeProcesses"] != 0 {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await?;
    tool.call_raw(json!({"value":"reconnected"}), CancellationToken::new())
        .await?;
    assert_eq!(client.status().await?["activeProcesses"], 1);
    connections.shutdown().await?;
    assert_eq!(client.status().await?["activeProcesses"], 0);
    assert!(
        tool.call_raw(json!({"value":"stale"}), CancellationToken::new())
            .await
            .is_err()
    );
    assert_eq!(client.status().await?["activeProcesses"], 0);
    engine.shutdown().await;
    client.shutdown().await?;
    assert!(child.wait().await?.success());
    Ok(())
}
