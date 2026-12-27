use super::*;
use std::fs;
use tokio::time::timeout;

use crate::plugin_hooks::review_tests::Fixture as Chat;

async fn turns(e: &Arc<Engine>, root: &Path, expected: usize) -> anyhow::Result<()> {
    let main = e.create(root.to_string_lossy().into()).await?.id;
    let input = vec![Input::text("chat")];
    e.start(&main, input.clone()).await?;
    for step in 0..3 {
        let mut target = main.clone();
        if step == 1 {
            e.start_durable(
                "owner".into(),
                serde_json::from_value(json!({"threadId":main,"requestId":id(),"input":input}))?,
                true,
            )
            .await?;
            e.advance_thread(&e.cell(&main).await?).await?;
        } else if step == 2 {
            let (side, turn) = e
                .side_create(
                    "owner".into(),
                    SideCreate {
                        source_thread_id: main.clone(),
                        request_id: id(),
                        first_input: Some(input.clone()),
                    },
                    false,
                )
                .await?;
            assert!(side.is_executable_side() && turn.is_some());
            target = side.id;
        }
        let thread = e.wait(&target).await?;
        let n = if step == 1 { 2 } else { 1 };
        assert_eq!(thread.turns.len(), n);
        assert_eq!(thread.turns.last().unwrap().status, TurnStatus::Completed);
        let runs = thread.desktop.unwrap().hook_runs;
        assert_eq!(runs.len(), n * expected, "step {step}: {runs:?}");
        assert_eq!(fs::read(root.join("calls"))?.len(), (step + 1) * expected);
    }
    fs::write(root.join("calls"), [])?;
    Ok(())
}

enum Fault {
    Global,
    Package,
    Git,
    Corrupt,
}
async fn exercise(fault: Fault) -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let script = include_str!("../../../../mcp/tests/substrate.py").replace(
        "out=None",
        "out=None\n if m=='tools/call':open(os.environ['COUNTER'],'a').write('x')",
    );
    for (file, content) in [
        ("config.toml", "[features]\nhooks=true"),
        (".agents/plugins/marketplace.json",r#"{"name":"local","plugins":[{"name":"sample","source":"./pkg"}]}"#),
        ("pkg/.codex-plugin/plugin.json",r#"{"name":"sample","hooks":{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"mcp_tool","server":"fixture","tool":"app"}]}]}}}"#),
        ("pkg/server.py", &script),
        ("pkg/.mcp.json",&json!({"mcpServers":{"fixture":{"command":"python3","args":["server.py"],"env":{"COUNTER":root.join("calls")}}}}).to_string()),
    ] {let p=root.join(file); fs::create_dir_all(p.parent().unwrap())?; fs::write(p, content)?;}
    let open = || areal_plugins::Store::open(root.join("plugins"), root.into(), None);
    let store = Arc::new(open()?);
    let d = store.read("sample@local")?;
    store.install(&d.id, "user", d.revision, &d.source, &d.source_digest)?;
    let e = Engine::open(&root.join("data"), Arc::new(Chat), Limits::default())?;
    e.desktop.plugin_mcp.watching.store(true, Ordering::Release);
    e.install_hook_configuration(root.into(), None)?;
    e.install_plugin_store(store.clone())?;
    let row = e.plugin_hooks_list().await?["data"][0].clone();
    e.plugin_hooks_configure(serde_json::from_value(json!({"requestId":"review","id":d.id,"expectedDigest":row["installedDigest"],"definitionDigest":row["definitionDigest"],"enabled":true,"trusted":true}))?).await?;
    e.plugin_connection(
        d.id.clone(),
        store.read(&d.id)?.installed_digest.unwrap(),
        true,
    )
    .await?;
    let generation = e.desktop.plugin_mcp.generations().pop().unwrap();
    turns(&e, root, 1).await?;
    let thread = e.create(root.to_string_lossy().into()).await?;
    let cell = e.cell(&thread.id).await?;
    let hook = e.frozen_plugin_hooks(&thread).pop().unwrap();
    let (captured, observed) = tokio::sync::oneshot::channel();
    let (release, released) = tokio::sync::oneshot::channel();
    *e.desktop.plugin_mcp.reconcile_gate.lock().unwrap() = Some(ReconcileGate {
        captured,
        release: released,
    });
    let scanner = e.clone();
    let scan = tokio::spawn(async move { scanner.refresh_plugins().await });
    observed.await?;
    let mut release = Some(release);
    let mut git = None;
    match fault {
        Fault::Global => {
            fs::write(root.join("config.toml"), "[features]\nhooks=false")?;
            assert!(store.enabled_component(&d.id).is_ok());
        }
        Fault::Package => {
            let peer = open()?;
            peer.configure(&d.id, "user", false, peer.list()?.revision)?;
        }
        Fault::Corrupt => {
            release.take().unwrap().send(()).unwrap();
            fs::write(root.join("plugins/state.json"), b"{")?;
        }
        Fault::Git => {
            use tokio::io::AsyncReadExt;
            let listener =
                tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
            let url = format!("http://{}/repo.git", listener.local_addr()?);
            let engine = e.clone();
            let revision = store.list()?.revision;
            let fetch = tokio::spawn(async move {
                engine.plugin_add_git_marketplace(url, None, revision).await
            });
            let (mut stream, _) = timeout(Duration::from_secs(5), listener.accept()).await??;
            let mut request = [0; 512];
            let n = stream.read(&mut request).await?;
            assert!(String::from_utf8_lossy(&request[..n]).contains("git-upload-pack"));
            git = Some((stream, fetch));
        }
    }
    let expected = usize::from(git.is_some());
    let allowed = crate::plugin_hooks::ensure_current(&e, &cell, &hook)
        .await
        .is_ok();
    let before = timeout(Duration::from_secs(5), turns(&e, root, expected)).await;
    if let Some(release) = release {
        let _ = release.send(());
    }
    let scan = scan.await?;
    if matches!(fault, Fault::Global | Fault::Package) {
        assert!(matches!(scan, Err(Error::Conflict)));
        assert!(e.frozen_plugin_hooks(&thread).is_empty());
    }
    if let Some((stream, fetch)) = git {
        assert!(!fetch.is_finished());
        drop(stream);
        assert!(fetch.await?.is_err());
    }
    let result = async {
        assert_eq!(allowed, expected == 1, "frozen hook use");
        before??;
        if matches!(fault, Fault::Package | Fault::Corrupt) {
            assert!(generation.servers[0].is_revoked());
            assert!(e.desktop.plugin_mcp.generations().is_empty());
            assert!(e.check_plugin_mcp(&generation.tools[0]).await.is_err());
        }
        turns(&e, root, expected).await
    }
    .await;
    e.shutdown().await;
    result
}
#[tokio::test]
async fn a1_global_only() -> anyhow::Result<()> {
    exercise(Fault::Global).await
}
#[tokio::test]
async fn a2_peer_disable() -> anyhow::Result<()> {
    exercise(Fault::Package).await
}
#[tokio::test]
async fn b_git_overlap() -> anyhow::Result<()> {
    exercise(Fault::Git).await
}
#[tokio::test]
async fn c_corrupt_state() -> anyhow::Result<()> {
    exercise(Fault::Corrupt).await
}
