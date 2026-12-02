use super::*;

struct Pending;

#[async_trait::async_trait]
impl Model for Pending {
    fn name(&self) -> &str {
        "child-budget-fixture"
    }

    async fn stream(&self, _: Vec<Message>) -> anyhow::Result<crate::model::ModelStream> {
        Ok(Box::pin(futures_util::stream::pending()))
    }
}

fn cap(thread: &Thread) -> Option<usize> {
    thread
        .turns
        .last()
        .and_then(|turn| turn.configuration.as_ref())
        .and_then(|configuration| configuration.options.max_model_rounds)
}

#[test]
fn long_horizon_child_budget_clips_default_and_preserves_explicit_boundaries() {
    assert_eq!(
        allocate_child_model_rounds(0, None, None, None).unwrap(),
        None
    );
    assert_eq!(
        allocate_child_model_rounds(0, None, Some(7), Some(3)).unwrap(),
        None
    );
    assert_eq!(
        allocate_child_model_rounds(1024, None, None, None).unwrap(),
        Some(1024)
    );
    assert_eq!(
        allocate_child_model_rounds(1024, None, Some(7), None).unwrap(),
        Some(7)
    );
    assert_eq!(
        allocate_child_model_rounds(1024, None, Some(7), Some(3)).unwrap(),
        Some(3)
    );
    assert_eq!(
        allocate_child_model_rounds(1024, Some(2), Some(7), Some(3)).unwrap(),
        Some(2)
    );
    for (requested, parent, side) in [
        (Some(0), None, None),
        (Some(1025), None, None),
        (Some(8), Some(7), None),
        (Some(4), Some(7), Some(3)),
        (None, Some(0), None),
    ] {
        assert!(allocate_child_model_rounds(1024, requested, parent, side).is_err());
    }
    assert!(allocate_child_model_rounds(1025, None, None, None).is_err());
    assert!(
        validate_legacy_arguments(
            "agent_spawn",
            &json!({"prompt":"child","maxModelRounds":1025})
        )
        .unwrap()
        .is_err()
    );
    assert!(
        validate_legacy_arguments(
            "agent_spawn",
            &json!({"prompt":"child","maxModelRounds":1024})
        )
        .unwrap()
        .is_ok()
    );
}

#[tokio::test]
async fn long_horizon_child_budget_zero_keeps_existing_inheritance() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(dir.path(), Arc::new(Pending), Limits::default()).unwrap();
    let parent = engine
        .create(dir.path().to_str().unwrap().into())
        .await
        .unwrap();
    engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    let (unlimited, _) = engine
        .spawn_child(&parent.id, vec![Input::text("first")])
        .await
        .unwrap();
    assert_eq!(cap(&unlimited), None);
    let parent_cell = engine.cell(&parent.id).await.unwrap();
    parent_cell
        .state
        .lock()
        .await
        .thread
        .turns
        .last_mut()
        .unwrap()
        .configuration
        .get_or_insert_with(Default::default)
        .options
        .max_model_rounds = Some(7);
    let (inherited, _) = engine
        .spawn_child(&parent.id, vec![Input::text("second")])
        .await
        .unwrap();
    assert_eq!(cap(&inherited), Some(7));
    engine.shutdown().await;
}

#[tokio::test]
async fn long_horizon_child_budget_applies_to_direct_spawn_without_capping_root_or_sharing() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(Pending),
        Limits {
            default_child_model_rounds: 1024,
            ..Limits::default()
        },
    )
    .unwrap();
    let parent = engine
        .create(dir.path().to_str().unwrap().into())
        .await
        .unwrap();
    engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    for input in ["first independent child", "second independent child"] {
        let (child, _) = engine
            .spawn_child(&parent.id, vec![Input::text(input)])
            .await
            .unwrap();
        assert_eq!(cap(&child), Some(1024));
    }
    let unchanged_parent = engine.read(&parent.id, true).await.unwrap();
    assert_eq!(
        cap(&unchanged_parent),
        None,
        "default child allocation must not cap the root"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn long_horizon_child_budget_respects_parent_override_and_smaller_request() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        dir.path(),
        Arc::new(Pending),
        Limits {
            default_child_model_rounds: 1024,
            ..Limits::default()
        },
    )
    .unwrap();
    let parent = engine
        .create(dir.path().to_str().unwrap().into())
        .await
        .unwrap();
    let turn = engine
        .start(&parent.id, vec![Input::text("parent")])
        .await
        .unwrap();
    let cell = engine.cell(&parent.id).await.unwrap();
    cell.state
        .lock()
        .await
        .thread
        .turns
        .last_mut()
        .unwrap()
        .configuration
        .get_or_insert_with(Default::default)
        .options
        .max_model_rounds = Some(7);
    let (inherited, _) = engine
        .spawn_child(&parent.id, vec![Input::text("inherited")])
        .await
        .unwrap();
    assert_eq!(cap(&inherited), Some(7));
    let (small, _) = engine
        .spawn_child_inner(
            &parent.id,
            vec![Input::text("small")],
            false,
            Some(&turn.id),
            None,
            Some(2),
        )
        .await
        .unwrap();
    assert_eq!(cap(&small), Some(2));
    assert!(
        engine
            .spawn_child_inner(
                &parent.id,
                vec![Input::text("too large")],
                false,
                Some(&turn.id),
                None,
                Some(8)
            )
            .await
            .is_err()
    );
    assert_eq!(cap(&engine.read(&parent.id, true).await.unwrap()), Some(7));
    engine.shutdown().await;
}
