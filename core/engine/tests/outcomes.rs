use areal_engine::{
    Engine, Limits,
    model::{Message, Model, ModelFailure, ModelStream},
};
use areal_protocol::{Input, TurnStatus};
use async_trait::async_trait;
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

struct FailureModel {
    fault: Option<ModelFailure>,
    requests: AtomicUsize,
}
#[async_trait]
impl Model for FailureModel {
    fn name(&self) -> &str {
        "outcome-fixture"
    }
    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
        self.requests.fetch_add(1, Ordering::SeqCst);
        match self.fault {
            Some(fault) => Err(anyhow::Error::new(fault).context("model request failed")),
            None => std::future::pending().await,
        }
    }
}

#[tokio::test]
async fn terminal_codes_survive_events_storage_and_restart_without_completion_retry() {
    for (fault, idle, expected) in [
        (
            Some(ModelFailure::Truncated),
            5000,
            "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED",
        ),
        (
            Some(ModelFailure::EmptyCompletion),
            5000,
            "LLM_RESPONSE_FAILED",
        ),
        (None, 25, "LLM_RESPONSE_TIMEOUT"),
    ] {
        let data = tempfile::tempdir().unwrap();
        let model = Arc::new(FailureModel {
            fault,
            requests: AtomicUsize::new(0),
        });
        let limits = Limits {
            max_completion_retries: 0,
            max_empty_completion_retries: 0,
            watchdog_disable: true,
            stream_idle_timeout: Duration::from_millis(idle),
            model_request_timeout: Duration::from_millis(idle),
            ..Limits::default()
        };
        let engine = Engine::open(data.path(), model.clone(), limits.clone()).unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap();
        let mut events = engine.subscribe(&thread.id).await.unwrap();
        engine
            .start(&thread.id, vec![Input::text("fail once")])
            .await
            .unwrap();
        let done = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(done.turns[0].status, TurnStatus::Failed);
        let error = done.turns[0].error.as_ref().unwrap();
        assert_eq!(error.outcome.as_ref().unwrap().code, expected);
        assert_eq!(model.requests.load(Ordering::SeqCst), 1);
        let event = std::iter::from_fn(|| events.try_recv().ok())
            .find(|v| v["method"] == "turn/completed")
            .unwrap();
        assert_eq!(
            event["params"]["turn"]["error"],
            serde_json::to_value(error).unwrap()
        );
        engine.shutdown().await;
        drop(engine);
        let restored = Engine::open(data.path(), model, limits).unwrap();
        let loaded = restored.read(&thread.id, true).await.unwrap();
        assert_eq!(
            serde_json::to_value(&loaded.turns[0].error).unwrap(),
            serde_json::to_value(error).unwrap()
        );
        restored.shutdown().await;
    }
}

#[tokio::test]
async fn provider_error_named_cancelled_is_not_a_local_interrupt() {
    struct PartialFailure;
    #[async_trait]
    impl Model for PartialFailure {
        fn name(&self) -> &str {
            "cancel-text-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            Ok(Box::pin(futures_util::stream::iter([
                Ok("confirmed prefix".into()),
                Err(anyhow::Error::new(ModelFailure::InvalidToolArguments).context("cancelled")),
            ])))
        }
    }
    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        root.path(),
        Arc::new(PartialFailure),
        Limits {
            watchdog_disable: true,
            max_completion_retries: 0,
            ..Default::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("test")])
        .await
        .unwrap();
    let thread = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    let turn = &thread.turns[0];
    assert_eq!(turn.status, TurnStatus::Failed);
    assert!(turn.interruption.is_none());
    let error = turn.error.as_ref().unwrap();
    assert_eq!(error.message, "cancelled");
    assert_eq!(
        error.outcome.as_ref().unwrap().details.as_ref().unwrap()["reason"],
        "invalid_tool_arguments"
    );
    assert!(turn.items.iter().any(
        |i| matches!(i, areal_protocol::Item::AgentMessage{text,..} if text == "confirmed prefix")
    ));
    engine.shutdown().await;
}

#[tokio::test]
async fn admitted_stop_keeps_a_structured_error_received_during_header_or_stream_drain() {
    #[derive(Default)]
    struct Fixture {
        in_stream: bool,
        waiting: Arc<tokio::sync::Notify>,
        release: Arc<tokio::sync::Notify>,
    }
    #[async_trait]
    impl Model for Fixture {
        fn name(&self) -> &str {
            "failure-during-stop"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            let waiting = self.waiting.clone();
            let release = self.release.clone();
            let failure = async move {
                waiting.notify_one();
                release.notified().await;
                anyhow::Error::new(ModelFailure::ResponseTimeout)
            };
            if self.in_stream {
                Ok(Box::pin(futures_util::stream::once(async move {
                    Err(failure.await)
                })))
            } else {
                Err(failure.await)
            }
        }
    }
    for in_stream in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let model = Arc::new(Fixture {
            in_stream,
            ..Default::default()
        });
        let engine = Engine::open(
            root.path(),
            model.clone(),
            Limits {
                watchdog_disable: true,
                max_completion_retries: 0,
                ..Default::default()
            },
        )
        .unwrap();
        let thread = engine.create("/workspace".into()).await.unwrap();
        let turn = engine
            .start(&thread.id, vec![Input::text("audit")])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), model.waiting.notified())
            .await
            .unwrap();
        engine.interrupt(&thread.id, &turn.id).await.unwrap();
        model.release.notify_one();
        let ended = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
            .await
            .unwrap()
            .unwrap();
        let turn = &ended.turns[0];
        assert_eq!(turn.status, TurnStatus::Failed, "in_stream={in_stream}");
        let outcome = turn.error.as_ref().unwrap().outcome.as_ref().unwrap();
        assert_eq!(outcome.code, "LLM_RESPONSE_TIMEOUT");
        assert!(
            turn.trace
                .activities
                .iter()
                .any(|activity| activity.kind == "model"
                    && activity.status == "failed"
                    && activity.error.as_deref() == Some("LLM_RESPONSE_TIMEOUT"))
        );
        assert_eq!(outcome.details.as_ref().unwrap()["stopRequested"], true);
        engine.shutdown().await;
    }
}

#[tokio::test]
async fn stream_limit_early_exit_settles_model_trace_activity_as_failed() {
    use areal_engine::model::ModelEvent;
    struct OversizedStreamModel;
    #[async_trait]
    impl Model for OversizedStreamModel {
        fn name(&self) -> &str {
            "oversized-stream-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            Ok(Box::pin(futures_util::stream::iter([
                Ok(ModelEvent::TextDelta("0123456789abcdef".into())),
                Ok(ModelEvent::TextDelta("0123456789abcdef0123456789".into())),
            ])))
        }
    }

    let root = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        root.path(),
        Arc::new(OversizedStreamModel),
        Limits {
            max_response_bytes: 32,
            max_output_bytes: 16,
            ..Default::default()
        },
    )
    .unwrap();
    let thread = engine.create("/workspace".into()).await.unwrap();
    engine
        .start(&thread.id, vec![Input::text("trigger limit")])
        .await
        .unwrap();
    let ended = tokio::time::timeout(Duration::from_secs(5), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    let turn = &ended.turns[0];
    assert_eq!(turn.status, TurnStatus::Failed);
    let model_activity = turn
        .trace
        .activities
        .iter()
        .find(|activity| activity.kind == "model")
        .expect("model trace activity recorded");
    assert_eq!(
        model_activity.status, "failed",
        "in-stream limit failure must settle trace activity as failed rather than unknown: {model_activity:?}"
    );
    assert!(model_activity.completed_at_ms.is_some());
    assert!(model_activity.duration_ms.is_some());
    assert!(model_activity.error.is_some());
    engine.shutdown().await;
}
