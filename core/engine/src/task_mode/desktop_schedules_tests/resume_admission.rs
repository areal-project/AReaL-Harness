use super::*;

// 把合法的暂停 Run/Goal 固定在提交边界，停用自动调度器，以免它抢先消费 resumeRequested。
#[tokio::test]
async fn paused_run_resume_waiting_for_its_thread_does_not_block_an_unrelated_turn() {
    for replace in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
        engine.task_modes.started.store(true, Ordering::Release);
        let anchor = engine.create("/workspace".into()).await.unwrap();
        let target = engine.create("/workspace".into()).await.unwrap();
        let unrelated = engine.create("/workspace".into()).await.unwrap();
        let created = engine
            .task_create(
                "owner".into(),
                serde_json::from_value(json!({
                    "requestId":"create-resume-case","mode":"scheduled","objective":"inspect",
                    "threadId":anchor.id,"schedule":{"at":4_000_000_000i64}
                }))
                .unwrap(),
            )
            .await
            .unwrap();
        let task_id = created["id"].as_str().unwrap();
        let mut run = new_run(Some(target.id.clone()), now());
        run.goal_id = Some("goal".into());
        run.status = RunStatus::Paused;
        let run_id = run.id.clone();
        engine
            .edit_task(task_id, |task| task.runs.push(run))
            .await
            .unwrap();
        let task = engine.task_read(task_id).await.unwrap();
        let request: TaskControl = serde_json::from_value(json!({
            "requestId":"resume-case","taskId":task_id,"expectedRevision":task.revision,"expectedRunId":run_id
        })).unwrap();
        let cell = engine.raw_cell(&target.id).await.unwrap();
        let mut blocker = cell.state.lock().await;
        blocker.thread.goals.goal = Some(
            serde_json::from_value(json!({
                "id":"goal","threadId":target.id,"status":"paused","objective":"inspect",
                "usage":GoalUsage::default(),"settling":false,"waitingForInput":false,
                "waitingForCapacity":false,"unreportedTurns":0
            }))
            .unwrap(),
        );
        engine.persist(&blocker.thread).await.unwrap();
        let refs = Arc::strong_count(&cell);
        let resume = tokio::spawn({
            let e = engine.clone();
            let r = request.clone();
            async move { e.task_control("owner".into(), "resumeRun".into(), r).await }
        });
        let within = Duration::from_secs(2);
        tokio::time::timeout(within, async {
            // 只有这个 resume 能通过目录取得目标 Cell；持锁让它在本次准入处停住。
            while Arc::strong_count(&cell) == refs {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("resume did not reach the target Cell");
        let independent = tokio::time::timeout(
            within,
            engine.start(&unrelated.id, vec![Input::text("independent")]),
        )
        .await;
        if replace {
            engine
                .edit_task(task_id, |task| {
                    task.runs.last_mut().unwrap().status = RunStatus::Cancelled;
                    task.runs.push(new_run(None, now()));
                })
                .await
                .unwrap();
        }
        drop(blocker);
        let result = tokio::time::timeout(within, resume).await.unwrap().unwrap();
        if replace {
            assert!(matches!(result, Err(Error::Conflict)));
            let latest = engine.task_read(task_id).await.unwrap();
            assert_ne!(latest.runs.last().unwrap().id, run_id);
            assert!(latest.runs.last().unwrap().reason.is_none());
        } else {
            assert_eq!(
                result.unwrap(),
                engine
                    .task_control("owner".into(), "resumeRun".into(), request)
                    .await
                    .unwrap()
            );
            let latest = engine.task_read(task_id).await.unwrap();
            assert_eq!(latest.revision, task.revision + 1);
            assert_eq!(
                latest.runs.last().unwrap().reason.as_deref(),
                Some("resumeRequested")
            );
        }
        if let Ok(Ok(turn)) = &independent {
            engine.interrupt(&unrelated.id, &turn.id).await.unwrap();
        }
        engine.shutdown().await;
        assert!(
            matches!(independent, Ok(Ok(_))),
            "resume held the global admission gate while blocked on its target Cell"
        );
    }
}

#[tokio::test]
async fn accepted_resume_run_blocks_idle_drain_rotation_and_model_reload() {
    struct ResumeHost {
        entered: tokio::sync::Notify,
        release: tokio::sync::Notify,
    }
    #[async_trait::async_trait]
    impl tools::DynamicToolHost for ResumeHost {
        fn id(&self) -> &str {
            "resume-host"
        }
        fn identity(&self) -> &str {
            "owner"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn prepare_schedule(
            &self,
            request: Value,
            _: CancellationToken,
        ) -> anyhow::Result<Value> {
            if request["intent"] == "resume" {
                self.entered.notify_one();
                self.release.notified().await;
            }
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

    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    let host = Arc::new(ResumeHost {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    engine
        .register_schedule_host_capabilities(host.clone(), false)
        .await
        .unwrap();
    let anchor = engine.create("/workspace".into()).await.unwrap();
    let target = engine.create("/workspace".into()).await.unwrap();
    let goal_id = id();
    {
        let cell = engine.raw_cell(&target.id).await.unwrap();
        let mut state = cell.state.lock().await;
        state.thread.desktop = Some(Default::default());
        state.thread.goals.goal = Some(
            serde_json::from_value(json!({
                "id": goal_id, "threadId": target.id, "status": "paused", "objective": "inspect",
                "usage": GoalUsage::default(), "settling": false, "waitingForInput": false,
                "waitingForCapacity": false, "unreportedTurns": 0
            }))
            .unwrap(),
        );
        engine.persist(&state.thread).await.unwrap();
    }
    engine.start_task_scheduler();

    let created = engine
        .task_create(
            "owner".into(),
            serde_json::from_value(json!({
                "requestId":"create-scheduled","mode":"scheduled","objective":"inspect",
                "threadId":anchor.id,"schedule":{"at":4_000_000_000i64}
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let task_id = created["id"].as_str().unwrap().to_owned();
    let mut run = new_run(Some(target.id.clone()), now());
    run.goal_id = Some(goal_id.clone());
    run.started_at = Some(now());
    run.status = RunStatus::Paused;
    let run_id = run.id.clone();
    engine
        .edit_task(&task_id, |task| task.runs.push(run))
        .await
        .unwrap();
    engine.shutdown().await;
    drop(engine);
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    engine
        .register_schedule_host_capabilities(host.clone(), false)
        .await
        .unwrap();
    engine.start_task_scheduler();
    let task = engine.task_read(&task_id).await.unwrap();
    let old = json!({"applied":{"revision":"old","sequence":1}});
    *engine.configuration_status.write().unwrap() = old.clone();

    engine
        .task_control(
            "owner".into(),
            "resumeRun".into(),
            TaskControl {
                request_id: "accept-resume".into(),
                task_id: task_id.clone(),
                expected_revision: task.revision,
                expected_run_id: Some(run_id.clone()),
            },
        )
        .await
        .unwrap();
    // Core 时钟不再扫描定时任务。显式推进这次已经受理的恢复，验证原准入门。
    let drive = tokio::spawn({
        let engine = engine.clone();
        let task_id = task_id.clone();
        async move { engine.advance_task(&task_id).await }
    });
    tokio::time::timeout(Duration::from_secs(2), host.entered.notified())
        .await
        .expect("scheduler must enter Host resume preparation");

    // resumeRun 已获持久受理、正在门外等待 Host：任何条件空闲动作都不得把实例判为空闲或关门。
    assert!(matches!(
        engine.drain("ifIdle".into(), 0).await,
        Err(Error::Rejected(_))
    ));
    let rotation = engine.drain("runtimeRotation".into(), 0).await.unwrap();
    assert_eq!(rotation["draining"], false);
    assert_eq!(rotation["acceptingWork"], true);
    let reload = engine
        .apply_configured_models(
            areal_protocol::desktop::AppliedModelConfiguration {
                revision: "old".into(),
                sequence: 1,
            },
            crate::desktop::PreparedModelConfiguration {
                catalog: Default::default(),
                credentials: Default::default(),
                default_revision: "new".into(),
                default_model: Arc::new(Pending),
                default_name: "new".into(),
                default_parameters: Default::default(),
                archive: Default::default(),
                status: json!({"applied":{"revision":"new","sequence":2}}),
            },
        )
        .await;
    assert!(
        reload.is_err(),
        "reload succeeded while resumeRun was in flight"
    );
    assert_eq!(*engine.configuration_status.read().unwrap(), old);

    host.release.notify_one();
    drive.await.unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(3), async {
        while engine.task_read(&task_id).await.unwrap().runs[0].status != RunStatus::Running {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("accepted resumeRun must transition to Running after Host preparation");
    engine.shutdown().await;
}
