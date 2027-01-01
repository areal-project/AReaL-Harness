use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn png() -> Vec<u8> {
    STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aKsAAAAASUVORK5CYII=").unwrap()
}

fn thread(bytes: &[u8]) -> Value {
    json!({"thread":{"id":"thread","turns":[{"id":"turn","items":[{"id":"item","type":"agentMedia","media":{"uri":format!("areal://blob/{:x}", Sha256::digest(bytes)),"mimeType":"image/png","sizeBytes":bytes.len()}}]}]}})
}

async fn start(
    f: &mut Fixture,
    listener: &TcpListener,
    bytes: &[u8],
) -> tokio::task::JoinHandle<Result<Value>> {
    f.grant("a", |grant| {
        grant["capabilities"] = json!(["observe", "review"])
    });
    let session = f.session("a");
    let original = thread(bytes);
    let reference = session
        .review_artifacts(
            &f.alias,
            "core-generation",
            &original["thread"],
            &original["thread"]["turns"][0],
            None,
            0,
        )
        .unwrap()[0]["artifactRef"]
        .clone();
    f.host
        .slots
        .borrow_mut()
        .get_mut("project")
        .unwrap()
        .service
        .as_mut()
        .unwrap()
        .endpoint = format!("ws://{}/", listener.local_addr().unwrap());
    let project = f.alias.clone();
    let task = tokio::task::spawn_local(async move {
        session
            .artifact(
                &project,
                "core-generation",
                &json!({"artifactRef":reference,"offset":0,"length":49152}),
            )
            .await
    });
    f.call("thread/read").await.reply(original);
    task
}

async fn accept(listener: &TcpListener) -> tokio::net::TcpStream {
    let (socket, _) = tokio::time::timeout(Duration::from_secs(5), listener.accept())
        .await
        .unwrap()
        .unwrap();
    accept_blob(socket).await
}

async fn accept_blob(mut socket: tokio::net::TcpStream) -> tokio::net::TcpStream {
    let request = tokio::time::timeout(Duration::from_secs(5), async {
        let mut request = Vec::new();
        loop {
            let mut byte = [0];
            socket.read_exact(&mut byte).await.unwrap();
            request.push(byte[0]);
            assert!(request.len() <= 8192);
            if request.ends_with(b"\r\n\r\n") {
                break request;
            }
        }
    })
    .await
    .unwrap();
    let request = String::from_utf8(request).unwrap();
    assert!(request.starts_with("GET /areal/blobs/"));
    assert!(request.contains("threadId=thread"));
    assert!(
        request
            .to_ascii_lowercase()
            .contains("authorization: bearer original-owner-token\r\n")
    );
    socket
}

#[tokio::test(flavor = "current_thread")]
async fn http_faults_reject_unavailable_artifacts_and_cancel_oversize_stream() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for fault in ["404", "short", "length", "oversize"] {
                let mut f = Fixture::new().await;
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let bytes = png();
                let task = start(&mut f, &listener, &bytes).await;
                let mut socket = accept(&listener).await;
                match fault {
                    "404" => socket
                        .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")
                        .await
                        .unwrap(),
                    "short" => {
                        socket
                            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                            .await
                            .unwrap();
                        socket
                            .write_all(format!("{:x}\r\n", bytes.len() - 1).as_bytes())
                            .await
                            .unwrap();
                        socket.write_all(&bytes[..bytes.len() - 1]).await.unwrap();
                        socket.write_all(b"\r\n0\r\n\r\n").await.unwrap();
                    }
                    "length" => socket
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 9999\r\n\r\n")
                        .await
                        .unwrap(),
                    _ => {
                        socket
                            .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                            .await
                            .unwrap();
                        socket
                            .write_all(format!("{:x}\r\n", bytes.len() + 1).as_bytes())
                            .await
                            .unwrap();
                        socket.write_all(&vec![0; bytes.len() + 1]).await.unwrap();
                        socket.write_all(b"\r\n").await.unwrap();
                    }
                }
                let result = tokio::time::timeout(Duration::from_secs(5), task)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    result.unwrap_err().to_string(),
                    "RESOURCE_UNAVAILABLE",
                    "{fault}"
                );
                if fault == "oversize" {
                    let mut byte = [0];
                    assert_eq!(
                        tokio::time::timeout(Duration::from_secs(5), socket.read(&mut byte))
                            .await
                            .unwrap()
                            .unwrap(),
                        0
                    );
                }
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn grant_change_while_http_response_is_pending_prevents_artifact_delivery() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let bytes = png();
            let task = start(&mut f, &listener, &bytes).await;
            let mut socket = accept(&listener).await;
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")
                .await
                .unwrap();
            f.grant("a", |grant| grant["revision"] = json!(2));
            socket.write_all(b"5\r\nhello\r\n").await.unwrap();
            let result = tokio::time::timeout(Duration::from_secs(5), task)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(result.unwrap_err().to_string(), "GRANT_CHANGED");
            let mut byte = [0];
            assert_eq!(
                tokio::time::timeout(Duration::from_secs(5), socket.read(&mut byte))
                    .await
                    .unwrap()
                    .unwrap(),
                0
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn removed_media_after_http_read_prevents_artifact_delivery() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for removed in [false, true] {
                let mut f = Fixture::new().await;
                let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
                let bytes = png();
                let task = start(&mut f, &listener, &bytes).await;
                let mut socket = accept(&listener).await;
                socket
                    .write_all(
                        format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", bytes.len())
                            .as_bytes(),
                    )
                    .await
                    .unwrap();
                socket.write_all(&bytes).await.unwrap();
                let mut current = thread(&bytes);
                if removed {
                    current["thread"]["turns"][0]["items"] = json!([]);
                }
                f.call("thread/read").await.reply(current);
                let result = tokio::time::timeout(Duration::from_secs(5), task)
                    .await
                    .unwrap()
                    .unwrap();
                if removed {
                    assert_eq!(result.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
                } else {
                    let result = result.unwrap();
                    assert_eq!(
                        STANDARD.decode(result["base64"].as_str().unwrap()).unwrap(),
                        bytes
                    );
                    assert_eq!(
                        result["raster"],
                        json!({"mime":"image/png","width":1,"height":1})
                    );
                }
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn review_file_before_uses_thread_blob_and_fails_closed_even_after_full_read() {
    Box::pin(tokio::task::LocalSet::new().run_until(check_review_blobs())).await
}

async fn check_review_blobs() {
    let (tx, mut blobs) = mpsc::unbounded_channel();
    let mut f = Fixture::with_core(None, Some(tx)).await;
    f.grant("a", |grant| {
        grant["capabilities"] = json!(["observe", "review"])
    });
    let path = "workspace://repo/native.txt";
    let before = "Before\n";
    let after = "After\n";
    let sha = format!("{:x}", Sha256::digest(before));
    let item = |tool: &str, args: Value, result: Value| json!({"id":tool,"type":"dynamicToolCall","tool":tool,"arguments":args,"status":"completed","success":true,"execution":{"backend":"runtime","outcome":"succeeded"},"contentItems":[{"type":"inputText","text":result.to_string()}]});
    let read = item(
        "fs_read",
        json!({"path":path}),
        json!({"path":path,"text":before,"size":before.len(),"sha256":sha,"eof":true}),
    );
    let mut write = item(
        "fs_write",
        json!({"path":path,"text":after,"expectedSha256":sha}),
        json!({"path":path,"size":after.len(),"sha256":format!("{:x}",Sha256::digest(after))}),
    );
    write["execution"]["fileBefore"] = json!({"uri":format!("areal://blob/{sha}"),"mimeType":"application/octet-stream","sizeBytes":before.len()});
    let workspace = f.host.slots.borrow()["project"]
        .registration
        .workspace
        .clone();
    std::fs::write(workspace.join("native.txt"), "Later disk edit\n").unwrap();
    for (selected, bytes) in [
        (false, before),
        (true, before),
        (false, "Broken\n"),
        (true, ""),
    ] {
        let mut params = json!({"threadId":"thread","turnId":"turn"});
        if selected {
            params["itemId"] = json!("fs_write");
        }
        let mut task = Fixture::dispatch(f.session("a"), f.request("review.read", params, None));
        let items = if selected {
            // An unrelated write with unavailable evidence must not block item review.
            let mut unrelated = write.clone();
            unrelated["id"] = json!("unrelated");
            unrelated["execution"]["fileBefore"] = Value::Null;
            json!([unrelated, write])
        } else {
            json!([read, write])
        };
        f.call("thread/read").await.reply(json!({"thread":{"id":"thread","turns":[{"id":"turn","status":"completed","items":items}]}}));
        let mut socket = tokio::select! {
            stream = blobs.recv() => accept_blob(stream.unwrap()).await,
            result = &mut task => panic!("review returned without checking the before-image: {:?}", result.unwrap().1),
        };
        let status = if bytes.is_empty() {
            "404 Not Found"
        } else {
            "200 OK"
        };
        socket
            .write_all(
                format!(
                    "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{bytes}",
                    bytes.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        let response = task.await.unwrap().1.unwrap();
        let review: Value =
            serde_json::from_str(response["review"]["chunk"].as_str().unwrap()).unwrap();
        let diff = &review["diff"];
        assert!(!diff.to_string().contains("Later disk edit"));
        if bytes == before {
            assert_eq!(diff["state"], "available", "{diff}");
            assert_eq!(diff["scope"], if selected { "tool" } else { "last-turn" });
            let lines = &diff["files"][0]["hunks"][0]["lines"];
            assert_eq!(lines[0]["text"], "Before");
            assert_eq!(lines[1]["text"], "After");
        } else {
            assert_eq!(diff["state"], "unavailable");
            assert!(
                diff["notice"]
                    .as_str()
                    .unwrap()
                    .contains("不会使用当前工作区替代")
            );
            assert!(diff.get("files").is_none());
        }
    }
}

#[tokio::test]
async fn review_read_verifies_stopped_project_generation_and_file_before_without_core() {
    tokio::task::LocalSet::new()
        .run_until(check_persisted_review())
        .await;
}

async fn check_persisted_review() {
    let mut f = Fixture::new().await;
    let host = &f.host;
    let (registration, mut service) = {
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.state = "stopped".into();
        (slot.registration.clone(), slot.service.take().unwrap())
    };
    service.state = State::Stopped;
    service.identity.service_id = Host::service_id(&registration);
    let registry = storage::registry(&host.home, &service.identity.service_id).unwrap();
    let data = &registration.data_dir;
    for dir in [&registry, data, &data.join("blobs")] {
        storage::private_dir(dir).unwrap();
    }
    for lock in [
        registry.join("start.lock"),
        data.join("service.lock"),
        data.join("owner.lock"),
    ] {
        storage::open_private(&lock, true).unwrap();
    }
    storage::write(&registry.join("service.json"), &service).unwrap();
    storage::write(&data.join("service-workspace"), &registration.workspace).unwrap();
    let before = "Before\n";
    let after = "After\n";
    let sha = format!("{:x}", Sha256::digest(before));
    let blob = data.join("blobs").join(&sha);
    std::fs::write(&blob, before).unwrap();
    std::fs::set_permissions(&blob, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::write(
        registration.workspace.join("native.txt"),
        "Later disk edit\n",
    )
    .unwrap();
    let thread = uuid::Uuid::new_v4().to_string();
    let path = "workspace://repo/native.txt";
    let item = json!({
        "id":"write","callId":"call","type":"dynamicToolCall","tool":"fs_write","status":"completed","success":true,
        "arguments":{"path":path,"text":after,"expectedSha256":sha},
        "execution":{"backend":"runtime","runtimeEpoch":"epoch","scopeId":"scope","operationId":"op","outcome":"succeeded",
            "fileBefore":{"uri":format!("areal://blob/{sha}"),"mimeType":"application/octet-stream","sizeBytes":before.len()}},
        "contentItems":[{"type":"text","text":json!({"path":path,"size":after.len(),"sha256":format!("{:x}",Sha256::digest(after))}).to_string()}]
    });
    let record = json!({"version":17,"thread":{
        "id":thread,"sessionId":thread,"parentThreadId":null,"preview":"review","modelProvider":"fixture",
        "createdAt":1,"updatedAt":2,"status":{"type":"idle"},"cwd":registration.workspace,"cliVersion":"fixture",
        "source":"cli","ephemeral":false,"turns":[{"id":"turn","status":"completed","items":[item]}]
    }});
    let record_path = data.join(format!("{thread}.json"));
    storage::write(&record_path, &record).unwrap();
    let original = std::fs::read(&record_path).unwrap();
    let (_reader, opened) = crate::server::conversation_read::ConversationReader::open_persisted(
        host, "project", None, &thread,
    )
    .await
    .unwrap();
    assert_eq!(opened["access"]["kind"], "persisted");
    let mut session = Session::local(host.clone(), "desktop".into()).unwrap();
    let params = json!({"threadId":thread,"turnId":"turn"});
    let mut request = f.native_read_request("review.read", params.clone());
    request["context"]["serviceGeneration"] = opened["serviceGeneration"].clone();
    for selected in [false, true] {
        if selected {
            request["params"]["itemId"] = json!("write");
        }
        let response = session.local_request(&request).await.unwrap();
        assert_eq!(response["serviceGeneration"], opened["serviceGeneration"]);
        assert_eq!(response["connectionId"], "desktop");
        assert_eq!(response["gatewayGeneration"], host.identity.generation);
        assert_eq!(response["projectId"], "project");
        assert_eq!(response["threadId"], thread);
        let review: Value =
            serde_json::from_str(response["review"]["chunk"].as_str().unwrap()).unwrap();
        let diff = &review["diff"];
        assert_eq!(diff["state"], "available", "{diff}");
        assert_eq!(diff["scope"], if selected { "tool" } else { "last-turn" });
        let lines = &diff["files"][0]["hunks"][0]["lines"];
        assert_eq!(lines[0]["text"], "Before");
        assert_eq!(lines[1]["text"], "After");
    }
    let mut stale = request.clone();
    stale["context"]["serviceGeneration"] = json!("stale");
    assert_eq!(
        session.local_request(&stale).await.unwrap_err().to_string(),
        "RESYNC_REQUIRED"
    );
    let mut denied = f.request("review.read", params, None);
    denied["context"]["serviceGeneration"] = opened["serviceGeneration"].clone();
    assert_eq!(
        f.session("a")
            .request(&denied)
            .await
            .unwrap_err()
            .to_string(),
        "FORBIDDEN"
    );
    std::fs::write(&blob, "Broken\n").unwrap();
    assert_eq!(
        session
            .local_request(&request)
            .await
            .unwrap_err()
            .to_string(),
        "RESOURCE_UNAVAILABLE"
    );
    std::fs::remove_file(&blob).unwrap();
    assert_eq!(
        session
            .local_request(&request)
            .await
            .unwrap_err()
            .to_string(),
        "RESOURCE_UNAVAILABLE"
    );
    assert_eq!(std::fs::read(&record_path).unwrap(), original);
    assert_eq!(host.slots.borrow()["project"].state, "stopped");
    assert!(
        host.schedules
            .connections
            .shared_identity(host, "project")
            .is_err()
    );
    assert!(matches!(
        f.calls.try_recv(),
        Err(mpsc::error::TryRecvError::Empty)
    ));
}
