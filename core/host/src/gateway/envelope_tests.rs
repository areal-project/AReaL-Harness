use super::*;

fn draft(f: &Fixture) -> Value {
    let command = uuid::Uuid::new_v4().to_string();
    f.request("session.create", json!({
        "requestId":command,
        "parameters":{"reasoningEffort":"high","serviceTier":"fast","temperature":null,"maxOutputTokens":null},
        "options":{"permissionPreset":"ask","approvalTools":[],"preapprovedTools":[],"readOnly":false,"appendInstructions":""},
        "model":{"providerId":"fixture","modelId":"fixture"},
        "profile":{"id":"ordinary","revision":"v1"}
    }), Some(&command))
}

fn paired(f: &Fixture) -> Session {
    let mut session = f.session("a");
    session.gui_write = true;
    assert!(!session.local);
    session
}

fn nsh(f: &Fixture) -> Value {
    let mut request = f.request(
        "session.create",
        json!({}),
        Some(&uuid::Uuid::new_v4().to_string()),
    );
    request["context"] = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,
        "grantRevision":0,"serviceGeneration":"core-generation"});
    request
}

#[tokio::test(flavor = "current_thread")]
async fn paired_draft_and_nsh_create_keep_ordinary_admission_and_generation() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        f.host.gateway.workbench.test_source(&f.source);
        let mut local = Session::local(f.host.clone(), "nsh".into()).unwrap();
        let mut missing = nsh(&f);
        missing["context"].as_object_mut().unwrap().remove("serviceGeneration");
        let rejected = local.request(&missing).await.unwrap();
        assert_eq!(rejected["admissionState"], "rejected");
        assert_eq!(rejected["error"]["code"], "RESYNC_REQUIRED");
        assert_eq!(rejected["submissionUnknown"], false);
        for (index, (session, request)) in [(paired(&f),draft(&f)),(local,nsh(&f))].into_iter().enumerate() {
            let remote = !session.local;
            let mut creating = Fixture::dispatch(session,request.clone());
            if index == 0 {
                let caps = tokio::select! {
                    call = f.call("areal/capabilities") => call,
                    result = &mut creating => panic!("creation failed before dispatch: {:?}", result.unwrap().1),
                };
                caps.reply(json!({"features":{"threadStartAdmissionGuard":true,"permissionPresets":true,
                    "threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch","coreInstanceId":"instance"}}},
                    "methods":["areal/thread/start","areal/request/read"]}));
            }
            if remote {
                f.call("areal/profile/list").await.reply(json!({"data":[request["params"]["profile"]]}));
            }
            let call = f.call("areal/thread/start").await;
            let params = &call.request["params"];
            assert_eq!(params["admissionGuard"]["ordinarySession"], true);
            assert_eq!(params["options"]["permissionPreset"], "ask");
            if remote {
                assert_ne!(params["requestId"], request["commandId"]);
                assert_eq!(params["agentProfile"], request["params"]["profile"]);
                assert_eq!(params["model"], request["params"]["model"]);
                assert_eq!(params["parameters"]["reasoningEffort"], "high");
                assert_eq!(params["parameters"]["serviceTier"], "fast");
            }
            call.reply(json!({"thread":{"id":"created"}}));
            let (mut session, outcome) = creating.await.unwrap();
            let accepted = outcome.unwrap();
            assert_eq!(accepted["admissionState"], "accepted");
            assert_eq!(accepted["threadId"], "created");
            assert_eq!(session.request(&request).await.unwrap(),accepted);
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn paired_draft_rejects_local_fields_and_permission_escalation_before_dispatch() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let mut request = draft(&f);
            assert_eq!(
                f.session("a")
                    .request(&request)
                    .await
                    .unwrap_err()
                    .to_string(),
                "INVALID_PARAMS"
            );
            let mut session = paired(&f);
            for (key, value) in [
                ("worktree", json!({"mode":"source"})),
                ("browserEnabled", json!(false)),
                ("parameters", json!({"cwd":"/tmp"})),
                ("options", json!({"systemPrompt":"override"})),
                ("options", json!({"toolAllowlist":["run_command"]})),
                ("options", json!({"preapprovedTools":["run_command"]})),
                ("options", json!({"interactionMode":"headless"})),
                ("requestId", json!("invalid")),
                (
                    "profile",
                    json!({"id":"ordinary","revision":"v1","cwd":"/tmp"}),
                ),
            ] {
                let mut invalid = request.clone();
                invalid["params"][key] = value;
                assert_eq!(
                    session.request(&invalid).await.unwrap_err().to_string(),
                    "INVALID_PARAMS",
                    "{key}"
                );
            }
            f.grant("a", |grant| {
                grant["capabilities"] = json!(["observe", "submit"])
            });
            for preset in ["fullAccess", "autoReview"] {
                request["params"]["options"]["permissionPreset"] = json!(preset);
                assert_eq!(
                    paired(&f).request(&request).await.unwrap_err().to_string(),
                    "FORBIDDEN"
                );
            }
            assert!(f.calls.is_empty());
        })
        .await;
}

fn comments() -> Value {
    json!([{"type":"reviewComment","comment":{"id":"comment","path":"src/app.ts","root":"/workspace",
        "scope":"branch","ref":"main","token":"token","head":"head","base":"base","side":"additions",
        "start":3,"end":3,"snippet":"const value = 1;","body":"Please extract this value."}}])
}

#[tokio::test(flavor = "current_thread")]
async fn send_and_steer_require_gui_write_and_valid_context_parts() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let mut invalid = comments();
        invalid[0]["comment"]["start"] = json!(0);
        for (gui_write, parts) in [(false,comments()),(true,invalid),(true,Value::Null)] {
            for (method,params) in [
                ("session.send",json!({"threadId":"thread","expectedConfigRevision":1,"text":"review","contextParts":parts})),
                ("session.control",json!({"threadId":"thread","operation":"steer","expectedRevision":1,"values":{"expectedTurnId":"turn","text":"review","contextParts":parts}})),
            ] {
                let mut session = f.session("a");
                session.gui_write = gui_write;
                let request = f.request(method,params,Some(&uuid::Uuid::new_v4().to_string()));
                tokio::select! {
                    result = session.request(&request) => assert_eq!(result.unwrap_err().to_string(),"INVALID_PARAMS"),
                    call = f.calls.recv() => panic!("invalid {method} reached Core: {:?}",call.unwrap().request["method"]),
                }
            }
        }
    }).await;
}

#[test]
fn queue_receipt_checks_follow_the_core_revision_contract() {
    for action in ["pause", "resume", "remove", "update", "reorder"] {
        let cas = matches!(action, "update" | "reorder");
        for revision in [
            json!(7),
            json!(8),
            json!(9),
            json!(-1),
            json!("8"),
            Value::Null,
        ] {
            let mut record = json!({"method":format!("areal/queue/{action}"),"remote":{"target":{"expectedRevision":7}}});
            assert_eq!(
                controls::apply_result(&mut record, &json!({"revision":revision})),
                if cas {
                    revision == 8
                } else {
                    revision.is_u64()
                },
                "{action} {revision}"
            );
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn control_translates_model_reset_and_review_fields_at_the_core_boundary() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let mut session = paired(&f);
        let mut caps = Fixture::capabilities();
        caps["methods"].as_array_mut().unwrap().push(json!("turn/steer"));
        for (index, (values, reset)) in [(json!({"model":null}),true),(json!({"options":{"readOnly":true}}),false)].into_iter().enumerate() {
            let request = f.request("session.control", json!({"threadId":"thread","operation":"configure","expectedRevision":1,"values":values}),Some(&uuid::Uuid::new_v4().to_string()));
            let configuring = Fixture::dispatch(session, request);
            if index == 0 {
                f.call("areal/capabilities").await.reply(caps.clone());
            }
            f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
            f.call("areal/thread/inspect").await.reply(json!({"configuration":{"revision":1,"options":{}}}));
            let call = f.call("areal/thread/configure").await;
            assert_eq!(call.request["params"]["resetModel"],reset);
            call.reply(json!({"revision":2}));
            let (current, outcome) = configuring.await.unwrap();
            assert_eq!(outcome.unwrap()["admissionState"],"accepted");
            session = current;
        }
        let request = f.request("session.control", json!({"threadId":"thread","operation":"steer","expectedRevision":2,
            "values":{"text":"review","expectedTurnId":"turn","contextParts":comments()}}),Some(&uuid::Uuid::new_v4().to_string()));
        let steering = Fixture::dispatch(session, request);
        f.call("areal/thread/observe").await.reply(json!({"thread":{"id":"thread","status":{"type":"active"},"turns":[{"id":"turn","status":"inProgress","items":[]}]},"ownership":{"kind":"ordinary"}}));
        f.workspace_admission().await;
        let call = f.call("turn/steer").await;
        assert_eq!(call.request["params"],json!({"threadId":"thread","expectedTurnId":"turn",
            "input":[{"type":"text","text":"review","text_elements":[],"contextParts":comments()}]}));
        call.reply(json!({"turnId":"turn"}));
        assert_eq!(steering.await.unwrap().1.unwrap()["admissionState"],"accepted");
    }).await;
}

async fn control(
    f: &Fixture,
    session: &mut Session,
    thread: &Value,
    operation: &str,
    revision: u64,
    values: Value,
) {
    let command = uuid::Uuid::new_v4().to_string();
    let request = f.request("session.control",json!({"threadId":thread,"operation":operation,"expectedRevision":revision,"values":values}),Some(&command));
    let accepted = session.request(&request).await.unwrap();
    assert_eq!(
        accepted["admissionState"], "accepted",
        "{operation}: {accepted}"
    );
    assert_eq!(accepted["submissionUnknown"], false);
    let read = f.request("command.read", json!({"commandId":command}), None);
    assert_eq!(session.request(&read).await.unwrap(), accepted);
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "real Core/Runtime; requires AREAL_CORE_BIN and AREAL_NATIVE_FAULT_EVIDENCE"]
async fn native_envelopes_preserve_configuration_review_and_queue_outcomes() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        (f.close)();
        f.server.abort();
        let native = start_native_core(&f).await;
        let direct = &native.direct;
        f.host.slots.borrow_mut().get_mut("project").unwrap().service = Some(direct.clone());
        f.reconnect().await;
        f.host.gateway.workbench.test_source(&f.source);
        let mut local = Session::local(f.host.clone(), "nsh".into()).unwrap();
        let created = local.request(&nsh(&f)).await.unwrap();
        assert_eq!(created["admissionState"],"accepted","{created}");
        let inspect = |thread: &Value| areal_local_service::rpc(direct,"areal/thread/inspect",json!({"threadId":thread}));
        let default = inspect(&created["threadId"]).await.unwrap()["configuration"]["model"].clone();
        areal_local_service::rpc(direct,"areal/provider/upsert",json!({"expectedRevision":0,"provider":{
            "id":"alternate","revision":0,"endpoint":format!("{}/v1/chat/completions",native.model_origin),
            "protocol":"chatCompletions","models":["alternate"]}})).await.unwrap();
        let mut request = draft(&f);
        request["params"]["model"] = json!({"providerId":"alternate","modelId":"alternate"});
        let mut session = paired(&f);
        let created = session.request(&request).await.unwrap();
        assert_eq!(created["admissionState"],"accepted","{created}");
        let thread = &created["threadId"];
        let before = inspect(thread).await.unwrap();
        assert_eq!(before["configuration"]["profile"]["id"],"ordinary");
        assert_eq!(before["configuration"]["model"],request["params"]["model"]);
        assert_ne!(before["configuration"]["model"],default);
        assert_eq!(before["configuration"]["options"]["permissionPreset"],"ask");
        assert_eq!(before["configuration"]["parameters"]["reasoningEffort"],"high");
        assert_eq!(before["configuration"]["parameters"]["serviceTier"],"fast");
        control(&f,&mut session,thread,"configure",1,json!({"model":null})).await;
        let after = inspect(thread).await.unwrap();
        assert_eq!(after["configuration"]["model"],default);
        assert_eq!(after["configuration"]["revision"],2);

        // 模型被夹具挂起，确保引导与排队操作都落在同一活动轮次。
        let marker = format!("NATIVE_STOP:{}",uuid::Uuid::new_v4());
        let started = areal_local_service::rpc(direct,"areal/turn/start",json!({"requestId":uuid::Uuid::new_v4().to_string(),"threadId":thread,"expectedConfigRevision":2,"input":[{"type":"text","text":marker}]})).await.unwrap();
        let turn = &started["turn"]["id"];
        control(&f,&mut session,thread,"steer",2,json!({"text":"review","contextParts":comments(),"expectedTurnId":turn})).await;
        let saved = areal_local_service::rpc(direct,"thread/read",json!({"threadId":thread,"includeTurns":true})).await.unwrap();
        assert!(saved["thread"]["turns"][0]["items"].as_array().unwrap().iter().any(|item|
            item["type"] == "userMessage" && item["content"][0]["text"] == "review" && item["content"][0]["contextParts"] == comments()));
        let queue = || areal_local_service::rpc(direct,"areal/queue/list",json!({"threadId":thread}));
        let stale = queue().await.unwrap()["revision"].as_u64().unwrap();
        let queued = areal_local_service::rpc(direct,"areal/turn/enqueue",json!({"requestId":uuid::Uuid::new_v4().to_string(),"threadId":thread,"expectedConfigRevision":2,"input":[{"type":"text","text":"pending"}]})).await.unwrap();
        let item = &queued["queueItemId"];
        assert!(item.is_string());
        for (operation,values) in [("queuePause",json!({})),("queueResume",json!({})),("queueRemove",json!({"queueItemId":item}))] {
            assert!(queue().await.unwrap()["revision"].as_u64().unwrap() > stale);
            control(&f,&mut session,thread,operation,stale,values).await;
            let current = queue().await.unwrap();
            assert_eq!(current["paused"],operation == "queuePause");
            assert_eq!(current["items"][0]["status"],if operation == "queueRemove" {"removed"} else {"pending"});
        }
        areal_local_service::rpc(direct,"turn/interrupt",json!({"threadId":thread,"turnId":turn})).await.unwrap();
        assert_eq!(wait_native_turn(direct,thread.as_str().unwrap(),turn.as_str().unwrap()).await["status"],"interrupted");
        (f.close)();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_send_is_unavailable_before_admission() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let mut session = paired(&f);
            let schema: Value = serde_json::from_str(include_str!(
                "../../../../schemas/areal-host-protocol-v1.json"
            ))
            .unwrap();
            for method in DEFERRED_METHODS {
                let entry = &schema["x-current"]["remote"]["methods"][*method];
                let example = |key: &str| {
                    schema.pointer(&entry[key].as_str().unwrap()[1..]).unwrap()["examples"][0]
                        .clone()
                };
                let mut request = example("request");
                request["context"]["projectId"] = json!(f.alias);
                let parsed: areal_protocol::host::RemoteRequest =
                    serde_json::from_value(request.clone()).unwrap();
                assert_eq!(serde_json::to_value(parsed).unwrap(), request);
                let result = example("result");
                let parsed: areal_protocol::host::RemoteResult =
                    serde_json::from_value(result.clone()).unwrap();
                assert_eq!(serde_json::to_value(parsed).unwrap(), result);
                let error = session.request(&request).await.unwrap_err();
                assert_eq!(error.to_string(), "CAPABILITY_UNAVAILABLE");
                assert!(
                    session
                        .command_record(&f.alias, request["commandId"].as_str().unwrap())
                        .await
                        .unwrap()
                        .is_none()
                );
            }
        })
        .await;
}
