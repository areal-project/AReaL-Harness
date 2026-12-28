use super::*;
use tokio::sync::oneshot;

struct DetailProxy {
    task: tokio::task::JoinHandle<()>,
    observed: oneshot::Receiver<Value>,
    release: Option<oneshot::Sender<()>>,
    requests: Rc<RefCell<Vec<Value>>>,
}
impl Drop for DetailProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn attach_detail_proxy(
    f: &mut Fixture,
    native: &NativeCore,
    target: Value,
    mut skip_reads: usize,
    expected_status: &'static str,
) -> DetailProxy {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("ws://{}/", listener.local_addr().unwrap());
    let auth: Value = storage::read(&native.direct.auth_file).unwrap();
    let token = auth["principals"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["id"] == "desktop-owner")
        .unwrap()["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let upstream_url = native.direct.endpoint.clone();
    let run = native.run.clone();
    let (observed_tx, observed) = oneshot::channel();
    let (release, mut release_rx) = oneshot::channel();
    let requests = Rc::new(RefCell::new(Vec::new()));
    let forwarded = requests.clone();
    let task = tokio::task::spawn_local(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut request = upstream_url.as_str().into_client_request().unwrap();
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {token}").parse().unwrap());
        let mut downstream = tokio_tungstenite::accept_async(stream).await.unwrap();
        let (mut upstream, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let mut original_request: Option<Value> = None;
        let mut held: Option<Message> = None;
        let mut observed_tx = Some(observed_tx);
        loop {
            tokio::select! {
                released = &mut release_rx, if held.is_some() => {
                    if released.is_err() { break; }
                    if downstream.send(held.take().unwrap()).await.is_err() { break; }
                }
                incoming = downstream.next() => {
                    let Some(Ok(message)) = incoming else { break; };
                    if let Message::Text(text) = &message {
                        let value: Value = serde_json::from_str(text).unwrap();
                        forwarded.borrow_mut().push(value.clone());
                        if observed_tx.is_some() && value["method"] == "areal/interaction/read"
                            && value["params"]["threadId"] == target["threadId"]
                            && value["params"]["turnId"] == target["turnId"]
                            && value["params"]["requestId"] == target["interactionId"] {
                            if skip_reads > 0 {
                                skip_reads -= 1;
                            } else {
                                assert!(original_request.is_none(), "only one matching Core request");
                                original_request = Some(value);
                            }
                        }
                    }
                    if upstream.send(message).await.is_err() { break; }
                }
                incoming = upstream.next() => {
                    let Some(Ok(message)) = incoming else { break; };
                    if let Message::Text(text) = &message {
                        let value: Value = serde_json::from_str(text).unwrap();
                        if original_request.as_ref().is_some_and(|request| request["id"] == value["id"]) {
                            let request = original_request.take().unwrap();
                            let original = &value["result"]["interaction"];
                            assert_eq!(original["threadId"], target["threadId"]);
                            assert_eq!(original["turnId"], target["turnId"]);
                            assert_eq!(original["requestId"], target["interactionId"]);
                            assert_eq!(original["status"], expected_status);
                            let frame = json!({"request":request,"response":value});
                            storage::write(&run.join("detail-held-frame.json"), &frame).unwrap();
                            held = Some(message);
                            observed_tx.take().expect("one held frame").send(frame).unwrap();
                            continue;
                        }
                    }
                    if downstream.send(message).await.is_err() { break; }
                }
            }
        }
    });
    let mut service = native.direct.clone();
    service.endpoint = endpoint;
    f.host
        .slots
        .borrow_mut()
        .get_mut("project")
        .unwrap()
        .service = Some(service.clone());
    f.close = f
        .host
        .schedules
        .connections
        .connect_test_core(f.host.clone(), "project", service)
        .await
        .unwrap();
    DetailProxy {
        task,
        observed,
        release: Some(release),
        requests,
    }
}

async fn pending_approval(native: &NativeCore) -> (Value, Value) {
    let direct = &native.direct;
    let created = areal_local_service::rpc(
        direct,
        "areal/thread/start",
        json!({
            "requestId":uuid::Uuid::new_v4().to_string(),"cwd":direct.identity.workspace,
            "agentProfile":{"id":"reviewed","revision":"v1"}
        }),
    )
    .await
    .unwrap();
    let thread = created["thread"]["id"].as_str().unwrap();
    let started = areal_local_service::rpc(direct, "areal/turn/start", json!({
        "requestId":uuid::Uuid::new_v4().to_string(),"threadId":thread,"expectedConfigRevision":1,
        "input":[{"type":"text","text":"Append original marker after review"}]
    })).await.unwrap();
    let turn = started["turn"]["id"].as_str().unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let listed =
            areal_local_service::rpc(direct, "areal/interaction/list", json!({"threadId":thread}))
                .await
                .unwrap();
        if let Some(item) = listed["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["turnId"] == turn && item["status"] == "pending")
        {
            assert_eq!(item["kind"], "approval");
            assert_eq!(item["tool"], "run_command");
            return (
                json!({"threadId":thread,"turnId":turn,"interactionId":item["requestId"]}),
                item.clone(),
            );
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "pending approval deadline"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn observed_grant(f: &Fixture) -> Value {
    let snapshot = f.host.remote.snapshot(&f.host.registry).unwrap();
    let grant = snapshot["config"]["deviceGrants"]
        .as_array()
        .unwrap()
        .iter()
        .find(|grant| grant["devicePeerId"] == "a")
        .unwrap();
    json!({"devicePeerId":grant["devicePeerId"],"revision":grant["revision"],
        "status":grant["status"],"capabilities":grant["capabilities"],"projectIds":grant["projectIds"]})
}

async fn detail_case(mode: &str) {
    let mut f = Fixture::new().await;
    (f.close)();
    f.server.abort();
    let mut native = start_native_core(&f).await;
    let (target, original) = pending_approval(&native).await;
    let run = native.run.clone();
    storage::write(&run.join("detail-plan.json"), &json!({"target":target,"original":original,"mode":mode,"boundary":"real Core/Runtime startup, in-process Host owner; no Noise or independent Host"})).unwrap();
    let mut proxy = attach_detail_proxy(
        &mut f,
        &native,
        target.clone(),
        usize::from(mode == "preflight-revoke"),
        "pending",
    )
    .await;
    let mut session = f.session("a");
    let request = if mode == "preflight-revoke" {
        let detail = session
            .request(&f.request("attention.read", target.clone(), None))
            .await
            .unwrap();
        assert_eq!(detail["complete"], true);
        assert!(detail["reviewToken"].is_string());
        let mut params = target.clone();
        params["decision"] = json!("allowOnce");
        params["argumentsDigest"] = original["argumentsDigest"].clone();
        params["reviewToken"] = detail["reviewToken"].clone();
        f.request(
            "interaction.respond",
            params,
            Some(&uuid::Uuid::new_v4().to_string()),
        )
    } else {
        f.request("attention.read", target.clone(), None)
    };
    let original_journal = f.host.journal.native_snapshot("project").await.unwrap();
    storage::write(&run.join("detail-request.json"), &request).unwrap();
    let reading = Fixture::dispatch(session, request);
    let frame = tokio::time::timeout(Duration::from_secs(20), &mut proxy.observed)
        .await
        .expect("held response deadline")
        .expect("proxy must hold real success");
    // 分页接口把正文移出元数据；预检只读版本，也必须绑定相同正文。
    let result = &frame["response"]["result"];
    let mut expected = original.clone();
    expected["effectiveArguments"] = Value::Null;
    let permissions = expected["effectivePermissions"].as_object_mut().unwrap();
    permissions.remove("grant");
    permissions.remove("runtime");
    let expected_body = json!({"tool":original["tool"],"generation":original["generation"],
        "effectiveArguments":original["effectiveArguments"],"effectivePermissions":permissions,
        "questions":original.get("questions").cloned().unwrap_or(json!([]))});
    assert_eq!(result["interaction"], expected);
    assert_eq!(
        result["bodyVersion"],
        storage::digest(&serde_json::to_vec(&expected_body).unwrap())
    );
    let before_grant = observed_grant(&f);
    let before_service = f.host.slots.borrow()["project"].service.clone().unwrap();
    let mut replacement = if mode == "replacement" {
        let mut replacement = start_native_core(&f).await;
        // 独立 Core 是真实进程；服务描述符换代由此 Host owner 夹具显式发布。
        replacement.direct.identity.generation = uuid::Uuid::new_v4().to_string();
        assert_ne!(before_service.core_pid, replacement.direct.core_pid);
        assert_ne!(native.direct.endpoint, replacement.direct.endpoint);
        assert_ne!(
            before_service.identity.generation,
            replacement.direct.identity.generation
        );
        f.host
            .slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .service = Some(replacement.direct.clone());
        Some(replacement)
    } else {
        None
    };
    let revoked = matches!(mode, "revoke" | "preflight-revoke");
    if revoked {
        f.grant("a", |grant| grant["status"] = json!("revoked"));
    }
    let after_grant = observed_grant(&f);
    if revoked {
        assert_eq!(before_grant["status"], "active");
        assert_eq!(after_grant["status"], "revoked");
        assert_ne!(before_grant, after_grant);
    } else {
        assert_eq!(before_grant, after_grant);
    }
    storage::write(
        &run.join("detail-grant-after-held.json"),
        &json!({"heldRequestId":frame["request"]["id"],"before":before_grant,"after":after_grant,
            "beforeService":before_service,"afterService":f.host.slots.borrow()["project"].service}),
    )
    .unwrap();
    proxy.release.take().unwrap().send(()).unwrap();
    let (_, result) = tokio::time::timeout(Duration::from_secs(20), reading)
        .await
        .expect("detail result deadline")
        .unwrap();
    let recorded = match &result {
        Ok(value) => json!({"result":value}),
        Err(error) => json!({"error":error.to_string()}),
    };
    storage::write(&run.join("detail-result.json"), &recorded).unwrap();
    if revoked {
        assert_eq!(result.unwrap_err().to_string(), "GRANT_CHANGED");
        assert!(recorded.get("result").is_none());
    } else if mode == "replacement" {
        // Session::rpc 在 await 后先核对代际，旧连接的读取不得发布。
        assert_eq!(result.unwrap_err().to_string(), "RESYNC_REQUIRED");
        assert!(recorded.get("result").is_none());
    } else {
        let detail = result.unwrap();
        assert_eq!(detail["interactionId"], target["interactionId"]);
        assert_eq!(detail["threadId"], target["threadId"]);
        assert_eq!(detail["turnId"], target["turnId"]);
        assert_eq!(detail["argumentsDigest"], original["argumentsDigest"]);
        assert_eq!(detail["complete"], true);
        assert!(detail["reviewToken"].is_string());
        let body: Value =
            serde_json::from_str(detail["review"]["chunk"].as_str().unwrap()).unwrap();
        assert_eq!(body, expected_body);
    }
    assert_eq!(
        f.host.journal.native_snapshot("project").await.unwrap(),
        original_journal
    );
    if mode == "preflight-revoke" {
        assert!(
            proxy
                .requests
                .borrow()
                .iter()
                .all(|request| request["method"] != "areal/interaction/respond"),
            "revoked approval must not reach Core"
        );
        storage::write(
            &run.join("preflight-forwarded.json"),
            &*proxy.requests.borrow(),
        )
        .unwrap();
    }
    let after = areal_local_service::rpc(
        &native.direct,
        "areal/interaction/list",
        json!({"threadId":target["threadId"]}),
    )
    .await
    .unwrap();
    assert_eq!(
        after["data"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["requestId"] == target["interactionId"])
            .unwrap(),
        &original
    );
    assert!(!native.effect.exists());
    (f.close)();
    proxy.task.abort();
    let mut children = vec![&mut native.core, &mut native.model];
    if let Some(replacement) = replacement.as_mut() {
        assert!(!replacement.effect.exists());
        children.extend([&mut replacement.core, &mut replacement.model]);
    }
    for child in children {
        if child.0.try_wait().unwrap().is_none() {
            unsafe {
                libc::kill(child.0.id() as i32, libc::SIGINT);
            }
        }
        for _ in 0..400 {
            if child.0.try_wait().unwrap().is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            child.0.try_wait().unwrap().is_some(),
            "owned child must exit"
        );
    }
    storage::write(&run.join("detail-complete.json"), &json!({"passed":true,"mode":mode,"corePid":native.core.0.id(),"modelPid":native.model.0.id(),"effectAbsent":true,
        "replacement":replacement.as_ref().map(|core|json!({"corePid":core.core.0.id(),"modelPid":core.model.0.id(),"run":core.run}))})).unwrap();
    println!("native detail evidence: {}", run.display());
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "real Core/Runtime; in-process Host owner only, no Noise or independent Host"]
async fn native_detail_publication_fences_revoke_after_real_core_read() {
    tokio::task::LocalSet::new()
        .run_until(async {
            detail_case("control").await;
            detail_case("revoke").await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "two real Core/Runtime instances; in-process Host owner only, no Noise or independent Host"]
async fn native_detail_publication_fences_service_identity_change() {
    tokio::task::LocalSet::new()
        .run_until(detail_case("replacement"))
        .await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "real Core/Runtime; in-process Host preflight barrier, no Noise or independent Host"]
async fn native_approval_preflight_revocation_preserves_pending_interaction() {
    tokio::task::LocalSet::new()
        .run_until(detail_case("preflight-revoke"))
        .await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "real Core/Runtime; in-process Host duplicate preflight barrier, no Noise or independent Host"]
async fn native_delayed_duplicate_preflight_preserves_original_outcome() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            (f.close)();
            f.server.abort();
            let mut native = start_native_core(&f).await;
            let (target, original) = pending_approval(&native).await;
            let run = native.run.clone();
            let mut proxy = attach_detail_proxy(&mut f, &native, target.clone(), 2, "pending").await;
            let command = uuid::Uuid::new_v4().to_string();
            let mut reviewed = Vec::new();
            for _ in 0..2 {
                let mut session = f.session("a");
                let detail = session
                    .request(&f.request("attention.read", target.clone(), None))
                    .await
                    .unwrap();
                assert_eq!(detail["complete"], true);
                assert!(detail["reviewToken"].is_string());
                let mut params = target.clone();
                params["decision"] = json!("allowOnce");
                params["argumentsDigest"] = original["argumentsDigest"].clone();
                params["reviewToken"] = detail["reviewToken"].clone();
                reviewed.push((
                    session,
                    f.request("interaction.respond", params, Some(&command)),
                ));
            }
            let (delayed_session, delayed_request) = reviewed.pop().unwrap();
            let delayed = Fixture::dispatch(delayed_session, delayed_request);
            let frame = tokio::time::timeout(Duration::from_secs(20), &mut proxy.observed)
                .await
                .expect("duplicate preflight barrier deadline")
                .unwrap();
            let (mut winner, request) = reviewed.pop().unwrap();
            let accepted = winner.request(&request).await.unwrap();
            assert_eq!(accepted["admissionState"], "accepted");
            assert_eq!(accepted["commandId"], command);
            let journal = f.host.journal.native_snapshot("project").await.unwrap();
            let operation = accepted["operationId"].as_str().unwrap();
            assert_eq!(journal.1["outcomes"][operation]["remote"]["commandId"], command);
            let mut journal_target = target.clone();
            journal_target["argumentsDigest"] = original["argumentsDigest"].clone();
            assert_eq!(journal.1["outcomes"][operation]["remote"]["target"], journal_target);
            proxy.release.take().unwrap().send(()).unwrap();
            let (_, duplicate) = tokio::time::timeout(Duration::from_secs(20), delayed)
                .await
                .expect("duplicate outcome deadline")
                .unwrap();
            assert_eq!(duplicate.unwrap(), accepted);
            assert_eq!(f.host.journal.native_snapshot("project").await.unwrap(), journal);
            let requests = proxy.requests.borrow().clone();
            let responses: Vec<_> = requests
                .iter()
                .filter(|request| request["method"] == "areal/interaction/respond")
                .collect();
            assert_eq!(responses.len(), 1, "only one approval may reach Core");
            assert_eq!(responses[0]["params"]["requestId"], target["interactionId"]);
            assert_eq!(responses[0]["params"]["threadId"], target["threadId"]);
            assert_eq!(responses[0]["params"]["turnId"], target["turnId"]);
            assert_eq!(responses[0]["params"]["argumentsDigest"], original["argumentsDigest"]);
            let terminal = wait_native_turn(
                &native.direct,
                target["threadId"].as_str().unwrap(),
                target["turnId"].as_str().unwrap(),
            )
            .await;
            assert_eq!(terminal["status"], "completed");
            assert_eq!(std::fs::read_to_string(&native.effect).unwrap(), "x");
            storage::write(
                &run.join("duplicate-preflight-result.json"),
                &json!({"accepted":accepted,"heldFrame":frame,"forwarded":requests,
                    "terminal":terminal,"effect":"x","scope":"in-process Host and real Core/Runtime; no Noise or Host crash"}),
            )
            .unwrap();
            (f.close)();
            proxy.task.abort();
            for child in [&mut native.core, &mut native.model] {
                if child.0.try_wait().unwrap().is_none() {
                    unsafe {
                        libc::kill(child.0.id() as i32, libc::SIGINT);
                    }
                }
                for _ in 0..400 {
                    if child.0.try_wait().unwrap().is_some() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                assert!(child.0.try_wait().unwrap().is_some(), "owned child must exit");
            }
            storage::write(
                &run.join("duplicate-preflight-complete.json"),
                &json!({"passed":true,"corePid":native.core.0.id(),"modelPid":native.model.0.id()}),
            )
            .unwrap();
            println!("native duplicate preflight evidence: {}", run.display());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "real Core/Runtime; in-process Host command observation barrier, no Noise or Host restart"]
async fn native_command_observation_fences_capability_and_service_changes() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for mode in ["capability", "service"] {
                let mut f = Fixture::new().await;
                (f.close)();
                f.server.abort();
                let mut native = start_native_core(&f).await;
                let (target, original) = pending_approval(&native).await;
                f.host
                    .slots
                    .borrow_mut()
                    .get_mut("project")
                    .unwrap()
                    .service = Some(native.direct.clone());
                f.reconnect().await;
                let mut session = f.session("a");
                let detail = session
                    .request(&f.request("attention.read", target.clone(), None))
                    .await
                    .unwrap();
                assert_eq!(detail["complete"], true);
                let command = uuid::Uuid::new_v4().to_string();
                let mut params = target.clone();
                params["decision"] = json!("allowOnce");
                params["argumentsDigest"] = original["argumentsDigest"].clone();
                params["reviewToken"] = detail["reviewToken"].clone();
                let accepted = session
                    .request(&f.request("interaction.respond", params, Some(&command)))
                    .await
                    .unwrap();
                assert_eq!(accepted["admissionState"], "accepted");
                let terminal = wait_native_turn(
                    &native.direct,
                    target["threadId"].as_str().unwrap(),
                    target["turnId"].as_str().unwrap(),
                )
                .await;
                assert_eq!(terminal["status"], "completed");
                assert_eq!(std::fs::read_to_string(&native.effect).unwrap(), "x");
                let journal = f.host.journal.native_snapshot("project").await.unwrap();
                (f.close)();
                let mut proxy =
                    attach_detail_proxy(&mut f, &native, target.clone(), 0, "answered").await;
                let reading = Fixture::dispatch(
                    session,
                    f.request("command.read", json!({"commandId":command}), None),
                );
                let frame = tokio::time::timeout(Duration::from_secs(20), &mut proxy.observed)
                    .await
                    .expect("original command observation barrier")
                    .unwrap();
                let before_grant = observed_grant(&f);
                let before_service = f.host.slots.borrow()["project"].service.clone();
                if mode == "capability" {
                    f.grant("a", |grant| grant["capabilities"] = json!(["observe"]));
                } else {
                    f.host.slots.borrow_mut().get_mut("project").unwrap()
                        .service.as_mut().unwrap().identity.generation =
                        uuid::Uuid::new_v4().to_string();
                }
                proxy.release.take().unwrap().send(()).unwrap();
                let (_, result) = tokio::time::timeout(Duration::from_secs(20), reading)
                    .await
                    .expect("original command observation deadline")
                    .unwrap();
                let error = result.unwrap_err().to_string();
                assert_eq!(error, if mode == "capability" { "FORBIDDEN" } else { "RESYNC_REQUIRED" });
                assert_eq!(f.host.journal.native_snapshot("project").await.unwrap(), journal);
                assert!(proxy.requests.borrow().iter().all(|r| r["method"] != "areal/interaction/respond"));
                assert_eq!(std::fs::read_to_string(&native.effect).unwrap(), "x");
                storage::write(
                    &native.run.join("command-observation-result.json"),
                    &json!({"mode":mode,"error":error,"originalAccepted":accepted,
                        "heldFrame":frame,"beforeGrant":before_grant,"afterGrant":observed_grant(&f),
                        "beforeService":before_service,"afterService":f.host.slots.borrow()["project"].service,
                        "journalUnchanged":true,"effect":"x","forwarded":proxy.requests.borrow().clone()}),
                ).unwrap();
                (f.close)();
                proxy.task.abort();
                for child in [&mut native.core, &mut native.model] {
                    if child.0.try_wait().unwrap().is_none() {
                        unsafe { libc::kill(child.0.id() as i32, libc::SIGINT); }
                    }
                    for _ in 0..400 {
                        if child.0.try_wait().unwrap().is_some() { break; }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                    assert!(child.0.try_wait().unwrap().is_some(), "owned child must exit");
                }
                storage::write(
                    &native.run.join("command-observation-complete.json"),
                    &json!({"mode":mode,"passed":true,"corePid":native.core.0.id(),"modelPid":native.model.0.id(),
                        "scope":"real Core and Runtime; in-process Host capability/descriptor mutation, not real Host restart or Noise"}),
                ).unwrap();
                println!("native command observation evidence: {}", native.run.display());
            }
        })
        .await;
}
