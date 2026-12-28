use super::*;

fn enabled(f: &Fixture, peer: &str) -> Session {
    let mut session = f.session(peer);
    f.host.gateway.enable_deferred.set(true);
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
    json!({"executionReady":true,"acceptingWork":true,"runtime":{"runtimeEpoch":"runtime"}})
}
fn caps() -> Value {
    json!({"features":{"ordinaryTurnSubmit":true,"atomicObserveOwnership":true,"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch","coreInstanceId":"instance"}}},"methods":["areal/turn/submit","areal/request/read"]})
}
async fn submit(f: &mut Fixture) -> CoreCall {
    f.call("areal/server/status").await.reply(ready());
    f.call("areal/capabilities").await.reply(caps());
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
            for req in [read(&f, &first), cancel(&first)] {
                assert_eq!(
                    enabled(&f, "b")
                        .request(&req)
                        .await
                        .unwrap_err()
                        .to_string(),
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
