use super::*;

#[tokio::test]
async fn pinned_lookup_avoids_a_second_cold_read_and_tracks_only_published_archives()
-> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let mut snapshot = Snapshot {
        root: dir.path().into(),
        ..Default::default()
    };

    let goal = "standalone-goal";
    let key = binding_key("goal", goal);
    let bucket_id = bucket(&key);
    let other = (0..)
        .map(|i| binding_key("goal", &format!("unrelated-{i}")))
        .find(|other| bucket(other) == bucket_id)
        .unwrap();
    let head = snapshot.index_build(&[(
        other,
        Binding {
            task_id: "other".into(),
            run_id: "old".into(),
            segment: "unused".into(),
        },
    )])?;
    let leaf = head.digest.clone();
    snapshot.catalog.bindings.insert(bucket_id, head);
    let ledger = Mutex::new(snapshot);

    let pins = pin_bindings(&ledger, goal, Some("run-check")).await?;
    let second = pin_bindings(&ledger, goal, None).await?;
    let state = ledger.lock().await;
    let conn = db::connection(dir.path(), true)?.unwrap();
    conn.execute(
        "UPDATE task_ledger SET digest='held' WHERE digest=?",
        [&leaf],
    )?;
    drop(pins);
    assert!(state.cold_run(Some(goal), None)?.is_none());
    drop(second);
    assert!(matches!(
        state.cold_run(Some(goal), None),
        Err(Error::Storage(_))
    ));
    conn.execute(
        "UPDATE task_ledger SET digest=? WHERE digest='held'",
        [&leaf],
    )?;
    drop(state);

    let pins = pin_bindings(&ledger, goal, Some("run-check")).await?;
    let mut state = ledger.lock().await;
    let mut candidate = state.clone();
    let mut run = new_run(None, 0);
    run.id = "run-check".into();
    run.goal_id = Some(goal.into());
    run.status = RunStatus::Completed;
    let mut task: Task =
        serde_json::from_value(json!({"id":"task","revision":1,"channelSequence":0,
        "owner":"test","mode":"foreground","interactionMode":"interactive","objective":"fixture",
        "paused":false,"cancelled":false,"runs":[],"messages":[]}))?;
    task.runs.push(run);
    task.runs.extend((0..MAX_RUNS).map(|_| new_run(None, 0)));
    candidate.tasks.insert("task".into(), task);
    candidate.compact(&HashSet::from(["run-check".into()]), Some("task"))?;
    assert!(state.cold_run(Some(goal), Some("run-check"))?.is_none());
    *state = candidate;
    let (owner, observed) = state.cold_run(Some(goal), Some("run-check"))?.unwrap();
    assert_eq!(
        (owner.as_str(), observed.id.as_str()),
        ("task", "run-check")
    );
    drop(state);
    assert!(matches!(
        pin_bindings(&ledger, goal, None).await,
        Err(Error::Conflict)
    ));
    drop(pins);
    let state = ledger.lock().await;
    let history = state.catalog.tasks[&super::key("task")]
        .history
        .as_ref()
        .unwrap();
    db::connection(&state.root, true)?
        .unwrap()
        .execute("DELETE FROM task_ledger WHERE digest=?", [history])?;
    drop(state);
    assert!(matches!(
        pin_bindings(&ledger, goal, None).await,
        Err(Error::Storage(_))
    ));
    Ok(())
}
