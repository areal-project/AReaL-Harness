use super::*;
use areal_engine::{Engine, Limits, model};
use std::sync::Arc;

struct Held(mpsc::UnboundedSender<(String, tokio::sync::oneshot::Sender<()>)>);
#[async_trait::async_trait]
impl model::Model for Held {
    fn name(&self) -> &str {
        "host-queue"
    }
    async fn stream(&self, messages: Vec<model::Message>) -> anyhow::Result<model::ModelStream> {
        let text = messages.last().unwrap().text_content();
        if matches!(text.as_str(), "0" | "1" | "2" | "3" | "4") {
            let (reply, rx) = tokio::sync::oneshot::channel();
            self.0.send((text, reply)).unwrap();
            rx.await?;
        }
        Ok(Box::pin(futures_util::stream::iter([Ok("done".into())])))
    }
}

fn queue_caps() -> Value {
    let mut caps = Fixture::capabilities();
    caps["features"]["ordinaryTurnSubmit"] = json!(true);
    caps["features"]["idleQueueSteer"] = json!(true);
    caps["methods"]
        .as_array_mut()
        .unwrap()
        .extend([json!("areal/turn/submit"), json!("areal/queue/steer")]);
    caps["methodSemantics"] = json!({"areal/queue/steer":{"effect":"mutation","receipt":"thread"}});
    caps
}

#[tokio::test(flavor = "current_thread")]
async fn ordinary_session_send_crosses_paused_queue_and_active_turn_change_with_real_engine() {
    tokio::task::LocalSet::new()
        .run_until(run_send_sequence(false))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn ordinary_session_send_in_natural_completion_gap_with_real_engine() {
    tokio::task::LocalSet::new()
        .run_until(run_send_sequence(true))
        .await;
}

async fn run_send_sequence(natural: bool) {
    let mut f = Fixture::new().await;
    let mut session = f.session("a");
    let root = f.host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let dir = tempfile::tempdir().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let engine = Engine::open(dir.path(), Arc::new(Held(tx)), Limits::default()).unwrap();
    let thread = engine
        .create(root.to_string_lossy().into_owned())
        .await
        .unwrap()
        .id;
    let caps = queue_caps();
    let mut resume = natural.then(|| engine.test_defer_goal_scheduler());
    let mut running = None;
    for text in ["0", "1", "2", "3", "4"] {
        if text == "4" {
            if let Some(resume) = resume.take() {
                resume();
            }
            let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(prompt, "2");
            running = Some(release);
        }
        let (mut snapshot, ownership, _) = engine
            .snapshot_and_subscribe_with_ownership(&thread, None)
            .await
            .unwrap();
        let data = snapshot.desktop.get_or_insert_with(Default::default);
        assert_eq!(data.queue.paused, !natural && text == "3");
        if text == "3" {
            assert!(matches!(
                snapshot.status,
                areal_protocol::ThreadStatus::Idle
            ));
            assert_eq!(data.queue.items.len(), 1);
            assert_eq!(data.queue.items[0].status, "pending");
        }
        let mut params = json!({"threadId":thread,"text":text,"expectedConfigRevision":data.configuration.revision});
        if text == "4" {
            params["enqueue"] = json!(true);
            params["expectedTurnId"] = json!(snapshot.turns.last().unwrap().id);
        }
        let request = f.request(
            "session.send",
            params,
            Some(&uuid::Uuid::new_v4().to_string()),
        );
        let mut sending = Fixture::dispatch(session, request.clone());
        f.call("areal/capabilities").await.reply(caps.clone());
        f.call("areal/thread/observe")
            .await
            .reply(json!({"thread":snapshot,"ownership":ownership}));
        let submit = loop {
            let call = tokio::select! {
                result=&mut sending=>panic!("send {text} ended before dispatch: {:?}", result.unwrap().1),
                call=tokio::time::timeout(Duration::from_secs(5),f.calls.recv())=>call.unwrap().unwrap()
            };
            match call.request["method"].as_str().unwrap() {
                    "thread/read"=>call.reply(json!({"thread":{"id":thread,"sessionId":thread,"cwd":root,"desktop":{"configuration":{"options":{}}}}})),
                    "areal/task/list"=>call.reply(json!({"data":[],"nextCursor":null,"hasMore":false})),
                    "areal/turn/submit"=>break call,
                    method=>panic!("unexpected {method}"),
                }
        };
        if text == "4" {
            // Host 刚观察到第 2 轮，故意在 Core 准入前切换到第 3 轮。
            running.take().unwrap().send(()).unwrap();
            let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(prompt, "3");
            running = Some(release);
        }
        let native = &submit.request["params"];
        assert!(native.get("admissionGuard").is_none());
        let result = engine
            .submit_turn(
                "owner".into(),
                serde_json::from_value(native.clone()).unwrap(),
            )
            .await
            .unwrap();
        submit.reply(result.clone());
        let (current, accepted) = sending.await.unwrap();
        let accepted = accepted.unwrap();
        assert_eq!(accepted["admissionState"], "accepted");
        if result["turn"].is_object() {
            assert_eq!(accepted["turnId"], result["turn"]["id"]);
        } else {
            assert_eq!(accepted["receipt"]["queueItemId"], result["queueItemId"]);
        }
        let (current, again) = Fixture::dispatch(current, request).await.unwrap();
        assert_eq!(again.unwrap(), accepted);
        session = current;
        if text == "0" || text == "2" {
            let (prompt, held) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(prompt, if text == "0" { "0" } else { "1" });
            let turn = engine
                .read(&thread, true)
                .await
                .unwrap()
                .turns
                .last()
                .unwrap()
                .id
                .clone();
            if natural && text == "2" {
                held.send(()).unwrap();
                let saved = engine.wait(&thread).await.unwrap();
                assert_eq!(saved.turns[1].status, areal_protocol::TurnStatus::Completed);
            } else {
                engine.interrupt(&thread, &turn).await.unwrap();
                engine.wait(&thread).await.unwrap();
                tokio::task::yield_now().await;
                assert!(rx.try_recv().is_err());
                assert_eq!(
                    engine.read(&thread, true).await.unwrap().turns.len(),
                    if text == "0" { 1 } else { 2 }
                );
            }
        }
    }
    running.unwrap().send(()).unwrap();
    let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(prompt, "4");
    release.send(()).unwrap();
    let saved = engine.wait(&thread).await.unwrap();
    assert_eq!(saved.turns.len(), 5);
    let queue = engine.queue(&thread).await.unwrap();
    assert!(!queue.paused && queue.items.len() == 3);
    assert!(queue.items.iter().all(|item| item.status == "completed"));
    engine.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn idle_pending_send_and_steer_preserve_explicit_guards() {
    tokio::task::LocalSet::new()
        .run_until(check_idle_guards())
        .await;
}

async fn check_idle_guards() {
    let mut f = Fixture::new().await;
    let caps = queue_caps();
    let mut observed = Fixture::idle_thread(1);
    observed["thread"]["desktop"]["queue"] =
        json!({"revision":3,"paused":false,"items":[{"id":"two","status":"pending"}]});
    for (method, params, error) in [
        (
            "session.send",
            json!({"threadId":"thread","text":"3","expectedConfigRevision":2}),
            Some("TARGET_CHANGED"),
        ),
        (
            "session.send",
            json!({"threadId":"thread","text":"3","expectedConfigRevision":1,"enqueue":false}),
            Some("TARGET_CHANGED"),
        ),
        (
            "session.send",
            json!({"threadId":"thread","text":"3","expectedConfigRevision":1}),
            None,
        ),
        (
            "session.control",
            json!({"threadId":"thread","operation":"queueSteer","expectedRevision":3,"values":{"queueItemId":"two","expectedTurnId":"turn"}}),
            Some("TARGET_CHANGED"),
        ),
        (
            "session.control",
            json!({"threadId":"thread","operation":"queueSteer","expectedRevision":3,"values":{"queueItemId":"two","expectedTurnId":"idle"}}),
            None,
        ),
    ] {
        let request = f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()));
        let sending = Fixture::dispatch(f.session("a"), request.clone());
        f.call("areal/capabilities").await.reply(caps.clone());
        f.call("areal/thread/observe").await.reply(observed.clone());
        if let Some(error) = error {
            let (session, result) = sending.await.unwrap();
            let failure = result.unwrap_err();
            assert_eq!(failure.to_string(), error);
            if request["params"]["enqueue"] == false {
                let mut reply = json!({"code":error});
                gateway_owner::LocalSession(session)
                    .annotate_submission_rejection(&request, &failure, &mut reply);
                assert_eq!(reply["submissionUnknown"], false);
                assert_eq!(reply["commandId"], request["commandId"]);
            }
            continue;
        }
        f.workspace_admission().await;
        if method == "session.send" {
            f.call("areal/turn/submit")
                .await
                .reply(json!({"queueItemId":"three"}));
        } else {
            let call = f.call("areal/queue/steer").await;
            assert_eq!(call.request["params"]["expectedTurnId"], "idle");
            call.reply(
                json!({"queueItemId":"two","turnId":"started","itemId":"input","queueRevision":4}),
            );
        }
        assert_eq!(
            sending.await.unwrap().1.unwrap()["admissionState"],
            "accepted"
        );
    }
}

// 保留 Host 的真实命令路由、准入和日志，Core 侧直接执行收到的类型化请求。
async fn dispatch_engine(
    f: &mut Fixture,
    engine: &Arc<Engine>,
    thread: &str,
    request: Value,
    caps: Value,
) -> Result<Value> {
    let session = if request["method"] == "desktop.command" {
        f.host.gateway.workbench.test_source(&f.source);
        Session::local(f.host.clone(), "queue-desktop".into()).unwrap()
    } else {
        f.session("a")
    };
    let mut sending = Fixture::dispatch(session, request);
    loop {
        let call = tokio::select! {
            result = &mut sending => return result.unwrap().1,
            call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => call.unwrap().unwrap(),
        };
        let params = &call.request["params"];
        let result = match call.request["method"].as_str().unwrap() {
            "areal/capabilities" => caps.clone(),
            "areal/thread/observe" => {
                assert_eq!(params["threadId"], thread);
                let (snapshot, ownership, _) = engine
                    .snapshot_and_subscribe_with_ownership(thread, None)
                    .await
                    .unwrap();
                json!({"thread":snapshot,"ownership":ownership})
            }
            "thread/read" => json!({"thread":engine.read(thread,false).await.unwrap()}),
            "areal/task/list" => json!({"data":[],"nextCursor":null,"hasMore":false}),
            "areal/turn/submit" => engine
                .submit_turn(
                    "owner".into(),
                    serde_json::from_value(params.clone()).unwrap(),
                )
                .await
                .unwrap(),
            "areal/queue/steer" => {
                assert_eq!(params["expectedTurnId"], "idle");
                assert_eq!(caps["features"]["idleQueueSteer"], true);
                engine
                    .steer_queue(
                        "owner".into(),
                        serde_json::from_value(params.clone()).unwrap(),
                    )
                    .await
                    .unwrap()
            }
            method => panic!("unexpected {method}"),
        };
        call.reply(result);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn idle_steer_requires_capability_and_starts_selected_item_from_both_host_routes() {
    for desktop in [false, true] {
        tokio::task::LocalSet::new()
            .run_until(check_idle_steer(desktop))
            .await;
    }
}

async fn check_idle_steer(desktop: bool) {
    let mut f = Fixture::new().await;
    let root = f.host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let dir = tempfile::tempdir().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let engine = Engine::open(dir.path(), Arc::new(Held(tx)), Limits::default()).unwrap();
    let thread = engine
        .create(root.to_string_lossy().into_owned())
        .await
        .unwrap()
        .id;
    let turn = engine
        .start(&thread, vec![areal_protocol::Input::text("1")])
        .await
        .unwrap();
    let (prompt, _held) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(prompt, "1");
    for text in ["2", "3"] {
        engine
            .start_durable(
                "owner".into(),
                serde_json::from_value(json!({
                    "threadId":thread,"requestId":text,"input":[{"type":"text","text":text}]
                }))
                .unwrap(),
                true,
            )
            .await
            .unwrap();
    }
    engine.interrupt(&thread, &turn.id).await.unwrap();
    engine.wait(&thread).await.unwrap();
    tokio::task::yield_now().await;
    assert!(rx.try_recv().is_err());
    let queue = engine.queue(&thread).await.unwrap();
    assert!(queue.paused && queue.items.iter().all(|i| i.status == "pending"));
    let item = &queue.items[1].id;
    let command = uuid::Uuid::new_v4().to_string();
    let request = if desktop {
        json!({"id":"desktop","method":"desktop.command","params":{"command":"queueEdit","request":{
            "projectId":"project","threadId":thread,"requestId":command,"operation":"steer",
            "expectedRevision":queue.revision,"queueItemId":item,"expectedTurnId":"idle"
        }}})
    } else {
        f.request(
            "session.control",
            json!({"threadId":thread,"operation":"queueSteer","expectedRevision":queue.revision,
                    "values":{"queueItemId":item,"expectedTurnId":"idle"}}),
            Some(&command),
        )
    };
    let mut old = queue_caps();
    old["features"]
        .as_object_mut()
        .unwrap()
        .remove("idleQueueSteer");
    let before = f.host.journal.native_snapshot("project").unwrap();
    let err = dispatch_engine(&mut f, &engine, &thread, request.clone(), old)
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "CORE_INCOMPATIBLE", "desktop={desktop}");
    assert_eq!(before, f.host.journal.native_snapshot("project").unwrap());
    assert!(rx.try_recv().is_err());
    let accepted = dispatch_engine(&mut f, &engine, &thread, request, queue_caps())
        .await
        .unwrap();
    let receipt = if desktop {
        &accepted
    } else {
        &accepted["receipt"]
    };
    assert_eq!(receipt["queueItemId"], *item, "{accepted}");
    assert_eq!(receipt["queueRevision"], queue.revision + 1);
    if !desktop {
        assert_eq!(accepted["admissionState"], "accepted");
        let read = f.request("command.read", json!({"commandId":command}), None);
        assert_eq!(
            Fixture::dispatch(f.session("a"), read)
                .await
                .unwrap()
                .1
                .unwrap(),
            accepted
        );
    }
    for expected in ["3", "2"] {
        let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(prompt, expected);
        release.send(()).unwrap();
    }
    let saved = engine.wait(&thread).await.unwrap();
    assert_eq!(saved.turns.len(), 3);
    assert_eq!(accepted["turnId"], saved.turns[1].id);
    assert_eq!(
        engine.queue(&thread).await.unwrap().items[1]
            .turn_id
            .as_ref(),
        Some(&saved.turns[1].id)
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "current_thread")]
async fn session_send_on_settled_goals_uses_ordinary_admission() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let root = f.host.slots.borrow()["project"]
                .registration
                .workspace
                .clone();
            struct GoalModel(std::sync::Mutex<Option<&'static str>>);
            #[async_trait::async_trait]
            impl model::Model for GoalModel {
                fn name(&self) -> &str {
                    "host-goal"
                }
                async fn stream(
                    &self,
                    messages: Vec<model::Message>,
                ) -> anyhow::Result<model::ModelStream> {
                    // 仅对首次 Goal 请求注入。后续普通消息仍可能携带原目标的历史。
                    let first = self.0.lock().unwrap().take();
                    if first.is_some() {
                        assert!(
                            messages
                                .iter()
                                .any(|m| m.text_content().contains("Current authoritative goal: "))
                        );
                    }
                    // 用量未知时 Goal 会阻塞。已结算用量的空回复才能触发普通失败。
                    if first == Some("blocked") {
                        anyhow::bail!("fixture lost usage");
                    }
                    let mut events = vec![Ok(model::ModelEvent::Usage(Default::default()))];
                    if first != Some("failed") {
                        events.push(Ok("done".into()));
                    }
                    Ok(Box::pin(futures_util::stream::iter(events)))
                }
            }
            for status in ["paused", "blocked", "failed", "budgetLimited"] {
                let dir = tempfile::tempdir().unwrap();
                let limits = Limits {
                    goals: areal_engine::goals::Policy {
                        max_unreported_turns: if status == "paused" { 1 } else { 3 },
                        ..Default::default()
                    },
                    max_completion_retries: 0,
                    max_empty_completion_retries: 0,
                    ..Default::default()
                };
                let engine = Engine::open(
                    dir.path(),
                    Arc::new(GoalModel(std::sync::Mutex::new(Some(status)))),
                    limits,
                )
                .unwrap();
                let thread = engine
                    .create(root.to_string_lossy().into_owned())
                    .await
                    .unwrap()
                    .id;
                let params = json!({
                    "threadId":thread,"requestId":"goal","expectedRevision":0,"objective":status,
                    "maxTurns":if status == "budgetLimited" {1} else {5}
                });
                engine
                    .goal_create("owner".into(), serde_json::from_value(params).unwrap())
                    .await
                    .unwrap();
                engine.wait(&thread).await.unwrap();
                let settled = engine.goal_get(&thread).await.unwrap();
                assert_eq!(settled["goal"]["status"], status, "{settled}");
                let request = f.request(
                    "session.send",
                    json!({"threadId":thread,"expectedConfigRevision":1,"text":"ordinary"}),
                    Some(&uuid::Uuid::new_v4().to_string()),
                );
                let result = dispatch_engine(&mut f, &engine, &thread, request, queue_caps())
                    .await
                    .unwrap();
                let saved = engine.wait(&thread).await.unwrap();
                assert_eq!(result["admissionState"], "accepted");
                assert_eq!(result["turnId"], saved.turns.last().unwrap().id);
                assert!(saved.turns.last().unwrap().goal.is_none());
                assert_eq!(
                    saved.turns.last().unwrap().status,
                    areal_protocol::TurnStatus::Completed,
                    "{status} {:?}",
                    saved.turns.last().unwrap().error
                );
                assert_eq!(json!(saved.goals.goal.unwrap().status), status);
                engine.shutdown().await;
            }
        })
        .await;
}

fn creation_queue_caps() -> Value {
    let mut caps = queue_caps();
    caps["features"]["threadStartAdmissionGuard"] = json!(true);
    caps["features"]["permissionPresets"] = json!(true);
    caps["features"]["threadCreationJournal"]["binding"]["coreInstanceId"] =
        json!("22222222-2222-4222-8222-222222222222");
    caps["methods"]
        .as_array_mut()
        .unwrap()
        .push(json!("areal/thread/start"));
    caps
}

#[tokio::test(flavor = "current_thread")]
async fn pending_creation_fifo_binding_admits_in_strict_order_with_real_engine() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let root = f.host.slots.borrow()["project"]
                .registration
                .workspace
                .clone();
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(dir.path(), Arc::new(Held(tx)), Limits::default()).unwrap();
            let caps = creation_queue_caps();

            let c0 = uuid::Uuid::new_v4().to_string();
            let c1 = uuid::Uuid::new_v4().to_string();
            let c2 = uuid::Uuid::new_v4().to_string();

            let create_req = f.request("session.create", json!({}), Some(&c0));
            let send1_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "1"}),
                Some(&c1),
            );
            let send2_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "2"}),
                Some(&c2),
            );
            // 校验真实序列化 JSON-RPC 帧符合协议生成的 RemoteSessionSendParams 契约。
            let parsed1: areal_protocol::host::RemoteSessionSendParams =
                serde_json::from_value(send1_req["params"].clone()).unwrap();
            assert_eq!(parsed1.creation_command_id.as_deref(), Some(c0.as_str()));
            assert!(parsed1.thread_id.is_none());
            assert_eq!(parsed1.text, "1");

            // 1. 先派发 session.create(C0)，挂起在 areal/thread/start 之前。
            let creating = Fixture::dispatch(f.session("a"), create_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = f.call("areal/thread/start").await;

            // 2. 在 C0 尚未返回 threadId 时，并发派发 C1 和 C2 绑定到 creationCommandId = C0。
            let mut sending1 = Fixture::dispatch(f.session("a"), send1_req.clone());
            tokio::task::yield_now().await;
            let mut sending2 = Fixture::dispatch(f.session("a"), send2_req.clone());
            tokio::task::yield_now().await;

            // 3. C0 在真实 Engine 中建会并回包。
            let created_thread = engine
                .create(root.to_string_lossy().into_owned())
                .await
                .unwrap();
            let thread = created_thread.id.clone();
            start_call.reply(json!({"thread": created_thread}));
            let (_, created) = creating.await.unwrap();
            let created = created.unwrap();
            assert_eq!(created["admissionState"], "accepted");
            assert_eq!(created["threadId"], thread);

            // 4. Host 按严格 FIFO 先放行 C1("1") -> Core 返回 turnId，再放行 C2("2") -> Core 返回 queueItemId。
            let mut submit_texts = Vec::new();
            let mut res1 = None;
            let mut res2 = None;
            while res1.is_none() || res2.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/capabilities" => call.reply(caps.clone()),
                            "areal/thread/observe" => {
                                let (mut snapshot, ownership, _) = engine
                                    .snapshot_and_subscribe_with_ownership(&thread, None)
                                    .await
                                    .unwrap();
                                snapshot.desktop.get_or_insert_with(Default::default);
                                call.reply(json!({"thread": snapshot, "ownership": ownership}));
                            }
                            "thread/read" => call.reply(json!({"thread":{"id":thread,"sessionId":thread,"cwd":root,"desktop":{"configuration":{"options":{}}}}})),
                            "areal/task/list" => call.reply(json!({"data":[],"nextCursor":null,"hasMore":false})),
                            "areal/turn/submit" => {
                                let native = call.request["params"].clone();
                                let text = native["intent"]["input"][0]["text"].as_str().unwrap().to_owned();
                                submit_texts.push(text);
                                let reply = engine
                                    .submit_turn("owner".into(), serde_json::from_value(native).unwrap())
                                    .await
                                    .unwrap();
                                call.reply(reply);
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut sending1, if res1.is_none() => {
                        res1 = Some(r.unwrap().1.unwrap());
                    }
                    r = &mut sending2, if res2.is_none() => {
                        res2 = Some(r.unwrap().1.unwrap());
                    }
                }
            }
            assert_eq!(submit_texts, vec!["1".to_owned(), "2".to_owned()]);
            let r1 = res1.unwrap();
            let r2 = res2.unwrap();
            assert_eq!(r1["admissionState"], "accepted");
            assert_eq!(r1["threadId"], thread);
            assert!(r1["turnId"].is_string());
            assert_eq!(r2["admissionState"], "accepted");
            assert_eq!(r2["threadId"], thread);
            assert!(r2["receipt"]["queueItemId"].is_string());

            // 5. 重复 commandId 幂等：重发 C2 不触发任何新的 Core 准入，直接返回原回执。
            let (_, dup2) = Fixture::dispatch(f.session("a"), send2_req).await.unwrap();
            assert_eq!(dup2.unwrap(), r2);

            // 释放 held 模型并关闭 engine。
            let (prompt1, release1) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(prompt1, "1");
            release1.send(()).unwrap();
            let (prompt2, release2) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(prompt2, "2");
            release2.send(()).unwrap();
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_creation_failure_propagates_cleanly_to_bound_sends() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let caps = creation_queue_caps();
            let c0 = uuid::Uuid::new_v4().to_string();
            let c1 = uuid::Uuid::new_v4().to_string();

            let create_req = f.request("session.create", json!({}), Some(&c0));
            let send1_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "must-not-drop"}),
                Some(&c1),
            );

            let creating = Fixture::dispatch(f.session("a"), create_req);
            f.call("areal/capabilities").await.reply(caps);
            let start_call = f.call("areal/thread/start").await;

            let sending1 = Fixture::dispatch(f.session("a"), send1_req.clone());
            tokio::task::yield_now().await;

            // 模拟 Core 明确拒绝建会（noMutation）。
            start_call
                .responses
                .send(CoreResponse::Message(json!({
                    "id": start_call.request["id"],
                    "error": {
                        "code": -32009,
                        "message": "creation rejected",
                        "data": {"outcome": {"kind": "noMutation"}}
                    }
                })))
                .unwrap();
            let (_, create_res) = creating.await.unwrap();
            assert_eq!(create_res.unwrap()["admissionState"], "rejected");

            let (session, send_res) = sending1.await.unwrap();
            let err = send_res.unwrap_err();
            assert_eq!(error_code(&err.to_string()), "CREATION_FAILED");
            let mut reply = json!({"code": error_code(&err.to_string())});
            gateway_owner::LocalSession(session)
                .annotate_submission_rejection(&send1_req, &err, &mut reply);
            assert_eq!(reply["submissionUnknown"], false);
            assert_eq!(reply["commandId"], c1);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn steer_degrades_to_fifo_queue_for_slash_command_compaction_and_missing_active_turn() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut caps = queue_caps();
            caps["methods"]
                .as_array_mut()
                .unwrap()
                .push(json!("turn/steer"));

            // 1. 活跃轮次中收到斜杠命令 /compact 的 steer -> 绝不注入活动轮，降级为 FIFO areal/turn/submit。
            let mut active_obs = Fixture::idle_thread(1);
            active_obs["thread"]["status"] = json!({"type": "active", "activeFlags": []});
            active_obs["thread"]["turns"] =
                json!([{"id": "turn-1", "status": "inProgress", "items": []}]);

            let slash_req = f.request(
                "session.control",
                json!({
                    "threadId": "thread",
                    "operation": "steer",
                    "expectedRevision": 1,
                    "values": {"text": "/compact", "expectedTurnId": "turn-1"}
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let sending = Fixture::dispatch(f.session("a"), slash_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            f.call("areal/thread/observe").await.reply(active_obs);
            f.workspace_admission().await;
            let submit = f.call("areal/turn/submit").await;
            assert_eq!(
                submit.request["params"]["intent"]["input"][0]["text"],
                "/compact"
            );
            submit.reply(json!({"queueItemId": "q-slash", "turn": null}));
            let (_, res) = sending.await.unwrap();
            let res = res.unwrap();
            assert_eq!(res["admissionState"], "accepted");
            assert_eq!(res["receipt"]["queueItemId"], "q-slash");
            assert_eq!(res["receipt"]["degradedToQueue"], true);

            // 2. 尚无 activeTurnId 时收到 steer -> 降级为 FIFO areal/turn/submit。
            let idle_obs = Fixture::idle_thread(1);
            let idle_req = f.request(
                "session.control",
                json!({
                    "threadId": "thread",
                    "operation": "steer",
                    "expectedRevision": 1,
                    "values": {"text": "follow-up", "expectedTurnId": "stale-turn"}
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let sending2 = Fixture::dispatch(f.session("a"), idle_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            f.call("areal/thread/observe").await.reply(idle_obs);
            f.workspace_admission().await;
            let submit2 = f.call("areal/turn/submit").await;
            submit2.reply(json!({"turn": {"id": "turn-new"}}));
            let (_, res2) = sending2.await.unwrap();
            let res2 = res2.unwrap();
            assert_eq!(res2["admissionState"], "accepted");
            assert_eq!(res2["turnId"], "turn-new");
            assert_eq!(res2["receipt"]["degradedToQueue"], true);

            // 3. 压缩中的轮次收到 steer -> 降级为 FIFO areal/turn/submit。
            let mut compacting_obs = Fixture::idle_thread(1);
            compacting_obs["thread"]["status"] = json!({"type": "active", "activeFlags": []});
            compacting_obs["thread"]["turns"] = json!([{
                "id": "turn-c",
                "status": "inProgress",
                "items": [{"id": "item-c", "type": "contextCompaction"}]
            }]);
            let compact_req = f.request(
                "session.control",
                json!({
                    "threadId": "thread",
                    "operation": "steer",
                    "expectedRevision": 1,
                    "values": {"text": "after compact", "expectedTurnId": "turn-c"}
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let sending3 = Fixture::dispatch(f.session("a"), compact_req);
            f.call("areal/capabilities").await.reply(caps);
            f.call("areal/thread/observe").await.reply(compacting_obs);
            f.workspace_admission().await;
            let submit3 = f.call("areal/turn/submit").await;
            submit3.reply(json!({"queueItemId": "q-after-compact", "turn": null}));
            let (_, res3) = sending3.await.unwrap();
            let res3 = res3.unwrap();
            assert_eq!(res3["admissionState"], "accepted");
            assert_eq!(res3["receipt"]["queueItemId"], "q-after-compact");
            assert_eq!(res3["receipt"]["degradedToQueue"], true);
        })
        .await;
}
