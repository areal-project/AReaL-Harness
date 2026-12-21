use super::*;
use areal_engine::{desktop::PreparedModelConfiguration, tools::RuntimeConfig};
use areal_protocol::desktop::AppliedModelConfiguration;
use areal_runtime_client::Client;
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::Notify,
};

struct RuntimeProbe {
    client: Arc<Client>,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    observations: Arc<AtomicUsize>,
    peer: tokio::task::JoinHandle<()>,
}
impl RuntimeProbe {
    async fn new(stop: &'static str) -> Self {
        let (pipe, peer) = tokio::io::duplex(128 * 1024);
        let (read, write) = tokio::io::split(pipe);
        let (r, mut w) = tokio::io::split(peer);
        let entered = Arc::new(Notify::new());
        let release = Arc::new(Notify::new());
        let observations = Arc::new(AtomicUsize::new(0));
        let peer = tokio::spawn({
            let (entered, release, count) =
                (entered.clone(), release.clone(), observations.clone());
            async move {
                let mut lines = BufReader::new(r).lines();
                while let Some(line) = lines.next_line().await.unwrap() {
                    let req: Value = serde_json::from_str(&line).unwrap();
                    let method = req["method"].as_str().unwrap();
                    if method == stop && count.fetch_add(1, Ordering::SeqCst) == 0 {
                        entered.notify_one();
                        release.notified().await;
                    }
                    let scope = json!({"scopeId":"root","parentScopeId":null,"state":"active","owner":{"taskId":"fixture"},"readRoots":[],"writeRoots":[],"network":"deny","limits":{"wallTimeMs":30000,"outputBytes":8388608,"maxProcesses":4},"activeProcesses":0,"outputBytes":0,"cleanupError":null});
                    let result = match method {
                        "connection.open" => {
                            json!({"protocolVersion":"areal.runtime.v0","runtimeEpoch":"fixture","connectionId":"fixture","rootScopeId":"root","capabilities":{"methods":["fs.execute"]}})
                        }
                        "runtime.status" => json!({"activeProcesses":0}),
                        "scope.get" | "scope.create" | "scope.revoke" => scope,
                        "scope.waitClosed" => {
                            let mut closed = scope;
                            closed["state"] = json!("closed");
                            closed
                        }
                        "connection.close" => json!({"closed":true}),
                        other => panic!("unexpected Runtime method {other}"),
                    };
                    w.write_all(
                        format!("{}\n", json!({"id":req["id"],"result":result})).as_bytes(),
                    )
                    .await
                    .unwrap();
                    if method == "connection.close" {
                        break;
                    }
                }
            }
        });
        Self {
            client: Client::connect(read, write).await.unwrap(),
            entered,
            release,
            observations,
            peer,
        }
    }
    async fn close(self) {
        self.client.shutdown().await.unwrap();
        self.peer.await.unwrap();
    }
}

fn reload(
    e: Arc<Engine>,
    model: Arc<Controlled>,
) -> tokio::task::JoinHandle<areal_engine::Result<Value>> {
    tokio::spawn(async move {
        e.apply_configured_models(
            AppliedModelConfiguration {
                revision: "old".into(),
                sequence: 1,
            },
            PreparedModelConfiguration {
                catalog: Default::default(),
                credentials: Default::default(),
                default_revision: "new".into(),
                default_model: model,
                default_name: "new".into(),
                default_parameters: Default::default(),
                archive: Default::default(),
                status: json!({"applied":{"revision":"new","sequence":2}}),
            },
        )
        .await
    })
}

async fn scenario(strategy: &'static str, method: &'static str, compete: bool) {
    let runtime = RuntimeProbe::new(method).await;
    let home = tempfile::tempdir().unwrap();
    let ws = tempfile::tempdir().unwrap();
    let (entered, _events) = mpsc::unbounded_channel();
    let model = Arc::new(Controlled {
        entered,
        calls: AtomicUsize::new(0),
    });
    let e = Engine::open_with_runtime(
        home.path(),
        model.clone(),
        Limits::default(),
        RuntimeConfig {
            client: runtime.client.clone(),
            workspace: ws.path().to_owned(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )
    .unwrap();
    let b = e.create(ws.path().display().to_string()).await.unwrap().id;
    let old = json!({"applied":{"revision":"old","sequence":1}});
    e.set_configuration_status(old.clone()).await;
    let operation = if strategy == "reload" {
        reload(e.clone(), model)
    } else {
        tokio::spawn({
            let e = e.clone();
            async move {
                let policy = match strategy {
                    "expiredRotation" => "runtimeRotation",
                    "explicitWhileInspecting" => "ifIdle",
                    policy => policy,
                };
                e.drain(policy.into(), 0).await
            }
        })
    };
    let guard = Duration::from_secs(2);
    tokio::time::timeout(guard, runtime.entered.notified())
        .await
        .expect("target RPC reached");
    if compete {
        // 在旧空闲证据到达之前，B 必须能完成整个 Turn，才足以证明不是再扫一次 activeTurns。
        tokio::time::timeout(guard, e.start(&b, vec![Input::text("independent")]))
            .await
            .expect("B admission blocked on unrelated Runtime query")
            .unwrap();
        assert_eq!(settled(&e, &b).await.turns[0].status, TurnStatus::Completed);
    }
    assert!(
        !operation.is_finished(),
        "the targeted Runtime observation did not remain paused"
    );
    if strategy == "expiredRotation" {
        tokio::time::pause();
        tokio::time::advance(Duration::from_millis(2100)).await;
        tokio::time::resume();
    }
    let stop = if strategy == "explicitWhileInspecting" {
        let mut events = e.subscribe(&b).await.unwrap();
        let stop = tokio::spawn({
            let e = e.clone();
            async move { e.drain("wait".into(), 0).await }
        });
        tokio::time::timeout(guard, async {
            while events.recv().await.unwrap()["method"] != "areal/server/draining" {}
        })
        .await
        .expect("explicit drain must close admission while conditional inspection waits");
        assert!(matches!(
            e.start(&b, vec![Input::text("after explicit fence")]).await,
            Err(areal_engine::Error::Closed)
        ));
        Some(stop)
    } else {
        None
    };
    runtime.release.notify_one();
    let result = tokio::time::timeout(guard, operation)
        .await
        .unwrap()
        .unwrap();
    match (strategy, compete) {
        ("reload", true) => {
            assert!(
                result
                    .unwrap_err()
                    .to_string()
                    .contains("MODEL_CONFIGURATION_BUSY")
            );
            assert_eq!(e.model_configuration_status(), old);
        }
        ("reload", false) => {
            assert_eq!(result.unwrap()["applied"]["revision"], "new");
            assert_eq!(
                runtime.observations.load(Ordering::SeqCst),
                1,
                "reload must not repeat the Runtime audit under admission"
            );
        }
        ("ifIdle", true) => assert!(matches!(result, Err(areal_engine::Error::Rejected(_)))),
        ("runtimeRotation", true) => {
            let open = result.unwrap();
            assert_eq!(open["draining"], false);
            assert_eq!(open["acceptingWork"], true);
        }
        ("runtimeRotation", false) => {
            let result = result.unwrap();
            assert_eq!(result["draining"], true);
            assert_eq!(result["restartSafe"], true);
            assert_eq!(runtime.observations.load(Ordering::SeqCst), 1);
        }
        ("expiredRotation", false) => {
            assert_eq!(result.unwrap()["draining"], false);
        }
        ("explicitWhileInspecting", false) => {
            assert!(matches!(result, Err(areal_engine::Error::Rejected(_))));
            assert_eq!(stop.unwrap().await.unwrap().unwrap()["draining"], true);
        }
        _ => unreachable!(),
    }
    if compete {
        assert_eq!(e.server_status().await["acceptingWork"], true);
    }
    e.shutdown().await;
    runtime.close().await;
}

#[tokio::test]
async fn stale_idle_evidence_cannot_reload_or_close_admission_after_an_intervening_turn() {
    for strategy in ["ifIdle", "reload", "runtimeRotation"] {
        for method in ["runtime.status", "scope.get"] {
            scenario(strategy, method, true).await;
        }
    }
}

#[tokio::test]
async fn clean_reload_observes_each_runtime_method_only_once() {
    for method in ["runtime.status", "scope.get"] {
        scenario("reload", method, false).await;
    }
}

#[tokio::test]
async fn rotation_replies_with_its_own_fence_and_never_closes_on_late_evidence() {
    for strategy in [
        "runtimeRotation",
        "expiredRotation",
        "explicitWhileInspecting",
    ] {
        scenario(strategy, "scope.get", false).await;
    }
}

#[tokio::test]
async fn turn_wins_against_stale_automatic_probe_and_explicit_rotation() {
    let runtime = RuntimeProbe::new("runtime.status").await;
    let store = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (entered, mut events) = mpsc::unbounded_channel();
    let engine = Engine::open_with_runtime(
        store.path(),
        Arc::new(Controlled {
            entered,
            calls: AtomicUsize::new(0),
        }),
        Limits::default(),
        RuntimeConfig {
            client: runtime.client.clone(),
            workspace: workspace.path().to_owned(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        },
    )
    .unwrap();
    let thread = engine
        .create(workspace.path().display().to_string())
        .await
        .unwrap();
    let deadline = Duration::from_secs(5);
    // 自动巡检先进入盘点。显式维护与新 Turn 在旧 Runtime 响应返回前到达。
    let automatic = tokio::spawn({
        let engine = engine.clone();
        async move { engine.server_status().await }
    });
    tokio::time::timeout(deadline, runtime.entered.notified())
        .await
        .unwrap();
    let explicit = tokio::spawn({
        let engine = engine.clone();
        async move { engine.drain("runtimeRotation".into(), 0).await }
    });
    tokio::task::yield_now().await;
    tokio::time::timeout(
        deadline,
        engine.start(&thread.id, vec![Input::text("hold")]),
    )
    .await
    .unwrap()
    .unwrap();
    assert!(!automatic.is_finished());
    assert!(!explicit.is_finished());
    runtime.release.notify_one();
    let _probe = automatic.await.unwrap();
    let blocked = explicit.await.unwrap().unwrap();
    assert_eq!(blocked["draining"], false);
    assert_eq!(blocked["capacity"]["activeTurns"], 1);
    tokio::time::timeout(deadline, events.recv())
        .await
        .unwrap()
        .unwrap();
    // 即使旧巡检仍认为可以轮换，真正关闭准入时也必须再验证。
    let retry = engine.drain("runtimeRotation".into(), 0).await.unwrap();
    assert_eq!(retry["draining"], false);
    assert_eq!(retry["acceptingWork"], true);
    engine.shutdown().await;
    runtime.close().await;
}
