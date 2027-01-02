use super::*;

fn deferred(f: &Fixture, created: &Value, n: u64) -> Value {
    command(
        f,
        "session.sendDeferred",
        json!({
            "executionProjectId":"project","threadId":created["threadId"],
            "expectedConfigRevision":created["configRevision"], "draftRevision":n, "text":n.to_string()
        }),
    )
}

fn stored(frame: &Value, req: &Value) -> u64 {
    let receipt = &frame["result"];
    assert_eq!(receipt["preparationPhase"], "stored", "{frame}");
    assert_eq!(receipt["commandId"], req["commandId"]);
    assert!(receipt["receiptSequence"].is_u64());
    receipt["storedAtMs"].as_u64().unwrap()
}

async fn accepted(f: &Fixture, socket: &mut Socket, req: &Value) -> Value {
    let mut changes = f.host.changes.subscribe();
    loop {
        let frame = exchange(socket, &lookup(req)).await;
        let receipt = &frame["result"];
        assert_eq!(receipt["commandId"], req["commandId"], "{frame}");
        match receipt["preparationPhase"].as_str() {
            Some("accepted") => return receipt.clone(),
            Some("stored" | "preparing" | "dispatching") => changes.changed().await.unwrap(),
            _ => panic!("unexpected receipt {frame}"),
        }
    }
}

#[tokio::test]
async fn deferred_busy_thread_stores_ten_before_first_admission() {
    run(async |f, engine, _, created| {
        let mut socket = connect_with(f, true).await;
        let requests: Vec<_> = (2..=11).map(|i| deferred(f, created, i)).collect();
        let release = hold_submit(f, &mut socket, &requests[0]).await;
        for req in &requests[1..] {
            write(&mut socket, req).await;
        }
        let mut sequences = Vec::new();
        for req in &requests {
            sequences.push(stored(&read(&mut socket, req).await, req));
        }
        assert!(sequences.windows(2).all(|p| p[0] < p[1]));
        let thread = created["threadId"].as_str().unwrap();
        assert!(engine.queue(thread).await.unwrap().items.is_empty());
        release.send(()).unwrap();
        accepted(f, &mut socket, requests.last().unwrap()).await;
        let queue = engine.queue(thread).await.unwrap();
        assert_eq!(queue.items.len(), 10);
        let mut ids = std::collections::HashSet::new();
        for (i, item) in queue.items.iter().enumerate() {
            let receipt = accepted(f, &mut socket, &requests[i]).await;
            assert_eq!(receipt["storedAtMs"], sequences[i]);
            assert_eq!(receipt["queueItemId"], item.id);
            assert!(ids.insert(&item.id));
            assert_eq!(item.status, "pending");
            assert_eq!(json!(item.input)[0]["text"], (i + 2).to_string());
        }
        let state = engine.read(thread, true).await.unwrap();
        assert_eq!(state.turns.len(), 1);
        assert_eq!(
            state.turns[0].status,
            areal_protocol::TurnStatus::InProgress
        );
    })
    .await;
}

#[tokio::test]
async fn deferred_unknown_keeps_its_successor_stored_while_another_thread_drains() {
    run_held(async |f, engine, _, created, calls, _| {
        let mut socket = connect_with(f, true).await;
        let (entered, waiting) = oneshot::channel();
        let connections = &f.host.schedules.connections;
        connections.submit_fault.set(Some(SubmitFault::DropReply));
        connections.hold_request_read.set(Some(entered));
        let first = deferred(f, created, 2);
        stored(&exchange(&mut socket, &first).await, &first);
        let release = waiting.await.unwrap();
        let thread = created["threadId"].as_str().unwrap();
        let head = f.host.journal.deferred_heads(None).pop().unwrap();
        assert!(matches!(
            f.host
                .journal
                .deferred(&head, crate::journal::deferred::Action::Read)
                .await
                .unwrap()
                .phase,
            crate::journal::deferred::Phase::Unknown
        ));
        let next = deferred(f, created, 3);
        let sequence = stored(&exchange(&mut socket, &next).await, &next);
        let workspace = f.host.slots.borrow()["project"]
            .registration
            .workspace
            .clone();
        let other = engine
            .create(workspace.to_string_lossy().into_owned())
            .await
            .unwrap()
            .id;
        let config = engine
            .configure_thread(
                serde_json::from_value(json!({"threadId":other,
            "expectedRevision":1,"options":{"automaticSessionName":false}}))
                .unwrap(),
            )
            .await
            .unwrap();
        let independent = deferred(
            f,
            &json!({"threadId":other,"configRevision":config.revision}),
            4,
        );
        stored(&exchange(&mut socket, &independent).await, &independent);
        assert!(accepted(f, &mut socket, &independent).await["turnId"].is_string());
        let (_, _other_hold) = calls.recv().await.unwrap();
        let still = exchange(&mut socket, &lookup(&next)).await;
        assert_eq!(stored(&still, &next), sequence);
        assert_eq!(engine.queue(thread).await.unwrap().items.len(), 1);
        release.send(()).unwrap();
        let successor = accepted(f, &mut socket, &next).await;
        let original = accepted(f, &mut socket, &first).await;
        let queue = engine.queue(thread).await.unwrap();
        assert_eq!(queue.items.len(), 2);
        assert_eq!(queue.items[0].id, original["queueItemId"]);
        assert_eq!(queue.items[1].id, successor["queueItemId"]);
    })
    .await;
}

// Hold the worker slot before claim so the test controls the gap after commit.
fn park(f: &Fixture, created: &Value) -> (String, String) {
    let slot = (
        "project".into(),
        created["threadId"].as_str().unwrap().to_owned(),
    );
    assert!(
        f.host
            .gateway
            .deferred_workers
            .borrow_mut()
            .insert(slot.clone(), false)
            .is_none()
    );
    slot
}

#[tokio::test]
async fn deferred_stored_head_cannot_be_overtaken_by_a_legacy_socket() {
    run(async |f, engine, legacy, created| {
        let slot = park(f, created);
        let mut socket = connect_with(f, true).await;
        let first = deferred(f, created, 2);
        stored(&exchange(&mut socket, &first).await, &first);
        let next = send(f, created, "3");
        let refused = exchange(legacy, &next).await;
        assert_eq!(refused["error"]["code"], "SUBMISSION_PENDING", "{refused}");
        loopback_error(&refused["error"], &next, false);
        assert!(engine.queue(&slot.1).await.unwrap().items.is_empty());
        f.host.gateway.deferred_workers.borrow_mut().remove(&slot);
        f.host.resume_deferred(None);
        let admitted = accepted(f, &mut socket, &first).await;
        let retried = exchange(legacy, &next).await;
        assert_eq!(retried["result"]["admissionState"], "accepted", "{retried}");
        let queue = engine.queue(&slot.1).await.unwrap();
        assert_eq!(queue.items.len(), 2);
        assert_eq!(queue.items[0].id, admitted["queueItemId"]);
        assert_eq!(
            queue.items[1].id,
            retried["result"]["receipt"]["queueItemId"]
        );
    })
    .await;
}

#[tokio::test]
async fn deferred_restart_drains_stored_rows_once_in_original_order() {
    run_held(async |f, engine, legacy, created, _, listener| {
        let slot = park(f, created);
        let mut socket = connect_with(f, true).await;
        let mut saved = Vec::new();
        for n in 2..=4 {
            let req = deferred(f, created, n);
            let sequence = stored(&exchange(&mut socket, &req).await, &req);
            saved.push((req, sequence));
        }
        assert!(engine.queue(&slot.1).await.unwrap().items.is_empty());
        socket.close(None).await.unwrap();
        legacy.close(None).await.unwrap();
        let endpoint = f.host.slots.borrow()["project"]
            .service
            .as_ref()
            .unwrap()
            .endpoint
            .clone();
        let id = f.host.identity.host_id.clone();
        let previous = f.host.identity.generation.clone();
        listener.abort();
        (f.close)();
        f.host.journal.close().await;
        tokio::task::yield_now().await;
        let mut host = crate::server::schedules::tests::fixture(f.root.path());
        Rc::get_mut(&mut host.registry).unwrap().vault =
            crate::vault::Vault::isolated_files(&host.home);
        host.identity.host_id = id;
        assert_ne!(host.identity.generation, previous);
        f.host = Rc::new(host);
        Fixture::service(&f.host, endpoint);
        f.reconnect().await;
        let mut listener = loopback::bind(f.host.clone(), true).await.unwrap();
        let _listener =
            AbortOnDropHandle::new(tokio::task::spawn_local(
                async move { listener.run().await },
            ));
        let mut socket = connect_with(f, true).await;
        for (req, seq) in &saved {
            assert_eq!(
                stored(&exchange(&mut socket, &lookup(req)).await, req),
                *seq
            );
        }
        f.host.resume_deferred(None);
        accepted(f, &mut socket, &saved[2].0).await;
        let queue = engine.queue(&slot.1).await.unwrap();
        assert_eq!(queue.items.len(), saved.len());
        for (item, (req, sequence)) in queue.items.iter().zip(&saved) {
            let result = accepted(f, &mut socket, req).await;
            assert_eq!(result["storedAtMs"], *sequence);
            assert_eq!(result["queueItemId"], item.id);
            assert_eq!(json!(item.input)[0]["text"], req["params"]["text"]);
        }
    })
    .await;
}

#[tokio::test]
async fn deferred_capacity_preserves_the_request_target_and_duplicate_receipt() {
    run(async |f, _, _, created| {
        park(f, created);
        let mut socket = connect_with(f, true).await;
        let first = deferred(f, created, 2);
        let original = exchange(&mut socket, &first).await;
        stored(&original, &first);
        for n in 3..=33 {
            let req = deferred(f, created, n);
            stored(&exchange(&mut socket, &req).await, &req);
        }
        let overflow = deferred(f, created, 34);
        let refused = exchange(&mut socket, &overflow).await;
        let error = &refused["error"];
        loopback_error(error, &overflow, false);
        assert_eq!(error["code"], "CAPACITY_EXCEEDED");
        assert_eq!(error["stage"], "pre_admit");
        assert_eq!(error["retryable"], true);
        assert_eq!(
            error["coreError"],
            json!({"method":"session.sendDeferred","target":{
                "threadId":created["threadId"],"projectId":"project","executionProjectId":"project",
                "expectedConfigRevision":created["configRevision"]
            }})
        );
        assert_eq!(
            exchange(&mut socket, &first).await["result"],
            original["result"]
        );

        // The paired client uses a source alias for the same full execution project.
        let mut remote = f.session("a");
        remote.gui_read = true;
        remote.gui_write = true;
        remote.deferred_send = true;
        let req = f.request(
            "session.sendDeferred",
            overflow["params"].clone(),
            overflow["commandId"].as_str(),
        );
        let err = remote.request(&req).await.unwrap_err();
        let frame = remote.remote_error(&req, &err).await;
        let details = &frame["error"];
        let typed: areal_protocol::host::RemoteError =
            serde_json::from_value(details.clone()).unwrap();
        assert_eq!(typed.code, "CAPACITY_EXCEEDED", "{frame}");
        assert_eq!(typed.submission_unknown, Some(false));
        assert_eq!(details["commandId"], req["commandId"]);
        assert_eq!(details["coreError"]["method"], req["method"]);
        assert_eq!(details["coreError"]["target"]["projectId"], f.alias);
        assert_eq!(
            details["coreError"]["target"]["executionProjectId"],
            "project"
        );
        assert_eq!(
            details["coreError"]["target"]["threadId"],
            created["threadId"]
        );
    })
    .await;
}
