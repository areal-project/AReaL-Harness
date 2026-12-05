use super::*;
use tokio::sync::{Semaphore, mpsc};

struct PausedHost {
    called: mpsc::UnboundedSender<Value>,
    resume: Semaphore,
    closed: AtomicBool,
}
#[async_trait::async_trait]
impl tools::DynamicToolHost for PausedHost {
    fn id(&self) -> &str {
        "original-schedule-host"
    }
    fn identity(&self) -> &str {
        "owner"
    }
    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
    async fn prepare_schedule(
        &self,
        request: Value,
        _: CancellationToken,
    ) -> anyhow::Result<Value> {
        self.called.send(request)?;
        self.resume.acquire().await?.forget();
        Ok(json!({}))
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        anyhow::bail!("unexpected tool")
    }
}
#[tokio::test]
async fn scheduled_preparation_preserves_request_ownership_without_blocking_unrelated_admission() {
    for end in ["commit", "drain", "replace"] {
        let dir = tempfile::tempdir().unwrap();
        let e = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        e.task_modes.started.store(true, Ordering::Release);
        let (tx, mut calls) = mpsc::unbounded_channel();
        let host = Arc::new(PausedHost {
            called: tx,
            resume: Semaphore::new(0),
            closed: AtomicBool::new(false),
        });
        e.register_schedule_host_capabilities(host.clone(), true)
            .await
            .unwrap();
        let anchor = e.create("/workspace".into()).await.unwrap();
        let unrelated = e.create("/workspace".into()).await.unwrap();
        let request = |key: &str| {
            let r=serde_json::from_value(json!({"requestId":key,"mode":"scheduled","objective":"inspect","threadId":anchor.id,"schedule":{"at":4_000_000_000i64}})).unwrap();
            tokio::spawn({
                let e = e.clone();
                async move { e.task_create("owner".into(), r).await }
            })
        };
        let first = request("one");
        let within = Duration::from_secs(2);
        let one = tokio::time::timeout(within, calls.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(one["requestId"], "one");
        assert!(uuid::Uuid::try_parse(one["preparationId"].as_str().unwrap()).is_ok());
        let status = e.server_status().await;
        assert!(
            status["resources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["kind"] == "taskPreparation"
                    && r["count"] == 1
                    && r["state"] == "running"
                    && r["preparationId"] == one["preparationId"])
        );
        assert!(e.drain("ifIdle".into(), 0).await.is_err());
        let other = request("two");
        let duplicate = (end == "commit").then(|| request("one"));
        let two = tokio::time::timeout(within, calls.recv())
            .await
            .expect("independent preparation blocked")
            .unwrap();
        assert_eq!(two["requestId"], "two");
        assert!(uuid::Uuid::try_parse(two["preparationId"].as_str().unwrap()).is_ok());
        assert_ne!(one["preparationId"], two["preparationId"]);
        let status = e.server_status().await;
        assert!(
            status["resources"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["kind"] == "taskPreparation"
                    && r["count"] == 2
                    && r.get("preparationId").is_none())
        );
        let turn = tokio::time::timeout(
            within,
            e.start(&unrelated.id, vec![Input::text("independent")]),
        )
        .await
        .expect("unrelated Turn blocked on Host callback")
        .unwrap();
        e.interrupt(&unrelated.id, &turn.id).await.unwrap();
        e.wait(&unrelated.id).await.unwrap();
        assert!(e.drain("ifIdle".into(), 0).await.is_err());
        if end == "drain" {
            let stopped = e.drain("wait".into(), 0).await.unwrap();
            assert_eq!(stopped["draining"], true);
            assert_eq!(stopped["restartSafe"], false);
        }
        if end == "replace" {
            host.closed.store(true, Ordering::Release);
            e.register_schedule_host(ScheduleConnection::new("replacement", "owner"))
                .await
                .unwrap();
        }
        host.resume.add_permits(2);
        let one = tokio::time::timeout(within, first).await.unwrap().unwrap();
        let two = tokio::time::timeout(within, other).await.unwrap().unwrap();
        if let Some(duplicate) = duplicate {
            let one = one.unwrap();
            assert_eq!(
                tokio::time::timeout(within, duplicate)
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap(),
                one
            );
            assert_ne!(two.unwrap()["id"], one["id"]);
            assert_eq!(e.task_list().await.len(), 2);
        } else {
            assert!(matches!(one, Err(Error::Closed)));
            assert!(matches!(two, Err(Error::Closed)));
            assert!(e.task_list().await.is_empty());
        }
        assert!(calls.try_recv().is_err());
        assert_eq!(e.pending_task_creations(), 0);
        assert_eq!(e.server_status().await["restartSafe"], true);
        e.shutdown().await;
    }
}

#[tokio::test]
async fn goal_cannot_take_the_last_task_slot_reserved_by_a_host_preparation() {
    let dir = tempfile::tempdir().unwrap();
    let e = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    e.task_modes.started.store(true, Ordering::Release);
    let anchor = e.create("/workspace".into()).await.unwrap();
    let other = e.create("/workspace".into()).await.unwrap();
    let schedule = |id: &str| {
        serde_json::from_value::<TaskCreate>(json!({"requestId":id,"mode":"scheduled","threadId":anchor.id,"objective":"capacity fixture","schedule":{"at":4_000_000_000i64}})).unwrap()
    };
    let seed = e
        .task_create("owner".into(), schedule("seed"))
        .await
        .unwrap();
    {
        let mut state = e.task_modes.state.lock().await;
        let template = state.tasks[seed["id"].as_str().unwrap()].clone();
        for index in 0..MAX_TASKS - 2 {
            let mut task = template.clone();
            task.id = format!("00000000-0000-4000-8000-{index:012x}");
            state.tasks.insert(task.id.clone(), task);
        }
        state.persist(None, None).unwrap();
    }
    let (tx, mut calls) = mpsc::unbounded_channel();
    let host = Arc::new(PausedHost {
        called: tx,
        resume: Semaphore::new(0),
        closed: AtomicBool::new(false),
    });
    e.register_schedule_host_capabilities(host.clone(), true)
        .await
        .unwrap();
    let task = tokio::spawn({
        let e = e.clone();
        let request = schedule("last");
        async move { e.task_create("owner".into(), request).await }
    });
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(2), calls.recv())
            .await
            .unwrap()
            .unwrap()["requestId"],
        "last"
    );
    let goal=serde_json::from_value(json!({"requestId":"cannot-steal","threadId":other.id,"expectedRevision":0,"objective":"test task capacity"})).unwrap();
    assert!(matches!(
        e.goal_create("owner".into(), goal).await,
        Err(Error::Exhausted(_))
    ));
    assert!(e.read(&other.id, true).await.unwrap().turns.is_empty());
    host.resume.add_permits(1);
    let last = task.await.unwrap().unwrap();
    e.shutdown().await;
    drop(e);
    let restored = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    assert_eq!(restored.task_list().await.len(), MAX_TASKS);
    assert!(
        restored
            .task_read(last["id"].as_str().unwrap())
            .await
            .is_ok()
    );
    restored.shutdown().await;
}
