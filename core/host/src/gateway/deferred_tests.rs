use super::*;

fn enabled(f: &Fixture, peer: &str) -> Session {
    let mut session = f.session(peer);
    session.deferred_send = f.host.gateway.deferred_enabled();
    session.gui_read = true;
    session.gui_write = true;
    session
}
fn send(f: &Fixture, text: &str) -> Value {
    let mut req = f.request("session.sendDeferred", json!({"executionProjectId":"project","threadId":"thread","draftRevision":1,"expectedConfigRevision":2,"text":text}),Some(&uuid::Uuid::new_v4().to_string()));
    req["context"]
        .as_object_mut()
        .unwrap()
        .remove("serviceGeneration");
    req
}
fn configured_send(f: &Fixture, text: &str) -> Value {
    let mut req = send(f, text);
    req["params"]["model"] = json!({"providerId":"provider","modelId":"model"});
    req["params"]["parameters"] = json!({"reasoningEffort":"high"});
    req["params"]["options"] = json!({"permissionPreset":"ask"});
    req
}
fn read(f: &Fixture, req: &Value) -> Value {
    f.request("command.read", json!({"commandId":req["commandId"]}), None)
}
fn cancel(req: &Value) -> Value {
    let mut req = req.clone();
    req["method"] = json!("command.cancel");
    req["params"] = json!({"executionProjectId":"project","threadId":"thread"});
    req
}
fn ready() -> Value {
    json!({"executionReady":true,"acceptingWork":true,"runtime":{"runtimeEpoch":"runtime","admissionOpen":true}})
}
fn caps() -> Value {
    json!({"features":{"ordinaryTurnSubmit":true,"atomicObserveOwnership":true,"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch","coreInstanceId":"instance"}}},"methods":["areal/turn/submit","areal/request/read"]})
}
fn atomic_caps() -> Value {
    let mut value = caps();
    value["features"]["atomicTurnSubmitConfig"] = json!(true);
    value["features"]["permissionPresets"] = json!(true);
    value["features"]["permissionFullAccess"] = json!(true);
    value
}
async fn submit(f: &mut Fixture) -> CoreCall {
    submit_with_caps(f, caps()).await
}
async fn submit_with_caps(f: &mut Fixture, capabilities: Value) -> CoreCall {
    f.call("areal/server/status").await.reply(ready());
    f.call("areal/capabilities").await.reply(capabilities);
    f.call("areal/thread/observe")
        .await
        .reply(Fixture::idle_thread(2));
    f.workspace_admission().await;
    f.call("areal/turn/submit").await
}
async fn phase(f: &Fixture, req: &Value, expected: &str) -> Value {
    let mut changes = f.host.changes.subscribe();
    let mut session = enabled(f, "a");
    loop {
        let result = session.request(&read(f, req)).await.unwrap();
        if result["preparationPhase"] == expected {
            return result;
        }
        tokio::time::timeout(Duration::from_secs(5), changes.changed())
            .await
            .unwrap_or_else(|_| panic!("expected {expected}, got {result}"))
            .unwrap();
    }
}
#[tokio::test(flavor = "current_thread")]
async fn deferred_worktree_setup_fences_admission_and_dispatch() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut session = enabled(&f, "a");
            let req = send(&f, "before setup");
            session.request(&req).await.unwrap();
            observe(&mut f, Fixture::idle_thread(2)).await;
            // A held first message can appear after the admission check.
            f.host.gateway.before_deferred_rpc.set(Some(|host| {
                let mut v = json!({"requestId":uuid::Uuid::new_v4().to_string(),
                    "domainScope":"domain:test:parent","projectId":"parent","executionProjectId":"project",
                    "threadId":"thread","state":"settingUp","setup":{"status":"running"},
                    "heldFirstSend":{"requestId":uuid::Uuid::new_v4().to_string()},
                    "record":{"target":host.home,"directory":host.home.join("checkout"),"branch":"wt-test","base":"main"}});
                crate::server::worktree_catalog::persist(&host.home, &host.home.join("workbench/native"), &mut v).unwrap();
            }));
            f.workspace_admission().await;
            durable_phase(&f, "rejected").await;
            let db = crate::host_db::open(&f.host.home.join("host")).unwrap();
            let next = send(&f, "after setup");
            for state in ["running", "failed", "succeeded"] {
                db.execute("UPDATE worktrees SET setup_state=? WHERE execution_project_id='project'", [state]).unwrap();
                assert_eq!(session.request(&next).await.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
            }
            assert!(f.calls.try_recv().is_err());
            db.execute("UPDATE worktrees SET setup_exit_code=0,held_first_send_json=NULL WHERE execution_project_id='project'", []).unwrap();
            session.request(&next).await.unwrap();
            submit(&mut f).await.reply(json!({"turn":{"id":"next"}}));
            assert_eq!(phase(&f, &next, "accepted").await["turnId"], "next");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_cold_fifo_and_principal_isolation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut session = enabled(&f, "a");
            let cold = f
                .host
                .install_live_ensure("project", &uuid::Uuid::new_v4().to_string())
                .unwrap();
            f.host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();
            let first = send(&f, "first");
            let second = send(&f, "second");
            for req in [&first, &second] {
                let receipt = tokio::time::timeout(Duration::from_secs(2), session.request(req))
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(receipt["preparationPhase"], "stored");
                assert!(receipt.get("admissionState").is_none());
            }
            phase(&f, &first, "preparing").await;
            let mut other = enabled(&f, "b");
            let missing = send(&f, "missing");
            let mut expected = other.request(&read(&f, &missing)).await.unwrap();
            assert_eq!(expected["admissionState"], "notFound");
            expected["commandId"] = first["commandId"].clone();
            assert_eq!(other.request(&read(&f, &first)).await.unwrap(), expected);
            for req in [&first, &missing] {
                assert_eq!(
                    other.request(&cancel(req)).await.unwrap_err().to_string(),
                    "NOT_FOUND"
                );
            }
            assert!(f.calls.try_recv().is_err());
            f.host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
            drop(cold);
            let one = submit(&mut f).await;
            assert_eq!(one.request["params"]["intent"]["input"][0]["text"], "first");
            assert_eq!(
                session.request(&first).await.unwrap()["preparationPhase"],
                "dispatching"
            );
            one.reply(json!({"turn":{"id":"turn"}}));
            let two = submit(&mut f).await;
            assert_eq!(
                two.request["params"]["intent"]["input"][0]["text"],
                "second"
            );
            two.reply(json!({"queueItemId":"queue"}));
            assert_eq!(phase(&f, &second, "accepted").await["queueItemId"], "queue");
            assert_eq!(phase(&f, &first, "accepted").await["turnId"], "turn");
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

fn record_path(f: &Fixture) -> std::path::PathBuf {
    f.host
        .home
        .join("host/journals/records")
        .join(format!("{}.json", storage::digest(b"project")))
}
fn persisted(f: &Fixture) -> Value {
    let record: Value = crate::records::read(&record_path(f)).unwrap();
    record["deferredSendV1"][0].clone()
}
async fn wait_for_deferred_workers(f: &Fixture) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !f.host.gateway.deferred_workers.borrow().is_empty() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}
async fn durable_phase(f: &Fixture, expected: &str) -> Value {
    let mut changes = f.host.changes.subscribe();
    loop {
        let row = persisted(f);
        if row["phase"]["preparationPhase"] == expected {
            return row;
        }
        tokio::time::timeout(Duration::from_secs(5), changes.changed())
            .await
            .unwrap_or_else(|_| panic!("expected {expected}, got {}", row["phase"]))
            .unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_cold_revalidation_and_precancel_never_dispatch() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for scenario in [
                "disable", "cancel", "revoke", "revision", "rebind", "replace", "expiry",
            ] {
                let mut f = Fixture::new().await;
                let mut session = enabled(&f, "a");
                let cold = f
                    .host
                    .install_live_ensure("project", &uuid::Uuid::new_v4().to_string())
                    .unwrap();
                let req = send(&f, "sensitive-body");
                session.request(&req).await.unwrap();
                phase(&f, &req, "preparing").await;
                match scenario {
                    "cancel" => {
                        let mut wrong = cancel(&req);
                        wrong["params"]["threadId"] = json!("other");
                        assert_eq!(
                            session.request(&wrong).await.unwrap_err().to_string(),
                            "NOT_FOUND"
                        );
                        assert_eq!(
                            session.request(&cancel(&req)).await.unwrap()["outcome"],
                            "cancelled"
                        );
                    }
                    "disable" => {
                        let snapshot = f.host.remote.snapshot(&f.host.registry).unwrap();
                        let mut config = snapshot["config"].clone();
                        config["enabled"] = json!(false);
                        config["directEnabled"] = json!(false);
                        f.host.remote.dispatch("remote.gateway.replace",json!({"requestId":uuid::Uuid::new_v4(),"expectedGeneration":f.host.identity.generation,"expectedRevision":snapshot["revision"],"sourceId":f.source,"config":config}),"fixture",&f.host.identity.generation,&f.host.registry,std::slice::from_ref(&f.alias)).unwrap();
                    }
                    "revoke" => f.grant("a", |g| g["status"] = json!("revoked")),
                    "revision" => f.grant("a", |g| g["revision"] = json!(2)),
                    "rebind" => {
                        f.host
                            .slots
                            .borrow_mut()
                            .get_mut("project")
                            .unwrap()
                            .registration
                            .data_dir = f.host.home.join("other")
                    }
                    "replace" => {
                        let root = f.host.slots.borrow()["project"]
                            .registration
                            .workspace
                            .clone();
                        std::fs::rename(&root, root.with_file_name("original")).unwrap();
                        storage::private_dir(&root).unwrap();
                    }
                    "expiry" => {
                        let path = record_path(&f);
                        let mut record: Value = crate::records::read(&path).unwrap();
                        record["deferredSendV1"][0]["expiresAtMs"] = json!(1);
                        crate::records::write(&path, &record).unwrap();
                    }
                    _ => unreachable!(),
                }
                drop(cold);
                let row = durable_phase(
                    &f,
                    if scenario == "cancel" {
                        "cancelled"
                    } else {
                        "rejected"
                    },
                )
                .await;
                assert!(row["input"].is_null() && row["fence"].is_null());
                if scenario == "disable" {
                    assert_eq!(row["phase"]["error"]["code"], "FORBIDDEN");
                }
                if scenario == "expiry" {
                    assert_eq!(row["phase"]["error"]["code"], "EXPIRED");
                }
                assert!(!row.to_string().contains("sensitive-body"));
                assert!(f.calls.try_recv().is_err(), "{scenario}");
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_dispatch_cancel_uses_real_target_once() {
    tokio::task::LocalSet::new()
        .run_until(run_deferred_dispatch_cancel_uses_real_target_once())
        .await;
}
async fn run_deferred_dispatch_cancel_uses_real_target_once() {
    let mut f = Fixture::new().await;
    f.grant("a", |grant| {
        grant["capabilities"] = json!(["observe", "submit", "interrupt"])
    });
    let mut session = enabled(&f, "a");
    for queued in [true, false] {
        let req = send(&f, "cancel me");
        session.request(&req).await.unwrap();
        let call = submit(&mut f).await;
        if queued {
            let intent = session.request(&cancel(&req)).await.unwrap();
            assert_eq!(intent["outcome"], "cancelRequested");
            call.reply(json!({"queueItemId":"item"}));
        } else {
            call.reply(json!({"turn":{"id":"active"}}));
            phase(&f, &req, "accepted").await;
            assert_eq!(
                session.request(&cancel(&req)).await.unwrap()["outcome"],
                "accepted"
            );
        }
        let receipt = phase(&f, &req, "accepted").await;
        assert_eq!(receipt["cancelRequested"], true);
        f.call("areal/capabilities").await.reply(caps());
        let mut state = Fixture::idle_thread(2);
        state["thread"]["desktop"]["queue"] = json!({"revision":3,"items":[{"id":"other","status":"pending"},{"id":"item","status":"pending"}]});
        state["thread"]["turns"] = json!([{"id":"active","status":"inProgress","items":[]}]);
        f.call("areal/thread/observe").await.reply(state);
        let target = f
            .call(if queued {
                "areal/queue/remove"
            } else {
                "turn/interrupt"
            })
            .await;
        let params = &target.request["params"];
        assert_eq!(params["threadId"], "thread");
        if queued {
            assert_eq!(params["queueItemId"], "item");
            assert_eq!(params["expectedRevision"], 3);
        } else {
            assert_eq!(params["turnId"], "active");
            assert_eq!(params["admissionGuard"]["ordinarySession"], true);
        }
        target.reply(json!({}));
        assert_eq!(
            session.request(&cancel(&req)).await.unwrap()["receiptSequence"],
            receipt["receiptSequence"]
        );
        assert!(f.calls.try_recv().is_err());
    }
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_drop_reconciles_strict_original_request_after_restart() {
    tokio::task::LocalSet::new()
        .run_until(recover_dropped_submit(false))
        .await;
}
#[tokio::test(flavor = "current_thread")]
async fn deferred_atomic_config_recovers_only_the_original_digest() {
    tokio::task::LocalSet::new()
        .run_until(recover_dropped_submit(true))
        .await;
}
async fn recover_dropped_submit(delta: bool) {
    let mut f = Fixture::new().await;
    let (req, capabilities) = if delta {
        (configured_send(&f, "only once"), atomic_caps())
    } else {
        (send(&f, "only once"), caps())
    };
    enabled(&f, "a").request(&req).await.unwrap();
    let call = submit_with_caps(&mut f, capabilities).await;
    let params = call.request["params"].clone();
    let fence = persisted(&f)["fence"].clone();
    assert_eq!(params["requestId"], fence["requestId"]);
    assert_eq!(params["expectedConfigRevision"], 2);
    for field in ["model", "parameters", "options"] {
        assert_eq!(params.get(field), req["params"].get(field));
    }
    let typed: areal_protocol::desktop::TurnSubmitParams =
        serde_json::from_value(params.clone()).unwrap();
    let digest = storage::digest(&serde_json::to_vec(&typed).unwrap());
    let original = storage::digest(&serde_json::to_vec(&typed.submission).unwrap());
    assert_eq!(digest != original, delta);
    assert_eq!(digest, fence["digest"]);
    assert_eq!(
        controls::native_digest("areal/turn/submit", &params).unwrap(),
        Some(digest)
    );
    let crash = tempfile::tempdir().unwrap();
    let dir = crash.path().join("host/journals/records");
    storage::private_dir(&dir).unwrap();
    let path = record_path(&f);
    crate::records::fixture::seed(
        &dir.join(path.file_name().unwrap()),
        &crate::records::fixture::read(&path),
        0,
    );
    let restarted = crate::journal::Journal::new(crash.path()).unwrap();
    let head = restarted.deferred_heads(None).pop().unwrap();
    let recovered = restarted
        .deferred(&head, crate::journal::deferred::Action::Read)
        .await
        .unwrap();
    assert!(matches!(
        recovered.phase,
        crate::journal::deferred::Phase::Unknown
    ));
    assert_eq!(
        json!(recovered.fence.unwrap().request_id),
        params["requestId"]
    );
    call.disconnect();
    let unknown = durable_phase(&f, "unknown").await;
    assert_eq!(unknown["fence"], fence);
    assert!(unknown["input"].is_null());
    // UNKNOWN is durable before the queue head finishes its automatic lookup.
    // Keep Core offline until that worker exits so only command.read probes it.
    wait_for_deferred_workers(&f).await;
    f.reconnect().await;
    for valid in [false, true] {
        let reading = Fixture::dispatch(enabled(&f, "a"), read(&f, &req));
        f.call("areal/capabilities").await.reply(caps());
        let lookup = f.call("areal/request/read").await;
        assert_eq!(
            lookup.request["params"],
            json!({"requestId":params["requestId"],"threadId":"thread"})
        );
        let mut result = json!({"requestId":params["requestId"],"method":"areal/turn/submit","threadId":"thread","identity":"store","digest":fence["digest"],"operation":{"method":"areal/turn/submit","requestId":params["requestId"],"target":{"kind":"thread","threadId":"thread"}},"status":"completed","result":{"turn":{"id":"recovered"}}});
        if !valid {
            result["digest"] = if delta {
                json!(original)
            } else {
                json!(ORIGINAL_DIGEST)
            };
        }
        lookup.reply(json!({"data":[result]}));
        let receipt = reading.await.unwrap().1.unwrap();
        assert_eq!(
            receipt["preparationPhase"],
            if valid { "accepted" } else { "unknown" }
        );
        if valid {
            assert_eq!(receipt["turnId"], "recovered");
        }
    }
    assert_eq!(
        enabled(&f, "a").request(&req).await.unwrap()["turnId"],
        "recovered"
    );
    assert!(f.calls.try_recv().is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_waits_for_if_idle_and_retries_unready_generation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let req = send(&f, "handoff");
            let owner = f.host.clone();
            let stop = owner
                .install_live_idle_stop(
                    "project",
                    &uuid::Uuid::new_v4().to_string(),
                    "core-generation",
                )
                .unwrap();
            enabled(&f, "a").request(&req).await.unwrap();
            phase(&f, &req, "preparing").await;
            assert!(f.calls.try_recv().is_err());
            drop(stop);
            f.call("areal/server/status")
                .await
                .reply(json!({"executionReady":false,"draining":true}));
            let stored = durable_phase(&f, "stored").await;
            assert!(stored["fence"].is_null());
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .service
                .as_mut()
                .unwrap()
                .identity
                .generation = "next".into();
            f.reconnect().await;
            f.host.changed();
            let call = submit(&mut f).await;
            assert_eq!(persisted(&f)["fence"]["generation"], "next");
            call.reply(json!({"turn":{"id":"once"}}));
            assert_eq!(phase(&f, &req, "accepted").await["turnId"], "once");
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

async fn connect_checkout(f: &Fixture, tree: std::path::PathBuf) -> Box<dyn Fn()> {
    let mut service = f.host.slots.borrow()["project"].service.clone().unwrap();
    service.identity.workspace = tree;
    service.identity.data_dir = f.host.home.join("child-data");
    service.identity.service_id = "checkout-service".into();
    service.identity.generation = "checkout-generation".into();
    {
        let mut slots = f.host.slots.borrow_mut();
        let slot = slots.get_mut("checkout").unwrap();
        slot.state = "ready".into();
        slot.service = Some(service.clone());
    }
    f.host
        .schedules
        .connections
        .connect_test_core(f.host.clone(), "checkout", service)
        .await
        .unwrap()
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_worktree_first_send_resolves_registry_only_cli_parent() {
    tokio::task::LocalSet::new()
        .run_until(first_checkout_send())
        .await;
}

async fn first_checkout_send() {
    let mut f = Fixture::new().await;
    f.host.gateway.workbench.test_source("host");
    let home = f.host.home.join("workbench/native");
    let tree = f.host.home.join("checkout/workspace");
    storage::private_dir(&tree).unwrap();
    storage::private_dir(&home).unwrap();
    let child = crate::ProjectRegistration {
        project_id: "checkout".into(),
        workspace: tree.canonicalize().unwrap(),
        data_dir: f.host.home.join("child-data"),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    };
    f.host
        .slots
        .borrow_mut()
        .insert("checkout".into(), crate::server::Slot::imported(child));
    let projects = home.join("projects.json");
    let rows = json!([{"id":"checkout","root":tree,"logicalProjectId":"project","worktreeRequestId":"worktree"}]);
    storage::write(&projects, &rows).unwrap();
    crate::server::session_commands::record_thread_owner(&home, "checkout", "thread");
    let mut session =
        gateway_owner::LocalSession::new(f.host.clone(), uuid::Uuid::new_v4().to_string()).unwrap();
    session.set_deferred_send(true);
    let mut req = send(&f, "first in checkout");
    req["context"] = json!({"projectId":"project"});
    req["params"]["executionProjectId"] = json!("checkout");
    let cold = f
        .host
        .install_live_ensure("checkout", &uuid::Uuid::new_v4().to_string())
        .unwrap();
    let mut updates = session.deferred_updates();
    let stored = session.request(&req).await.unwrap();
    assert_eq!(stored["preparationPhase"], "stored");
    for phase in ["stored", "preparing"] {
        let update = tokio::time::timeout(Duration::from_secs(5), updates.recv())
            .await
            .unwrap()
            .unwrap();
        let receipt = &serde_json::to_value(&update.event).unwrap()["receipt"];
        assert_eq!(update.logical, "project");
        assert_eq!(receipt["commandId"], req["commandId"]);
        assert_eq!(receipt["executionProjectId"], "checkout");
        assert_eq!(receipt["preparationPhase"], phase);
    }
    assert!(f.calls.try_recv().is_err());
    let close = connect_checkout(&f, tree.clone()).await;
    drop(cold);
    observe(&mut f, Fixture::idle_thread(2)).await;
    f.call("thread/read").await.reply(json!({"thread":{"id":"thread","sessionId":"thread","cwd":tree,"desktop":{"configuration":{"options":{}}}}}));
    f.call("areal/task/list")
        .await
        .reply(json!({"data":[],"nextCursor":null,"hasMore":false}));
    let submit = f.call("areal/turn/submit").await;
    let journal = record_path(&f).with_file_name(format!("{}.json", storage::digest(b"checkout")));
    let record: Value = crate::records::read(&journal).unwrap();
    let fence = &record["deferredSendV1"][0]["fence"];
    assert_eq!(fence["requestId"], submit.request["params"]["requestId"]);
    assert_eq!(fence["generation"], "checkout-generation");
    assert_eq!(fence["serviceId"], "checkout-service");
    submit.reply(json!({"turn":{"id":"first-turn"}}));
    for phase in ["dispatching", "accepted"] {
        let update = tokio::time::timeout(Duration::from_secs(5), updates.recv())
            .await
            .unwrap()
            .unwrap();
        let receipt = &serde_json::to_value(&update.event).unwrap()["receipt"];
        assert_eq!(receipt["commandId"], req["commandId"]);
        assert_eq!(receipt["executionProjectId"], "checkout");
        assert_eq!(receipt["preparationPhase"], phase);
    }
    assert_eq!(storage::read::<Value>(&projects).unwrap(), rows);
    assert!(f.calls.try_recv().is_err());
    close();
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_worktree_owner_changes_during_boot() {
    tokio::task::LocalSet::new()
        .run_until(worktree_binding())
        .await;
}
async fn worktree_binding() {
    let mut f = Fixture::new().await;
    let tree = f.host.home.join("checkout");
    storage::private_dir(&tree).unwrap();
    let child = crate::ProjectRegistration {
        project_id: "checkout".into(),
        workspace: tree.clone(),
        data_dir: f.host.home.join("child-data"),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    };
    f.host
        .slots
        .borrow_mut()
        .insert("checkout".into(), crate::server::Slot::imported(child));
    let home = crate::server::library_store::source_home(&f.host, &f.source).unwrap();
    let root = f.host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    let projects = home.join("projects.json");
    let mut catalog = json!([{"id":"project","root":root},{"id":"checkout","root":tree,"logicalProjectId":"project","worktreeRequestId":"worktree"}]);
    storage::write(&projects, &catalog).unwrap();
    crate::server::session_commands::record_thread_owner(&home, "checkout", "thread");
    let mut session = enabled(&f, "a");
    let mut req = send(&f, "in checkout");
    assert!(session.request(&req).await.is_err());
    req["params"]["executionProjectId"] = json!("checkout");
    let cold = f
        .host
        .install_live_ensure("checkout", &uuid::Uuid::new_v4().to_string())
        .unwrap();
    assert_eq!(
        session.request(&req).await.unwrap()["preparationPhase"],
        "stored"
    );
    assert_eq!(
        phase(&f, &req, "preparing").await["executionProjectId"],
        "checkout"
    );
    let mut queued = req.clone();
    queued["commandId"] = json!(uuid::Uuid::new_v4());
    session.request(&queued).await.unwrap();
    let mut cancellation = cancel(&queued);
    assert_eq!(
        session
            .request(&cancellation)
            .await
            .unwrap_err()
            .to_string(),
        "NOT_FOUND"
    );
    cancellation["params"]["executionProjectId"] = json!("checkout");
    assert_eq!(
        session.request(&cancellation).await.unwrap()["outcome"],
        "cancelled"
    );
    assert_eq!(
        phase(&f, &queued, "cancelled").await["executionProjectId"],
        "checkout"
    );
    catalog[1]["logicalProjectId"] = json!("unrelated");
    storage::write(&projects, &catalog).unwrap();
    let close = connect_checkout(&f, tree).await;
    drop(cold);
    let rejected = phase(&f, &req, "rejected").await;
    assert_eq!(rejected["error"]["code"], "TARGET_CHANGED");
    assert!(f.calls.try_recv().is_err());
    close();
}

fn preset_send(f: &Fixture, preset: &str) -> Value {
    let mut req = send(f, "sensitive-body");
    req["params"]["options"] = json!({"permissionPreset":preset});
    req
}

async fn rejected_without_more_rpc(f: &mut Fixture, code: &str) {
    let mut changes = f.host.changes.subscribe();
    loop {
        let row = persisted(f);
        if row["phase"]["preparationPhase"] == "rejected" {
            assert_eq!(row["phase"]["error"]["code"], code);
            assert!(row["input"].is_null() && row["fence"].is_null());
            assert!(!row.to_string().contains("sensitive-body"));
            assert!(f.calls.is_empty());
            return;
        }
        tokio::select! {
            call = f.calls.recv() => panic!("unexpected RPC {}", call.unwrap().request["method"]),
            change = tokio::time::timeout(Duration::from_secs(5), changes.changed()) => change.unwrap().unwrap(),
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_preset_submit_only_peer_cannot_store_elevated_permissions() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            f.grant("a", |g| g["capabilities"] = json!(["observe", "submit"]));
            let mut session = enabled(&f, "a");
            for preset in ["autoReview", "fullAccess"] {
                let error = session.request(&preset_send(&f, preset)).await.unwrap_err();
                assert_eq!(error.to_string(), "FORBIDDEN");
                assert!(
                    crate::records::modified(&record_path(&f))
                        .unwrap()
                        .is_none()
                );
                assert!(f.calls.is_empty());
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_preset_remote_answer_revoked_during_preparation() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let req = preset_send(&f, "autoReview");
        let stored = enabled(&f, "a").request(&req).await.unwrap();
        assert_eq!(stored["preparationPhase"], "stored");
        f.call("areal/server/status").await.reply(ready());
        f.call("areal/capabilities").await.reply(atomic_caps());
        f.call("areal/thread/observe").await.reply(Fixture::idle_thread(2));
        let thread = f.call("thread/read").await;
        f.grant("a", |g| g["capabilities"] = json!(["observe", "submit"]));
        let root = f.host.slots.borrow()["project"].registration.workspace.clone();
        thread.reply(json!({"thread":{"id":"thread","sessionId":"thread","cwd":root,"desktop":{"configuration":{"options":{}}}}}));
        f.call("areal/task/list").await.reply(json!({"data":[],"nextCursor":null,"hasMore":false}));
        rejected_without_more_rpc(&mut f, "FORBIDDEN").await;
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_preset_browser_rechecks_live_scopes_at_revision_zero() {
    use ring::signature::KeyPair;
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let random = ring::rand::SystemRandom::new();
        let algorithm = &ring::signature::ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs8 = ring::signature::EcdsaKeyPair::generate_pkcs8(algorithm, &random).unwrap();
        let key = ring::signature::EcdsaKeyPair::from_pkcs8(algorithm, pkcs8.as_ref(), &random).unwrap();
        let device = uuid::Uuid::new_v4().to_string();
        let set_scopes = |scopes: Value| {
            storage::write(&f.host.home.join("host/browser-grants.json"), &json!({"version":1,"devices":[{
                "deviceId":device,"publicKey":URL_SAFE_NO_PAD.encode(key.public_key().as_ref()),"scopes":scopes
            }]})).unwrap();
        };
        set_scopes(json!(["observe","submit","manage"]));
        let listener = crate::server::loopback::bind(f.host.clone(), true).await.unwrap();
        let mut session = Session::browser(f.host.clone(), "browser-options".into(), device.clone()).unwrap();
        session.deferred_send = true;
        let mut req = preset_send(&f, "fullAccess");
        req["context"] = json!({"projectId":"project","grantRevision":0});
        let cold = f.host.install_live_ensure("project", &uuid::Uuid::new_v4().to_string()).unwrap();
        assert_eq!(session.request(&req).await.unwrap()["preparationPhase"], "stored");
        durable_phase(&f, "preparing").await;
        drop(listener);
        set_scopes(json!(["observe","submit"]));
        let _listener = crate::server::loopback::bind(f.host.clone(), true).await.unwrap();
        assert!(session.authorize(Some("project"), "submit").is_ok());
        assert!(session.authorize(Some("project"), "manage").is_err());
        drop(cold);
        rejected_without_more_rpc(&mut f, "FORBIDDEN").await;
        req["commandId"] = json!(uuid::Uuid::new_v4());
        assert_eq!(session.request(&req).await.unwrap_err().to_string(), "FORBIDDEN");
        assert!(f.calls.is_empty());
    }).await;
}

async fn unsupported_preset(preset: &str, feature: &str) {
    let mut f = Fixture::new().await;
    let req = preset_send(&f, preset);
    let stored = enabled(&f, "a").request(&req).await.unwrap();
    assert_eq!(stored["preparationPhase"], "stored");
    let mut features = atomic_caps();
    features["features"][feature] = json!(false);
    f.call("areal/server/status").await.reply(ready());
    f.call("areal/capabilities").await.reply(features);
    rejected_without_more_rpc(&mut f, "CORE_INCOMPATIBLE").await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_preset_requires_core_presets_before_observe() {
    tokio::task::LocalSet::new()
        .run_until(unsupported_preset("ask", "permissionPresets"))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_preset_requires_core_full_access_before_observe() {
    tokio::task::LocalSet::new()
        .run_until(unsupported_preset("fullAccess", "permissionFullAccess"))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_rejects_stale_config_delta_and_projects_safe_core_errors() {
    tokio::task::LocalSet::new()
        .run_until(config_rejections())
        .await;
}
async fn config_rejections() {
    let mut f = Fixture::new().await;
    let mut session = enabled(&f, "a");
    let missing = send(&f, "missing");
    let records = f.host.home.join("host/journals/records");
    let before = crate::records::list(&records).unwrap();
    assert_eq!(
        session.request(&read(&f, &missing)).await.unwrap()["admissionState"],
        "notFound"
    );
    assert_eq!(
        session
            .request(&cancel(&missing))
            .await
            .unwrap_err()
            .to_string(),
        "NOT_FOUND"
    );
    assert_eq!(crate::records::list(&records).unwrap(), before);
    let unsupported = configured_send(&f, "original");
    session.request(&unsupported).await.unwrap();
    f.call("areal/server/status").await.reply(ready());
    f.call("areal/capabilities").await.reply(caps());
    let rejected = phase(&f, &unsupported, "rejected").await;
    assert_eq!(rejected["error"]["code"], "CORE_INCOMPATIBLE");
    assert_eq!(session.request(&unsupported).await.unwrap(), rejected);
    assert!(f.calls.try_recv().is_err());
    for (mut req, capabilities) in [
        (send(&f, "original"), caps()),
        (configured_send(&f, "original"), atomic_caps()),
    ] {
        req["params"]["expectedConfigRevision"] = json!(1);
        session.request(&req).await.unwrap();
        f.call("areal/server/status").await.reply(ready());
        f.call("areal/capabilities").await.reply(capabilities);
        f.call("areal/thread/observe")
            .await
            .reply(Fixture::idle_thread(2));
        let receipt = phase(&f, &req, "rejected").await;
        assert_eq!(receipt["error"]["code"], "TARGET_CHANGED");
        assert_eq!(session.request(&req).await.unwrap(), receipt);
        assert!(f.calls.try_recv().is_err());
    }
    let req = configured_send(&f, "rejection");
    session.request(&req).await.unwrap();
    let call = submit_with_caps(&mut f, atomic_caps()).await;
    let response = json!({"id":call.request["id"],"error":{"code":-32009,"message":"private diagnostic","data":{"outcome":{"kind":"rejected"}}}});
    call.responses
        .send(CoreResponse::Message(response))
        .unwrap();
    let result = phase(&f, &req, "rejected").await;
    assert_eq!(result["error"]["code"], "TARGET_CHANGED");
    assert!(!result.to_string().contains("private diagnostic"));
    let record: Value = crate::records::read(&record_path(&f)).unwrap();
    let rows = record["deferredSendV1"].as_array().unwrap();
    assert_eq!(rows.len(), 4);
    assert!(rows.iter().all(|row| row["input"].is_null()));
    assert_eq!(session.request(&req).await.unwrap(), result);
    assert!(f.calls.try_recv().is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_other_peer_keeps_normal_receipt_with_same_command_id() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let req = send(&f, "private");
            let command = req["commandId"].as_str().unwrap();
            let (b, token) = f.review(enabled(&f, "b")).await;
            let answering = Fixture::dispatch(b, f.answer(token, command));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("pending")]}));
            f.call("areal/interaction/respond")
                .await
                .reply(json!({"answered":true,"requestId":"interaction"}));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("answered")]}));
            let (b, original) = answering.await.unwrap();
            let original = original.unwrap();
            assert_eq!(original["admissionState"], "accepted");
            let mut a = enabled(&f, "a");
            a.request(&req).await.unwrap();
            let hold = f.call("areal/server/status").await;
            let mut reading = Fixture::dispatch(b, read(&f, &req));
            let result = tokio::select! {
                done = &mut reading => done.unwrap().1.unwrap(),
                call = f.call("areal/interaction/list") => {
                    call.reply(json!({"data":[Fixture::item("answered")]}));
                    reading.await.unwrap().1.unwrap()
                }
            };
            assert_eq!(result["operationId"], original["operationId"]);
            assert_eq!(result["admissionState"], "accepted");
            a.request(&cancel(&req)).await.unwrap();
            hold.disconnect();
        })
        .await;
}

#[test]
fn deferred_expired_is_a_public_error() {
    assert_eq!(error_code("EXPIRED"), "EXPIRED");
}

async fn observe(f: &mut Fixture, state: Value) {
    f.call("areal/server/status").await.reply(ready());
    f.call("areal/capabilities").await.reply(caps());
    f.call("areal/thread/observe").await.reply(state);
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_observed_disconnect_retries_original_input() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let req = send(&f, "survive");
            enabled(&f, "a").request(&req).await.unwrap();
            let mut state = Fixture::idle_thread(2);
            state["thread"]["dynamicTools"] = json!([areal_protocol::desktop::browser_v1_tool()]);
            observe(&mut f, state).await;
            let detach = f.call("areal/thread/tools/attach").await;
            assert_eq!(detach.request["params"]["threadId"], "thread");
            detach.disconnect();
            let row = durable_phase(&f, "stored").await;
            assert_eq!(row["input"]["params"]["text"], "survive");
            assert!(row["fence"].is_null());
            f.reconnect().await;
            let call = submit(&mut f).await;
            assert_eq!(
                call.request["params"]["intent"]["input"][0]["text"],
                "survive"
            );
            call.reply(json!({"turn":{"id":"once"}}));
            assert_eq!(phase(&f, &req, "accepted").await["turnId"], "once");
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_cancel_waits_for_prepared_execution_drop() {
    tokio::task::LocalSet::new()
        .run_until(cancel_prepared_head())
        .await;
}
async fn cancel_prepared_head() {
    let mut f = Fixture::new().await;
    f.host.gateway.workbench.test_source(&f.source);
    let mut session = enabled(&f, "a");
    let first = send(&f, "first");
    let second = send(&f, "next");
    session.request(&first).await.unwrap();
    observe(&mut f, Fixture::idle_thread(2)).await;
    let held = f.call("thread/read").await;
    assert_eq!(held.request["params"]["threadId"], "thread");
    assert_eq!(
        session.request(&second).await.unwrap()["preparationPhase"],
        "stored"
    );
    assert_eq!(
        session.request(&cancel(&first)).await.unwrap()["outcome"],
        "cancelled"
    );
    f.host.resume_deferred(None);
    assert!(
        tokio::time::timeout(Duration::from_millis(250), f.calls.recv())
            .await
            .is_err(),
        "second worker overlapped prepared execution"
    );
    let root = f.host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    held.reply(json!({"thread":{"id":"thread","sessionId":"thread","cwd":root,"desktop":{"configuration":{"options":{}}}}}));
    f.call("areal/task/list")
        .await
        .reply(json!({"data":[],"nextCursor":null,"hasMore":false}));
    let call = submit(&mut f).await;
    assert_eq!(call.request["params"]["intent"]["input"][0]["text"], "next");
    call.reply(json!({"turn":{"id":"next"}}));
    phase(&f, &second, "accepted").await;
    phase(&f, &first, "cancelled").await;
    assert!(f.calls.try_recv().is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_source_change_before_rpc_does_not_leave_unknown() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let mut session = enabled(&f, "a");
            let req = send(&f, "first");
            session.request(&req).await.unwrap();
            observe(&mut f, Fixture::idle_thread(2)).await;
            f.host.gateway.before_deferred_rpc.set(Some(|host| {
                host.gateway.workbench.test_source("replaced");
            }));
            f.workspace_admission().await;
            let row = durable_phase(&f, "rejected").await;
            assert_eq!(row["phase"]["error"]["code"], "RESYNC_REQUIRED");
            assert!(row["fence"].is_object() && row["input"].is_null());
            assert!(f.calls.try_recv().is_err());
            f.host.gateway.workbench.test_source(&f.source);
            let next = send(&f, "next");
            session.request(&next).await.unwrap();
            submit(&mut f).await.reply(json!({"turn":{"id":"next"}}));
            phase(&f, &next, "accepted").await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_retry_coalesces_wakes_and_connection_churn() {
    tokio::task::LocalSet::new()
        .run_until(check_coalesced_retries())
        .await;
}
async fn check_coalesced_retries() {
    for pending_target in [false, true] {
        let mut f = Fixture::new().await;
        let native = json!({"method":"areal/turn/submit","params":{"requestId":"original","threadId":"thread"}});
        if pending_target {
            f.host
                .journal
                .native_admit("project", native.clone(), true)
                .await
                .unwrap();
        }
        let req = send(&f, "retry");
        enabled(&f, "a").request(&req).await.unwrap();
        if pending_target {
            observe(&mut f, Fixture::idle_thread(2)).await;
            f.workspace_admission().await;
        } else {
            f.call("areal/server/status")
                .await
                .reply(json!({"executionReady":false}));
        }
        let stored = durable_phase(&f, "stored").await;
        for _ in 0..20 {
            f.host.resume_deferred(Some("project"));
            f.host.schedules.connections.changed.notify_waiters();
            tokio::task::yield_now().await;
        }
        assert!(
            tokio::time::timeout(Duration::from_millis(200), f.calls.recv())
                .await
                .is_err(),
            "retry skipped backoff"
        );
        assert_eq!(persisted(&f)["receiptSequence"], stored["receiptSequence"]);
        if pending_target {
            f.host
                .journal
                .native_finish("project", &native, None)
                .await
                .unwrap();
        }
        let call = if pending_target {
            tokio::time::timeout(Duration::from_secs(1), submit(&mut f))
                .await
                .expect("settlement should wake the head before the two-second fallback")
        } else {
            submit(&mut f).await
        };
        call.reply(json!({"turn":{"id":"done"}}));
        phase(&f, &req, "accepted").await;
        assert!(f.calls.try_recv().is_err());
    }
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_refused_host_cancel_resumes_parked_head() {
    tokio::task::LocalSet::new().run_until(refused_stop()).await;
}
async fn refused_stop() {
    let mut f = Fixture::new().await;
    let req = send(&f, "parked");
    enabled(&f, "a").request(&req).await.unwrap();
    let call = f.call("areal/server/status").await;
    let mut stop =
        json!({"method":"host.stop","strategy":"cancel","state":"acceptedPending","projects":[]});
    f.host.publish_host_stop(&stop).unwrap();
    call.reply(ready());
    let row = durable_phase(&f, "stored").await;
    assert_eq!(row["input"]["params"]["text"], "parked");
    wait_for_deferred_workers(&f).await;
    assert!(f.calls.try_recv().is_err());
    stop["state"] = json!("blocked");
    stop["hostBlocked"] = json!(true);
    f.host.publish_host_stop(&stop).unwrap();
    assert!(f.host.stop.borrow().is_none());
    submit(&mut f).await.reply(json!({"turn":{"id":"resumed"}}));
    phase(&f, &req, "accepted").await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_cold_unknown_activates_before_reconciling_and_advancing() {
    tokio::task::LocalSet::new()
        .run_until(recover_cold_head())
        .await;
}
async fn recover_cold_head() {
    let mut f = Fixture::new().await;
    let mut session = enabled(&f, "a");
    let first = send(&f, "unknown");
    let second = send(&f, "behind");
    session.request(&first).await.unwrap();
    let call = submit(&mut f).await;
    session.request(&second).await.unwrap();
    let fence = persisted(&f)["fence"].clone();
    let cold = f
        .host
        .install_live_ensure("project", &uuid::Uuid::new_v4().to_string())
        .unwrap();
    f.host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();
    call.reply(json!({}));
    durable_phase(&f, "unknown").await;
    f.host.resume_deferred(None);
    tokio::time::timeout(Duration::from_secs(5), async {
        while cold.entry.done.receiver_count() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(f.calls.try_recv().is_err());
    f.host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
    drop(cold);
    f.call("areal/capabilities").await.reply(caps());
    let read = f.call("areal/request/read").await;
    assert_eq!(read.request["params"]["requestId"], fence["requestId"]);
    read.reply(json!({"data":[{"requestId":fence["requestId"],"method":"areal/turn/submit","threadId":"thread","identity":"store","digest":fence["digest"],"operation":{"method":"areal/turn/submit","requestId":fence["requestId"],"target":{"kind":"thread","threadId":"thread"}},"status":"completed","result":{"turn":{"id":"original"}}}]}));
    let call = submit(&mut f).await;
    assert_eq!(
        call.request["params"]["intent"]["input"][0]["text"],
        "behind"
    );
    call.reply(json!({"turn":{"id":"second"}}));
    phase(&f, &second, "accepted").await;
    assert_eq!(phase(&f, &first, "accepted").await["turnId"], "original");
    assert!(f.calls.try_recv().is_err());
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_dispatch_does_not_require_an_unrelated_lifecycle_receipt() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for method in ["project.ensure", "project.stop"] {
                let mut f = Fixture::new().await;
                let req = send(&f, "waiting");
                enabled(&f, "a").request(&req).await.unwrap();
                observe(&mut f, Fixture::idle_thread(2)).await;
                let id = uuid::Uuid::new_v4().to_string();
                f.host
                    .accepted(&id, method, &json!({"suppressScheduling":false}), "project")
                    .unwrap();
                f.workspace_admission().await;
                let call = f.call("areal/turn/submit").await;
                let row = durable_phase(&f, "dispatching").await;
                assert!(row["fence"].is_object());
                assert_eq!(row["input"]["params"]["text"], "waiting");
                assert_eq!(
                    f.host.receipt(&id).unwrap().unwrap().receipt["state"],
                    "acceptedPending"
                );
                call.reply(json!({"turn":{"id":"once"}}));
                assert_eq!(phase(&f, &req, "accepted").await["turnId"], "once");
                assert!(f.calls.try_recv().is_err());
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_host_stop_before_prepared_dispatch_is_retryable() {
    use crate::server::schedule_connection::PreDispatchError;

    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let mut prepared = f
                .host
                .gateway
                .workbench
                .prepare_execution(
                    &f.host,
                    "connection",
                    "project",
                    "areal/turn/submit",
                    json!({"threadId":"thread"}),
                )
                .await
                .unwrap()
                .unwrap();
            let _active = f.host.stop_admission.begin();
            let error = prepared.dispatch().await.unwrap_err();
            assert_eq!(
                error.downcast_ref::<crate::wire::Error>().unwrap().code,
                "stopInProgress"
            );
            assert!(error.downcast_ref::<PreDispatchError>().unwrap().retry);
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_host_stop_after_fence_preserves_prepared_input() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.workbench.test_source(&f.source);
            let req = send(&f, "original");
            f.host.gateway.before_deferred_rpc.set(Some(|host| {
                assert!(host.journal.deferred_blocks_stop(Some("project"), true));
                let _active = host.stop_admission.begin();
                let pending = json!({"method":"host.stop","strategy":"cancel","state":"acceptedPending","projects":[]});
                host.publish_host_stop(&pending).unwrap();
            }));
            enabled(&f, "a").request(&req).await.unwrap();
            observe(&mut f, Fixture::idle_thread(2)).await;
            f.workspace_admission().await;
            let stored = durable_phase(&f, "stored").await;
            assert_eq!(f.host.slots.borrow()["project"].state, "ready");
            assert!(stored["fence"].is_null());
            assert_eq!(stored["input"]["params"]["text"], "original");
            assert!(f.calls.try_recv().is_err());
            let mut stop = f.host.stop.borrow().clone().unwrap();
            stop["state"] = json!("blocked");
            stop["hostBlocked"] = json!(true);
            f.host.publish_host_stop(&stop).unwrap();
            let call = submit(&mut f).await;
            assert_eq!(call.request["params"]["intent"]["input"][0]["text"], "original");
            call.reply(json!({"turn":{"id":"once"}}));
            assert_eq!(phase(&f, &req, "accepted").await["turnId"], "once");
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_connection_lost_after_fence_before_rpc_is_retryable() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let req = send(&f, "original");
            f.host.gateway.before_deferred_rpc.set(Some(|host| {
                assert!(host.journal.deferred_blocks_stop(Some("project"), true));
                host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();
            }));
            enabled(&f, "a").request(&req).await.unwrap();
            observe(&mut f, Fixture::idle_thread(2)).await;
            f.workspace_admission().await;
            let stored = durable_phase(&f, "stored").await;
            assert!(f.host.gateway.before_deferred_rpc.get().is_none());
            assert!(stored["fence"].is_null());
            assert_eq!(stored["input"]["params"]["text"], "original");
            assert!(f.calls.try_recv().is_err());
            f.host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
            f.reconnect().await;
            let call = submit(&mut f).await;
            assert_eq!(
                call.request["params"]["intent"]["input"][0]["text"],
                "original"
            );
            call.reply(json!({"turn":{"id":"once"}}));
            phase(&f, &req, "accepted").await;
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_catalog_only_uses_observed_revision_for_plain_input_only() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut session = enabled(&f, "a");
            let mut req = send(&f, "catalog only");
            req["params"]
                .as_object_mut()
                .unwrap()
                .remove("expectedConfigRevision");
            session.request(&req).await.unwrap();
            let call = submit(&mut f).await;
            assert_eq!(call.request["params"]["expectedConfigRevision"], 2);
            call.reply(json!({"turn":{"id":"cold"}}));
            assert_eq!(phase(&f, &req, "accepted").await["turnId"], "cold");
            assert!(persisted(&f)["input"].is_null());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_missing_base_rejects_each_config_override_and_scrubs_input() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for field in ["model", "parameters", "options"] {
                let mut f = Fixture::new().await;
                let mut session = enabled(&f, "a");
                let mut req = send(&f, "private");
                req["params"]
                    .as_object_mut()
                    .unwrap()
                    .remove("expectedConfigRevision");
                req["params"][field] = configured_send(&f, "private")["params"][field].clone();
                session.request(&req).await.unwrap();
                f.call("areal/server/status").await.reply(ready());
                f.call("areal/capabilities").await.reply(atomic_caps());
                f.call("areal/thread/observe")
                    .await
                    .reply(Fixture::idle_thread(2));
                let receipt = phase(&f, &req, "rejected").await;
                assert_eq!(receipt["error"]["code"], "TARGET_CHANGED");
                assert!(persisted(&f)["input"].is_null());
                assert!(f.calls.try_recv().is_err());
            }
        })
        .await;
}

type NoiseClient = wire::AuthenticatedChannel<tokio_util::compat::Compat<tokio::io::DuplexStream>>;

async fn noise_read(client: &mut NoiseClient) -> Value {
    let bytes = tokio::time::timeout(
        Duration::from_secs(3),
        wire::read_json(&mut client.stream, client.limits),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

async fn noise_client(f: &Fixture, device: &wire::Identity, offered: bool) -> NoiseClient {
    use tokio_util::compat::TokioAsyncReadCompatExt;
    let config = &f.host.remote.snapshot(&f.host.registry).unwrap()["config"];
    let identity =
        Rc::new(wire::Identity::from_base64(config["identity"].as_str().unwrap()).unwrap());
    let kind = gateway_owner::TransportKind::Direct;
    let admission = gateway_owner::Admission {
        generation: "gateway".into(),
        kind,
        transport: gateway_owner::transport_key(config, kind),
        close: Rc::new(|| {}),
    };
    let (server, client) = tokio::io::duplex(16384);
    tokio::task::spawn_local(Session::run(
        f.host.clone(),
        server.compat(),
        identity.clone(),
        admission,
    ));
    let mut client = wire::authenticate(
        client.compat(),
        device,
        Some(identity.peer()),
        wire::WireLimits::default(),
    )
    .await
    .unwrap();
    let mut capabilities = vec!["gui-read-v1", "gui-write-v1"];
    if offered {
        capabilities.push("deferredSendV1");
    }
    let hello = json!({"method":"hello","apiVersion":"areal.remote.v2","clientVersion":"1","displayName":"test","capabilities":capabilities});
    wire::write_json(
        &mut client.stream,
        &serde_json::to_vec(&hello).unwrap(),
        client.limits,
    )
    .await
    .unwrap();
    let ready = noise_read(&mut client).await;
    assert_eq!(ready["event"], "ready", "{ready}");
    assert_eq!(
        ready["negotiatedCapabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("deferredSendV1")),
        offered
    );
    client
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_noise_updates_only_reach_negotiated_owner() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let device = |seed| {
                wire::Identity::from_base64(
                    &base64::engine::general_purpose::STANDARD.encode(
                        libp2p_identity::Keypair::ed25519_from_bytes([seed; 32])
                            .unwrap()
                            .to_protobuf_encoding()
                            .unwrap(),
                    ),
                )
                .unwrap()
            };
            let owner = device(11);
            let other = device(12);
            f.grant("a", |grant| {
                grant["devicePeerId"] = json!(owner.peer().to_string())
            });
            f.grant("b", |grant| {
                grant["devicePeerId"] = json!(other.peer().to_string())
            });
            let mut session = enabled(&f, &owner.peer().to_string());
            let mut subscribed = noise_client(&f, &owner, true).await;
            let mut unnegotiated = noise_client(&f, &owner, false).await;
            let mut unrelated = noise_client(&f, &other, true).await;
            let req = send(&f, "private");
            let stored = session.request(&req).await.unwrap();
            let call = submit(&mut f).await;
            let cancel = cancel(&req);
            let intent = session.request(&cancel).await.unwrap();
            assert_eq!(session.request(&cancel).await.unwrap(), intent);
            call.reply(json!({"turn":{"id":"turn"}}));
            let mut sequence = 0;
            for (phase, cancelled) in [
                ("stored", false),
                ("preparing", false),
                ("dispatching", false),
                ("dispatching", true),
                ("accepted", true),
            ] {
                let frame = noise_read(&mut subscribed).await;
                let _: areal_protocol::host::RemoteNotification =
                    serde_json::from_value(frame.clone()).unwrap();
                let receipt = &frame["receipt"];
                assert_eq!(frame, json!({"event":"command.updated","receipt":receipt}));
                assert_eq!(receipt["commandId"], req["commandId"]);
                assert_eq!(receipt["preparationPhase"], phase);
                assert_eq!(receipt["cancelRequested"] == true, cancelled);
                let next = receipt["receiptSequence"].as_u64().unwrap();
                assert!(next > sequence);
                sequence = next;
                if phase == "stored" {
                    assert_eq!(*receipt, stored);
                }
                if phase == "accepted" {
                    assert_eq!(*receipt, session.request(&read(&f, &req)).await.unwrap());
                }
            }
            for client in [&mut unrelated, &mut unnegotiated, &mut subscribed] {
                let barrier = read(&f, &req);
                wire::write_json(
                    &mut client.stream,
                    &serde_json::to_vec(&barrier).unwrap(),
                    client.limits,
                )
                .await
                .unwrap();
                assert_eq!(noise_read(client).await["id"], barrier["id"]);
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_queued_update_rechecks_live_project_grant() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let mut session = enabled(&f, "a");
            let mut updates = session.deferred_updates();
            let req = send(&f, "private");
            let cold = f
                .host
                .install_live_ensure("project", &uuid::Uuid::new_v4().to_string())
                .unwrap();
            session.request(&req).await.unwrap();
            assert!(session.can_observe_deferred(&f.alias));
            f.grant("a", |grant| grant["projectIds"] = json!([]));
            let update = updates.recv().await.unwrap();
            assert_eq!(update.logical, f.alias);
            assert!(!session.can_observe_deferred(&update.logical));
            drop(cold);
        })
        .await;
}

#[tokio::test]
async fn deferred_executor_keeps_permit_after_request_disconnect() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            f.host.journal.native_revision("project").await.unwrap();
            let req = send(&f, "hold this write");
            assert!(!f.host.stop_admission.busy());
            let (entered, release) = crate::journal::pause_next_write();
            let caller = Fixture::dispatch(enabled(&f, "a"), req);
            entered.await.unwrap();
            caller.abort();
            assert!(caller.await.is_err());
            assert!(f.host.stop_admission.busy());
            release.send(()).unwrap();
            f.host.journal.native_revision("project").await.unwrap();
            assert!(!f.host.journal.deferred_heads(None).is_empty());
        })
        .await
}
