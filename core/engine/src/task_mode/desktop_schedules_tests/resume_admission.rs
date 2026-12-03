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
