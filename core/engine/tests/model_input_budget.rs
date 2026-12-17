use crate::solve_only_http;

use areal_engine::{Engine, Limits, model::HttpModel, tools::DynamicToolHost};
use areal_protocol::{DynamicToolResponse, Input, TurnStatus, desktop::ThreadStart};
use async_trait::async_trait;
use axum::{Json, Router, routing::post};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio_util::sync::CancellationToken;

struct NoDynamicTools;

#[async_trait]
impl DynamicToolHost for NoDynamicTools {
    fn id(&self) -> &str {
        "no-dynamic-tools"
    }
    fn is_closed(&self) -> bool {
        false
    }
    async fn call(&self, _: Value, _: CancellationToken) -> anyhow::Result<DynamicToolResponse> {
        unreachable!("input-budget fixture does not issue tool calls")
    }
}

async fn default_desktop_request(prompt: &str) -> Value {
    let (requests, mut received) = tokio::sync::mpsc::unbounded_channel();
    let app = Router::new().route(
        "/",
        post(move |Json(request): Json<Value>| {
            let requests = requests.clone();
            async move {
                requests.send(request).unwrap();
                (
                    [("content-type", "text/event-stream")],
                    "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Verified fixture.\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                )
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let data = tempfile::tempdir().unwrap();
    let model = HttpModel::new(endpoint, "input-budget".into(), None).unwrap();
    let engine = Engine::open(
        data.path(),
        Arc::new(solve_only_http::SolveOnlyHttpModel(model)),
        Limits::default(),
    )
    .unwrap();
    let thread = engine
        .create_configured(
            "input-budget".into(),
            ThreadStart {
                first_input: None,
                prepare_task_directory: None,
                creation_admission: None,
                request_id: "create".into(),
                cwd: Some(data.path().to_string_lossy().into_owned()),
                options: None,
                admission_guard: None,
                agent_profile: None,
                model: None,
                parameters: Default::default(),
                dynamic_tools: vec![],
            },
            Arc::new(NoDynamicTools),
        )
        .await
        .unwrap();
    engine
        .start(&thread.id, vec![Input::text(prompt)])
        .await
        .unwrap();
    let request = tokio::time::timeout(Duration::from_secs(10), received.recv())
        .await
        .unwrap()
        .unwrap();
    let done = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    engine.shutdown().await;
    server.abort();
    let _ = server.await;
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    assert!(
        received.try_recv().is_err(),
        "only one solve request is measured"
    );
    assert!(
        request["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|message| { message["role"] == "user" && message["content"] == prompt })
    );
    request
}

fn measure(request: &Value) -> Value {
    let system: Vec<_> = request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "system")
        .map(|message| message["content"].as_str().unwrap())
        .collect();
    assert_eq!(
        system.len(),
        1,
        "measure the production ChatCompletions system projection"
    );
    let environment: Vec<_> = system[0]
        .split_inclusive('\n')
        .filter(|line| line.starts_with("Execution settings supplied by Core: "))
        .collect();
    assert_eq!(
        environment.len(),
        1,
        "the default profile must expose execution settings"
    );
    let environment_bytes = environment[0].len();
    let functions: Vec<_> = request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| {
            let function = &tool["function"];
            json!({
                "name": function["name"].as_str().unwrap(),
                "description": function["description"].as_str().unwrap(),
                "parameters": function["parameters"],
            })
        })
        .collect();
    assert!(
        !functions.is_empty(),
        "the default Desktop tool surface must be measured"
    );
    let tools: BTreeMap<_, _> = functions
        .iter()
        .map(|function| {
            let name = function["name"].as_str().unwrap();
            (
                name,
                json!({
                    "nameUtf8Bytes": name.len(),
                    "descriptionUtf8Bytes": function["description"].as_str().unwrap().len(),
                    "parametersJsonUtf8Bytes": serde_json::to_vec(&function["parameters"]).unwrap().len(),
                }),
            )
        })
        .collect();
    assert_eq!(tools.len(), functions.len(), "tool names must be unique");
    json!({
        "profile": "desktop-default-no-runtime-or-plugins",
        "protocol": "chatCompletions",
        "systemInstructionsUtf8Bytes": system[0].len() - environment_bytes,
        "fixedEnvironmentUtf8Bytes": environment_bytes,
        "toolsJsonUtf8Bytes": serde_json::to_vec(&functions).unwrap().len(),
        "tools": tools,
    })
}

fn changes(baseline: &Value, measured: &Value) -> Vec<String> {
    let mut changes = Vec::new();
    for name in [
        "systemInstructionsUtf8Bytes",
        "fixedEnvironmentUtf8Bytes",
        "toolsJsonUtf8Bytes",
    ] {
        if baseline[name] != measured[name] {
            changes.push(format!("{name}: {} -> {}", baseline[name], measured[name]));
        }
    }
    let names: std::collections::BTreeSet<_> = baseline["tools"]
        .as_object()
        .into_iter()
        .flat_map(|tools| tools.keys())
        .chain(measured["tools"].as_object().unwrap().keys())
        .collect();
    for name in names {
        if baseline["tools"][name] != measured["tools"][name] {
            changes.push(format!(
                "tools.{name}: {} -> {}",
                baseline["tools"][name], measured["tools"][name]
            ));
        }
    }
    for name in ["profile", "protocol"] {
        assert_eq!(
            baseline[name], measured[name],
            "compare the same input profile"
        );
    }
    changes
}

#[tokio::test]
async fn default_desktop_model_input_matches_reviewed_static_byte_budget() {
    let first = default_desktop_request("Inspect a record and report evidence.").await;
    let second = default_desktop_request(
        "检查不同的用户输入；动态正文不计入静态预算。"
            .repeat(20)
            .as_str(),
    )
    .await;
    let measured = measure(&first);
    let system_prompt = first["messages"][0]["content"].as_str().unwrap();
    assert!(
        !system_prompt.contains("Available skills:"),
        "empty skill catalog omits skill loading guidance alongside skill_* tool schemas"
    );
    let delegation_pos = system_prompt
        .find("Delegation is optional;")
        .expect("static delegation guidance must be present");
    let env_pos = system_prompt
        .find("Execution settings supplied by Core: ")
        .expect("dynamic execution settings must be present");
    assert!(
        delegation_pos < env_pos,
        "all static instruction blocks must precede per-sandbox/per-thread dynamic blocks"
    );
    if let Some(roots_pos) = system_prompt.find("Standalone Skill installation roots:") {
        assert!(delegation_pos < roots_pos && roots_pos < env_pos);
    }
    assert_eq!(
        measured,
        measure(&second),
        "random workspace paths, IDs and user text are outside the static baseline"
    );
    let baseline: Value =
        serde_json::from_str(include_str!("fixtures/model-input-budget.json")).unwrap();
    let differences = changes(&baseline, &measured);
    assert!(
        differences.is_empty(),
        "Review model-visible growth or shrinkage before manually updating the baseline:\n{}\nMeasured:\n{}",
        differences.join("\n"),
        serde_json::to_string_pretty(&measured).unwrap()
    );

    // 在已捕获的真实请求边界定向增减，证明预算会拒绝描述漂移，而非只验证总请求长度。
    for addition in [true, false] {
        let mut changed = first.clone();
        let description = changed["tools"][0]["function"]["description"]
            .as_str()
            .unwrap();
        let mut description = description.to_owned();
        if addition {
            description.push_str(" changed-description");
        } else {
            assert!(description.pop().is_some());
        }
        changed["tools"][0]["function"]["description"] = json!(description);
        assert!(!changes(&baseline, &measure(&changed)).is_empty());
    }
    let mut changed = first.clone();
    let text = changed["messages"][0]["content"]
        .as_str()
        .unwrap()
        .to_owned();
    changed["messages"][0]["content"] = json!(format!("{text}\nAdditional system instruction."));
    assert!(
        changes(&baseline, &measure(&changed))
            .iter()
            .any(|change| change.starts_with("systemInstructionsUtf8Bytes:"))
    );
}

#[tokio::test]
async fn headless_and_interactive_turns_project_frozen_dead_tool_gating_and_consistent_inspect_views()
 {
    use areal_engine::model::{Message, Model, ModelEvent, ModelStream, ToolCall};
    use areal_protocol::{desktop::VersionRef, tasks::InteractionMode};
    use std::sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    };

    struct ScheduleCapableHost;
    #[async_trait]
    impl DynamicToolHost for ScheduleCapableHost {
        fn id(&self) -> &str {
            "schedule-capable-host"
        }
        fn identity(&self) -> &str {
            "cli-owner"
        }
        fn is_closed(&self) -> bool {
            false
        }
        async fn prepare_schedule(&self, _: Value, _: CancellationToken) -> anyhow::Result<Value> {
            Ok(json!({}))
        }
        async fn call(
            &self,
            _: Value,
            _: CancellationToken,
        ) -> anyhow::Result<DynamicToolResponse> {
            unreachable!()
        }
    }

    #[derive(Default)]
    struct CaptureTools {
        seen: Mutex<Vec<Vec<String>>>,
        multi_round: AtomicBool,
    }
    #[async_trait]
    impl Model for CaptureTools {
        fn name(&self) -> &str {
            "capture-tools-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat(
            &self,
            messages: Vec<Message>,
            tools: Vec<Value>,
        ) -> anyhow::Result<ModelStream> {
            let names: Vec<String> = tools
                .iter()
                .filter_map(|t| t["function"]["name"].as_str().map(str::to_owned))
                .collect();
            self.seen.lock().unwrap().push(names);
            let event = if self.multi_round.swap(false, Ordering::SeqCst)
                && !messages.iter().any(|m| m.role == "tool")
            {
                ModelEvent::ToolCall(ToolCall {
                    id: "hist-1".into(),
                    name: "read_history".into(),
                    arguments: json!({"limit": 1}).to_string(),
                })
            } else {
                ModelEvent::text("ok")
            };
            Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
        }
    }

    let data = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let model = Arc::new(CaptureTools::default());
    let engine = Engine::open(data.path(), model.clone(), Limits::default()).unwrap();
    let host = Arc::new(ScheduleCapableHost);
    engine.register_schedule_host(host.clone()).await.unwrap();

    let skill_dir = tempfile::tempdir().unwrap();
    std::fs::write(skill_dir.path().join("SKILL.md"), "Skill instructions").unwrap();
    let deployment = workspace.path().join("deployment.json");
    std::fs::write(
        &deployment,
        serde_json::to_vec(&json!({
            "profiles": [
                {
                    "id": "claude-cli",
                    "revision": "v1",
                    "displayName": "Claude CLI client",
                    "instructions": "",
                    "skills": [],
                    "readOnly": false,
                    "allowThreadProcesses": false
                },
                {
                    "id": "with-skill",
                    "revision": "v1",
                    "displayName": "Skill-enabled CLI",
                    "instructions": "",
                    "skills": [{"id": "demo-skill", "revision": "v1"}],
                    "readOnly": false,
                    "allowThreadProcesses": false
                },
                {
                    "id": "readonly-plan",
                    "revision": "v1",
                    "displayName": "Read-only planner",
                    "instructions": "",
                    "skills": [],
                    "readOnly": true,
                    "allowThreadProcesses": false
                }
            ],
            "skills": [
                {
                    "id": "demo-skill",
                    "revision": "v1",
                    "root": skill_dir.path(),
                    "metadata": {"name": "Demo", "description": "Demo skill"}
                }
            ]
        }))
        .unwrap(),
    )
    .unwrap();
    engine.install_deployment(&deployment).unwrap();

    let peer = engine
        .create(workspace.path().to_string_lossy().into_owned())
        .await
        .unwrap();

    let thread = engine
        .create_configured(
            "cli-owner".into(),
            ThreadStart {
                first_input: None,
                prepare_task_directory: None,
                creation_admission: None,
                request_id: "start-cli".into(),
                cwd: Some(workspace.path().to_string_lossy().into_owned()),
                options: None,
                admission_guard: None,
                agent_profile: Some(VersionRef {
                    id: "claude-cli".into(),
                    revision: "v1".into(),
                }),
                model: None,
                parameters: Default::default(),
                dynamic_tools: vec![],
            },
            host.clone(),
        )
        .await
        .unwrap();

    // 1. inspect 同时提供 authorizedToolNames、interactive tools 与无头预览 headlessTools，不改写持久 interactionMode。
    let initial_inspect = engine.inspect(&thread.id).await.unwrap();
    let authorized: Vec<String> =
        serde_json::from_value(initial_inspect["authorizedToolNames"].clone()).unwrap();
    for name in [
        "ask_user_question",
        "scheduled_task_create",
        "development_service_start",
        "development_service_inspect",
        "read_conversation_context",
        "skill_list",
        "skill_load",
    ] {
        assert!(
            authorized.iter().any(|n| n == name),
            "authorizedToolNames must retain {name}"
        );
    }
    let inspected_headless: Vec<String> = initial_inspect["headlessTools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap().to_owned())
        .collect();

    let submit_turn = |req_id: &str, mode: InteractionMode, text: String, expected_rev: u64| {
        let engine = engine.clone();
        let thread_id = thread.id.clone();
        let req_id = req_id.to_owned();
        async move {
            engine
                .start_durable(
                    "cli-owner".into(),
                    serde_json::from_value(json!({
                        "requestId": req_id,
                        "threadId": thread_id,
                        "expectedConfigRevision": expected_rev,
                        "interactionMode": mode,
                        "input": [{"type": "text", "text": text}],
                    }))
                    .unwrap(),
                    false,
                )
                .await
                .unwrap();
            let done = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread_id))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(done.turns.last().unwrap().status, TurnStatus::Completed);
        }
    };

    // 2. 多轮 Headless Turn：隐藏必败死工具、两轮请求 tools 数组完全恒定，且与 inspect.headlessTools 严格一致。
    model.multi_round.store(true, Ordering::SeqCst);
    submit_turn(
        "t1",
        InteractionMode::Headless,
        "Run multi-round one-shot check".into(),
        1,
    )
    .await;
    let seen_t1 = model.seen.lock().unwrap().clone();
    assert_eq!(
        seen_t1.len(),
        2,
        "must exercise two model rounds in one Turn"
    );
    assert_eq!(
        seen_t1[0], seen_t1[1],
        "visible tools must remain 100% invariant across rounds of the same Turn"
    );
    assert_eq!(
        seen_t1[0], inspected_headless,
        "inspect.headlessTools must match the actual Headless Turn wire tool menu 1:1"
    );
    for hidden in [
        "ask_user_question",
        "scheduled_task_list",
        "scheduled_task_create",
        "scheduled_task_update",
        "scheduled_task_control",
        "scheduled_task_receipt",
        "development_service_start",
        "development_service_inspect",
        "read_conversation_context",
        "plan_read",
        "plan_update",
        "skill_list",
        "skill_load",
        "skill_resource_read",
    ] {
        assert!(
            !seen_t1[0].iter().any(|n| n == hidden),
            "Headless one-shot turn must omit dead/headless-suppressed tool {hidden}; got {:?}",
            seen_t1[0]
        );
    }
    for kept in ["read_history", "read_tool_result", "agent_spawn"] {
        assert!(
            seen_t1[0].iter().any(|n| n == kept),
            "Headless turn must retain {kept}"
        );
    }

    // 3. 同一会话跨端 Interactive Resume：下一 Turn 启动时干净恢复 ask_user_question、scheduled_task_*、plan_update 与 read_conversation_context，且继续去重 plan_read。
    submit_turn(
        "t2",
        InteractionMode::Interactive,
        "Resume in GUI".into(),
        1,
    )
    .await;
    let t2_tools = model.seen.lock().unwrap().last().unwrap().clone();
    for restored in [
        "ask_user_question",
        "scheduled_task_list",
        "scheduled_task_create",
        "read_conversation_context",
        "plan_update",
    ] {
        assert!(
            t2_tools.iter().any(|n| n == restored),
            "Interactive resume must re-expose {restored}; got {t2_tools:?}"
        );
    }
    assert!(
        !t2_tools.iter().any(|n| n == "plan_read"),
        "Interactive writable turn deduplicates plan_read into plan_update"
    );

    // 4. Headless Turn 携带合法 [#Ref](#sess_UUID) 并启用含技能的 Profile 后：下一 Turn 干净暴露 read_conversation_context 与 skill_*。
    let rev = engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId": thread.id,
                "expectedRevision": 1,
                "agentProfile": {"id": "with-skill", "revision": "v1"}
            }))
            .unwrap(),
        )
        .await
        .unwrap()
        .revision;
    submit_turn(
        "t3",
        InteractionMode::Headless,
        format!("Inspect [#Peer](#sess_{})", peer.id),
        rev,
    )
    .await;
    let t3_tools = model.seen.lock().unwrap().last().unwrap().clone();
    for exposed in [
        "read_conversation_context",
        "skill_list",
        "skill_load",
        "skill_resource_read",
    ] {
        assert!(
            t3_tools.iter().any(|n| n == exposed),
            "Headless turn with #sess_UUID and installed skill must expose {exposed}; got {t3_tools:?}"
        );
    }

    // 5. 只读模式（如 --permission-mode plan）保留 plan_read。
    let rev_ro = engine
        .configure_thread(
            serde_json::from_value(json!({
                "threadId": thread.id,
                "expectedRevision": rev,
                "agentProfile": {"id": "readonly-plan", "revision": "v1"}
            }))
            .unwrap(),
        )
        .await
        .unwrap()
        .revision;
    submit_turn(
        "t4",
        InteractionMode::Headless,
        "Read plan only".into(),
        rev_ro,
    )
    .await;
    let t4_tools = model.seen.lock().unwrap().last().unwrap().clone();
    assert!(
        t4_tools.iter().any(|n| n == "plan_read"),
        "Read-only headless turn must retain plan_read; got {t4_tools:?}"
    );

    engine.shutdown().await;
}

#[tokio::test]
async fn plan_update_tool_conflict_reports_current_revision_and_plan_while_rpc_keeps_conflict_code()
{
    use areal_engine::model::{Message, Model, ModelEvent, ModelStream, ToolCall};
    use areal_protocol::{Item, desktop::PlanUpdate};
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct PlanConflictModel(AtomicUsize);
    #[async_trait]
    impl Model for PlanConflictModel {
        fn name(&self) -> &str {
            "plan-conflict-fixture"
        }
        async fn stream(&self, _: Vec<Message>) -> anyhow::Result<ModelStream> {
            unreachable!()
        }
        async fn chat(&self, messages: Vec<Message>, _: Vec<Value>) -> anyhow::Result<ModelStream> {
            let round = self.0.fetch_add(1, Ordering::SeqCst);
            let event = if round == 0 {
                ModelEvent::ToolCall(ToolCall {
                    id: "p1".into(),
                    name: "plan_update".into(),
                    arguments: json!({
                        "expectedRevision": 0,
                        "steps": [{"id": "s1", "text": "stale write", "status": "inProgress"}]
                    })
                    .to_string(),
                })
            } else {
                let last_tool = messages
                    .iter()
                    .rev()
                    .find(|m| m.role == "tool")
                    .unwrap()
                    .text_content();
                assert!(
                    last_tool.contains("expectedRevision 0 != current revision 1")
                        && last_tool.contains("external step"),
                    "plan_update conflict error must expose current revision and plan when plan_read is deduplicated; got: {last_tool}"
                );
                ModelEvent::text("recovered with authoritative revision")
            };
            Ok(Box::pin(futures_util::stream::iter([Ok(event)])))
        }
    }

    let data = tempfile::tempdir().unwrap();
    let engine = Engine::open(
        data.path(),
        Arc::new(PlanConflictModel(AtomicUsize::new(0))),
        Limits::default(),
    )
    .unwrap();
    let thread = engine
        .create_configured(
            "gui-owner".into(),
            ThreadStart {
                first_input: None,
                prepare_task_directory: None,
                creation_admission: None,
                request_id: "create-plan".into(),
                cwd: Some(data.path().to_string_lossy().into_owned()),
                options: None,
                admission_guard: None,
                agent_profile: None,
                model: None,
                parameters: Default::default(),
                dynamic_tools: vec![],
            },
            Arc::new(NoDynamicTools),
        )
        .await
        .unwrap();

    engine
        .update_plan(
            serde_json::from_value::<PlanUpdate>(json!({
                "threadId": thread.id,
                "expectedRevision": 0,
                "steps": [{"id": "ext", "text": "external step", "status": "pending"}]
            }))
            .unwrap(),
        )
        .await
        .unwrap();
    let rpc_err = engine
        .update_plan(
            serde_json::from_value::<PlanUpdate>(json!({
                "threadId": thread.id,
                "expectedRevision": 0,
                "steps": []
            }))
            .unwrap(),
        )
        .await
        .unwrap_err();
    assert!(matches!(rpc_err, areal_engine::Error::Conflict));

    engine
        .start(&thread.id, vec![Input::text("Update plan")])
        .await
        .unwrap();
    let done = tokio::time::timeout(Duration::from_secs(10), engine.wait(&thread.id))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(done.turns[0].status, TurnStatus::Completed);
    assert!(done.turns[0]
        .items
        .iter()
        .any(|i| matches!(i, Item::DynamicToolCall { tool, success: Some(false), .. } if tool == "plan_update")));
    engine.shutdown().await;
}
