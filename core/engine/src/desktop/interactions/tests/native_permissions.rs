use super::*;
use areal_config::{PermissionConfig, PermissionMode};

struct BrowserHost;
#[async_trait::async_trait]
impl crate::tools::DynamicToolHost for BrowserHost {
    fn id(&self) -> &str {
        "browser-host"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(
        &self,
        _: Value,
        _: CancellationToken,
    ) -> anyhow::Result<areal_protocol::DynamicToolResponse> {
        unreachable!("approval must not execute the tool")
    }
}

#[tokio::test]
async fn external_native_writes_respect_permission_precedence_and_grant_scope() {
    use PermissionPreset::{Ask, FullAccess};
    for (preset, rule, expected) in [
        (None, "unconfigured", "prompt"),
        (None, "default", "prompt"),
        (Some(Ask), "default", "prompt"),
        (Some(FullAccess), "default", "allow"),
        (None, "yolo", "allow"),
        (None, "allow", "allow"),
        (Some(Ask), "allow", "allow"),
        (Some(FullAccess), "deny", "deny"),
        (Some(FullAccess), "ask", "prompt"),
        (Some(FullAccess), "forced", "prompt"),
        (Some(Ask), "allowSession", "prompt"),
        (None, "allowProject", "prompt"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let model = Arc::new(Pending::default());
        let engine = Engine::open(dir.path(), model.clone(), Limits::default()).unwrap();
        let tool = "browser_v1";
        let mut config = PermissionConfig {
            mode: PermissionMode::AskPermissions,
            ..Default::default()
        };
        match rule {
            "yolo" => config.mode = PermissionMode::Yolo,
            "allow" => config.allow.push(tool.into()),
            "deny" => config.deny.push(tool.into()),
            "ask" => config.ask.push(tool.into()),
            _ => {}
        }
        if rule != "unconfigured" {
            engine.set_permissions(config, None).unwrap();
        }
        let thread = engine.create("/workspace".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let turn = engine
            .start(&thread.id, vec![Input::text("browser")])
            .await
            .unwrap();
        model.0.notified().await;
        {
            let mut bindings = cell.bindings.write().await;
            bindings.registry = bindings
                .registry
                .with_dynamic(&[areal_protocol::desktop::browser_v1_tool()])
                .unwrap();
            bindings.host = Some(Arc::new(BrowserHost));
            let mut state = cell.state.lock().await;
            let options = &mut state
                .thread
                .turns
                .last_mut()
                .unwrap()
                .configuration
                .get_or_insert_with(Default::default)
                .options;
            options.permission_preset = preset;
            if rule == "forced" {
                options.approval_tools.push(tool.into());
            }
        }
        for operation in ["navigate", "act"] {
            let parameters = if operation == "navigate" {
                json!({"url":"https://example.org/"})
            } else {
                json!({"action":{"kind":"click","ref":"r1"},"snapshotId":"snapshot"})
            };
            let args = json!({"operation":operation,"parameters":parameters});
            let remembered = matches!(rule, "allowSession" | "allowProject");
            for (attempt, epoch) in
                [1, 1, 2]
                    .into_iter()
                    .enumerate()
                    .take(if remembered { 3 } else { 1 })
            {
                let plan = json!({"providerKind":"native_webview","operation":operation,"canonicalOp":operation,
                    "pageId":"page","hostGeneration":"browser-host","browserHostId":"host","pageGeneration":1,
                    "origin":"https://example.org","currentOrigin":"https://example.org","resolvedTargetOrigin":"https://example.org",
                    "controlEpoch":epoch,"parameters":parameters});
                assert!(crate::permissions::valid_native_plan(&plan, &args));
                let mut changed = cell.interaction_changed.subscribe();
                let mut pending = tokio::spawn({
                    let (engine, cell, args) = (engine.clone(), cell.clone(), args.clone());
                    async move {
                        engine
                            .approval_with_browser_plan(
                                &cell,
                                &format!("{operation}-{attempt}"),
                                tool,
                                &args,
                                Some((&plan, "desktop-owner")),
                                &CancellationToken::new(),
                            )
                            .await
                    }
                });
                let actual = tokio::select! {
                    result = &mut pending => match result.unwrap() {
                        Ok(()) => "allow",
                        Err(error) => { assert!(error.to_string().contains("permissions.deny"), "{error}"); "deny" }
                    },
                    event = changed.changed() => {
                        event.unwrap();
                        let interaction = engine.interactions(&thread.id).await.unwrap()["data"].as_array().unwrap().last().unwrap().clone();
                        let decision = if remembered && attempt == 0 { rule } else { "allowOnce" };
                        engine.respond(Respond {
                            request_id: interaction["requestId"].as_str().unwrap().into(),
                            turn_id: turn.id.clone(), thread_id: thread.id.clone(), answers: None,
                            arguments_digest: interaction["argumentsDigest"].as_str().map(str::to_owned),
                            decision: Some(decision.into()),
                        }).await.unwrap();
                        pending.await.unwrap().unwrap();
                        "prompt"
                    }
                };
                assert_eq!(
                    actual,
                    if attempt == 1 { "allow" } else { expected },
                    "{operation} {preset:?} {rule} {attempt}"
                );
            }
        }
        engine.shutdown().await;
    }
}
