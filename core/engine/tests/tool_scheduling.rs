use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelEvent, ModelStream, ToolCall},
    tools::{HookDefinition, HookEvent, RuntimeConfig, ToolExtensions, ToolPolicy},
};
use areal_protocol::{Input, Item, ToolOutcome, TurnStatus};
use areal_runtime_client::Client;
use async_trait::async_trait;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::{Mutex, Notify, mpsc, oneshot},
};
use tokio_util::sync::CancellationToken;

struct BatchModel {
    calls: Vec<ToolCall>,
    sequential: bool,
    requests: AtomicUsize,
    input_bytes: AtomicUsize,
    expected_results: AtomicUsize,
    received: Mutex<Vec<Message>>,
    declarations: Mutex<Vec<Value>>,
}

#[async_trait]
impl Model for BatchModel {
    fn name(&self) -> &str {
        "tool-scheduling-fixture"
    }

    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        unreachable!()
    }

    async fn chat(
        &self,
        messages: Vec<Message>,
        definitions: Vec<Value>,
    ) -> anyhow::Result<ModelStream> {
        let logical_messages: Vec<_> = messages
            .iter()
            .map(|m| {
                json!({
                    "role":m.role,"content":m.text_content(),"toolCalls":m.tool_calls,
                    "toolCallId":m.tool_call_id,"providerContext":m.provider_context,
                })
            })
            .collect();
        self.input_bytes.fetch_add(
            serde_json::to_vec(&json!({"messages":logical_messages,"tools":definitions}))?.len(),
            Ordering::SeqCst,
        );
        *self.received.lock().await = messages.clone();
        *self.declarations.lock().await = definitions;
        let round = self.requests.fetch_add(1, Ordering::SeqCst);
        if round == 0 && !self.calls.is_empty() {
            return Ok(Box::pin(futures_util::stream::iter(
                self.calls
                    .clone()
                    .into_iter()
                    .take(if self.sequential { 1 } else { self.calls.len() })
                    .map(ModelEvent::ToolCall)
                    .map(Ok),
            )));
        }
        if self.sequential && round == 1 {
            let observed = messages.iter().find(|m| m.role == "tool").unwrap();
            let data: Value = serde_json::from_str(&observed.text_content())?;
            let mut next = self.calls[1].clone();
            next.arguments = json!({"path":data["text"]}).to_string();
            return Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::ToolCall(next),
            )])));
        }
        let expected = self.expected_results.load(Ordering::SeqCst);
        let results: Vec<_> = messages.iter().filter(|m| m.role == "tool").collect();
        assert_eq!(results.len(), expected);
        let advertised: Vec<_> = messages.iter().flat_map(|m| &m.tool_calls).collect();
        assert_eq!(advertised.len(), expected);
        for ((call, advertised), result) in self.calls.iter().zip(advertised).zip(results) {
            assert_eq!(advertised["id"], call.id);
            assert_eq!(result.tool_call_id.as_deref(), Some(call.id.as_str()));
            if matches!(call.name.as_str(), "tool_program" | "edit_files") {
                continue;
            }
            let value: Value = serde_json::from_str(&result.text_content())?;
            let arguments: Value = serde_json::from_str(&call.arguments)?;
            assert_eq!(value["path"], arguments["path"]);
            if call.name == "fs_read" {
                assert_eq!(value["text"], arguments["path"]);
                assert!(value["fileVersion"].as_str().unwrap().starts_with('v'));
            }
        }
        Ok(Box::pin(futures_util::stream::iter([Ok(
            ModelEvent::text("all results observed"),
        )])))
    }
}

struct Pending {
    request: Value,
    release: oneshot::Sender<Value>,
}

impl Pending {
    fn path(&self) -> &str {
        self.request["params"]["command"]["path"].as_str().unwrap()
    }

    fn succeed(self) {
        let path = self.path().to_owned();
        let mut result = json!({"path":path,"sha256":"a".repeat(64),"size":3});
        if self.request["params"]["command"]["kind"] == "read" {
            result["dataBase64"] = json!(STANDARD.encode(path));
        }
        self.release.send(json!({"result":result})).unwrap();
    }

    fn unknown(self) {
        self.release
            .send(json!({"error":{"code":"UNAVAILABLE","message":"fixture unknown result"}}))
            .unwrap();
    }
}

struct Runtime {
    client: Arc<Client>,
    seen: mpsc::UnboundedReceiver<Pending>,
    scopes: Arc<AtomicUsize>,
    closed: Arc<AtomicUsize>,
    task: tokio::task::JoinHandle<()>,
}

async fn bounded<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(10), future)
        .await
        .expect("tool scheduling fixture stalled")
}

impl Runtime {
    async fn next(&mut self) -> Pending {
        bounded(self.seen.recv()).await.unwrap()
    }

    async fn pair(&mut self, left: &str, right: &str) -> (Pending, Pending) {
        let first = self.next().await;
        let second = self.next().await;
        let pair = if first.path().ends_with(left) {
            (first, second)
        } else {
            (second, first)
        };
        assert!(pair.0.path().ends_with(left) && pair.1.path().ends_with(right));
        pair
    }

    async fn assert_no_dispatch(&mut self) {
        assert!(
            tokio::time::timeout(Duration::from_millis(60), self.seen.recv())
                .await
                .is_err(),
            "a tool crossed an unsettled serial barrier"
        );
    }
}

async fn runtime(data: &Path) -> Runtime {
    let (client_pipe, peer) = tokio::io::duplex(256 * 1024);
    let (read, write) = tokio::io::split(client_pipe);
    let (peer_read, peer_write) = tokio::io::split(peer);
    let writer = Arc::new(Mutex::new(peer_write));
    let (seen, received) = mpsc::unbounded_channel();
    let scopes = Arc::new(AtomicUsize::new(0));
    let closed = Arc::new(AtomicUsize::new(0));
    let created = scopes.clone();
    let cleaned = closed.clone();
    let data = data.to_owned();
    let task = tokio::spawn(async move {
        let mut lines = BufReader::new(peer_read).lines();
        let pending = Arc::new(AtomicUsize::new(0));
        let changed = Arc::new(Notify::new());
        let revoked = CancellationToken::new();
        let epoch = uuid::Uuid::new_v4().to_string();
        let root = format!("{epoch}:scope:{}", uuid::Uuid::new_v4());
        let scope = json!({"scopeId":root,"parentScopeId":null,"state":"active","owner":{"taskId":"fixture"},"readRoots":["workspace://repo"],"writeRoots":["workspace://repo"],"network":"deny","limits":{"wallTimeMs":30000,"outputBytes":8388608,"maxProcesses":4},"activeProcesses":0,"outputBytes":0,"cleanupError":null});
        while let Some(line) = lines.next_line().await.unwrap() {
            let request: Value = serde_json::from_str(&line).unwrap();
            let method = request["method"].as_str().unwrap();
            if method == "fs.execute" {
                // 每个并发请求都必须已经有独立的持久化意图，不能只核对最后一项。
                let journaled = request["params"]["command"]["kind"] == "readForHistory"
                    || std::fs::read_dir(&data).unwrap().any(|entry| {
                        let path = entry.unwrap().path();
                        if path.extension().is_none_or(|extension| extension != "json") {
                            return false;
                        }
                        let record: Value =
                            serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
                        record["thread"]["turns"][0]["items"]
                            .as_array()
                            .is_some_and(|items| {
                                items.iter().any(|item| {
                                    item["execution"]["operationId"]
                                        == request["params"]["operationId"]
                                        && item["execution"]["outcome"] == "running"
                                })
                            })
                    });
                assert!(journaled, "Runtime submission preceded its durable intent");
                let (release, ready) = oneshot::channel();
                pending.fetch_add(1, Ordering::SeqCst);
                seen.send(Pending {
                    request: request.clone(),
                    release,
                })
                .unwrap();
                let writer = writer.clone();
                let pending = pending.clone();
                let changed = changed.clone();
                let revoked = revoked.clone();
                tokio::spawn(async move {
                    let mut response = tokio::select! {
                        result = ready => result.unwrap_or_else(|_|json!({"error":{"code":"UNAVAILABLE","message":"fixture gate dropped"}})),
                        _ = revoked.cancelled() => json!({"error":{"code":"UNAVAILABLE","message":"fixture scope revoked"}}),
                    };
                    response["id"] = request["id"].clone();
                    writer
                        .lock()
                        .await
                        .write_all(format!("{response}\n").as_bytes())
                        .await
                        .unwrap();
                    pending.fetch_sub(1, Ordering::SeqCst);
                    changed.notify_one();
                });
                continue;
            }
            let result = match method {
                "connection.open" => {
                    json!({"protocolVersion":"areal.runtime.v0","runtimeEpoch":epoch,"connectionId":"fixture","rootScopeId":root,"capabilities":{"methods":["scope.check","fs.execute"]}})
                }
                "scope.check" => json!({"available":true}),
                "scope.get" => scope.clone(),
                "scope.create" => {
                    created.fetch_add(1, Ordering::SeqCst);
                    scope.clone()
                }
                "scope.revoke" => {
                    revoked.cancel();
                    scope.clone()
                }
                "scope.waitClosed" => {
                    while pending.load(Ordering::SeqCst) != 0 {
                        changed.notified().await;
                    }
                    cleaned.fetch_add(1, Ordering::SeqCst);
                    let mut result = scope.clone();
                    result["state"] = json!("closed");
                    result
                }
                "connection.close" => json!({"closed":true}),
                _ => panic!("unexpected Runtime method {method}"),
            };
            writer
                .lock()
                .await
                .write_all(format!("{}\n", json!({"id":request["id"],"result":result})).as_bytes())
                .await
                .unwrap();
            if method == "connection.close" {
                break;
            }
        }
    });
    Runtime {
        client: Client::connect(read, write).await.unwrap(),
        seen: received,
        scopes,
        closed,
        task,
    }
}

fn call(name: &str, path: &str) -> ToolCall {
    let arguments = if name == "fs_create" {
        json!({"path":format!("workspace://repo/{path}"),"text":"new"})
    } else {
        json!({"path":format!("workspace://repo/{path}")})
    };
    ToolCall {
        id: path.into(),
        name: name.into(),
        arguments: arguments.to_string(),
    }
}

#[path = "tool_scheduling/admission.rs"]
mod admission;

async fn open(
    dir: &Path,
    calls: Vec<ToolCall>,
    limits: Limits,
    extensions: ToolExtensions,
) -> (Arc<Engine>, Arc<BatchModel>, Runtime, String, String) {
    open_with_mode(dir, calls, limits, extensions, false).await
}

async fn open_with_mode(
    dir: &Path,
    calls: Vec<ToolCall>,
    limits: Limits,
    extensions: ToolExtensions,
    sequential: bool,
) -> (Arc<Engine>, Arc<BatchModel>, Runtime, String, String) {
    let data = dir.join("data");
    let workspace = dir.join("workspace");
    std::fs::create_dir(&workspace).unwrap();
    let runtime = runtime(&data).await;
    let model = Arc::new(BatchModel {
        expected_results: AtomicUsize::new(calls.len()),
        received: Mutex::new(Vec::new()),
        declarations: Mutex::new(Vec::new()),
        calls,
        sequential,
        requests: AtomicUsize::new(0),
        input_bytes: AtomicUsize::new(0),
    });
    let engine = Engine::open_with_extensions(
        &data,
        model.clone(),
        limits,
        Some(RuntimeConfig {
            client: runtime.client.clone(),
            workspace: workspace.clone(),
            writable: true,
            command_scope: None,
            command_scratch: None,
        }),
        extensions,
    )
    .unwrap();
    let thread = engine
        .create(workspace.to_str().unwrap().into())
        .await
        .unwrap();
    let turn = engine
        .start(&thread.id, vec![Input::text("inspect files")])
        .await
        .unwrap();
    (engine, model, runtime, thread.id, turn.id)
}

fn parallel() -> ToolExtensions {
    ToolExtensions {
        policy: ToolPolicy {
            parallel_read_calls: 2,
            ..Default::default()
        },
        ..Default::default()
    }
}

async fn close(engine: Arc<Engine>, runtime: Runtime) {
    engine.shutdown().await;
    runtime.client.shutdown().await.unwrap();
    bounded(runtime.task).await.unwrap();
}

#[tokio::test]
async fn reads_overlap_without_reordering_history_or_crossing_write_barriers() {
    let dir = tempfile::tempdir().unwrap();
    let calls = vec![
        call("fs_read", "a"),
        call("fs_read", "b"),
        call("fs_create", "c"),
        call("fs_stat", "d"),
        call("fs_stat", "e"),
    ];
    let (engine, model, mut runtime, thread, _) =
        open(dir.path(), calls, Limits::default(), parallel()).await;
    let (a, b) = runtime.pair("/a", "/b").await;
    b.succeed();
    runtime.assert_no_dispatch().await;
    a.succeed();
    let write = runtime.next().await;
    assert!(write.path().ends_with("/c"));
    runtime.assert_no_dispatch().await;
    write.succeed();
    let (d, e) = runtime.pair("/d", "/e").await;
    e.succeed();
    d.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    assert_eq!(model.requests.load(Ordering::SeqCst), 2);
    // All calls share one authority/base pair for the Turn.
    assert_eq!(runtime.scopes.load(Ordering::SeqCst), 2);
    assert_eq!(runtime.closed.load(Ordering::SeqCst), 1);
    let ids: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            Item::DynamicToolCall {
                call_id, execution, ..
            } => {
                assert_eq!(execution.outcome, ToolOutcome::Succeeded);
                Some(call_id.as_str())
            }
            _ => None,
        })
        .collect();
    assert_eq!(ids, ["a", "b", "c", "d", "e"]);
    close(engine, runtime).await;
}

#[tokio::test]
async fn safe_reads_refill_a_free_slot_before_the_slowest_read_finishes() {
    let dir = tempfile::tempdir().unwrap();
    let calls = vec![
        call("fs_stat", "a"),
        call("fs_stat", "b"),
        call("fs_stat", "c"),
        call("fs_stat", "d"),
        call("fs_create", "e"),
    ];
    let (engine, _, mut runtime, thread, _) =
        open(dir.path(), calls, Limits::default(), parallel()).await;
    let (a, b) = runtime.pair("/a", "/b").await;
    runtime.assert_no_dispatch().await;
    b.succeed();
    let c = runtime.next().await;
    assert!(c.path().ends_with("/c"));
    runtime.assert_no_dispatch().await;
    c.succeed();
    let d = runtime.next().await;
    assert!(d.path().ends_with("/d"));
    d.succeed();
    runtime.assert_no_dispatch().await;
    a.succeed();
    let write = runtime.next().await;
    assert!(write.path().ends_with("/e"));
    write.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    let ids: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            Item::DynamicToolCall { call_id, .. } => Some(call_id.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(ids, ["a", "b", "c", "d", "e"]);
    close(engine, runtime).await;
}

#[tokio::test]
async fn default_width_narrow_output_and_matching_hooks_keep_serial_execution() {
    for case in 0..3 {
        let dir = tempfile::tempdir().unwrap();
        let mut extensions = parallel();
        let mut limits = Limits::default();
        match case {
            0 => extensions = ToolExtensions::default(),
            1 => limits.max_output_bytes = 1_000_000,
            _ => extensions.hooks.push(HookDefinition {
                name: "matching".into(),
                event: HookEvent::PostToolUseFailure,
                matcher: "*".into(),
                argv: vec!["/bin/true".into()],
                timeout_ms: 1000,
            }),
        }
        let (engine, _, mut runtime, thread, _) = open(
            dir.path(),
            vec![call("fs_stat", "a"), call("fs_stat", "b")],
            limits,
            extensions,
        )
        .await;
        let first = runtime.next().await;
        runtime.assert_no_dispatch().await;
        first.succeed();
        runtime.next().await.succeed();
        assert_eq!(
            bounded(engine.wait(&thread)).await.unwrap().turns[0].status,
            TurnStatus::Completed
        );
        close(engine, runtime).await;
    }
}

#[tokio::test]
async fn repeat_gate_overlaps_distinct_reads_but_settles_duplicates_before_dispatching_the_tail() {
    for nested in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let mut policy = if nested { program_policy() } else { parallel() };
        policy.policy.parallel_read_calls = 4;
        let calls = if nested {
            vec![program(
                r#"readBatch(["a","b","a","a","tail"].map(p => ({tool:"fs_stat",args:{path:"workspace://repo/"+p}})))"#,
            )]
        } else {
            ["a", "b", "a", "a", "tail"]
                .into_iter()
                .enumerate()
                .map(|(i, path)| {
                    let mut c = call("fs_stat", path);
                    c.id = format!("read-{i}");
                    if i == 2 {
                        c.arguments = format!("  {}  ", c.arguments);
                    }
                    c
                })
                .collect()
        };
        let (engine, _, mut runtime, thread, _) = open(
            dir.path(),
            calls,
            Limits {
                max_repeated_tool_failures: 1,
                ..Limits::default()
            },
            policy,
        )
        .await;
        let (a, b) = runtime.pair("/a", "/b").await;
        b.succeed();
        runtime.assert_no_dispatch().await;
        a.release
            .send(json!({"error":{"code":"NOT_FOUND","message":"fixture absent"}}))
            .unwrap();
        let done = bounded(engine.wait(&thread)).await.unwrap();
        assert_eq!(done.turns[0].status, TurnStatus::Failed);
        let leaves: Vec<_> = done.turns[0]
            .items
            .iter()
            .filter_map(|i| match i {
                Item::DynamicToolCall {
                    tool, execution, ..
                } if tool == "fs_stat" => Some((
                    execution.outcome.clone(),
                    execution.backend.as_deref().unwrap(),
                )),
                _ => None,
            })
            .collect();
        assert_eq!(
            leaves,
            [
                (ToolOutcome::Failed, "runtime"),
                (ToolOutcome::Succeeded, "runtime"),
                (ToolOutcome::Failed, "core"),
                (ToolOutcome::Failed, "core")
            ]
        );
        assert!(runtime.seen.try_recv().is_err());
        close(engine, runtime).await;
    }
}

#[tokio::test]
async fn finite_output_reserves_receipts_and_reuses_settled_capacity_for_parallel_reads() {
    let dir = tempfile::tempdir().unwrap();
    let limits = Limits {
        max_output_bytes: 16 * 1024 * 1024,
        ..Limits::default()
    };
    let (engine, _, mut runtime, thread, _) = open(
        dir.path(),
        vec![
            call("fs_stat", "a"),
            call("fs_stat", "b"),
            call("fs_stat", "c"),
        ],
        limits,
        parallel(),
    )
    .await;
    let first = runtime.next().await;
    let second = runtime.next().await;
    runtime.assert_no_dispatch().await;
    second.succeed();
    let replacement = runtime.next().await;
    assert!(replacement.path().ends_with("/c"));
    first.succeed();
    replacement.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    let bytes = done.turns[0]
        .items
        .iter()
        .filter(|item| matches!(item, Item::DynamicToolCall { .. }))
        .map(|item| serde_json::to_vec(item).unwrap().len())
        .sum::<usize>();
    assert!(bytes < 16 * 1024 * 1024);
    close(engine, runtime).await;
}

#[tokio::test]
async fn finite_parallel_budget_keeps_settled_results_and_does_not_admit_unaffordable_reads() {
    let dir = tempfile::tempdir().unwrap();
    let limits = Limits {
        max_output_bytes: 60 * 1024,
        ..Limits::default()
    };
    let mut unaffordable = call("fs_stat", &"unexecuted".repeat(2 * 1024));
    unaffordable.id = "unexecuted".into();
    let (engine, model, mut runtime, thread, _) = open(
        dir.path(),
        vec![call("fs_stat", "a"), call("fs_stat", "b"), unaffordable],
        limits,
        parallel(),
    )
    .await;
    model.expected_results.store(2, Ordering::SeqCst);
    let first = runtime.next().await;
    runtime.assert_no_dispatch().await;
    first.succeed();
    runtime.next().await.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    let calls = done.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            Item::DynamicToolCall {
                call_id, execution, ..
            } => {
                assert_eq!(execution.outcome, ToolOutcome::Succeeded);
                Some(call_id.as_str())
            }
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(calls, ["a", "b"]);
    assert_eq!(model.requests.load(Ordering::SeqCst), 2);
    close(engine, runtime).await;
}

#[tokio::test]
async fn an_unmatched_write_hook_does_not_serialize_trusted_reads() {
    let dir = tempfile::tempdir().unwrap();
    let mut extensions = parallel();
    extensions.hooks.push(HookDefinition {
        name: "write-only".into(),
        event: HookEvent::PreToolUse,
        matcher: "fs_create".into(),
        argv: vec!["/bin/true".into()],
        timeout_ms: 1000,
    });
    let (engine, _, mut runtime, thread, _) = open(
        dir.path(),
        vec![call("fs_stat", "a"), call("fs_stat", "b")],
        Limits::default(),
        extensions,
    )
    .await;
    let (a, b) = runtime.pair("/a", "/b").await;
    b.succeed();
    a.succeed();
    assert_eq!(
        bounded(engine.wait(&thread)).await.unwrap().turns[0].status,
        TurnStatus::Completed
    );
    close(engine, runtime).await;
}

#[tokio::test]
async fn unknown_waits_for_other_inflight_reads_and_never_dispatches_the_following_write() {
    for max_output_bytes in [0, 16 * 1024 * 1024] {
        let dir = tempfile::tempdir().unwrap();
        let (engine, model, mut runtime, thread, _) = open(
            dir.path(),
            vec![
                call("fs_stat", "a"),
                call("fs_stat", "b"),
                call("fs_stat", "c"),
                call("fs_create", "d"),
            ],
            Limits {
                max_output_bytes,
                ..Limits::default()
            },
            parallel(),
        )
        .await;
        let (first, second) = runtime.pair("/a", "/b").await;
        second.unknown();
        runtime.assert_no_dispatch().await;
        first.succeed();
        let done = bounded(engine.wait(&thread)).await.unwrap();
        assert_eq!(done.turns[0].status, TurnStatus::Failed);
        let outcomes: Vec<_> = done.turns[0]
            .items
            .iter()
            .filter_map(|item| match item {
                Item::DynamicToolCall { execution, .. } => Some(execution.outcome.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(outcomes, [ToolOutcome::Succeeded, ToolOutcome::Unknown]);
        assert_eq!(model.requests.load(Ordering::SeqCst), 1);
        assert!(runtime.seen.try_recv().is_err());
        close(engine, runtime).await;
    }
}

#[tokio::test]
async fn cancellation_settles_all_parallel_reads_before_scope_cleanup_without_replay() {
    for max_output_bytes in [0, 16 * 1024 * 1024] {
        let dir = tempfile::tempdir().unwrap();
        let (engine, model, mut runtime, thread, turn) = open(
            dir.path(),
            vec![
                call("fs_stat", "a"),
                call("fs_stat", "b"),
                call("fs_stat", "c"),
            ],
            Limits {
                max_output_bytes,
                ..Limits::default()
            },
            parallel(),
        )
        .await;
        let _first = runtime.next().await;
        let _second = runtime.next().await;
        engine.interrupt(&thread, &turn).await.unwrap();
        let done = bounded(engine.wait(&thread)).await.unwrap();
        assert_eq!(done.turns[0].status, TurnStatus::Interrupted);
        let outcomes: Vec<_> = done.turns[0]
            .items
            .iter()
            .filter_map(|item| match item {
                Item::DynamicToolCall { execution, .. } => Some(execution.outcome.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(outcomes, [ToolOutcome::Cancelled, ToolOutcome::Cancelled]);
        assert_eq!(runtime.closed.load(Ordering::SeqCst), 1);
        assert_eq!(model.requests.load(Ordering::SeqCst), 1);
        assert!(runtime.seen.try_recv().is_err());
        close(engine, runtime).await;
    }
}

fn program(code: &str) -> ToolCall {
    ToolCall {
        id: "program-parent".into(),
        name: "tool_program".into(),
        arguments: json!({"code":code}).to_string(),
    }
}
fn program_policy() -> ToolExtensions {
    ToolExtensions {
        policy: ToolPolicy {
            programmatic_tools: true,
            programmatic_tools_only: true,
            ..Default::default()
        },
        ..Default::default()
    }
}

#[tokio::test]
async fn readable_program_catalog_preserves_direct_and_embedded_contracts() {
    let mut catalogs = Vec::new();
    for only in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let mut extensions = program_policy();
        extensions.policy.compact_tools = true;
        extensions.policy.programmatic_tools_only = only;
        if only {
            extensions.policy.programmatic_direct_tools = vec!["edit_files".into()];
        }
        let (engine, model, runtime, thread, _) = open(
            dir.path(),
            vec![program("text({ready:true});")],
            Limits::default(),
            extensions,
        )
        .await;
        let done = bounded(engine.wait(&thread)).await.unwrap();
        assert_eq!(done.turns[0].status, TurnStatus::Completed);
        catalogs.push(model.declarations.lock().await.clone());
        close(engine, runtime).await;
    }
    let direct = &catalogs[0];
    let composed = &catalogs[1];
    let description = composed
        .iter()
        .find(|d| d["function"]["name"] == "tool_program")
        .unwrap()["function"]["description"]
        .as_str()
        .unwrap();
    let mut embedded = std::collections::BTreeMap::new();
    for section in description.split("\n\n### tools.").skip(1) {
        let (name, rest) = section.split_once('\n').unwrap();
        let (help, schema) = rest.split_once("\nParameters: ").unwrap();
        let schema: Value = serde_json::from_str(schema.lines().next().unwrap()).unwrap();
        assert!(embedded.insert(name, (help, schema)).is_none());
    }
    let mut removed = 0;
    for original in direct.iter().map(|d| &d["function"]) {
        let name = original["name"].as_str().unwrap();
        if name == "tool_program" {
            continue;
        }
        if let Some(visible) = composed.iter().find(|d| d["function"]["name"] == name) {
            assert_eq!(&visible["function"], original);
            assert!(
                !embedded.contains_key(name),
                "direct schema must not be duplicated"
            );
        } else {
            let (help, schema) = embedded
                .get(name)
                .expect("hidden native tool must remain callable");
            assert_eq!(*help, original["description"].as_str().unwrap());
            assert_eq!(*schema, original["parameters"]);
            removed += 1;
        }
    }
    assert_eq!(embedded.len(), removed);
    assert!(removed > 0);
    assert!(
        composed
            .iter()
            .any(|d| d["function"]["name"] == "edit_files")
    );
}

#[tokio::test]
async fn dependent_program_removes_a_model_round_with_identical_native_work_and_budget() {
    let mut costs = Vec::new();
    let mut operations = Vec::new();
    for composed in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let calls = if composed {
            vec![program(
                "const a=await tools.fs_read({path:'workspace://repo/a'}); const b=await tools.fs_stat({path:a.data.text}); text(b);",
            )]
        } else {
            vec![
                ToolCall {
                    id: "read-a".into(),
                    name: "fs_read".into(),
                    arguments: json!({"path":"workspace://repo/a"}).to_string(),
                },
                ToolCall {
                    id: "stat-a".into(),
                    name: "fs_stat".into(),
                    arguments: json!({"path":"workspace://repo/a"}).to_string(),
                },
            ]
        };
        let extensions = ToolExtensions {
            policy: ToolPolicy {
                programmatic_tools: composed,
                ..Default::default()
            },
            ..Default::default()
        };
        let (engine, model, mut runtime, thread, _) =
            open_with_mode(dir.path(), calls, Limits::default(), extensions, !composed).await;
        for _ in 0..2 {
            runtime.next().await.succeed();
        }
        let done = bounded(engine.wait(&thread)).await.unwrap();
        assert_eq!(
            done.turns[0].status,
            TurnStatus::Completed,
            "{:?}",
            done.turns[0].error
        );
        assert!(runtime.seen.try_recv().is_err());
        operations.push(
            done.turns[0]
                .items
                .iter()
                .filter_map(|i| match i {
                    Item::DynamicToolCall {
                        tool,
                        arguments,
                        success,
                        ..
                    } if tool != "tool_program" => {
                        Some((tool.clone(), arguments.clone(), *success))
                    }
                    _ => None,
                })
                .collect::<Vec<_>>(),
        );
        costs.push((
            model.requests.load(Ordering::SeqCst),
            model.input_bytes.load(Ordering::SeqCst),
        ));
        close(engine, runtime).await;
    }
    assert_eq!(operations[0], operations[1]);
    assert_eq!(costs[0].0, 3);
    assert_eq!(costs[1].0, 2);
    assert!(
        costs[1].1 < costs[0].1,
        "include program schema/code overhead in the comparison: {costs:?}"
    );
    eprintln!(
        "same two native operations: sequential requests/inputBytes={:?}; composed={:?}; byte counts are not provider tokens",
        costs[0], costs[1]
    );
}

#[tokio::test]
async fn default_program_archives_large_output_and_finishes_the_same_native_steps_once() {
    let dir = tempfile::tempdir().unwrap();
    let code = "const a=await tools.fs_stat({path:'workspace://repo/a'}); text('evidence '.repeat(4000)); const b=await tools.fs_stat({path:'workspace://repo/b'});text(b);";
    let (engine, model, mut runtime, thread, _) = open(
        dir.path(),
        vec![program(code)],
        Limits::default(),
        ToolExtensions::default(),
    )
    .await;
    let a = runtime.next().await;
    assert!(a.path().ends_with("/a"));
    a.succeed();
    let b = runtime.next().await;
    assert!(b.path().ends_with("/b"));
    b.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(
        done.turns[0].status,
        TurnStatus::Completed,
        "{:?}",
        done.turns[0].error
    );
    assert_eq!(model.requests.load(Ordering::SeqCst), 2);
    let calls: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            Item::DynamicToolCall {
                tool,
                success,
                execution,
                ..
            } => Some((tool, success, execution)),
            _ => None,
        })
        .collect();
    assert_eq!(calls.len(), 3);
    assert!(calls.iter().all(|(_, success, _)| **success == Some(true)));
    assert!(
        calls
            .iter()
            .find(|(name, _, _)| *name == "tool_program")
            .unwrap()
            .2
            .result_snapshot
            .is_some()
    );
    assert!(runtime.seen.try_recv().is_err());
    let messages = model.received.lock().await;
    let result = messages
        .iter()
        .find(|m| m.role == "tool")
        .unwrap()
        .text_content();
    assert!(result.contains("selectedOutputTruncated"));
    assert!(result.contains("read_tool_result"));
    assert!(
        result.len() < 20000,
        "preview must actually reach the model: {}",
        result.len()
    );
    drop(messages);
    let definitions = model.declarations.lock().await;
    assert!(
        definitions
            .iter()
            .any(|d| d["function"]["name"] == "fs_stat")
    );
    let description = definitions
        .iter()
        .find(|d| d["function"]["name"] == "tool_program")
        .unwrap()["function"]["description"]
        .as_str()
        .unwrap();
    assert!(description.contains("fs_stat"));
    assert!(
        !description.contains("\"parameters\""),
        "default catalog must not duplicate schemas"
    );
    drop(definitions);
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_composes_return_values_keeps_journals_and_projects_only_selected_observations() {
    let dir = tempfile::tempdir().unwrap();
    let (engine,model,mut runtime,thread,_)=open(dir.path(),vec![program("const a=await tools.fs_read({path:'workspace://repo/a'}); const b=await tools.fs_stat({path:a.data.text}); text({selected:b.data.size});")],Limits::default(),program_policy()).await;
    let a = runtime.next().await;
    assert!(a.path().ends_with("/a"));
    a.succeed();
    let b = runtime.next().await;
    assert!(b.path().ends_with("/a"));
    b.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    assert_eq!(model.requests.load(Ordering::SeqCst), 2);
    let children:Vec<_>=done.turns[0].items.iter().filter(|i|matches!(i,Item::DynamicToolCall{execution,..} if execution.parent_call_id.as_deref()==Some("program-parent"))).collect();
    assert_eq!(children.len(), 2);
    let messages = model.received.lock().await;
    let results: Vec<_> = messages.iter().filter(|m| m.role == "tool").collect();
    assert_eq!(results.len(), 1);
    assert!(results[0].text_content().contains("selected"));
    assert!(!results[0].text_content().contains("workspace://repo/a"));
    drop(messages);
    let definitions = model.declarations.lock().await;
    assert!(
        definitions
            .iter()
            .any(|d| d["function"]["name"] == "tool_program")
    );
    assert!(
        !definitions
            .iter()
            .any(|d| d["function"]["name"] == "fs_read")
    );
    drop(definitions);
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_unknown_cannot_be_caught_to_submit_another_effect() {
    let dir = tempfile::tempdir().unwrap();
    let (engine,model,mut runtime,thread,_)=open(dir.path(),vec![program("try {await tools.fs_stat({path:'workspace://repo/a'});} catch(e) {} await tools.fs_create({path:'workspace://repo/must-not-exist',text:'x'});")],Limits::default(),program_policy()).await;
    runtime.next().await.unknown();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Failed);
    assert_eq!(model.requests.load(Ordering::SeqCst), 1);
    let outcomes: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter_map(|i| match i {
            Item::DynamicToolCall { execution, .. } => Some(&execution.outcome),
            _ => None,
        })
        .collect();
    assert_eq!(outcomes, vec![&ToolOutcome::Unknown, &ToolOutcome::Unknown]);
    assert!(runtime.seen.try_recv().is_err());
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_cancel_settles_children_and_does_not_replay_tail() {
    let dir = tempfile::tempdir().unwrap();
    let (engine,_,mut runtime,thread,turn)=open(dir.path(),vec![program("await tools.fs_stat({path:'workspace://repo/a'});await tools.fs_create({path:'workspace://repo/tail',text:'x'});")],Limits::default(),program_policy()).await;
    let _pending = runtime.next().await;
    engine.interrupt(&thread, &turn).await.unwrap();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_ne!(done.turns[0].status, TurnStatus::Completed);
    assert!(runtime.seen.try_recv().is_err());
    assert_eq!(runtime.closed.load(Ordering::SeqCst), 1);
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_children_share_tool_budget_and_invalid_arguments_never_dispatch() {
    for invalid in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let code = if invalid {
            "const a=await tools.fs_stat({unexpected:true});text(a);"
        } else {
            "await tools.fs_stat({path:'workspace://repo/a'});await tools.fs_stat({path:'workspace://repo/b'});"
        };
        let limits = Limits {
            max_tool_calls: 2,
            ..Limits::default()
        };
        let (engine, _, mut runtime, thread, _) =
            open(dir.path(), vec![program(code)], limits, program_policy()).await;
        if !invalid {
            runtime.next().await.succeed();
        }
        let done = bounded(engine.wait(&thread)).await.unwrap();
        let children=done.turns[0].items.iter().filter(|i|matches!(i,Item::DynamicToolCall{execution,..} if execution.parent_call_id.is_some())).count();
        assert_eq!(children, 1);
        assert!(runtime.seen.try_recv().is_err());
        close(engine, runtime).await;
    }
}

fn edits(files: Value) -> ToolCall {
    ToolCall {
        id: "batch-parent".into(),
        name: "edit_files".into(),
        arguments: json!({"files":files}).to_string(),
    }
}

#[tokio::test]
async fn oversized_program_input_never_dispatches_an_effect() {
    let dir = tempfile::tempdir().unwrap();
    let call = ToolCall {
        id: "oversized-program".into(),
        name: "tool_program".into(),
        arguments: json!({"code":"await tools.fs_create(input);","input":{"path":"must-not-exist","text":"中".repeat(22000)}}).to_string(),
    };
    let (engine, _, mut runtime, thread, _) =
        open(dir.path(), vec![call], Limits::default(), program_policy()).await;
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert!(!done.turns[0].items.iter().any(
        |i| matches!(i,Item::DynamicToolCall{execution,..} if execution.parent_call_id.is_some())
    ));
    assert!(runtime.seen.try_recv().is_err());
    close(engine, runtime).await;
}

fn edit_receipt(thread: &areal_protocol::Thread) -> Value {
    thread.turns[0]
        .items
        .iter()
        .find_map(|item| match item {
            Item::DynamicToolCall {
                tool,
                content_items: Some(content),
                ..
            } if tool == "edit_files" => {
                Some(serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap())
            }
            _ => None,
        })
        .unwrap()
}

#[tokio::test]
async fn edits_keep_native_receipts_without_requiring_programmatic_tools() {
    let dir = tempfile::tempdir().unwrap();
    let extensions = ToolExtensions {
        policy: ToolPolicy {
            programmatic_tools: false,
            ..Default::default()
        },
        ..Default::default()
    };
    let (engine, model, mut runtime, thread, _) = open(
        dir.path(),
        vec![edits(json!([
            {"path":"a","text":"first"},{"path":"b","text":"second"}
        ]))],
        Limits::default(),
        extensions,
    )
    .await;
    for expected in ["workspace://repo/a", "workspace://repo/b"] {
        let next = runtime.next().await;
        assert_eq!(next.path(), expected);
        assert_eq!(next.request["params"]["command"]["kind"], "write");
        assert_eq!(
            next.request["params"]["command"]["expected"]["kind"],
            "absent"
        );
        next.succeed();
    }
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    let receipt = edit_receipt(&done);
    assert_eq!(receipt["allApplied"], true);
    for file in receipt["files"].as_array().unwrap() {
        assert_eq!(file["status"], "APPLIED");
        assert!(file["receipt"]["itemId"].is_string());
        assert!(file["receipt"].get("text").is_none());
        assert!(file["receipt"]["data"]["fileVersion"].is_string());
    }
    assert_eq!(model.requests.load(Ordering::SeqCst), 2);
    assert!(
        !model
            .declarations
            .lock()
            .await
            .iter()
            .any(|d| d["function"]["name"] == "tool_program")
    );
    assert!(runtime.seen.try_recv().is_err());
    close(engine, runtime).await;
}

#[tokio::test]
async fn edits_stop_on_conflict_permission_or_unknown_and_never_replay_applied_files() {
    for code in ["CONFLICT", "PERMISSION_DENIED", "UNAVAILABLE"] {
        let dir = tempfile::tempdir().unwrap();
        let (engine, _, mut runtime, thread, _) = open(
            dir.path(),
            vec![edits(json!([
                {"path":"a","text":"first"},{"path":"b","text":"second"},{"path":"c","text":"tail"}
            ]))],
            Limits::default(),
            ToolExtensions::default(),
        )
        .await;
        runtime.next().await.succeed();
        runtime
            .next()
            .await
            .release
            .send(json!({"error":{"code":code,"message":"fixture boundary"}}))
            .unwrap();
        let done = bounded(engine.wait(&thread)).await.unwrap();
        let receipt = edit_receipt(&done);
        let statuses: Vec<_> = receipt["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| f["status"].as_str().unwrap())
            .collect();
        assert_eq!(
            statuses,
            vec![
                "APPLIED",
                if code == "UNAVAILABLE" {
                    "UNKNOWN"
                } else {
                    "FAILED"
                },
                "NOT_RUN"
            ]
        );
        assert_eq!(receipt["allApplied"], false);
        assert!(runtime.seen.try_recv().is_err());
        close(engine, runtime).await;
    }
}

#[tokio::test]
async fn edits_reject_unobserved_patch_and_invalid_or_duplicate_batch_before_writes() {
    for files in [
        json!([{"path":"a","patches":[{"oldText":"old","newText":"new"}]},{"path":"tail","text":"x"}]),
        json!([{"path":"a","text":"x"},{"path":"workspace://repo/a","text":"y"}]),
        json!([{"path":"a","text":"x"},{"path":"b","patches":[]}]),
        json!([{"path":"a","text":"x","patches":[{"oldText":"x","newText":"y"}]}]),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let (engine, _, mut runtime, thread, _) = open(
            dir.path(),
            vec![edits(files)],
            Limits::default(),
            ToolExtensions::default(),
        )
        .await;
        let done = bounded(engine.wait(&thread)).await.unwrap();
        assert_eq!(edit_receipt(&done)["allApplied"], false);
        assert!(runtime.seen.try_recv().is_err());
        close(engine, runtime).await;
    }
}

#[tokio::test]
async fn edits_share_budget_and_preserve_partial_receipts_on_cancellation() {
    for cancelled in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let limits = Limits {
            max_tool_calls: if cancelled { 20 } else { 2 },
            ..Limits::default()
        };
        let (engine, _, mut runtime, thread, turn) = open(
            dir.path(),
            vec![edits(json!([
                {"path":"a","text":"x"},{"path":"b","text":"y"},{"path":"c","text":"z"}
            ]))],
            limits,
            ToolExtensions::default(),
        )
        .await;
        runtime.next().await.succeed();
        let pending = if cancelled {
            let pending = runtime.next().await;
            engine.interrupt(&thread, &turn).await.unwrap();
            Some(pending)
        } else {
            None
        };
        let done = bounded(engine.wait(&thread)).await.unwrap();
        let receipt = edit_receipt(&done);
        assert_eq!(receipt["files"][0]["status"], "APPLIED");
        assert_eq!(
            receipt["files"][1]["status"],
            if cancelled { "UNKNOWN" } else { "NOT_RUN" }
        );
        assert_eq!(receipt["files"][2]["status"], "NOT_RUN");
        assert!(runtime.seen.try_recv().is_err());
        drop(pending);
        close(engine, runtime).await;
    }
}

#[tokio::test]
async fn program_composes_batch_edits_without_exposing_child_calls_as_model_calls() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, model, mut runtime, thread, _) = open(dir.path(), vec![program(
        "const e=await tools.edit_files({files:[{path:'a',text:'x'},{path:'b',text:'y'}]});text(e);if(e.success && e.data.allApplied)text(await tools.fs_stat({path:'b'}));"
    )], Limits::default(), program_policy()).await;
    for _ in 0..3 {
        runtime.next().await.succeed();
    }
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    assert_eq!(model.requests.load(Ordering::SeqCst), 2);
    assert_eq!(
        done.turns[0]
            .items
            .iter()
            .filter(|i| matches!(i, Item::DynamicToolCall { .. }))
            .count(),
        5
    );
    assert!(runtime.seen.try_recv().is_err());
    close(engine, runtime).await;
}

#[tokio::test]
async fn empty_instruction_chain_reports_checked_scope_and_leaves_descendants_unclaimed() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, model, runtime, thread, _) = open(
        dir.path(),
        vec![],
        Limits::default(),
        ToolExtensions::default(),
    )
    .await;
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    let messages = model.received.lock().await;
    let text = messages
        .iter()
        .map(Message::text_content)
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        text.contains("workspaceRoot")
            && text.contains("sessionCwd")
            && text.contains("commandDefaultCwd")
    );
    assert!(text.contains("\"path\":\"AGENTS.override.md\",\"state\":\"missing\""));
    assert!(text.contains("\"path\":\"AGENTS.md\",\"state\":\"missing\""));
    assert!(text.contains("descendants and paths outside this chain are not certified"));
    assert_eq!(runtime.scopes.load(Ordering::SeqCst), 0);
    drop(messages);
    close(engine, runtime).await;
}

#[tokio::test]
async fn batch_children_cannot_bypass_program_call_bound() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, _, mut runtime, thread, _) = open(dir.path(), vec![program(
        "for(let batch=0;batch<4;batch++){const files=[];for(let i=0;i<16;i++)files.push({path:`f-${batch}-${i}`,text:'x'});await tools.edit_files({files});}"
    )], Limits::default(), program_policy()).await;
    // 3 × (容器 1 + 文件 16) = 51；第四批整体超出 64，不能在内部偷增额度。
    for _ in 0..48 {
        runtime.next().await.succeed();
    }
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert_eq!(
        done.turns[0]
            .items
            .iter()
            .filter(|i| matches!(i, Item::DynamicToolCall {tool, ..} if tool == "fs_create"))
            .count(),
        48
    );
    assert!(runtime.seen.try_recv().is_err());
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_parent_preserves_earlier_failure_after_later_success() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, _, mut runtime, thread, _) = open(dir.path(), vec![program("await tools.fs_stat({path:'workspace://repo/a'}); text(await tools.fs_stat({path:'workspace://repo/b'}));")], Limits::default(), program_policy()).await;
    runtime
        .next()
        .await
        .release
        .send(json!({"error":{"code":"NOT_FOUND","message":"first observation missing"}}))
        .unwrap();
    runtime.next().await.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    let parent = done.turns[0]
        .items
        .iter()
        .find(|i| matches!(i, Item::DynamicToolCall { tool, .. } if tool == "tool_program"))
        .unwrap();
    let Item::DynamicToolCall {
        success,
        content_items,
        execution,
        ..
    } = parent
    else {
        unreachable!()
    };
    assert_eq!(*success, Some(false));
    assert_eq!(execution.outcome, ToolOutcome::Failed);
    let receipt: Value =
        serde_json::from_str(content_items.as_ref().unwrap()[0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(receipt["programCompleted"], true);
    assert_eq!(receipt["allChildrenSucceeded"], false);
    assert_eq!(receipt["children"][0]["error"]["code"], "NOT_FOUND");
    assert_eq!(receipt["children"][1]["success"], true);
    assert!(runtime.seen.try_recv().is_err());
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_read_batch_refills_in_script_order_and_drains_before_writes() {
    let dir = tempfile::tempdir().unwrap();
    let mut policy = program_policy();
    policy.policy.parallel_read_calls = 4;
    let code = r#"const names = ["a","b","c","d","e"];
const results = readBatch(names.map(n=>({tool:"fs_stat",args:{path:"workspace://repo/"+n}})));
if (results.some((r,i)=>r.data.path !== "workspace://repo/"+names[i])) throw Error("result order");
tools.fs_create({path:"workspace://repo/w",text:"x"});
tools.fs_stat({path:"workspace://repo/last"});"#;
    let (engine, _, mut runtime, thread, _) =
        open(dir.path(), vec![program(code)], Limits::default(), policy).await;
    let mut first = Vec::new();
    for _ in 0..4 {
        first.push(runtime.next().await);
    }
    first.sort_by_key(|p| p.path().to_owned());
    assert_eq!(
        first
            .iter()
            .map(|p| p.path().rsplit('/').next().unwrap())
            .collect::<Vec<_>>(),
        ["a", "b", "c", "d"]
    );
    first.pop().unwrap().succeed();
    let refill = runtime.next().await;
    assert!(refill.path().ends_with("/e"));
    refill.succeed();
    first.pop().unwrap().succeed();
    first.pop().unwrap().succeed();
    runtime.assert_no_dispatch().await;
    first.pop().unwrap().succeed();
    let write = runtime.next().await;
    assert!(write.path().ends_with("/w"));
    runtime.assert_no_dispatch().await;
    write.succeed();
    runtime.next().await.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    let paths: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            Item::DynamicToolCall {
                arguments,
                execution,
                ..
            } if execution.parent_call_id.as_deref() == Some("program-parent") => {
                assert_eq!(execution.outcome, ToolOutcome::Succeeded);
                arguments["path"].as_str().unwrap().rsplit('/').next()
            }
            _ => None,
        })
        .collect();
    assert_eq!(paths, ["a", "b", "c", "d", "e", "w", "last"]);
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_read_batch_validates_all_members_before_any_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let code = r#"try { readBatch([{tool:"fs_stat",args:{path:"ok"}},{tool:"fs_create",args:{path:"bad",text:"x"}}]); } catch(e) {} tools.fs_create({path:"tail",text:"x"})"#;
    let (engine, _, mut runtime, thread, _) = open(
        dir.path(),
        vec![program(code)],
        Limits::default(),
        program_policy(),
    )
    .await;
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert!(runtime.seen.try_recv().is_err());
    assert_eq!(done.turns[0].items.iter().filter(|item| matches!(item,Item::DynamicToolCall {execution,..} if execution.parent_call_id.is_some())).count(),0);
    assert!(done.turns[0].items.iter().any(|item| matches!(item,Item::DynamicToolCall{tool,execution,..} if tool=="tool_program" && execution.outcome==ToolOutcome::Failed)));
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_read_batch_keeps_unknown_and_never_starts_detached_tail() {
    let dir = tempfile::tempdir().unwrap();
    let mut policy = program_policy();
    policy.policy.parallel_read_calls = 2;
    let code = r#"readBatch(["a","b","c"].map(path=>({tool:"fs_stat",args:{path}}))); tools.fs_create({path:"tail",text:"x"})"#;
    let (engine, _, mut runtime, thread, _) =
        open(dir.path(), vec![program(code)], Limits::default(), policy).await;
    let (a, b) = runtime.pair("/a", "/b").await;
    b.unknown();
    runtime.assert_no_dispatch().await;
    a.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    let receipts: Vec<_> = done.turns[0]
        .items
        .iter()
        .filter_map(|item| match item {
            Item::DynamicToolCall { execution, .. } => Some(execution.outcome.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        receipts,
        [
            ToolOutcome::Unknown,
            ToolOutcome::Succeeded,
            ToolOutcome::Unknown
        ]
    );
    assert!(runtime.seen.try_recv().is_err());
    close(engine, runtime).await;
}

#[tokio::test]
async fn program_batch_serializes_when_only_one_output_reservation_fits() {
    let dir = tempfile::tempdir().unwrap();
    let mut policy = program_policy();
    policy.policy.parallel_read_calls = 4;
    // 足够执行两份小读取，但不足以并发承诺两个最坏情形的回执。
    let limits = Limits {
        max_output_bytes: 1024 * 1024,
        ..Limits::default()
    };
    let (engine, _, mut runtime, thread, _) = open(
        dir.path(),
        vec![program(
            "readBatch(['a','b'].map(path=>({tool:'fs_stat',args:{path}})));",
        )],
        limits,
        policy,
    )
    .await;
    let first = runtime.next().await;
    assert!(first.path().ends_with("/a"));
    runtime.assert_no_dispatch().await;
    first.succeed();
    let second = runtime.next().await;
    assert!(second.path().ends_with("/b"));
    second.succeed();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    assert!(done.turns[0].items.iter().any(|item|matches!(item,Item::DynamicToolCall{tool,success:Some(true),..} if tool=="tool_program")));
    close(engine, runtime).await;
}

#[tokio::test]
async fn concurrent_same_file_reads_with_conflicting_hashes_reject_implicit_edit_until_reread() {
    use sha2::{Digest, Sha256};
    let hash_v1 = format!("{:x}", Sha256::digest(b"old_v1\n"));
    let hash_v2 = format!("{:x}", Sha256::digest(b"old_v2\n"));
    let hash_v3 = format!("{:x}", Sha256::digest(b"new_v2\n"));
    let dir = tempfile::tempdir().unwrap();
    let mut policy = program_policy();
    policy.policy.parallel_read_calls = 4;
    let script = r#"
        const batch = readBatch([
            { tool: "fs_read", args: { path: "shared.py", maxBytes: 16 } },
            { tool: "fs_read", args: { path: "shared.py", maxBytes: 32 } },
        ]);
        const blocked = await tools.fs_apply_patches({
            path: "shared.py",
            patches: [{ oldText: "old_v2", newText: "new_v2" }],
        });
        const refreshed = await tools.fs_read({ path: "shared.py", maxBytes: 32 });
        const applied = await tools.fs_apply_patches({
            path: "shared.py",
            patches: [{ oldText: "old_v2", newText: "new_v2" }],
        });
        text({ batchHashes: batch.map(r => r.data.sha256), blocked, refreshed: refreshed.data.sha256, applied: applied.success });
    "#;
    let (engine, _, mut runtime, thread, _) =
        open(dir.path(), vec![program(script)], Limits::default(), policy).await;
    let first = runtime.next().await;
    let second = runtime.next().await;
    assert_eq!(first.request["params"]["command"]["maxBytes"], 16);
    assert_eq!(second.request["params"]["command"]["maxBytes"], 32);
    // 第二次读取先带着外部新版本结算，第一次读取后带着旧版本乱序结算。
    second
        .release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v2,"size":7,"dataBase64":STANDARD.encode("old_v2\n")}}))
        .unwrap();
    first
        .release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v1,"size":7,"dataBase64":STANDARD.encode("old_v1\n")}}))
        .unwrap();
    // 歧义未消除前，隐式编辑必须在 Core 侧直接拦截，不得把旧哈希或混合观察发往 Runtime。
    let refreshed = runtime.next().await;
    assert_eq!(
        refreshed.request["params"]["command"]["kind"], "read",
        "ambiguous implicit fs_apply_patches must not reach Runtime before a fresh read"
    );
    refreshed
        .release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v2,"size":7,"dataBase64":STANDARD.encode("old_v2\n")}}))
        .unwrap();
    let capture = runtime.next().await;
    assert_eq!(
        capture.request["params"]["command"]["kind"],
        "readForHistory"
    );
    capture
        .release
        .send(json!({"result":{"sha256":hash_v2,"size":7,"offset":0,"nextOffset":7,"eof":true,"dataBase64":STANDARD.encode("old_v2\n")}}))
        .unwrap();
    let patch = runtime.next().await;
    assert_eq!(patch.request["params"]["command"]["kind"], "applyPatches");
    assert_eq!(
        patch.request["params"]["command"]["expectedSha256"],
        hash_v2
    );
    patch
        .release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v3,"size":7}}))
        .unwrap();
    let done = bounded(engine.wait(&thread)).await.unwrap();
    let blocked_child = done.turns[0]
        .items
        .iter()
        .find_map(|item| match item {
            Item::DynamicToolCall {
                tool,
                success: Some(false),
                content_items: Some(content),
                ..
            } if tool == "fs_apply_patches" => content[0]["text"].as_str(),
            _ => None,
        })
        .expect("expected rejected implicit fs_apply_patches child");
    assert!(
        blocked_child.contains("concurrent reads observed conflicting versions"),
        "{blocked_child}"
    );
    close(engine, runtime).await;
}

#[tokio::test]
async fn serial_and_evicted_same_file_reads_distinguish_causal_progression_from_overlap_ambiguity()
{
    use sha2::{Digest, Sha256};
    let hash_v1 = format!("{:x}", Sha256::digest(b"old_v1\n"));
    let hash_v2 = format!("{:x}", Sha256::digest(b"old_v2\n"));
    let hash_v3 = format!("{:x}", Sha256::digest(b"new_v2\n"));

    // 方向 1：parallel_read_calls=1 下 readBatch 两次读取完全串行不重叠，中间外部更新为 H2，后续隐式补丁应以 expectedSha256=H2 成功执行 1 次写 RPC。
    let dir_serial = tempfile::tempdir().unwrap();
    let mut serial_policy = program_policy();
    serial_policy.policy.parallel_read_calls = 1;
    let serial_script = r#"
        const batch = readBatch([
            { tool: "fs_read", args: { path: "shared.py", maxBytes: 16 } },
            { tool: "fs_read", args: { path: "shared.py", maxBytes: 32 } },
        ]);
        const applied = await tools.fs_apply_patches({
            path: "shared.py",
            patches: [{ oldText: "old_v2", newText: "new_v2" }],
        });
        text({ hashes: batch.map(r => r.data.sha256), applied });
    "#;
    let (engine_s, _, mut runtime_s, thread_s, _) = open(
        dir_serial.path(),
        vec![program(serial_script)],
        Limits::default(),
        serial_policy,
    )
    .await;
    let r1 = runtime_s.next().await;
    assert_eq!(r1.request["params"]["command"]["kind"], "read");
    runtime_s.assert_no_dispatch().await;
    r1.release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v1,"size":7,"dataBase64":STANDARD.encode("old_v1\n")}}))
        .unwrap();
    let r2 = runtime_s.next().await;
    assert_eq!(r2.request["params"]["command"]["kind"], "read");
    r2.release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v2,"size":7,"dataBase64":STANDARD.encode("old_v2\n")}}))
        .unwrap();
    let preimage = runtime_s.next().await;
    assert_eq!(
        preimage.request["params"]["command"]["kind"], "readForHistory",
        "serial non-overlapping reads must allow implicit fs_apply_patches instead of falsely rejecting in Core"
    );
    preimage
        .release
        .send(json!({"result":{"sha256":hash_v2,"size":7,"offset":0,"nextOffset":7,"eof":true,"dataBase64":STANDARD.encode("old_v2\n")}}))
        .unwrap();
    let patch_rpc = runtime_s.next().await;
    assert_eq!(
        patch_rpc.request["params"]["command"]["kind"],
        "applyPatches"
    );
    assert_eq!(
        patch_rpc.request["params"]["command"]["expectedSha256"],
        hash_v2
    );
    patch_rpc
        .release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v3,"size":7}}))
        .unwrap();
    let done_s = bounded(engine_s.wait(&thread_s)).await.unwrap();
    assert_eq!(done_s.turns[0].status, TurnStatus::Completed);
    let patch_items: Vec<_> = done_s.turns[0]
        .items
        .iter()
        .filter(|item| matches!(item, Item::DynamicToolCall { tool, success: Some(true), .. } if tool == "fs_apply_patches"))
        .collect();
    assert_eq!(patch_items.len(), 1);
    close(engine_s, runtime_s).await;

    // 方向 2：parallel_read_calls=2 下慢读 H1 与快读 H2 真正重叠，期间 128 个其它文件读取淘空显式别名窗口；迟到的 H1 仍不得成为隐式写依据，写 RPC 次数必须为 0，错误为结构化 CONFLICT。
    let dir_evict = tempfile::tempdir().unwrap();
    let mut evict_policy = ToolExtensions::default();
    evict_policy.policy.parallel_read_calls = 2;
    let mut batch_calls = vec![
        ToolCall {
            id: "slow-h1".into(),
            name: "fs_read".into(),
            arguments: json!({"path":"shared.py","maxBytes":16}).to_string(),
        },
        ToolCall {
            id: "fast-h2".into(),
            name: "fs_read".into(),
            arguments: json!({"path":"shared.py","maxBytes":32}).to_string(),
        },
    ];
    for idx in 0..128 {
        batch_calls.push(ToolCall {
            id: format!("other-{idx}"),
            name: "fs_read".into(),
            arguments: json!({"path":format!("other-{idx}.py"),"maxBytes":16}).to_string(),
        });
    }
    batch_calls.push(ToolCall {
        id: "implicit-patch".into(),
        name: "fs_apply_patches".into(),
        arguments: json!({
            "path": "shared.py",
            "patches": [{"oldText": "old_v1", "newText": "new_v1"}]
        })
        .to_string(),
    });
    let limits = Limits {
        max_response_tool_calls: 135,
        ..Limits::default()
    };
    let (engine_e, _, mut runtime_e, thread_e, _) =
        open(dir_evict.path(), batch_calls, limits, evict_policy).await;
    let first_e = runtime_e.next().await;
    let second_e = runtime_e.next().await;
    let (slow_h1, fast_h2) = if first_e.request["params"]["command"]["maxBytes"] == 16 {
        (first_e, second_e)
    } else {
        (second_e, first_e)
    };
    fast_h2
        .release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v2,"size":7,"dataBase64":STANDARD.encode("old_v2\n")}}))
        .unwrap();
    for idx in 0..128 {
        let other = runtime_e.next().await;
        let other_hash = format!("{:064x}", idx + 10);
        other
            .release
            .send(json!({"result":{"path":format!("workspace://repo/other-{idx}.py"),"sha256":other_hash,"size":1,"dataBase64":STANDARD.encode("x")}}))
            .unwrap();
    }
    slow_h1
        .release
        .send(json!({"result":{"path":"workspace://repo/shared.py","sha256":hash_v1,"size":7,"dataBase64":STANDARD.encode("old_v1\n")}}))
        .unwrap();
    // 隐式补丁必须在 Core 被 CONFLICT 拦截，Runtime 不得收到任何 readForHistory 或 applyPatches。
    runtime_e.assert_no_dispatch().await;
    let done_e = bounded(engine_e.wait(&thread_e)).await.unwrap();
    let rejected = done_e.turns[0]
        .items
        .iter()
        .find_map(|item| match item {
            Item::DynamicToolCall {
                call_id,
                success: Some(false),
                content_items: Some(content),
                execution,
                ..
            } if call_id == "implicit-patch" => Some((
                content[0]["text"].as_str().unwrap().to_owned(),
                execution.outcome.clone(),
            )),
            _ => None,
        })
        .expect("implicit-patch must fail in Core");
    assert_eq!(rejected.1, ToolOutcome::Failed);
    assert!(
        rejected.0.contains("CONFLICT")
            && rejected
                .0
                .contains("concurrent reads observed conflicting versions"),
        "expected structured CONFLICT, got: {}",
        rejected.0
    );
    close(engine_e, runtime_e).await;
}

#[tokio::test]
async fn finite_parallel_read_fallback_retains_escaped_receipt_and_hands_off_like_serial() {
    struct HandoffModel {
        requests: AtomicUsize,
        handoff_observed: std::sync::atomic::AtomicBool,
    }
    #[async_trait]
    impl Model for HandoffModel {
        fn name(&self) -> &str {
            "finite-read-handoff-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat(
            &self,
            messages: Vec<Message>,
            definitions: Vec<Value>,
        ) -> anyhow::Result<ModelStream> {
            let round = self.requests.fetch_add(1, Ordering::SeqCst);
            if round == 0 {
                let mut first = call("fs_read", "escaped.json");
                first.id = "r".repeat(16 * 1024);
                return Ok(Box::pin(futures_util::stream::iter([
                    Ok(ModelEvent::ToolCall(first)),
                    Ok(ModelEvent::ToolCall(call("fs_stat", "second.txt"))),
                ])));
            }
            assert!(
                definitions.is_empty(),
                "handoff round must disable further tools"
            );
            assert!(
                messages.iter().any(|m| m.role == "tool"
                    && m.tool_call_id
                        .as_deref()
                        .is_some_and(|id| id.len() == 16 * 1024)),
                "first settled read receipt must be preserved for handoff"
            );
            self.handoff_observed.store(true, Ordering::SeqCst);
            Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::text("partial handoff delivered"),
            )])))
        }
    }

    for width in [1usize, 4usize] {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("repo");
        std::fs::create_dir_all(&workspace).unwrap();
        let mut rt = runtime(dir.path()).await;
        let model = Arc::new(HandoffModel {
            requests: AtomicUsize::new(0),
            handoff_observed: std::sync::atomic::AtomicBool::new(false),
        });
        let engine = Engine::open_with_extensions(
            dir.path(),
            model.clone(),
            Limits {
                max_output_bytes: 46 * 1024,
                ..Limits::default()
            },
            Some(RuntimeConfig {
                client: rt.client.clone(),
                workspace,
                writable: true,
                command_scope: None,
                command_scratch: None,
            }),
            ToolExtensions {
                policy: ToolPolicy {
                    parallel_read_calls: width,
                    ..ToolPolicy::default()
                },
                ..ToolExtensions::default()
            },
        )
        .unwrap();
        let thread = engine
            .create(dir.path().join("repo").display().to_string())
            .await
            .unwrap();
        engine
            .start(&thread.id, vec![Input::text("read two files")])
            .await
            .unwrap();

        let first = rt.next().await;
        let first_path = first.path().to_owned();
        assert!(first_path.ends_with("/escaped.json"));
        // 非重复转义文本不可被 ResultView 折叠，单次结果合法 <= 16 KiB，但写入 Item JSON（含快照与双重转义）后 > available（~38 KiB）且 <= bound。
        let payload: String = (0..1850).map(|i| format!("\"{i:04x}\"")).collect();
        first
            .release
            .send(json!({"result":{"path":first_path,"sha256":"b".repeat(64),"size":payload.len(),"dataBase64":STANDARD.encode(&payload)}}))
            .unwrap();
        rt.assert_no_dispatch().await;

        let done = bounded(engine.wait(&thread.id)).await.unwrap();
        assert_eq!(
            done.turns[0].status,
            TurnStatus::Completed,
            "width={width} crashed Turn instead of handing off: {:?}",
            done.turns[0].error
        );
        assert!(model.handoff_observed.load(Ordering::SeqCst));
        let settled_calls: Vec<_> = done.turns[0]
            .items
            .iter()
            .filter_map(|i| match i {
                Item::DynamicToolCall {
                    call_id, execution, ..
                } => Some((call_id.len(), execution.outcome.clone())),
                _ => None,
            })
            .collect();
        assert_eq!(
            settled_calls,
            vec![(16 * 1024, ToolOutcome::Succeeded)],
            "width={width}"
        );
        close(engine, rt).await;
    }
}
