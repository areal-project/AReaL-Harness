//! 在实现前固定跨队列/活动轮次的并发与失败契约；真实 Engine、Store 与可控模型边界。
use areal_engine::{
    Engine, Error, Limits,
    model::{Message, Model, ModelStream},
};
use areal_protocol::{
    Input, Item,
    desktop::{QueueSteer, TurnStart},
};
use async_trait::async_trait;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::mpsc;

struct Held(mpsc::UnboundedSender<()>);
#[async_trait]
impl Model for Held {
    fn name(&self) -> &str {
        "held-queue-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        let _ = self.0.send(());
        Ok(Box::pin(futures_util::stream::pending()))
    }
}
async fn setup() -> (tempfile::TempDir, Arc<Engine>, String, String) {
    let dir = tempfile::tempdir().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let engine = Engine::open(dir.path(), Arc::new(Held(tx)), Limits::default()).unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    let turn = engine
        .start(&thread.id, vec![Input::text("hold")])
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    (dir, engine, thread.id, turn.id)
}
async fn enqueue(engine: &Arc<Engine>, thread: &str, request: &str) -> Value {
    engine
        .start_durable(
            "owner".into(),
            serde_json::from_value::<TurnStart>(json!({
                "requestId":request,"threadId":thread,"input":[{"type":"text","text":request}]
            }))
            .unwrap(),
            true,
        )
        .await
        .unwrap()
}
fn request(thread: &str, turn: &str, queued: &Value, key: &str) -> QueueSteer {
    serde_json::from_value(
        json!({"requestId":key,"threadId":thread,"expectedTurnId":turn,
        "queueItemId":queued["queueItemId"],"expectedRevision":queued["queueRevision"]}),
    )
    .unwrap()
}
async fn stop(engine: &Engine, thread: &str, turn: &str) {
    engine.interrupt(thread, turn).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), engine.wait(thread))
        .await
        .unwrap()
        .unwrap();
}
fn user_inputs(thread: &areal_protocol::Thread, text: &str) -> usize {
    thread.turns.iter().flat_map(|t| &t.items).filter(|i| matches!(i, Item::UserMessage { content,.. } if content.iter().any(|p| matches!(p,Input::Text{text:value,..} if value==text)))).count()
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_transfer_is_once_and_receipt_survives_restart() {
    let (dir, engine, thread, turn) = setup().await;
    let queued = enqueue(&engine, &thread, "queued-once").await;
    let req = request(&thread, &turn, &queued, "transfer-once");
    let (a, b) = tokio::join!(
        engine.steer_queue("owner".into(), req.clone()),
        engine.steer_queue("owner".into(), req.clone())
    );
    assert_eq!(a.unwrap(), b.unwrap());
    let state = engine.read(&thread, true).await.unwrap();
    assert_eq!(user_inputs(&state, "queued-once"), 1);
    let q = engine.queue(&thread).await.unwrap();
    assert_eq!(q.items[0].status, "steered");
    assert_eq!(q.items[0].turn_id.as_deref(), Some(turn.as_str()));
    assert_eq!(q.revision, queued["queueRevision"].as_u64().unwrap() + 1);
    let other = request(&thread, &turn, &queued, "different-key");
    assert!(matches!(
        engine.steer_queue("owner".into(), other).await,
        Err(Error::Conflict)
    ));
    let mut altered = req.clone();
    altered.expected_turn_id = "other-turn".into();
    assert!(matches!(
        engine.steer_queue("owner".into(), altered).await,
        Err(Error::Conflict)
    ));
    let receipt = engine
        .request_status("owner", &thread, "transfer-once")
        .await
        .unwrap();
    assert_eq!(receipt["data"].as_array().unwrap().len(), 1);
    stop(&engine, &thread, &turn).await;
    engine.shutdown().await;
    drop(engine);
    let (tx, _rx) = mpsc::unbounded_channel();
    let restored = Engine::open(dir.path(), Arc::new(Held(tx)), Limits::default()).unwrap();
    let again = restored.steer_queue("owner".into(), req).await.unwrap();
    assert_eq!(again, receipt["data"][0]["result"]);
    assert_eq!(
        user_inputs(&restored.read(&thread, true).await.unwrap(), "queued-once"),
        1
    );
    restored.shutdown().await;
}
#[tokio::test]
async fn stale_revision_and_wrong_turn_preserve_pending_input() {
    let (_dir, engine, thread, turn) = setup().await;
    let queued = enqueue(&engine, &thread, "keep-pending").await;
    let mut req = request(&thread, "wrong-turn", &queued, "wrong-turn-key");
    assert!(matches!(
        engine.steer_queue("owner".into(), req.clone()).await,
        Err(Error::Conflict)
    ));
    req.expected_turn_id = turn.clone();
    req.expected_revision += 1;
    assert!(matches!(
        engine.steer_queue("owner".into(), req).await,
        Err(Error::Conflict)
    ));
    assert_eq!(
        engine.queue(&thread).await.unwrap().items[0].status,
        "pending"
    );
    assert_eq!(
        user_inputs(&engine.read(&thread, true).await.unwrap(), "keep-pending"),
        0
    );
    stop(&engine, &thread, &turn).await;
    engine.shutdown().await;
}
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_race_never_loses_or_duplicates_queued_input() {
    let (_dir, engine, thread, turn) = setup().await;
    let queued = enqueue(&engine, &thread, "stop-race").await;
    let req = request(&thread, &turn, &queued, "stop-transfer");
    let (result, interrupted) = tokio::join!(
        engine.steer_queue("owner".into(), req),
        engine.interrupt(&thread, &turn)
    );
    interrupted.unwrap();
    engine.wait(&thread).await.unwrap();
    let q = engine.queue(&thread).await.unwrap();
    let n = user_inputs(&engine.read(&thread, true).await.unwrap(), "stop-race");
    match result {
        Ok(_) => {
            assert_eq!(q.items[0].status, "steered");
            assert_eq!(n, 1);
        }
        Err(Error::Conflict) => {
            assert_eq!(q.items[0].status, "pending");
            assert_eq!(n, 0);
        }
        other => panic!("{other:?}"),
    }
    engine.shutdown().await;
}
#[tokio::test]
async fn failed_store_write_keeps_queue_and_history_unmodified() {
    let (dir, engine, thread, turn) = setup().await;
    let queued = enqueue(&engine, &thread, "storage-pending").await;
    let moved = dir.path().with_extension("held");
    std::fs::rename(dir.path(), &moved).unwrap();
    std::fs::write(dir.path(), "block store directory").unwrap();
    let result = engine
        .steer_queue(
            "owner".into(),
            request(&thread, &turn, &queued, "failed-store"),
        )
        .await;
    std::fs::remove_file(dir.path()).unwrap();
    std::fs::rename(moved, dir.path()).unwrap();
    assert!(result.is_err());
    assert_eq!(
        engine.queue(&thread).await.unwrap().items[0].status,
        "pending"
    );
    assert_eq!(
        user_inputs(
            &engine.read(&thread, true).await.unwrap(),
            "storage-pending"
        ),
        0
    );
    assert!(
        engine
            .request_status("owner", &thread, "failed-store")
            .await
            .unwrap()["data"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    stop(&engine, &thread, &turn).await;
    engine.shutdown().await;
}

#[tokio::test]
async fn stop_remove_and_new_enqueue_never_inherit_an_empty_pause() {
    let (_dir, engine, thread, turn) = setup().await;
    stop(&engine, &thread, &turn).await;
    let empty = engine.queue(&thread).await.unwrap();
    assert!(!empty.paused && empty.pause_reason.is_none());
    let active = engine.start(&thread, vec![Input::text("1")]).await.unwrap();
    let two = enqueue(&engine, &thread, "2").await;
    let edit = |action: &str, args| engine.edit_queue(thread.clone(), 0, action.into(), args);
    assert!(edit("pause", json!({})).await.unwrap().paused);
    enqueue(&engine, &thread, "3").await;
    let queue = engine.queue(&thread).await.unwrap();
    assert!(!queue.paused && queue.pause_reason.is_none());
    assert!(edit("pause", json!({})).await.unwrap().paused);
    assert!(
        edit("remove", json!({"queueItemId":two["queueItemId"]}))
            .await
            .unwrap()
            .paused
    );
    let empty = edit("remove", json!({"queueItemId":queue.items[1].id}))
        .await
        .unwrap();
    assert!(!empty.paused && empty.pause_reason.is_none());
    stop(&engine, &thread, &active.id).await;
    engine.shutdown().await;
}

#[derive(Default)]
struct QueueModel {
    first: tokio::sync::Notify,
    release: tokio::sync::Notify,
}
#[async_trait]
impl Model for QueueModel {
    fn name(&self) -> &str {
        "queue-order"
    }
    async fn stream(&self, messages: Vec<Message>) -> anyhow::Result<ModelStream> {
        match messages.last().unwrap().text_content().as_str() {
            "1" => {
                self.first.notify_one();
                self.release.notified().await;
            }
            "fail" => anyhow::bail!("fixture failure"),
            "stop" => std::future::pending().await,
            _ => {}
        }
        Ok(Box::pin(futures_util::stream::iter([Ok("done".into())])))
    }
}
async fn submit(engine: &Arc<Engine>, thread: &str, text: &str) -> Value {
    engine
        .submit_turn(
            "owner".into(),
            serde_json::from_value(json!({
                "threadId":thread,"requestId":text,"expectedConfigRevision":1,
                "intent":{"type":"message","input":[{"type":"text","text":text}]}
            }))
            .unwrap(),
        )
        .await
        .unwrap()
}
async fn assert_drained(engine: &Engine, thread: &str, expected: &[&str]) {
    let mut events = engine.subscribe(thread).await.unwrap();
    let saved = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let saved = engine.read(thread, true).await.unwrap();
            let queue = &saved.desktop.as_ref().unwrap().queue;
            assert!(!queue.paused && queue.pause_reason.is_none());
            if matches!(saved.status, areal_protocol::ThreadStatus::Idle)
                && queue
                    .items
                    .iter()
                    .all(|i| matches!(i.status.as_str(), "completed" | "steered"))
            {
                break saved;
            }
            events.recv().await.unwrap();
        }
    })
    .await
    .unwrap();
    let texts: Vec<_> = saved
        .turns
        .iter()
        .flat_map(|turn| &turn.items)
        .filter_map(|item| match item {
            Item::UserMessage { content, .. } => Some(content[0].as_text()),
            _ => None,
        })
        .collect();
    assert_eq!(texts, expected);
}
#[tokio::test]
async fn stopped_or_failed_empty_queue_accepts_new_fifo_submissions() {
    for previous in ["stop", "fail"] {
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(QueueModel::default());
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap().id;
        let old = submit(&engine, &thread, previous).await;
        if previous == "stop" {
            engine
                .interrupt(&thread, old["turn"]["id"].as_str().unwrap())
                .await
                .unwrap();
        }
        let saved = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            saved.turns[0].status,
            if previous == "stop" {
                areal_protocol::TurnStatus::Interrupted
            } else {
                areal_protocol::TurnStatus::Failed
            }
        );
        for text in ["1", "2", "3"] {
            let queue = engine.queue(&thread).await.unwrap();
            assert!(!queue.paused && queue.pause_reason.is_none());
            submit(&engine, &thread, text).await;
        }
        model.release.notify_one();
        assert_drained(&engine, &thread, &[previous, "1", "2", "3"]).await;
        engine.shutdown().await;
    }
}
#[tokio::test]
async fn steer_resumes_but_reorder_preserves_the_hold_while_running_or_idle() {
    for (idle, steer) in [(true, true), (true, false), (false, true), (false, false)] {
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(QueueModel::default());
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap().id;
        let first = submit(&engine, &thread, "1").await;
        let turn = first["turn"]["id"].as_str().unwrap();
        tokio::time::timeout(Duration::from_secs(5), model.first.notified())
            .await
            .unwrap();
        let two = enqueue(&engine, &thread, "2").await;
        let three = enqueue(&engine, &thread, "3").await;
        let four = enqueue(&engine, &thread, "4").await;
        if idle {
            stop(&engine, &thread, turn).await;
        } else {
            engine
                .edit_queue(thread.clone(), 0, "pause".into(), json!({}))
                .await
                .unwrap();
        }
        let queue = engine.queue(&thread).await.unwrap();
        assert!(queue.paused);
        if steer {
            let mut req = request(&thread, if idle { "idle" } else { turn }, &four, "jump");
            req.expected_revision = queue.revision;
            let mut wrong = req.clone();
            wrong.expected_turn_id = if idle { turn } else { "idle" }.into();
            assert!(matches!(
                engine.steer_queue("owner".into(), wrong).await,
                Err(Error::Conflict)
            ));
            let receipt = engine
                .steer_queue("owner".into(), req.clone())
                .await
                .unwrap();
            assert_eq!(receipt["turnId"] == turn, !idle);
            assert_eq!(
                receipt,
                engine.steer_queue("owner".into(), req).await.unwrap()
            );
        } else {
            let reordered = engine.edit_queue(thread.clone(),queue.revision,"reorder".into(),json!({"queueItemIds":[four["queueItemId"],two["queueItemId"],three["queueItemId"]]})).await.unwrap();
            assert!(reordered.paused);
            assert_eq!(reordered.pause_reason, queue.pause_reason);
            tokio::task::yield_now().await;
            assert_eq!(engine.read(&thread, true).await.unwrap().turns.len(), 1);
            assert!(
                engine
                    .queue(&thread)
                    .await
                    .unwrap()
                    .items
                    .iter()
                    .all(|item| item.status == "pending")
            );
            engine
                .edit_queue(
                    thread.clone(),
                    reordered.revision,
                    "resume".into(),
                    json!({}),
                )
                .await
                .unwrap();
        }
        model.release.notify_one();
        assert_drained(&engine, &thread, &["1", "4", "2", "3"]).await;
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn idle_steer_requires_execution_configuration_before_starting() {
    let (_dir, engine, thread, turn) = setup().await;
    let pending = enqueue(&engine, &thread, "pending").await;
    stop(&engine, &thread, &turn).await;
    let mut req = request(&thread, "idle", &pending, "jump");
    req.expected_revision = engine.queue(&thread).await.unwrap().revision;
    engine.disable_execution();
    assert!(
        matches!(engine.steer_queue("owner".into(),req).await, Err(Error::Invalid(message)) if message.starts_with("EXECUTION_CONFIGURATION_UNAVAILABLE"))
    );
    assert!(engine.queue(&thread).await.unwrap().paused);
    engine.shutdown().await;
}
