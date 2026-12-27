use super::*;
use std::fs;
use tokio::time::timeout;

use crate::plugin_hooks::review_tests::Fixture as Chat;

async fn turns(e: &Arc<Engine>, root: &Path, expected: usize) -> anyhow::Result<()> {
    let main = e.create(root.to_string_lossy().into()).await?.id;
    let input = vec![Input::text("chat")];
    e.start(&main, input.clone()).await?;
    assert_eq!(
        e.frozen_plugin_hooks(&e.read(&main, false).await?).len(),
        expected
    );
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
fn peer(root: &Path) -> anyhow::Result<areal_plugins::Store> {
    areal_plugins::Store::open(root.join("plugins"), root.into(), None)
}

async fn connected(root: &Path) -> anyhow::Result<(Arc<Engine>, Generation)> {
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
    let store = Arc::new(peer(root)?);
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
    Ok((e, generation))
}

async fn exercise(fault: Fault) -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let (e, generation) = connected(root).await?;
    let store = peer(root)?;
    let plugin = &generation.plugin;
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
    let rebuilds = e.desktop.plugins.read().unwrap().rebuilds;
    if matches!(fault, Fault::Package) {
        // 新增诊断改变发布戳，强制扫描构建待发布的非空快照。
        fs::write(root.join("hooks.json"), b"{")?;
    }
    let scanner = e.clone();
    let scan = tokio::spawn(async move { scanner.refresh_plugins().await });
    observed.await?;
    let mut handshake = None;
    let mut git = None;
    match fault {
        Fault::Global => {
            fs::write(root.join("config.toml"), "[features]\nhooks=false")?;
            assert!(store.enabled_component(plugin).is_ok());
        }
        Fault::Package => {
            let (published, blocked) = tokio::sync::oneshot::channel();
            *e.desktop.plugin_mcp.publication_checkpoint.lock().unwrap() = Some(published);
            let engine = e.clone();
            let (id, digest) = (plugin.clone(), generation.digest.clone());
            handshake = Some(tokio::spawn(async move {
                engine.plugin_connection(id, digest, true).await
            }));
            timeout(Duration::from_secs(5), blocked).await??;
            store.configure(plugin, "user", false, store.list()?.revision)?;
        }
        Fault::Corrupt => {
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
    timeout(Duration::from_secs(5), turns(&e, root, expected)).await??;
    let allowed = crate::plugin_hooks::ensure_current(&e, &cell, &hook)
        .await
        .is_ok();
    assert_eq!(allowed, expected == 1, "frozen hook use");
    release.send(()).unwrap();
    let scan = scan.await?;
    match fault {
        Fault::Git => assert!(scan.is_ok(), "{scan:?}"),
        Fault::Corrupt => assert!(scan.is_err()),
        Fault::Global | Fault::Package => {
            assert!(matches!(scan, Err(Error::Conflict)));
            assert!(e.frozen_plugin_hooks(&thread).is_empty());
            assert_eq!(e.desktop.plugins.read().unwrap().rebuilds, rebuilds);
        }
    }
    if let Some((stream, fetch)) = git {
        assert!(!fetch.is_finished());
        drop(stream);
        assert!(fetch.await?.is_err());
    }
    if let Some(handshake) = handshake {
        assert!(matches!(handshake.await?, Err(Error::Conflict)));
        assert_eq!(e.desktop.plugin_mcp.known.read().unwrap().len(), 1);
    }
    if matches!(fault, Fault::Package | Fault::Corrupt) {
        assert!(generation.servers[0].is_revoked());
        assert!(e.desktop.plugin_mcp.generations().is_empty());
    }
    turns(&e, root, expected).await?;
    if matches!(fault, Fault::Package) {
        store.configure(plugin, "user", true, store.list()?.revision)?;
        denied(&e, &generation).await;
        e.refresh_plugins().await?;
        assert_eq!(e.desktop.plugins.read().unwrap().rebuilds, rebuilds + 1);
    }
    e.shutdown().await;
    Ok(())
}

async fn denied(e: &Engine, g: &Generation) {
    let server = &g.servers[0];
    assert!(server.is_revoked());
    assert!(e.check_plugin_mcp(&g.tools[0]).await.is_err());
    assert!(
        e.plugin_server(server.name(), server.generation())
            .await
            .is_err()
    );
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

#[tokio::test]
async fn a2_draining_server_cannot_revive_after_peer_toggle() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let (e, old) = connected(dir.path()).await?;
    let store = peer(dir.path())?;
    let manager = &e.desktop.plugin_mcp;
    // 显式重连后旧代仍供已冻结的请求使用。持有清理锁模拟另一连接正在排空。
    e.plugin_connection(old.plugin.clone(), old.digest.clone(), true)
        .await?;
    let live = manager.generations().pop().unwrap();
    let server = &old.servers[0];
    assert_ne!(server.generation(), live.servers[0].generation());
    e.check_plugin_mcp(&old.tools[0]).await?;
    e.plugin_server(server.name(), server.generation()).await?;
    let owners = manager.owners.lock().await;
    let toggle = |enabled| {
        store.configure_component(
            &old.plugin,
            &areal_plugins::PluginComponentId::McpServer {
                id: server.name().into(),
            },
            enabled,
            store.list()?.revision,
            &old.digest,
        )
    };
    toggle(false)?;
    e.admit_plugins().await?;
    assert!(server.is_revoked() && live.servers[0].is_revoked());
    toggle(true)?;
    timeout(Duration::from_secs(2), denied(&e, &old)).await?;
    timeout(Duration::from_secs(2), denied(&e, &live)).await?;
    drop(owners);
    e.shutdown().await;
    Ok(())
}

#[tokio::test]
async fn mid_turn_tool_fences_before_teardown() -> anyhow::Result<()> {
    // 独立于准入测试，确保每次都是工具入口先观察到变化。
    for fault in [Fault::Global, Fault::Package, Fault::Corrupt] {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let (e, g) = connected(root).await?;
        let store = peer(root)?;
        let owners = e.desktop.plugin_mcp.owners.lock().await;
        match fault {
            Fault::Global => fs::write(root.join("config.toml"), "[features]\nhooks=false")?,
            Fault::Package => {
                store.configure(&g.plugin, "user", false, store.list()?.revision)?;
            }
            Fault::Corrupt => fs::write(root.join("plugins/state.json"), b"{")?,
            Fault::Git => unreachable!(),
        }
        assert!(!g.servers[0].is_revoked());
        let allowed = timeout(Duration::from_secs(2), e.check_plugin_mcp(&g.tools[0]))
            .await?
            .is_ok();
        assert_eq!(allowed, matches!(fault, Fault::Global));
        assert_eq!(g.servers[0].is_revoked(), !allowed);
        drop(owners);
        e.shutdown().await;
    }
    Ok(())
}

#[tokio::test]
async fn mid_turn_resource_fences_changed_configuration() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let (e, g) = connected(dir.path()).await?;
    let store = peer(dir.path())?;
    let server = &g.servers[0];
    store.configure_user_values(
        &g.plugin,
        store.list()?.revision,
        &g.digest,
        BTreeMap::new(),
    )?;
    assert!(!server.is_revoked());
    assert!(
        e.plugin_server(server.name(), server.generation())
            .await
            .is_err()
    );
    denied(&e, &g).await;
    e.shutdown().await;
    Ok(())
}
