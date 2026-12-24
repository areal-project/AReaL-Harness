use super::*;

#[tokio::test(flavor = "current_thread")]
async fn ordinary_session_send_crosses_paused_queue_and_active_turn_change_with_real_engine() {
    tokio::task::LocalSet::new()
        .run_until(run_send_sequence())
        .await;
}

async fn run_send_sequence() {
    use areal_engine::{Engine, Limits, model};
    use std::sync::Arc;
    struct Held(mpsc::UnboundedSender<(String, tokio::sync::oneshot::Sender<()>)>);
    #[async_trait::async_trait]
    impl model::Model for Held {
        fn name(&self) -> &str {
            "host-queue"
        }
        async fn stream(
            &self,
            messages: Vec<model::Message>,
        ) -> anyhow::Result<model::ModelStream> {
            let text = messages.last().unwrap().text_content();
            if matches!(text.as_str(), "0" | "1" | "2" | "3" | "4") {
                let (reply, rx) = tokio::sync::oneshot::channel();
                self.0.send((text, reply)).unwrap();
                rx.await?;
            }
            Ok(Box::pin(futures_util::stream::iter([Ok("done".into())])))
        }
    }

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
    let mut caps = Fixture::capabilities();
    caps["features"]["ordinaryTurnSubmit"] = json!(true);
    caps["methods"]
        .as_array_mut()
        .unwrap()
        .push(json!("areal/turn/submit"));
    let mut running = None;
    for text in ["0", "1", "2", "3", "4"] {
        if text == "4" {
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
        assert_eq!(data.queue.paused, text == "3");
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
            let (prompt, _held) = tokio::time::timeout(Duration::from_secs(5), rx.recv())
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
            engine.interrupt(&thread, &turn).await.unwrap();
            engine.wait(&thread).await.unwrap();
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
    let mut caps = Fixture::capabilities();
    caps["features"]["ordinaryTurnSubmit"] = json!(true);
    caps["methods"]
        .as_array_mut()
        .unwrap()
        .extend([json!("areal/turn/submit"), json!("areal/queue/steer")]);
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
            Some("TURN_BUSY"),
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
        let sending = Fixture::dispatch(f.session("a"), request);
        f.call("areal/capabilities").await.reply(caps.clone());
        f.call("areal/thread/observe").await.reply(observed.clone());
        if let Some(error) = error {
            assert_eq!(sending.await.unwrap().1.unwrap_err().to_string(), error);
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
