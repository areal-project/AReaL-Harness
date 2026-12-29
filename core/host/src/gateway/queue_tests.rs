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
    let mut deferred = natural.then(|| engine.defer_goal_scheduler().unwrap());
    let mut running = None;
    for text in ["0", "1", "2", "3", "4"] {
        if text == "4" {
            drop(deferred.take());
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
        if text == "0" {
            f.call("areal/capabilities").await.reply(caps.clone());
        }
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
    for (index, (method, params, error)) in [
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
    ]
    .into_iter()
    .enumerate()
    {
        let request = f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()));
        let sending = Fixture::dispatch(f.session("a"), request.clone());
        if index == 0 {
            f.call("areal/capabilities").await.reply(caps.clone());
        }
        f.call("areal/thread/observe").await.reply(observed.clone());
        if let Some(error) = error {
            let (session, result) = sending.await.unwrap();
            let failure = result.unwrap_err();
            assert_eq!(failure.to_string(), error);
            if request["params"]["enqueue"] == false {
                let mut reply = json!({"code":error});
                gateway_owner::LocalSession(session)
                    .annotate_submission_rejection(&request, &failure, &mut reply).await;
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
    let before = f.host.journal.native_snapshot("project").await.unwrap();
    let err = dispatch_engine(&mut f, &engine, &thread, request.clone(), old)
        .await
        .unwrap_err();
    assert_eq!(err.to_string(), "CORE_INCOMPATIBLE", "desktop={desktop}");
    assert_eq!(
        before,
        f.host.journal.native_snapshot("project").await.unwrap()
    );
    assert!(rx.try_recv().is_err());
    // 模拟 Core 升级重连，新连接代际必须刷新能力缓存。
    f.reconnect().await;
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

use admission::dispatch_queued;

mod admission {
    use super::*;
    use futures_util::FutureExt;

    // 暂扣回包的所有权跟随观察结果。单次让步不能解锁回包或下一条追发。
    struct Admission(CoreCall);

    impl Admission {
        fn release(self) -> CoreCall {
            self.0
        }
    }

    pub(super) async fn after_join(
        held: CoreCall,
        waiter: tokio::sync::futures::Notified<'_>,
    ) -> CoreCall {
        let joined = waiter.map(move |()| Admission(held));
        let admitted = tokio::time::timeout(Duration::from_secs(5), joined)
            .await
            .expect("second send did not join the capabilities flight");
        admitted.release()
    }

    // 发送在入队前异步读取日志。只有本次请求真正占据 FIFO 槽位，才可放行下一条发送或建会回包。
    pub(super) async fn dispatch_queued(
        held: CoreCall,
        mut session: Session,
        request: Value,
    ) -> (CoreCall, tokio::task::JoinHandle<(Session, Result<Value>)>) {
        let project = unique_project_alias(
            session.bindings().unwrap(),
            request["context"]["projectId"].as_str().unwrap(),
        )
        .unwrap();
        let entry = session
            .host
            .gateway
            .get_pending_creation(
                &session.host_peer,
                &session.peer,
                &project,
                request["params"]["creationCommandId"].as_str().unwrap(),
            )
            .unwrap();
        let command = request["commandId"].as_str().unwrap().to_owned();
        let mut sending = Box::pin(async move {
            let result = session.request(&request).await;
            (session, result)
        });
        let mut held = Some(held);
        let queued = std::future::poll_fn(|cx| {
            if let std::task::Poll::Ready((_, result)) = sending.as_mut().poll(cx) {
                panic!("send completed before enqueue: {result:?}");
            }
            if entry.fifo.borrow().iter().any(|(id, _)| id == &command) {
                std::task::Poll::Ready(Admission(held.take().unwrap()))
            } else {
                std::task::Poll::Pending
            }
        });
        let admitted = tokio::time::timeout(Duration::from_secs(5), queued)
            .await
            .expect("send never entered creation FIFO");
        (admitted.release(), tokio::task::spawn_local(sending))
    }
}

fn creation_queue_caps() -> Value {
    let mut caps = queue_caps();
    caps["features"]["threadStartAdmissionGuard"] = json!(true);
    caps["features"]["permissionPresets"] = json!(true);
    caps["features"]["threadCreationJournal"]["binding"]["journalEpoch"] =
        json!("11111111-1111-4111-8111-111111111111");
    caps["features"]["threadCreationJournal"]["binding"]["coreInstanceId"] =
        json!("22222222-2222-4222-8222-222222222222");
    caps["methods"]
        .as_array_mut()
        .unwrap()
        .push(json!("areal/thread/start"));
    caps
}

async fn workspace_admission_for(f: &mut Fixture, thread: &str, root: &std::path::Path) {
    f.call("thread/read").await.reply(json!({
        "thread": {
            "id": thread,
            "sessionId": thread,
            "cwd": root,
            "desktop": {"configuration": {"options": {}}}
        }
    }));
    f.call("areal/task/list")
        .await
        .reply(json!({"data": [], "nextCursor": null, "hasMore": false}));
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
            // 校验真实序列化 JSON-RPC 帧符合协议生成的 RemoteSessionSendParams 互斥契约。
            let parsed1: areal_protocol::host::RemoteSessionSendParams =
                serde_json::from_value(send1_req["params"].clone()).unwrap();
            match parsed1 {
                areal_protocol::host::RemoteSessionSendParams::Variant2(bound) => {
                    assert_eq!(bound.creation_command_id, c0);
                    assert_eq!(bound.text, "1");
                }
                other => panic!("expected creationCommandId variant, got {other:?}"),
            }
            assert!(
                serde_json::from_value::<areal_protocol::host::RemoteSessionSendParams>(
                    json!({"text": "neither"})
                )
                .is_err()
            );
            assert!(
                serde_json::from_value::<areal_protocol::host::RemoteSessionSendParams>(json!({
                    "threadId": "thread-1",
                    "expectedConfigRevision": 0,
                    "creationCommandId": c0,
                    "text": "both"
                }))
                .is_err()
            );

            // 1. 先派发 session.create(C0)，挂起在 areal/thread/start 之前。
            let creating = Fixture::dispatch(f.session("a"), create_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = f.call("areal/thread/start").await;

            // 2. 在 C0 尚未返回 threadId 时，并发派发 C1 和 C2 绑定到 creationCommandId = C0。
            let (start_call, mut sending1) = dispatch_queued(start_call, f.session("a"), send1_req.clone()).await;
            let (start_call, mut sending2) = dispatch_queued(start_call, f.session("a"), send2_req.clone()).await;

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

            let (start_call, sending1) =
                dispatch_queued(start_call, f.session("a"), send1_req.clone()).await;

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
                .annotate_submission_rejection(&send1_req, &err, &mut reply)
                .await;
            assert_eq!(reply["submissionUnknown"], false);
            assert_eq!(reply["commandId"], c1);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_creation_cross_device_same_command_id_never_collides() {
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

            // 设备 A 与设备 B 在同一项目使用完全相同的 creationCommandId = C0。
            let c0 = uuid::Uuid::new_v4().to_string();
            let send_a_id = uuid::Uuid::new_v4().to_string();
            let send_b_id = uuid::Uuid::new_v4().to_string();

            let create_a_req = f.request("session.create", json!({}), Some(&c0));
            let create_b_req = f.request("session.create", json!({}), Some(&c0));
            let send_a_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "from-a"}),
                Some(&send_a_id),
            );
            let send_b_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "from-b"}),
                Some(&send_b_id),
            );

            let creating_a = Fixture::dispatch(f.session("a"), create_a_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_a = f.call("areal/thread/start").await;

            let creating_b = Fixture::dispatch(f.session("b"), create_b_req);
            let start_b = f.call("areal/thread/start").await;

            // 两个设备的追发消息都在各自建会未完成前挂起。
            let (start_a, mut sending_a) = dispatch_queued(start_a, f.session("a"), send_a_req).await;
            let (start_b, mut sending_b) = dispatch_queued(start_b, f.session("b"), send_b_req).await;

            // 先结算 A，再结算 B（复现旧实现中 B 后结算覆写 A 的 threadId 的跨设备路由漏洞）。
            let thread_a = engine
                .create(root.to_string_lossy().into_owned())
                .await
                .unwrap();
            let thread_b = engine
                .create(root.to_string_lossy().into_owned())
                .await
                .unwrap();
            assert_ne!(thread_a.id, thread_b.id);
            start_a.reply(json!({"thread": thread_a}));
            start_b.reply(json!({"thread": thread_b}));

            let (_, res_create_a) = creating_a.await.unwrap();
            let (_, res_create_b) = creating_b.await.unwrap();
            assert_eq!(res_create_a.unwrap()["threadId"], thread_a.id);
            assert_eq!(res_create_b.unwrap()["threadId"], thread_b.id);

            let mut routed = std::collections::BTreeMap::<String, String>::new();
            let mut res_a = None;
            let mut res_b = None;
            while res_a.is_none() || res_b.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/capabilities" => call.reply(caps.clone()),
                            "areal/thread/observe" => {
                                let tid = call.request["params"]["threadId"].as_str().unwrap().to_owned();
                                let (mut snapshot, ownership, _) = engine
                                    .snapshot_and_subscribe_with_ownership(&tid, None)
                                    .await
                                    .unwrap();
                                snapshot.desktop.get_or_insert_with(Default::default);
                                call.reply(json!({"thread": snapshot, "ownership": ownership}));
                            }
                            "thread/read" => {
                                let tid = call.request["params"]["threadId"].as_str().unwrap().to_owned();
                                call.reply(json!({"thread":{"id":tid,"sessionId":tid,"cwd":root,"desktop":{"configuration":{"options":{}}}}}));
                            }
                            "areal/task/list" => call.reply(json!({"data":[],"nextCursor":null,"hasMore":false})),
                            "areal/turn/submit" => {
                                let native = call.request["params"].clone();
                                let tid = native["threadId"].as_str().unwrap().to_owned();
                                let text = native["intent"]["input"][0]["text"].as_str().unwrap().to_owned();
                                routed.insert(text, tid);
                                let reply = engine
                                    .submit_turn("owner".into(), serde_json::from_value(native).unwrap())
                                    .await
                                    .unwrap();
                                call.reply(reply);
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut sending_a, if res_a.is_none() => {
                        res_a = Some(r.unwrap().1.unwrap());
                    }
                    r = &mut sending_b, if res_b.is_none() => {
                        res_b = Some(r.unwrap().1.unwrap());
                    }
                }
            }
            assert_eq!(routed.get("from-a"), Some(&thread_a.id));
            assert_eq!(routed.get("from-b"), Some(&thread_b.id));
            assert_eq!(res_a.unwrap()["threadId"], thread_a.id);
            assert_eq!(res_b.unwrap()["threadId"], thread_b.id);
            while let Ok((_, release)) = rx.try_recv() {
                let _ = release.send(());
            }
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_creation_generation_drift_rejects_waiting_send() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let caps = creation_queue_caps();
            let c0 = uuid::Uuid::new_v4().to_string();
            let c1 = uuid::Uuid::new_v4().to_string();
            let c2 = uuid::Uuid::new_v4().to_string();

            let create_req = f.request("session.create", json!({}), Some(&c0));
            let send1_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "head-send"}),
                Some(&c1),
            );
            let send2_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "stale-generation-send"}),
                Some(&c2),
            );

            let creating = Fixture::dispatch(f.session("a"), create_req);
            f.call("areal/capabilities").await.reply(caps);
            let start_call = f.call("areal/thread/start").await;

            // send1 和 send2 都在代际 G1("core-generation") 下挂起等待 C0。
            let (start_call, sending1) =
                dispatch_queued(start_call, f.session("a"), send1_req).await;
            let (start_call, sending2) =
                dispatch_queued(start_call, f.session("a"), send2_req).await;

            // C0 建会完成；send1 进入队首并命中能力缓存后向 Core 发 observe，同时 send2 仍在 FIFO 队内等待。
            start_call.reply(json!({"thread": {"id": "thread-g1"}}));
            let (_, create_res) = creating.await.unwrap();
            assert_eq!(create_res.unwrap()["admissionState"], "accepted");

            let head_observe = f.call("areal/thread/observe").await;

            // send2 等待期间服务代际漂移 G1 -> G2。
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .service
                .as_mut()
                .unwrap()
                .identity
                .generation = "core-generation-2".into();

            // 结束队首 send1（释放 FIFO 槽位），唤醒等待中的 send2。
            head_observe
                .responses
                .send(CoreResponse::Message(json!({
                    "id": head_observe.request["id"],
                    "error": {"code": -32009, "message": "generation changed"}
                })))
                .unwrap();
            let _ = sending1.await.unwrap();

            let (_, send2_res) = sending2.await.unwrap();
            let rejected = send2_res.unwrap();
            assert_eq!(rejected["commandId"], c2);
            assert_eq!(rejected["admissionState"], "rejected");
            assert_eq!(rejected["submissionUnknown"], false);
            assert_eq!(rejected["error"]["code"], "RESYNC_REQUIRED");
            // 绝不能在新代际 G2 下为 send2 向 Core 发出任何 capabilities / submit 请求。
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_creation_unknown_reconciled_by_command_read_allows_followup() {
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

            let create_req = f.request("session.create", json!({}), Some(&c0));
            let creating = Fixture::dispatch(f.session("a"), create_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = f.call("areal/thread/start").await;
            let start_params = start_call.request["params"].clone();
            let start_request_id = start_params["requestId"].as_str().unwrap().to_owned();
            let typed_start: areal_protocol::desktop::ThreadStart =
                serde_json::from_value(start_params).unwrap();
            let start_digest =
                areal_local_service::storage::digest(&serde_json::to_vec(&typed_start).unwrap());
            // 模拟 Core 实际已创建线程，但建会回包丢失导致 session.create 返回 UNKNOWN。
            let created_thread = engine
                .create(root.to_string_lossy().into_owned())
                .await
                .unwrap();
            let thread = created_thread.id.clone();
            start_call
                .responses
                .send(CoreResponse::Message(json!({
                    "id": start_call.request["id"],
                    "error": {"code": -32000, "message": "transport dropped"}
                })))
                .unwrap();
            let (_, create_res) = creating.await.unwrap();
            let create_res = create_res.unwrap();
            assert_eq!(create_res["admissionState"], "unknown");
            assert_eq!(create_res["submissionUnknown"], true);

            // 随后客户端通过 command.read(C0) 对账确认 C0 已被接受并产出 threadId。
            let read_req = f.request("command.read", json!({"commandId": c0}), None);
            let reading = Fixture::dispatch(f.session("a"), read_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            let read_call = f.call("areal/request/read").await;
            assert_eq!(read_call.request["params"]["requestId"], start_request_id);
            read_call.reply(json!({
                "data": [{
                    "requestId": start_request_id,
                    "method": "areal/thread/start",
                    "identity": "store",
                    "digest": start_digest,
                    "status": "completed",
                    "accepted": true,
                    "threadId": thread,
                    "result": {"threadId": thread},
                    "operation": {
                        "requestId": start_request_id,
                        "method": "areal/thread/start",
                        "target": {"kind": "thread", "threadId": thread}
                    }
                }]
            }));
            let (_, read_res) = reading.await.unwrap();
            let read_res = read_res.unwrap();
            assert_eq!(read_res["admissionState"], "accepted");
            assert_eq!(read_res["threadId"], thread);

            // 之后携带原 creationCommandId=C0 追发 session.send，必须解析到该线程而非被毒化为 CREATION_FAILED。
            let send_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "after-unknown-reconcile"}),
                Some(&c1),
            );
            let sending = Fixture::dispatch(f.session("a"), send_req);
            let (mut snapshot, ownership, _) = engine
                .snapshot_and_subscribe_with_ownership(&thread, None)
                .await
                .unwrap();
            snapshot.desktop.get_or_insert_with(Default::default);
            f.call("areal/thread/observe")
                .await
                .reply(json!({"thread": snapshot, "ownership": ownership}));
            workspace_admission_for(&mut f, &thread, &root).await;
            let submit = f.call("areal/turn/submit").await;
            assert_eq!(submit.request["params"]["threadId"], thread);
            assert_eq!(
                submit.request["params"]["intent"]["input"][0]["text"],
                "after-unknown-reconcile"
            );
            let reply = engine
                .submit_turn(
                    "owner".into(),
                    serde_json::from_value(submit.request["params"].clone()).unwrap(),
                )
                .await
                .unwrap();
            submit.reply(reply);
            let (_, send_res) = sending.await.unwrap();
            let send_res = send_res.unwrap();
            assert_eq!(send_res["admissionState"], "accepted");
            assert_eq!(send_res["threadId"], thread);
            assert!(send_res["turnId"].is_string());

            while let Ok((_, release)) = rx.try_recv() {
                let _ = release.send(());
            }
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn steer_degrades_to_fifo_queue_for_slash_command_compaction_and_missing_active_turn() {
    use areal_engine::model::{
        Message, Model, ModelCapabilities, ModelEvent, ModelStream, RequestPurpose,
    };

    struct RealCompactionModel {
        summary_entered: mpsc::UnboundedSender<tokio::sync::oneshot::Sender<()>>,
        turn_entered: mpsc::UnboundedSender<(String, tokio::sync::oneshot::Sender<()>)>,
    }
    #[async_trait::async_trait]
    impl Model for RealCompactionModel {
        fn name(&self) -> &str {
            "host-real-compaction"
        }
        fn capabilities(&self) -> ModelCapabilities {
            ModelCapabilities {
                context_window_tokens: Some(128_000),
                summary_output_tokens: Some(30_000),
                ..ModelCapabilities::text()
            }
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat_for(
            &self,
            messages: Vec<Message>,
            _: Vec<Value>,
            purpose: RequestPurpose,
        ) -> anyhow::Result<ModelStream> {
            if purpose == RequestPurpose::Summary {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = self.summary_entered.send(tx);
                let _ = rx.await;
                return Ok(Box::pin(futures_util::stream::iter([Ok(
                    ModelEvent::TextDelta("Summary produced during real compaction.".into()),
                )])));
            }
            let prompt = messages
                .last()
                .map(|m| m.text_content())
                .unwrap_or_default();
            if prompt == "active-work" {
                let (tx, rx) = tokio::sync::oneshot::channel();
                let _ = self.turn_entered.send((prompt.clone(), tx));
                let _ = rx.await;
            }
            let text = if prompt.starts_with("seed") {
                "recorded work ".repeat(3500)
            } else {
                format!("done:{prompt}")
            };
            Ok(Box::pin(futures_util::stream::iter([Ok(
                ModelEvent::TextDelta(text),
            )])))
        }
    }

    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let root = f.host.slots.borrow()["project"]
                .registration
                .workspace
                .clone();
            let dir = tempfile::tempdir().unwrap();
            let (summary_tx, mut summary_rx) = mpsc::unbounded_channel();
            let (turn_tx, mut turn_rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(RealCompactionModel {
                    summary_entered: summary_tx,
                    turn_entered: turn_tx,
                }),
                Limits {
                    context_auto_compaction: false,
                    context_recent_bytes: 256,
                    ..Limits::default()
                },
            )
            .unwrap();
            let thread = engine
                .create(root.to_string_lossy().into_owned())
                .await
                .unwrap()
                .id;
            let mut caps = queue_caps();
            caps["methods"]
                .as_array_mut()
                .unwrap()
                .push(json!("turn/steer"));

            // 先跑两轮大文本，确保真实 context_compact 会触发摘要模型调用并写入 trace.activities。
            for prompt in ["seed-1", "seed-2"] {
                engine
                    .start(&thread, vec![areal_protocol::Input::text(prompt)])
                    .await
                    .unwrap();
                engine.wait(&thread).await.unwrap();
            }

            // 1. 真实手动压缩进行中：trace.activities 含运行中的 compaction；Host 收到 steer 必须降级为
            //    areal/turn/submit，且真实 Engine 接收并排入 FIFO 队列而非报冲突。
            let compacting = {
                let engine = engine.clone();
                let thread = thread.clone();
                tokio::spawn(async move { engine.context_compact(thread).await })
            };
            let release_summary = tokio::time::timeout(Duration::from_secs(5), summary_rx.recv())
                .await
                .unwrap()
                .unwrap();

            let (mut compacting_snap, compacting_owner, _) = engine
                .snapshot_and_subscribe_with_ownership(&thread, None)
                .await
                .unwrap();
            let compacting_rev = compacting_snap
                .desktop
                .get_or_insert_with(Default::default)
                .configuration
                .revision;
            assert!(compacting_snap.turns.iter().any(|turn| {
                turn.trace
                    .activities
                    .iter()
                    .any(|a| a.kind == "compaction" && a.status == "running")
            }));
            // 同时验证活跃轮带真实 trace.activities compaction（自动压缩形态）时也命中降级。
            let mut active_compacting_obs =
                json!({"thread": compacting_snap, "ownership": compacting_owner});
            let compacting_turn_id = active_compacting_obs["thread"]["turns"]
                .as_array()
                .unwrap()
                .last()
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned();
            active_compacting_obs["thread"]["status"] =
                json!({"type": "active", "activeFlags": []});
            active_compacting_obs["thread"]["turns"]
                .as_array_mut()
                .unwrap()
                .last_mut()
                .unwrap()["status"] = json!("inProgress");

            let compact_steer_req = f.request(
                "session.control",
                json!({
                    "threadId": thread,
                    "operation": "steer",
                    "expectedRevision": compacting_rev,
                    "values": {"text": "after-real-compact", "expectedTurnId": compacting_turn_id}
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let sending_compact = Fixture::dispatch(f.session("a"), compact_steer_req);
            f.call("areal/capabilities").await.reply(caps.clone());
            f.call("areal/thread/observe")
                .await
                .reply(active_compacting_obs);
            workspace_admission_for(&mut f, &thread, &root).await;
            let submit_compact = f.call("areal/turn/submit").await;
            let submit_reply = engine
                .submit_turn(
                    "owner".into(),
                    serde_json::from_value(submit_compact.request["params"].clone()).unwrap(),
                )
                .await
                .unwrap();
            submit_compact.reply(submit_reply.clone());
            let (_, res_compact) = sending_compact.await.unwrap();
            let res_compact = res_compact.unwrap();
            assert_eq!(res_compact["admissionState"], "accepted");
            assert_eq!(res_compact["receipt"]["degradedToQueue"], true);
            assert_eq!(
                res_compact["receipt"]["queueItemId"],
                submit_reply["queueItemId"]
            );

            // 释放真实压缩，等待排队消息被 Engine 自动出队执行完毕。
            release_summary.send(()).unwrap();
            compacting.await.unwrap().unwrap();
            let compact_queued_id = submit_reply["queueItemId"].as_str().unwrap().to_owned();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
            loop {
                let saved = engine.read(&thread, true).await.unwrap();
                let item = saved
                    .desktop
                    .as_ref()
                    .and_then(|d| d.queue.items.iter().find(|i| i.id == compact_queued_id));
                if let Some(turn_id) = item.and_then(|i| i.turn_id.as_deref())
                    && let Some(turn) = saved.turns.iter().find(|t| t.id == turn_id)
                    && turn.status != areal_protocol::TurnStatus::InProgress
                {
                    assert_eq!(
                        turn.status,
                        areal_protocol::TurnStatus::Completed,
                        "drained turn failed: {:?}",
                        turn.error
                    );
                    break;
                }
                assert!(tokio::time::Instant::now() < deadline);
                tokio::time::sleep(Duration::from_millis(20)).await;
            }

            // 2. 启动真实活动轮，验证：
            //    (a) 活跃轮收到 /compact 的 steer -> 降级到 FIFO 队列；
            //    (b) 对队列中已排队的 /compact 调用 queueSteer -> Host 拒绝且不发给 Core，
            //        同时直调真实 Engine steer_queue 也拒绝，绝不以普通文本注入活动轮。
            let active_rev = engine
                .read(&thread, false)
                .await
                .unwrap()
                .desktop
                .unwrap_or_default()
                .configuration
                .revision;
            let started = engine
                .submit_turn(
                    "owner".into(),
                    areal_protocol::desktop::TurnSubmit {
                        request_id: uuid::Uuid::new_v4().to_string(),
                        thread_id: thread.clone(),
                        expected_config_revision: active_rev,
                        intent: areal_protocol::desktop::TurnSubmitIntent::Message {
                            input: vec![areal_protocol::Input::text("active-work")],
                            command: None,
                        },
                    },
                )
                .await
                .unwrap();
            let active_turn_id = started["turn"]["id"].as_str().unwrap().to_owned();
            let (_, release_active) = tokio::time::timeout(Duration::from_secs(5), turn_rx.recv())
                .await
                .unwrap()
                .unwrap();

            let (mut active_snap, active_owner, _) = engine
                .snapshot_and_subscribe_with_ownership(&thread, None)
                .await
                .unwrap();
            active_snap.desktop.get_or_insert_with(Default::default);
            let slash_req = f.request(
                "session.control",
                json!({
                    "threadId": thread,
                    "operation": "steer",
                    "expectedRevision": active_rev,
                    "values": {"text": "/compact", "expectedTurnId": active_turn_id}
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let sending_slash = Fixture::dispatch(f.session("a"), slash_req);
            f.call("areal/thread/observe")
                .await
                .reply(json!({"thread": active_snap, "ownership": active_owner}));
            workspace_admission_for(&mut f, &thread, &root).await;
            let submit_slash = f.call("areal/turn/submit").await;
            assert_eq!(
                submit_slash.request["params"]["intent"]["input"][0]["text"],
                "/compact"
            );
            let slash_reply = engine
                .submit_turn(
                    "owner".into(),
                    serde_json::from_value(submit_slash.request["params"].clone()).unwrap(),
                )
                .await
                .unwrap();
            submit_slash.reply(slash_reply.clone());
            let (_, res_slash) = sending_slash.await.unwrap();
            let res_slash = res_slash.unwrap();
            assert_eq!(res_slash["admissionState"], "accepted");
            assert_eq!(res_slash["receipt"]["degradedToQueue"], true);
            let compact_queue_item_id = slash_reply["queueItemId"].as_str().unwrap().to_owned();
            let compact_queue_rev = slash_reply["queueRevision"].as_u64().unwrap();

            // 尝试通过 queueSteer 将已排队的 /compact 提升注入活动轮：Host 必须直接拒绝。
            let (mut queued_snap, queued_owner, _) = engine
                .snapshot_and_subscribe_with_ownership(&thread, None)
                .await
                .unwrap();
            queued_snap.desktop.get_or_insert_with(Default::default);
            let qsteer_req = f.request(
                "session.control",
                json!({
                    "threadId": thread,
                    "operation": "queueSteer",
                    "expectedRevision": compact_queue_rev,
                    "values": {
                        "queueItemId": compact_queue_item_id,
                        "expectedTurnId": active_turn_id
                    }
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let qsteering = Fixture::dispatch(f.session("a"), qsteer_req);
            f.call("areal/thread/observe")
                .await
                .reply(json!({"thread": queued_snap, "ownership": queued_owner}));
            let (_, qsteer_res) = qsteering.await.unwrap();
            assert_eq!(
                error_code(&qsteer_res.unwrap_err().to_string()),
                "TARGET_CHANGED"
            );
            assert!(f.calls.try_recv().is_err());

            // 直调真实 Engine steer_queue 也必须拒绝，且 /compact 留在队列中未进入活动轮。
            let engine_err = engine
                .steer_queue(
                    "owner".into(),
                    areal_protocol::desktop::QueueSteer {
                        request_id: uuid::Uuid::new_v4().to_string(),
                        thread_id: thread.clone(),
                        expected_revision: compact_queue_rev,
                        queue_item_id: compact_queue_item_id.clone(),
                        expected_turn_id: active_turn_id.clone(),
                    },
                )
                .await
                .unwrap_err();
            assert!(matches!(engine_err, areal_engine::Error::Conflict));

            // 3. 尚无 activeTurnId（目标轮次不匹配）时收到 steer -> 降级为 FIFO areal/turn/submit。
            engine.interrupt(&thread, &active_turn_id).await.unwrap();
            let _ = release_active.send(());
            engine.wait(&thread).await.unwrap();
            let (mut idle_snap, idle_owner, _) = engine
                .snapshot_and_subscribe_with_ownership(&thread, None)
                .await
                .unwrap();
            idle_snap.desktop.get_or_insert_with(Default::default);
            let idle_req = f.request(
                "session.control",
                json!({
                    "threadId": thread,
                    "operation": "steer",
                    "expectedRevision": active_rev,
                    "values": {"text": "follow-up", "expectedTurnId": "stale-turn"}
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let sending_idle = Fixture::dispatch(f.session("a"), idle_req);
            f.call("areal/thread/observe")
                .await
                .reply(json!({"thread": idle_snap, "ownership": idle_owner}));
            workspace_admission_for(&mut f, &thread, &root).await;
            let submit_idle = f.call("areal/turn/submit").await;
            let idle_reply = engine
                .submit_turn(
                    "owner".into(),
                    serde_json::from_value(submit_idle.request["params"].clone()).unwrap(),
                )
                .await
                .unwrap();
            submit_idle.reply(idle_reply);
            let (_, res_idle) = sending_idle.await.unwrap();
            let res_idle = res_idle.unwrap();
            assert_eq!(res_idle["admissionState"], "accepted");
            assert_eq!(res_idle["receipt"]["degradedToQueue"], true);

            engine.shutdown().await;
        })
        .await;
}

struct ConfigurableHeld(mpsc::UnboundedSender<(String, tokio::sync::oneshot::Sender<()>)>);

#[async_trait::async_trait]
impl model::Model for ConfigurableHeld {
    fn name(&self) -> &str {
        "host-queue-configurable"
    }
    fn configure(
        &self,
        _parameters: &areal_protocol::desktop::ModelParameters,
    ) -> anyhow::Result<Arc<dyn model::Model>> {
        Ok(Arc::new(Self(self.0.clone())))
    }
    async fn stream(&self, messages: Vec<model::Message>) -> anyhow::Result<model::ModelStream> {
        let text = messages.last().unwrap().text_content();
        let (reply, rx) = tokio::sync::oneshot::channel();
        self.0.send((text, reply)).unwrap();
        rx.await?;
        Ok(Box::pin(futures_util::stream::iter([Ok("done".into())])))
    }
}

struct NoopDynamicToolHost;

#[async_trait::async_trait]
impl areal_engine::tools::DynamicToolHost for NoopDynamicToolHost {
    fn id(&self) -> &str {
        "noop-test-host"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        _request: Value,
        _cancel: tokio_util::sync::CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        anyhow::bail!("unexpected dynamic tool call")
    }
}

async fn real_engine_creation_caps(engine: &Arc<Engine>) -> Value {
    let mut caps = creation_queue_caps();
    caps["features"]["threadStartFirstInput"] = json!(true);
    let binding = engine.creation_admission("owner").await;
    caps["features"]["threadCreationJournal"]["binding"] = serde_json::to_value(binding).unwrap();
    caps
}

fn core_thread_start_reply(thread: &areal_protocol::Thread) -> Value {
    let mut reply = json!({ "thread": thread });
    if let Some(turn) = thread.turns.first() {
        reply["turn"] = json!(turn);
    }
    reply
}

async fn execute_real_engine_thread_start(
    engine: &Arc<Engine>,
    start_params: &Value,
    tool_host: Arc<dyn areal_engine::tools::DynamicToolHost>,
) -> areal_protocol::Thread {
    let mut typed: areal_protocol::desktop::ThreadStart =
        serde_json::from_value(start_params.clone()).unwrap();
    // 进程内单测 Engine 未挂载 Runtime，断言完 Host 下发的 permissionPreset 后由测试夹具放行真实建会。
    if !engine.permission_presets_available()
        && let Some(options) = typed.options.as_mut()
    {
        options.permission_preset = None;
    }
    engine
        .create_configured("owner".into(), typed, tool_host)
        .await
        .unwrap()
}

#[tokio::test(flavor = "current_thread")]
async fn capabilities_cache_collapses_sends_never_caches_error_and_refreshes_on_generation_change()
{
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let root = f.host.slots.borrow()["project"]
                .registration
                .workspace
                .clone();
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits::default(),
            )
            .unwrap();
            let thread = engine
                .create(root.to_string_lossy().into_owned())
                .await
                .unwrap()
                .id;
            let (mut initial_snap, _, _) = engine
                .snapshot_and_subscribe_with_ownership(&thread, None)
                .await
                .unwrap();
            let expected_rev = initial_snap
                .desktop
                .get_or_insert_with(Default::default)
                .configuration
                .revision;
            let caps = real_engine_creation_caps(&engine).await;
            let mut caps_fetches = 0usize;

            // 1. 失败的 areal/capabilities 绝不能写入缓存：首包报错后，下一次发送必须重新拉取并成功。
            let err_req = f.request(
                "session.send",
                json!({"threadId": thread, "text": "after-error-retry", "expectedConfigRevision": expected_rev}),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let failing = Fixture::dispatch(f.session("a"), err_req);
            let first_caps = f.call("areal/capabilities").await;
            caps_fetches += 1;
            first_caps
                .responses
                .send(CoreResponse::Message(json!({
                    "id": first_caps.request["id"],
                    "error": {"code": -32000, "message": "transient capabilities timeout"}
                })))
                .unwrap();
            assert!(failing.await.unwrap().1.is_err());

            // 2. 同一在线代际连续两次 session.send 只发 1 次 areal/capabilities RPC（而不是 2 次）。
            let mut releases = Vec::new();
            for text in ["msg-1", "msg-2"] {
                let req = f.request(
                    "session.send",
                    json!({"threadId": thread, "text": text, "expectedConfigRevision": expected_rev}),
                    Some(&uuid::Uuid::new_v4().to_string()),
                );
                let mut sending = Fixture::dispatch(f.session("a"), req);
                let outcome = loop {
                    tokio::select! {
                        res = &mut sending => break res.unwrap().1.unwrap(),
                        call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                            let call = call.unwrap().unwrap();
                            match call.request["method"].as_str().unwrap() {
                                "areal/capabilities" => {
                                    caps_fetches += 1;
                                    call.reply(caps.clone());
                                }
                                "areal/thread/observe" => {
                                    let (mut snap, owner, _) = engine
                                        .snapshot_and_subscribe_with_ownership(&thread, None)
                                        .await
                                        .unwrap();
                                    snap.desktop.get_or_insert_with(Default::default);
                                    call.reply(json!({"thread": snap, "ownership": owner}));
                                }
                                "thread/read" => call.reply(json!({"thread":{"id":thread,"sessionId":thread,"cwd":root,"desktop":{"configuration":{"options":{}}}}})),
                                "areal/task/list" => call.reply(json!({"data":[],"nextCursor":null,"hasMore":false})),
                                "areal/turn/submit" => {
                                    let reply = engine
                                        .submit_turn("owner".into(), serde_json::from_value(call.request["params"].clone()).unwrap())
                                        .await
                                        .unwrap();
                                    call.reply(reply);
                                }
                                other => panic!("unexpected rpc {other}"),
                            }
                        }
                    }
                };
                assert_eq!(outcome["admissionState"], "accepted");
                if text == "msg-1" {
                    let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                        .await
                        .unwrap()
                        .unwrap();
                    assert_eq!(prompt, "msg-1");
                    releases.push(release);
                }
            }
            // 1 次失败 + 1 次成功命中缓存（2 次连续 send 共 1 次成功 fetch）。
            assert_eq!(caps_fetches, 2);

            // 3. 切换 Core 服务代际并重连后，并发冷发两次 session.send 必须单飞合并为 1 次新代际 fetch。
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .service
                .as_mut()
                .unwrap()
                .identity
                .generation = "core-generation-next".into();
            f.reconnect().await;
            let mut send_a = f.request(
                "session.send",
                json!({"threadId": thread, "text": "msg-3", "expectedConfigRevision": expected_rev}),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            send_a["context"]["serviceGeneration"] = json!("core-generation-next");
            let mut send_b = f.request(
                "session.send",
                json!({"threadId": thread, "text": "msg-4", "expectedConfigRevision": expected_rev}),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            send_b["context"]["serviceGeneration"] = json!("core-generation-next");

            let host = f.host.clone();
            let joined = host.gateway.capabilities_cache.waiter_joined.notified();
            let mut fut_a = Fixture::dispatch(f.session("a"), send_a);
            let mut fut_b = Fixture::dispatch(f.session("b"), send_b);
            let held_caps = f.call("areal/capabilities").await;
            caps_fetches += 1;
            let held_caps = admission::after_join(held_caps, joined).await;
            assert!(f.calls.try_recv().is_err());
            held_caps.reply(caps.clone());

            // 两个发送都已越过能力查询。同一线程有未决提交时日志会拒绝第二笔，
            // 因此暂扣第二个观察请求，等第一笔结算后再返回最新快照。
            let observe = async |call: CoreCall| {
                let (mut snap, owner, _) = engine
                    .snapshot_and_subscribe_with_ownership(&thread, None)
                    .await
                    .unwrap();
                snap.desktop.get_or_insert_with(Default::default);
                call.reply(json!({"thread": snap, "ownership": owner}));
            };
            let first = f.call("areal/thread/observe").await;
            let mut second = Some(f.call("areal/thread/observe").await);
            observe(first).await;
            let mut done_a = None;
            let mut done_b = None;
            while done_a.is_none() || done_b.is_none() {
                tokio::select! {
                    res = &mut fut_a, if done_a.is_none() => done_a = Some(res.unwrap().1.unwrap()),
                    res = &mut fut_b, if done_b.is_none() => done_b = Some(res.unwrap().1.unwrap()),
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/capabilities" => panic!("single-flight failed: duplicate areal/capabilities on same generation"),
                            "thread/read" => call.reply(json!({"thread":{"id":thread,"sessionId":thread,"cwd":root,"desktop":{"configuration":{"options":{}}}}})),
                            "areal/task/list" => call.reply(json!({"data":[],"nextCursor":null,"hasMore":false})),
                            "areal/turn/submit" => {
                                let reply = engine
                                    .submit_turn("owner".into(), serde_json::from_value(call.request["params"].clone()).unwrap())
                                    .await
                                    .unwrap();
                                call.reply(reply);
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                }
                if (done_a.is_some() || done_b.is_some()) && let Some(call) = second.take() {
                    observe(call).await;
                }
            }
            assert_eq!(done_a.unwrap()["admissionState"], "accepted");
            assert_eq!(done_b.unwrap()["admissionState"], "accepted");
            assert_eq!(caps_fetches, 3);

            for release in releases {
                let _ = release.send(());
            }
            while let Ok((_, release)) = rx.try_recv() {
                let _ = release.send(());
            }
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn one_rtt_session_create_with_full_workbench_options_and_real_engine() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits::default(),
            )
            .unwrap();
            let caps = real_engine_creation_caps(&engine).await;
            let tool_host: Arc<dyn areal_engine::tools::DynamicToolHost> =
                Arc::new(NoopDynamicToolHost);

            let local = Session::local(f.host.clone(), "local-1rtt".into()).unwrap();
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            // 冲突检测：顶层与 firstMessage 同时声明 model/options 时必须在准入前明确拒绝。
            let mut conflict_req = f.request(
                "session.create",
                json!({
                    "model": {"providerId": "fixture", "modelId": "fixture"},
                    "firstMessage": {
                        "text": "ambiguous",
                        "model": {"providerId": "fixture", "modelId": "fixture"}
                    }
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            conflict_req["context"] = context.clone();
            let (local, conflict_res) = Fixture::dispatch(local, conflict_req).await.unwrap();
            assert_eq!(conflict_res.unwrap_err().to_string(), "INVALID_PARAMS");
            assert!(f.calls.try_recv().is_err());

            // 1. 本机桌面 1-RTT session.create：携带完整工作台选项 + 富输入 firstMessage。
            let command_id = uuid::Uuid::new_v4().to_string();
            let create_params = json!({
                "requestId": command_id,
                "parameters": {"reasoningEffort": "high", "serviceTier": "fast"},
                "options": {
                    "permissionPreset": "ask",
                    "readOnly": false,
                    "appendInstructions": "be concise"
                },
                "worktree": {"mode": "source"},
                "firstMessage": {
                    "text": "hello workbench 1rtt",
                    "conversationQuotes": [{"text": "quoted context"}]
                }
            });
            // 校验真实序列化请求帧符合协议生成的 RemoteSessionCreateParams 契约（INVALID_PARAMS=0）。
            let parsed_params: areal_protocol::host::RemoteSessionCreateParams =
                serde_json::from_value(create_params.clone()).unwrap();
            assert!(parsed_params.first_message.is_some());
            assert!(parsed_params.worktree.is_some());

            let mut create_req =
                f.request("session.create", create_params.clone(), Some(&command_id));
            create_req["context"] = context.clone();
            let mut creating = Fixture::dispatch(local, create_req.clone());

            f.call("areal/server/status")
                .await
                .reply(json!({"acceptingWork": true}));
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = tokio::select! {
                call = f.call("areal/thread/start") => call,
                res = &mut creating => panic!("1-RTT local create failed before Core: {:?}", res.unwrap().1),
            };
            let start_params = start_call.request["params"].clone();
            assert_eq!(start_params["requestId"], command_id);
            assert_eq!(start_params["parameters"]["reasoningEffort"], "high");
            assert_eq!(start_params["parameters"]["serviceTier"], "fast");
            assert_eq!(start_params["options"]["permissionPreset"], "ask");
            assert_eq!(start_params["options"]["appendInstructions"], "be concise");
            let first_input = start_params["firstInput"].as_array().unwrap();
            assert_eq!(first_input.len(), 2);
            assert_eq!(first_input[0]["text"], "hello workbench 1rtt");
            assert!(first_input[1]["text"]
                .as_str()
                .unwrap()
                .contains("quoted context"));

            let thread =
                execute_real_engine_thread_start(&engine, &start_params, tool_host.clone()).await;
            let expected_turn = thread.turns[0].id.clone();
            let expected_rev = thread
                .desktop
                .as_ref()
                .unwrap()
                .configuration
                .revision;
            start_call.reply(core_thread_start_reply(&thread));

            let (local, created) = creating.await.unwrap();
            let created = created.unwrap();
            // 校验真实序列化回执帧符合协议生成的 RemoteSessionCreateResult 契约。
            let typed_result: areal_protocol::host::RemoteSessionCreateResult =
                serde_json::from_value(created.clone()).unwrap();
            assert_eq!(typed_result.command_id, command_id);
            assert_eq!(typed_result.thread_id.as_deref(), Some(thread.id.as_str()));
            assert_eq!(
                typed_result.turn_id.as_deref(),
                Some(expected_turn.as_str())
            );
            assert_eq!(typed_result.config_revision, Some(expected_rev));
            assert_eq!(created["admissionState"], "accepted");
            assert_eq!(created["nativeRequestId"], command_id);
            assert_eq!(created["receipt"]["turnId"], expected_turn);
            assert_eq!(created["receipt"]["configRevision"], expected_rev);
            assert_eq!(created["receipt"]["result"]["turnId"], expected_turn);
            assert_eq!(created["receipt"]["result"]["configRevision"], expected_rev);
            assert_eq!(
                created["receipt"]["result"]["executionProjectId"],
                "project"
            );

            // 幂等重放：同 commandId 0 次 Core RPC 返回原回执；修改 firstMessage 报 COMMAND_CONFLICT。
            let (local, replay) = Fixture::dispatch(local, create_req.clone()).await.unwrap();
            assert_eq!(replay.unwrap(), created);
            let mut mutated_req = create_req;
            mutated_req["params"]["firstMessage"]["text"] = json!("different first message");
            let (_, mutated) = Fixture::dispatch(local, mutated_req).await.unwrap();
            assert_eq!(mutated.unwrap_err().to_string(), "COMMAND_CONFLICT");
            assert!(f.calls.try_recv().is_err());

            let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert!(prompt.contains("hello workbench 1rtt"));
            release.send(()).unwrap();

            // 2. 配对 gui-write-v1 客户端（!local）同样支持草稿选项 + firstMessage 1-RTT 建会且复用能力缓存。
            let mut paired = f.session("a");
            paired.gui_write = true;
            let paired_cmd = uuid::Uuid::new_v4().to_string();
            let paired_req = f.request(
                "session.create",
                json!({
                    "requestId": paired_cmd,
                    "parameters": {"reasoningEffort": "medium", "serviceTier": "fast"},
                    "options": {"permissionPreset": "ask", "approvalTools": [], "preapprovedTools": []},
                    "firstMessage": {"text": "paired 1rtt message"}
                }),
                Some(&paired_cmd),
            );
            let mut paired_creating = Fixture::dispatch(paired, paired_req);
            // 命中同一在线代际的能力缓存，直接进入 areal/thread/start。
            let paired_start = tokio::select! {
                call = f.call("areal/thread/start") => call,
                res = &mut paired_creating => panic!("paired 1-RTT create failed: {:?}", res.unwrap().1),
            };
            assert_eq!(
                paired_start.request["params"]["parameters"]["reasoningEffort"],
                "medium"
            );
            assert_eq!(
                paired_start.request["params"]["parameters"]["serviceTier"],
                "fast"
            );
            assert_eq!(
                paired_start.request["params"]["firstInput"][0]["text"],
                "paired 1rtt message"
            );
            let paired_thread = execute_real_engine_thread_start(
                &engine,
                &paired_start.request["params"],
                tool_host,
            )
            .await;
            let paired_turn = paired_thread.turns[0].id.clone();
            let paired_rev = paired_thread
                .desktop
                .as_ref()
                .unwrap()
                .configuration
                .revision;
            paired_start.reply(core_thread_start_reply(&paired_thread));
            let (_, paired_res) = paired_creating.await.unwrap();
            let paired_res = paired_res.unwrap();
            assert_eq!(paired_res["admissionState"], "accepted");
            assert_eq!(paired_res["threadId"], paired_thread.id);
            assert_eq!(paired_res["turnId"], paired_turn);
            assert_eq!(paired_res["configRevision"], paired_rev);

            let (prompt2, release2) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(prompt2, "paired 1rtt message");
            release2.send(()).unwrap();
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_creation_fifo_binding_with_one_rtt_first_message_and_real_engine() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let root = f.host.slots.borrow()["project"]
                .registration
                .workspace
                .clone();
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits::default(),
            )
            .unwrap();
            let caps = real_engine_creation_caps(&engine).await;
            let tool_host: Arc<dyn areal_engine::tools::DynamicToolHost> =
                Arc::new(NoopDynamicToolHost);

            let c0 = uuid::Uuid::new_v4().to_string();
            let c1 = uuid::Uuid::new_v4().to_string();
            let c2 = uuid::Uuid::new_v4().to_string();
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            let mut create_req = f.request(
                "session.create",
                json!({
                    "requestId": c0,
                    "parameters": {"reasoningEffort": "high", "serviceTier": "fast"},
                    "options": {"permissionPreset": "ask"},
                    "worktree": {"mode": "source"},
                    "firstMessage": {"text": "1"}
                }),
                Some(&c0),
            );
            create_req["context"] = context.clone();
            let mut send2_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "2"}),
                Some(&c1),
            );
            send2_req["context"] = context.clone();
            let mut send3_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "3"}),
                Some(&c2),
            );
            send3_req["context"] = context;

            // 1. 派发 1-RTT session.create(C0, firstMessage: "1")，挂起在 areal/thread/start。
            let mut caps_fetches = 0usize;
            let creating = Fixture::dispatch(
                Session::local(f.host.clone(), "local-fifo-0".into()).unwrap(),
                create_req,
            );
            f.call("areal/server/status")
                .await
                .reply(json!({"acceptingWork": true}));
            f.call("areal/capabilities").await.reply(caps.clone());
            caps_fetches += 1;
            let start_call = f.call("areal/thread/start").await;

            // 2. C0 尚未返回 threadId 时，并发追发 "2" 与 "3" 绑定到 creationCommandId = C0。
            let (start_call, mut sending2) = dispatch_queued(start_call,
                Session::local(f.host.clone(), "local-fifo-1".into()).unwrap(),
                send2_req,
            ).await;
            let (start_call, mut sending3) = dispatch_queued(start_call,
                Session::local(f.host.clone(), "local-fifo-2".into()).unwrap(),
                send3_req,
            ).await;

            // 3. C0 在真实 Engine 中完成 1-RTT 建会并启动第 1 轮（"1"）。
            let created_thread = execute_real_engine_thread_start(
                &engine,
                &start_call.request["params"],
                tool_host,
            )
            .await;
            let thread = created_thread.id.clone();
            let first_turn = created_thread.turns[0].id.clone();
            let first_rev = created_thread
                .desktop
                .as_ref()
                .unwrap()
                .configuration
                .revision;
            start_call.reply(core_thread_start_reply(&created_thread));
            let (_, created) = creating.await.unwrap();
            let created = created.unwrap();
            assert_eq!(created["admissionState"], "accepted");
            assert_eq!(created["threadId"], thread);
            assert_eq!(created["turnId"], first_turn);
            assert_eq!(created["configRevision"], first_rev);

            // 4. "2" 和 "3" 按严格 FIFO 紧跟 "1" 入队（均获得 queueItemId），且 0 次额外 areal/capabilities。
            let mut submit_texts = Vec::new();
            let mut res2 = None;
            let mut res3 = None;
            while res2.is_none() || res3.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/capabilities" => {
                                caps_fetches += 1;
                                call.reply(caps.clone());
                            }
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
                    r = &mut sending2, if res2.is_none() => res2 = Some(r.unwrap().1.unwrap()),
                    r = &mut sending3, if res3.is_none() => res3 = Some(r.unwrap().1.unwrap()),
                }
            }
            assert_eq!(caps_fetches, 1, "1-RTT create + 2 FIFO sends must share 1 capabilities fetch");
            assert_eq!(submit_texts, vec!["2".to_owned(), "3".to_owned()]);
            let r2 = res2.unwrap();
            let r3 = res3.unwrap();
            assert_eq!(r2["admissionState"], "accepted");
            assert_eq!(r2["threadId"], thread);
            assert!(r2["receipt"]["queueItemId"].is_string());
            assert!(r2.get("turnId").is_none());
            assert_eq!(r3["admissionState"], "accepted");
            assert_eq!(r3["threadId"], thread);
            assert!(r3["receipt"]["queueItemId"].is_string());
            assert!(r3.get("turnId").is_none());

            // 5. 逐一放行真实 Engine 模型，验证严格按 1 -> 2 -> 3 顺序执行。
            for expected in ["1", "2", "3"] {
                let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(prompt, expected);
                release.send(()).unwrap();
            }
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn one_rtt_create_rejects_blob_attachments_and_empty_context_parts_before_begin_creation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            // 1. 本机 gui-write：带 blob attachment 或空 text + 空 contextParts 均必须在 begin_creation 前报 INVALID_PARAMS。
            let mut local = Session::local(f.host.clone(), "local-validate".into()).unwrap();
            let invalid_cases = [
                json!({
                    "worktree": {"mode": "source"},
                    "firstMessage": {
                        "text": "check blob",
                        "attachments": [{"type": "image", "url": "areal://blob/abc123"}]
                    }
                }),
                json!({
                    "worktree": {"mode": "source"},
                    "firstMessage": {
                        "text": "",
                        "contextParts": []
                    }
                }),
                json!({
                    "worktree": {"mode": "source"},
                    "firstMessage": {
                        "text": "   ",
                        "contextParts": []
                    }
                }),
                json!({
                    "worktree": {"mode": "source"},
                    "firstMessage": {
                        "text": "",
                        "mcpContent": [{"type": "text", "text": "   "}]
                    }
                }),
            ];
            for params in &invalid_cases {
                let cmd = uuid::Uuid::new_v4().to_string();
                let mut req = f.request("session.create", params.clone(), Some(&cmd));
                req["context"] = context.clone();
                let (next, res) = Fixture::dispatch(local, req).await.unwrap();
                local = next;
                assert_eq!(res.unwrap_err().to_string(), "INVALID_PARAMS");
                assert!(
                    f.calls.try_recv().is_err(),
                    "invalid firstMessage must fail before any Core RPC"
                );
            }

            // 2. 配对 gui-write 客户端同样在准入前拒绝 blob attachment 与空 text + 空 contextParts。
            let mut paired = f.session("a");
            paired.gui_write = true;
            for params in [
                json!({
                    "firstMessage": {
                        "text": "paired blob",
                        "attachments": [{"type": "file", "url": "areal://blob/xyz999", "name": "a.txt"}]
                    }
                }),
                json!({
                    "firstMessage": {
                        "text": "",
                        "contextParts": []
                    }
                }),
            ] {
                let cmd = uuid::Uuid::new_v4().to_string();
                let req = f.request("session.create", params, Some(&cmd));
                let (next, res) = Fixture::dispatch(paired, req).await.unwrap();
                paired = next;
                assert_eq!(res.unwrap_err().to_string(), "INVALID_PARAMS");
                assert!(f.calls.try_recv().is_err());
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn one_rtt_create_with_large_mcp_blocks_keeps_worktree_catalog_compact() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits {
                    context_window_bytes: 2 * 1024 * 1024,
                    max_history_bytes: 4 * 1024 * 1024,
                    ..Limits::default()
                },
            )
            .unwrap();
            let caps = real_engine_creation_caps(&engine).await;
            let tool_host: Arc<dyn areal_engine::tools::DynamicToolHost> =
                Arc::new(NoopDynamicToolHost);

            let cmd = uuid::Uuid::new_v4().to_string();
            let block = "a".repeat(61_000);
            let mcp_content: Vec<Value> = (0..6)
                .map(|idx| json!({"type": "text", "text": format!("{idx}:{block}")}))
                .collect();
            let mut create_req = f.request(
                "session.create",
                json!({
                    "requestId": cmd,
                    "worktree": {"mode": "source"},
                    "firstMessage": {
                        "text": "six large mcp blocks",
                        "mcpContent": mcp_content
                    }
                }),
                Some(&cmd),
            );
            create_req["context"] = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            let creating = Fixture::dispatch(
                Session::local(f.host.clone(), "local-large-mcp".into()).unwrap(),
                create_req,
            );
            f.call("areal/server/status")
                .await
                .reply(json!({"acceptingWork": true}));
            f.call("areal/capabilities").await.reply(caps);
            let start_call = f.call("areal/thread/start").await;
            assert_eq!(
                start_call.request["params"]["firstInput"]
                    .as_array()
                    .unwrap()
                    .len(),
                7
            );
            let thread =
                execute_real_engine_thread_start(&engine, &start_call.request["params"], tool_host)
                    .await;
            start_call.reply(core_thread_start_reply(&thread));
            let (_, created) = creating.await.unwrap();
            let created = created.unwrap();
            assert_eq!(created["admissionState"], "accepted");
            assert_eq!(created["threadId"], thread.id);

            // 验证落盘的 worktree catalog 记录远小于 1 MiB（仅存摘要而非原始大块文本），且 operations() 正常读取。
            let home = crate::server::library_store::source_home(&f.host, &f.source).unwrap();
            let record_path = home.join("worktree-requests").join(format!("{cmd}.json"));
            let persisted_size = std::fs::metadata(&record_path).unwrap().len();
            assert!(
                persisted_size < 16 * 1024,
                "worktree catalog record must stay compact (got {persisted_size} bytes)"
            );
            let ops = crate::server::worktree_catalog::operations(&home).unwrap();
            assert_eq!(ops.len(), 1);
            assert_eq!(ops[0]["requestId"], cmd);

            while let Ok((_, release)) = rx.try_recv() {
                let _ = release.send(());
            }
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn conflicting_retry_does_not_poison_in_flight_pending_creation_or_queued_followup() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let root = f.host.slots.borrow()["project"]
                .registration
                .workspace
                .clone();
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits::default(),
            )
            .unwrap();
            let caps = real_engine_creation_caps(&engine).await;
            let tool_host: Arc<dyn areal_engine::tools::DynamicToolHost> =
                Arc::new(NoopDynamicToolHost);
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            let c0 = uuid::Uuid::new_v4().to_string();
            let c1 = uuid::Uuid::new_v4().to_string();
            let mut create_req = f.request(
                "session.create",
                json!({
                    "requestId": c0,
                    "worktree": {"mode": "source"},
                    "firstMessage": {"text": "1"}
                }),
                Some(&c0),
            );
            create_req["context"] = context.clone();
            let mut conflict_req = f.request(
                "session.create",
                json!({
                    "requestId": c0,
                    "worktree": {"mode": "source"},
                    "firstMessage": {"text": "CHANGED"}
                }),
                Some(&c0),
            );
            conflict_req["context"] = context.clone();
            let mut send2_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "2"}),
                Some(&c1),
            );
            send2_req["context"] = context.clone();

            // 1. 将 C0 挂起在准备阶段（尚未写入 native_admit），追发 "2" 进入共享 pending-creation 队列。
            let creating = Fixture::dispatch(
                Session::local(f.host.clone(), "local-c0-owner".into()).unwrap(),
                create_req,
            );
            let status_call = f.call("areal/server/status").await;
            let (status_call, mut sending2) = dispatch_queued(status_call,
                Session::local(f.host.clone(), "local-c0-followup".into()).unwrap(),
                send2_req,
            ).await;

            // 2. 另一条本机连接用同一 commandId 但篡改了 firstMessage 重试 -> 必须返回 COMMAND_CONFLICT 且不得毒化原条目！
            let (_, conflict_pre_admit) = Fixture::dispatch(
                Session::local(f.host.clone(), "local-c0-conflict-1".into()).unwrap(),
                conflict_req.clone(),
            )
            .await
            .unwrap();
            assert_eq!(
                conflict_pre_admit.unwrap_err().to_string(),
                "COMMAND_CONFLICT"
            );

            // 3. 放行准备阶段到 areal/thread/start（已落盘 native_admit），再次发冲突重试也必须返回 COMMAND_CONFLICT 且不毒化！
            status_call.reply(json!({"acceptingWork": true}));
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = f.call("areal/thread/start").await;
            let (_, conflict_post_admit) = Fixture::dispatch(
                Session::local(f.host.clone(), "local-c0-conflict-2".into()).unwrap(),
                conflict_req,
            )
            .await
            .unwrap();
            assert_eq!(
                conflict_post_admit.unwrap_err().to_string(),
                "COMMAND_CONFLICT"
            );

            // 4. 原 C0 在真实 Engine 完成建会，原 "1" 与追发 "2" 必须全部成功！
            let thread = execute_real_engine_thread_start(
                &engine,
                &start_call.request["params"],
                tool_host,
            )
            .await;
            start_call.reply(core_thread_start_reply(&thread));
            let (_, created) = creating.await.unwrap();
            let created = created.unwrap();
            assert_eq!(created["admissionState"], "accepted");
            assert_eq!(created["threadId"], thread.id);

            let mut res2 = None;
            while res2.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/thread/observe" => {
                                let (mut snapshot, ownership, _) = engine
                                    .snapshot_and_subscribe_with_ownership(&thread.id, None)
                                    .await
                                    .unwrap();
                                snapshot.desktop.get_or_insert_with(Default::default);
                                call.reply(json!({"thread": snapshot, "ownership": ownership}));
                            }
                            "thread/read" => call.reply(json!({"thread":{"id":thread.id,"sessionId":thread.id,"cwd":root,"desktop":{"configuration":{"options":{}}}}})),
                            "areal/task/list" => call.reply(json!({"data":[],"nextCursor":null,"hasMore":false})),
                            "areal/turn/submit" => {
                                let native = call.request["params"].clone();
                                let reply = engine
                                    .submit_turn("owner".into(), serde_json::from_value(native).unwrap())
                                    .await
                                    .unwrap();
                                call.reply(reply);
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut sending2 => res2 = Some(r.unwrap().1.unwrap()),
                }
            }
            let r2 = res2.unwrap();
            assert_eq!(r2["admissionState"], "accepted");
            assert_eq!(r2["threadId"], thread.id);

            for expected in ["1", "2"] {
                let (prompt, release) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(prompt, expected);
                release.send(()).unwrap();
            }
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn lost_start_response_command_read_hydrates_config_revision_for_one_rtt_create() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits::default(),
            )
            .unwrap();
            let mut caps = real_engine_creation_caps(&engine).await;
            caps["methods"]
                .as_array_mut()
                .unwrap()
                .push(json!("thread/read"));
            let tool_host: Arc<dyn areal_engine::tools::DynamicToolHost> =
                Arc::new(NoopDynamicToolHost);
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            // 1. 本机工作台 1-RTT 路径：Core 实际创建成功但 start 响应丢失，随后 command.read 经 areal/request/read + thread/read 恢复 configRevision。
            let local_cmd = uuid::Uuid::new_v4().to_string();
            let mut local_create = f.request(
                "session.create",
                json!({
                    "requestId": local_cmd,
                    "worktree": {"mode": "source"},
                    "firstMessage": {"text": "lost local start"}
                }),
                Some(&local_cmd),
            );
            local_create["context"] = context.clone();
            let local_creating = Fixture::dispatch(
                Session::local(f.host.clone(), "local-lost-1".into()).unwrap(),
                local_create,
            );
            f.call("areal/server/status")
                .await
                .reply(json!({"acceptingWork": true}));
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = f.call("areal/thread/start").await;
            let local_thread = execute_real_engine_thread_start(
                &engine,
                &start_call.request["params"],
                tool_host.clone(),
            )
            .await;
            let local_turn = local_thread.turns[0].id.clone();
            let local_rev = local_thread
                .desktop
                .as_ref()
                .unwrap()
                .configuration
                .revision;
            // 模拟 start 响应丢失（不带 rejected/noMutation，随后内部对账仍先收到瞬断使 create 返回 unknown）。
            start_call.invalid("transport lost");
            let read_during_create = f.call("areal/request/read").await;
            read_during_create.invalid("still reconnecting");
            let (_, local_unknown) = local_creating.await.unwrap();
            assert_eq!(local_unknown.unwrap()["admissionState"], "unknown");

            // 客户端调用 command.read 恢复：真实 Engine 的 find_request 仅返回 threadId + turnId，
            // Host 通过 thread/read 补回权威 configRevision。
            let mut local_read_req =
                f.request("command.read", json!({"commandId": local_cmd}), None);
            local_read_req["context"] = json!({"projectId": "project"});
            let mut local_reading = Fixture::dispatch(
                Session::local(f.host.clone(), "local-lost-read".into()).unwrap(),
                local_read_req,
            );
            let mut local_recovered = None;
            while local_recovered.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/request/read" => {
                                let req_id = call.request["params"]["requestId"].as_str().unwrap();
                                let receipts = engine.find_request("owner", req_id).await.unwrap();
                                call.reply(receipts);
                            }
                            "thread/read" => {
                                call.reply(json!({"thread": local_thread}));
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut local_reading => local_recovered = Some(r.unwrap().1.unwrap()),
                }
            }
            let local_recovered = local_recovered.unwrap();
            assert_eq!(local_recovered["admissionState"], "accepted");
            assert_eq!(local_recovered["threadId"], local_thread.id);
            assert_eq!(local_recovered["turnId"], local_turn);
            assert_eq!(local_recovered["configRevision"], local_rev);
            assert_eq!(local_recovered["receipt"]["configRevision"], local_rev);
            assert_eq!(
                local_recovered["receipt"]["result"]["configRevision"],
                local_rev
            );
            let (_, rel1) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            rel1.send(()).unwrap();

            // 2. 配对 1-RTT 路径（areal/thread/start 直接对账）：同样经 command.read 恢复 threadId + turnId + configRevision。
            let mut paired = f.session("a");
            paired.gui_write = true;
            let paired_cmd = uuid::Uuid::new_v4().to_string();
            let paired_req = f.request(
                "session.create",
                json!({
                    "requestId": paired_cmd,
                    "firstMessage": {"text": "lost paired start"}
                }),
                Some(&paired_cmd),
            );
            let paired_creating = Fixture::dispatch(paired, paired_req);
            let paired_start = f.call("areal/thread/start").await;
            let paired_thread = execute_real_engine_thread_start(
                &engine,
                &paired_start.request["params"],
                tool_host,
            )
            .await;
            let paired_turn = paired_thread.turns[0].id.clone();
            let paired_rev = paired_thread
                .desktop
                .as_ref()
                .unwrap()
                .configuration
                .revision;
            paired_start.invalid("transport lost");
            let (_, paired_unknown) = paired_creating.await.unwrap();
            assert_eq!(paired_unknown.unwrap()["admissionState"], "unknown");
            let (_, pending_snapshot) = f.host.journal.native_snapshot("project").await.unwrap();
            let paired_native_digest = pending_snapshot["pending"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["remote"]["commandId"] == paired_cmd)
                .unwrap()["nativeDigest"]
                .clone();

            let mut paired_reader = f.session("a");
            paired_reader.gui_write = true;
            let mut paired_reading = Fixture::dispatch(
                paired_reader,
                f.request("command.read", json!({"commandId": paired_cmd}), None),
            );
            let mut paired_recovered = None;
            while paired_recovered.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/capabilities" => call.reply(caps.clone()),
                            "areal/request/read" => {
                                let req_id = call.request["params"]["requestId"].as_str().unwrap();
                                let mut receipts = engine.find_request("owner", req_id).await.unwrap();
                                // 测试夹具因未挂 Runtime 移除了 permissionPreset，回填原 nativeDigest 以保持真实 Engine 仅含 threadId/turnId 的回执形态。
                                if let Some(rows) = receipts["data"].as_array_mut() {
                                    for row in rows {
                                        if row["method"] == "areal/thread/start" {
                                            row["digest"] = paired_native_digest.clone();
                                            assert!(row.get("configRevision").is_none());
                                            assert!(row["result"].get("configRevision").is_none());
                                        }
                                    }
                                }
                                call.reply(receipts);
                            }
                            "thread/read" => call.reply(json!({"thread": paired_thread})),
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut paired_reading => paired_recovered = Some(r.unwrap().1.unwrap()),
                }
            }
            let paired_recovered = paired_recovered.unwrap();
            assert_eq!(paired_recovered["admissionState"], "accepted");
            assert_eq!(paired_recovered["threadId"], paired_thread.id);
            assert_eq!(paired_recovered["turnId"], paired_turn);
            assert_eq!(paired_recovered["configRevision"], paired_rev);
            assert_eq!(paired_recovered["receipt"]["configRevision"], paired_rev);
            assert_eq!(
                paired_recovered["receipt"]["result"]["configRevision"],
                paired_rev
            );
            let (_, rel2) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            rel2.send(()).unwrap();
            engine.shutdown().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_creation_idle_submit_after_first_turn_settles_returns_turn_id() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let root = f.host.slots.borrow()["project"]
                .registration
                .workspace
                .clone();
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits::default(),
            )
            .unwrap();
            let caps = real_engine_creation_caps(&engine).await;
            let tool_host: Arc<dyn areal_engine::tools::DynamicToolHost> =
                Arc::new(NoopDynamicToolHost);
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            let c0 = uuid::Uuid::new_v4().to_string();
            let c1 = uuid::Uuid::new_v4().to_string();
            let mut create_req = f.request(
                "session.create",
                json!({
                    "requestId": c0,
                    "worktree": {"mode": "source"},
                    "firstMessage": {"text": "1"}
                }),
                Some(&c0),
            );
            create_req["context"] = context.clone();
            let creating = Fixture::dispatch(
                Session::local(f.host.clone(), "local-idle-0".into()).unwrap(),
                create_req,
            );
            f.call("areal/server/status")
                .await
                .reply(json!({"acceptingWork": true}));
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = f.call("areal/thread/start").await;
            let created_thread = execute_real_engine_thread_start(
                &engine,
                &start_call.request["params"],
                tool_host,
            )
            .await;
            let thread = created_thread.id.clone();
            let first_turn = created_thread.turns[0].id.clone();
            start_call.reply(core_thread_start_reply(&created_thread));
            let (_, created) = creating.await.unwrap();
            assert_eq!(created.unwrap()["turnId"], first_turn);

            // 放行第 1 轮并等待真实 Engine 回到空闲态。
            let (prompt1, release1) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(prompt1, "1");
            release1.send(()).unwrap();
            for _ in 0..50 {
                let (snap, _, _) = engine
                    .snapshot_and_subscribe_with_ownership(&thread, None)
                    .await
                    .unwrap();
                if matches!(snap.status, areal_protocol::ThreadStatus::Idle) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }

            // 空闲态下通过 creationCommandId 提交第 2 轮，必须直接立即启动并获得 turnId（无 queueItemId）。
            let mut send2_req = f.request(
                "session.send",
                json!({"creationCommandId": c0, "text": "2"}),
                Some(&c1),
            );
            send2_req["context"] = context;
            let mut sending2 = Fixture::dispatch(
                Session::local(f.host.clone(), "local-idle-1".into()).unwrap(),
                send2_req,
            );
            let mut res2 = None;
            while res2.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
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
                                let reply = engine
                                    .submit_turn("owner".into(), serde_json::from_value(native).unwrap())
                                    .await
                                    .unwrap();
                                call.reply(reply);
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut sending2 => res2 = Some(r.unwrap().1.unwrap()),
                }
            }
            let r2 = res2.unwrap();
            assert_eq!(r2["admissionState"], "accepted");
            assert_eq!(r2["threadId"], thread);
            let turn2 = r2["turnId"]
                .as_str()
                .expect("idle submit after turn 1 settles must return turnId");
            assert!(!turn2.is_empty());
            assert_ne!(turn2, first_turn);
            assert!(r2["receipt"].get("queueItemId").is_none());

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
async fn transient_thread_read_failure_does_not_permanently_lose_config_revision() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let dir = tempfile::tempdir().unwrap();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let engine = Engine::open(
                dir.path(),
                Arc::new(ConfigurableHeld(tx)),
                Limits::default(),
            )
            .unwrap();
            let mut caps = real_engine_creation_caps(&engine).await;
            caps["methods"]
                .as_array_mut()
                .unwrap()
                .push(json!("thread/read"));
            let tool_host: Arc<dyn areal_engine::tools::DynamicToolHost> =
                Arc::new(NoopDynamicToolHost);
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": f.host.identity.generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });

            // 1. 本机工作台 1-RTT 路径：start 响应丢失后，前两次 command.read 分别遇到 thread/read 瞬断和缺少 revision，
            //    绝不能无 configRevision 封口；第三次 thread/read 恢复后必须完整回填 configRevision。
            let local_cmd = uuid::Uuid::new_v4().to_string();
            let mut local_create = f.request(
                "session.create",
                json!({
                    "requestId": local_cmd,
                    "worktree": {"mode": "source"},
                    "firstMessage": {"text": "transient local thread/read"}
                }),
                Some(&local_cmd),
            );
            local_create["context"] = context.clone();
            let local_creating = Fixture::dispatch(
                Session::local(f.host.clone(), "local-transient-0".into()).unwrap(),
                local_create,
            );
            f.call("areal/server/status")
                .await
                .reply(json!({"acceptingWork": true}));
            f.call("areal/capabilities").await.reply(caps.clone());
            let start_call = f.call("areal/thread/start").await;
            let local_thread = execute_real_engine_thread_start(
                &engine,
                &start_call.request["params"],
                tool_host.clone(),
            )
            .await;
            let local_turn = local_thread.turns[0].id.clone();
            let local_rev = local_thread
                .desktop
                .as_ref()
                .unwrap()
                .configuration
                .revision;
            // 模拟 start 响应丢失且首次内部对账 thread/read 瞬断。
            start_call.invalid("transport lost");
            let read_during_create = f.call("areal/request/read").await;
            let req_id = read_during_create.request["params"]["requestId"]
                .as_str()
                .unwrap()
                .to_owned();
            read_during_create.reply(engine.find_request("owner", &req_id).await.unwrap());
            f.call("thread/read")
                .await
                .invalid("transient thread/read error during create");
            let (_, local_unknown_1) = local_creating.await.unwrap();
            assert_eq!(local_unknown_1.unwrap()["admissionState"], "unknown");

            // 第一次显式 command.read：thread/read 返回缺少 desktop.configuration.revision 的响应，仍不得封口。
            let mut local_read_req =
                f.request("command.read", json!({"commandId": local_cmd}), None);
            local_read_req["context"] = json!({"projectId": "project"});
            let mut reading_missing = Fixture::dispatch(
                Session::local(f.host.clone(), "local-transient-read-1".into()).unwrap(),
                local_read_req.clone(),
            );
            let mut res_missing = None;
            while res_missing.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/request/read" => {
                                let rid = call.request["params"]["requestId"].as_str().unwrap();
                                let receipts = engine.find_request("owner", rid).await.unwrap();
                                call.reply(receipts);
                            }
                            "thread/read" => {
                                call.reply(json!({"thread": {"id": local_thread.id}}));
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut reading_missing => res_missing = Some(r.unwrap().1.unwrap()),
                }
            }
            assert_eq!(res_missing.unwrap()["admissionState"], "unknown");

            // 第二次显式 command.read：thread/read 恢复正常，返回 accepted 且带权威 configRevision。
            let mut reading_ok = Fixture::dispatch(
                Session::local(f.host.clone(), "local-transient-read-2".into()).unwrap(),
                local_read_req,
            );
            let mut res_ok = None;
            while res_ok.is_none() {
                tokio::select! {
                    call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                        let call = call.unwrap().unwrap();
                        match call.request["method"].as_str().unwrap() {
                            "areal/request/read" => {
                                let rid = call.request["params"]["requestId"].as_str().unwrap();
                                let receipts = engine.find_request("owner", rid).await.unwrap();
                                call.reply(receipts);
                            }
                            "thread/read" => {
                                call.reply(json!({"thread": local_thread}));
                            }
                            other => panic!("unexpected rpc {other}"),
                        }
                    }
                    r = &mut reading_ok => res_ok = Some(r.unwrap().1.unwrap()),
                }
            }
            let local_recovered = res_ok.unwrap();
            assert_eq!(local_recovered["admissionState"], "accepted");
            assert_eq!(local_recovered["threadId"], local_thread.id);
            assert_eq!(local_recovered["turnId"], local_turn);
            assert_eq!(local_recovered["configRevision"], local_rev);
            assert_eq!(local_recovered["receipt"]["configRevision"], local_rev);
            assert_eq!(
                local_recovered["receipt"]["result"]["configRevision"],
                local_rev
            );
            let (_, rel1) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            rel1.send(()).unwrap();

            // 2. 配对 1-RTT 路径（areal/thread/start 直接对账）：thread/read 瞬断与缺失 revision 均保持 pending，
            //    待 thread/read 恢复后在 command.read 中成功回填 configRevision 并封口。
            let mut paired = f.session("a");
            paired.gui_write = true;
            let paired_cmd = uuid::Uuid::new_v4().to_string();
            let paired_req = f.request(
                "session.create",
                json!({
                    "requestId": paired_cmd,
                    "firstMessage": {"text": "transient paired thread/read"}
                }),
                Some(&paired_cmd),
            );
            let paired_creating = Fixture::dispatch(paired, paired_req);
            let paired_start = f.call("areal/thread/start").await;
            let paired_thread = execute_real_engine_thread_start(
                &engine,
                &paired_start.request["params"],
                tool_host,
            )
            .await;
            let paired_turn = paired_thread.turns[0].id.clone();
            let paired_rev = paired_thread
                .desktop
                .as_ref()
                .unwrap()
                .configuration
                .revision;
            paired_start.invalid("transport lost");
            let (_, paired_unknown) = paired_creating.await.unwrap();
            assert_eq!(paired_unknown.unwrap()["admissionState"], "unknown");
            let (_, pending_snapshot) = f.host.journal.native_snapshot("project").await.unwrap();
            let paired_native_digest = pending_snapshot["pending"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["remote"]["commandId"] == paired_cmd)
                .unwrap()["nativeDigest"]
                .clone();

            for attempt in 0..3 {
                let mut paired_reader = f.session("a");
                paired_reader.gui_write = true;
                let mut paired_reading = Fixture::dispatch(
                    paired_reader,
                    f.request("command.read", json!({"commandId": paired_cmd}), None),
                );
                let mut paired_result = None;
                while paired_result.is_none() {
                    tokio::select! {
                        call = tokio::time::timeout(Duration::from_secs(5), f.calls.recv()) => {
                            let call = call.unwrap().unwrap();
                            match call.request["method"].as_str().unwrap() {
                                "areal/capabilities" => call.reply(caps.clone()),
                                "areal/request/read" => {
                                    let rid = call.request["params"]["requestId"].as_str().unwrap();
                                    let mut receipts = engine.find_request("owner", rid).await.unwrap();
                                    if let Some(rows) = receipts["data"].as_array_mut() {
                                        for row in rows {
                                            if row["method"] == "areal/thread/start" {
                                                row["digest"] = paired_native_digest.clone();
                                            }
                                        }
                                    }
                                    call.reply(receipts);
                                }
                                "thread/read" => match attempt {
                                    0 => call.invalid("transient paired thread/read failure"),
                                    1 => call.reply(json!({"thread": {"id": paired_thread.id}})),
                                    _ => call.reply(json!({"thread": paired_thread})),
                                },
                                other => panic!("unexpected rpc {other}"),
                            }
                        }
                        r = &mut paired_reading => paired_result = Some(r.unwrap().1.unwrap()),
                    }
                }
                let paired_result = paired_result.unwrap();
                if attempt < 2 {
                    assert_eq!(paired_result["admissionState"], "unknown");
                    let (_, snap) = f.host.journal.native_snapshot("project").await.unwrap();
                    assert!(
                        snap["pending"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|row| row["remote"]["commandId"] == paired_cmd),
                        "attempt {attempt}: command must stay pending until configRevision is hydrated"
                    );
                } else {
                    assert_eq!(paired_result["admissionState"], "accepted");
                    assert_eq!(paired_result["threadId"], paired_thread.id);
                    assert_eq!(paired_result["turnId"], paired_turn);
                    assert_eq!(paired_result["configRevision"], paired_rev);
                    assert_eq!(paired_result["receipt"]["configRevision"], paired_rev);
                    assert_eq!(
                        paired_result["receipt"]["result"]["configRevision"],
                        paired_rev
                    );
                }
            }
            let (_, rel2) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            rel2.send(()).unwrap();
            engine.shutdown().await;
        })
        .await;
}
