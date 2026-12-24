use super::*;
use areal_protocol::service::{Request, Response};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

async fn receive_http(
    listener: &TcpListener,
    method: &str,
    path: &str,
    bytes: &[u8],
) -> tokio::net::TcpStream {
    let (mut socket, _) = listener.accept().await.unwrap();
    let mut headers = Vec::new();
    while !headers.ends_with(b"\r\n\r\n") {
        headers.push(socket.read_u8().await.unwrap());
    }
    let headers = String::from_utf8(headers).unwrap().to_lowercase();
    assert!(headers.starts_with(&format!("{method} {path} ")));
    assert!(headers.contains("authorization: bearer original-owner-token\r\n"));
    let mut body = vec![0; bytes.len()];
    socket.read_exact(&mut body).await.unwrap();
    assert_eq!(body, bytes);
    socket
}

async fn serve_http(
    listener: &TcpListener,
    method: &str,
    path: &str,
    bytes: &[u8],
    reply: Value,
    before_reply: impl FnOnce(),
) {
    let socket = receive_http(listener, method, path, bytes).await;
    before_reply();
    reply_http(socket, "200 OK", reply).await;
}

async fn reply_http(mut socket: tokio::net::TcpStream, status: &str, reply: Value) {
    let reply = reply.to_string();
    socket.write_all(format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).as_bytes()).await.unwrap();
}

fn local_chunk(
    f: &Fixture,
    id: &str,
    thread: &str,
    size: usize,
    offset: usize,
    bytes: &[u8],
) -> Value {
    json!({"id":uuid::Uuid::new_v4().to_string(),"method":"attachment.upload",
        "params":{"threadId":thread,"uploadId":id,"mimeType":"text/plain","sizeBytes":size,"offset":offset,
            "base64":base64::engine::general_purpose::STANDARD.encode(bytes)},
        "context":{"projectId":"project","gatewayGeneration":f.host.identity.generation,"grantRevision":0,"serviceGeneration":"core-generation"}})
}

#[tokio::test(flavor = "current_thread")]
async fn explicitly_rejected_upload_allows_a_new_upload_without_reclassifying_old_receipts() {
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().endpoint =
            format!("ws://{}/", listener.local_addr().unwrap());
        let mut session = Session::local(f.host.clone(), "original-connection".into()).unwrap();
        let bytes = b"retry this attachment";
        let fresh = || local_chunk(&f, &uuid::Uuid::new_v4().to_string(), "thread", bytes.len(), 0, bytes);
        let exchange = async |session: &mut Session, request: &Value, status: &str, reply: Value| {
            let mut pending = Box::pin(session.local_request(request));
            let socket = tokio::select! {
                socket = receive_http(&listener, "post", "/areal/blobs?threadid=thread", bytes) => socket,
                result = &mut pending => panic!("upload returned before the original Core received the POST: {result:?}"),
            };
            reply_http(socket, status, reply).await;
            pending.await
        };
        let original = fresh();
        let error = exchange(&mut session, &original, "400 Bad Request", json!({"error":{"code":-32000,"message":"closed"}})).await.unwrap_err();
        let response = session.format_error_response(&original, &error);
        assert_eq!(response["id"], original["id"]);
        assert_eq!(response["error"]["code"], "RESOURCE_UNAVAILABLE");

        let next = fresh();
        let media = json!({"uri":format!("areal://blob/{}", storage::digest(bytes)),"sizeBytes":bytes.len(),"mimeType":"text/plain"});
        let receipt = exchange(&mut session, &next, "201 Created", media.clone()).await.unwrap();
        assert_eq!(receipt["attachment"], media);

        f.host.slots.borrow_mut().get_mut("project").unwrap().state = "unavailable".into();
        for (request, expected) in [(fresh(), "RESOURCE_UNAVAILABLE"), (next, "CORE_UNAVAILABLE")] {
            let error = tokio::select! {
                result = session.local_request(&request) => result.unwrap_err(),
                _ = listener.accept() => panic!("unavailable slot received a POST"),
            };
            let response = session.format_error_response(&request, &error);
            assert_eq!(response["error"]["code"], expected);
            assert_eq!(response["error"]["submissionUnknown"], expected == "CORE_UNAVAILABLE");
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn disconnected_cloud_upload_preserves_its_diagnostic_and_proves_the_new_id_was_not_sent() {
    use tokio_tungstenite::tungstenite::client::IntoClientRequest;
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        let record = uuid::Uuid::new_v4().to_string();
        let home = crate::server::library_store::source_home(&f.host, &f.source).unwrap();
        storage::write(&home.join("cloud-sessions.json"), &json!([
            {"id":record,"projectId":f.alias,"binding":{"threadId":"cloud-thread"}}
        ])).unwrap();
        let mut upload = local_chunk(&f, &uuid::Uuid::new_v4().to_string(), "cloud-thread", 1, 0, b"x");
        upload["context"]["projectId"] = json!(format!("cloud-session:{}:{record}", f.source));
        let mut session = Session::local(f.host.clone(), "local-cloud".into()).unwrap();
        let error = session.local_request(&upload).await.unwrap_err();
        let gateway = session.format_error_response(&upload, &error);

        let mut listener = crate::server::loopback::bind(f.host.clone(), true).await.unwrap();
        let ticket = f.host.loopback.ticket(areal_protocol::host::LocalWebTicketParams { client_instance_id:None,window_epoch:None,
            expected_generation: f.host.identity.generation.clone(), origin: "areal-ui://app".into(), profile: None,
        }).unwrap();
        let _server = tokio_util::task::AbortOnDropHandle::new(tokio::task::spawn_local(async move { listener.run().await }));
        let mut ws = ticket.websocket_url.into_client_request().unwrap();
        ws.headers_mut().insert("origin", "areal-ui://app".parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(ws).await.unwrap();
        let mut exchange = async |frame: Value| {
            socket.send(Message::Text(frame.to_string().into())).await.unwrap();
            let reply = tokio::time::timeout(Duration::from_secs(5), socket.next()).await.expect("loopback upload response").unwrap().unwrap();
            serde_json::from_str::<Value>(reply.to_text().unwrap()).unwrap()
        };
        let hello = exchange(json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],
            "capabilities":["gui-read-v1","gui-write-v1"],"ticket":ticket.ticket,"expectedGeneration":ticket.generation}})).await;
        assert_eq!(hello["result"]["gatewayGeneration"], upload["context"]["gatewayGeneration"]);
        upload["version"] = json!(1);
        for response in [gateway, exchange(upload).await] {
            assert_eq!(response["error"]["code"], "CLOUD_DISCONNECTED");
            assert_eq!(response["error"]["stage"], "cloud_connect");
            assert_eq!(response["error"]["submissionUnknown"], false);
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn unknown_upload_never_reposts_after_another_connection_releases_the_reference() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().endpoint =
            format!("ws://{}/", listener.local_addr().unwrap());
        let mut session = Session::local(f.host.clone(), "original-connection".into()).unwrap();
        let upload = uuid::Uuid::new_v4().to_string();
        let body = b"abcdefghij";
        let path = "/areal/blobs?threadid=thread";
        let first = local_chunk(&f, &upload, "thread", body.len(), 0, &body[..3]);
        let middle = local_chunk(&f, &upload, "thread", body.len(), 3, &body[3..6]);
        let last = local_chunk(&f, &upload, "thread", body.len(), 6, &body[6..]);
        assert_eq!(session.request(&first).await.unwrap()["receivedBytes"], 3);
        assert_eq!(session.request(&middle).await.unwrap()["receivedBytes"], 6);
        let sending = Fixture::dispatch(session, last.clone());
        // Core 已经收到完整 POST；故意在写 HTTP 回包前关连接。
        drop(receive_http(&listener, "post", path, body).await);
        let (mut session, unknown) = sending.await.unwrap();
        assert_eq!(unknown.unwrap_err().to_string(), "SUBMISSION_UNKNOWN");
        f.host.slots.borrow_mut().get_mut("project").unwrap().state = "unavailable".into();
        let error = tokio::select! {
            value = session.request(&last) => value.unwrap_err(),
            _ = listener.accept() => panic!("unavailable slot replayed the unconfirmed POST"),
        };
        let response = session.format_error_response(&last, &error);
        assert!(matches!(response["error"]["code"].as_str(), Some("CORE_UNAVAILABLE" | "SUBMISSION_UNKNOWN")));
        assert_eq!(response["error"]["submissionUnknown"], true);
        f.host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
        let mut foreign = Session::local(f.host.clone(), "other-connection".into()).unwrap();
        assert_eq!(foreign.request(&last).await.unwrap_err().to_string(), "TARGET_CHANGED");
        let uri = format!("areal://blob/{}", storage::digest(body));
        // 另一连接显式释放附件，并得到原 Core 的成功回复。重试未知上传不应把它重新登记回来。
        let (release, ()) = tokio::join!(foreign.rpc("project", "core-generation", "areal/blob/release",
            json!({"threadId":"thread", "uri":uri,"requestId":uuid::Uuid::new_v4().to_string()})), async {
            let release = f.call("areal/blob/release").await;
            assert_eq!(release.request["params"]["uri"], uri);
            release.reply(json!({"released":true}));
        });
        assert_eq!(release.unwrap()["released"], true);
        let changed = local_chunk(&f, &upload, "foreign-thread", body.len(), 0, &body[..3]);
        assert_eq!(session.request(&changed).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
        for request in [&first, &middle, &last, &last] {
            tokio::select! {
                result = session.request(request) => assert_eq!(result.unwrap_err().to_string(), "SUBMISSION_UNKNOWN"),
                _ = listener.accept() => panic!("unknown upload reissued HTTP"),
                _ = f.calls.recv() => panic!("unknown upload looked up the current thread instead of the original receipt"),
            }
        }
        let new_body = b"new attachment";
        let new_uri = format!("areal://blob/{}", storage::digest(new_body));
        let new_request = local_chunk(&f, &uuid::Uuid::new_v4().to_string(), "thread", new_body.len(), 0, new_body);
        let (next, ()) = tokio::join!(session.request(&new_request),
            serve_http(&listener, "post", path, new_body, json!({"uri":new_uri,"sizeBytes":new_body.len(),"mimeType":"text/plain"}), || {}));
        assert_eq!(next.unwrap()["attachment"]["uri"], new_uri);
        tokio::select! {
            value = session.request(&last) => assert_eq!(value.unwrap_err().to_string(), "SUBMISSION_UNKNOWN"),
            _ = listener.accept() => panic!("another upload cleared the original unknown outcome"),
        }
        f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().identity.generation = "replacement".into();
        assert_eq!(session.request(&last).await.unwrap_err().to_string(), "RESYNC_REQUIRED");
        let mut changed = first;
        changed["context"]["serviceGeneration"] = json!("replacement");
        assert_eq!(session.request(&changed).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn unknown_upload_ids_survive_success_eviction_and_stop_new_admission_at_capacity() {
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().endpoint =
            format!("ws://{}/", listener.local_addr().unwrap());
        let mut session = Session::local(f.host.clone(), "limited-connection".into()).unwrap();
        let fresh = || local_chunk(&f, &uuid::Uuid::new_v4().to_string(), "thread", 1, 0, b"x");
        let path = "/areal/blobs?threadid=thread";
        let original = fresh();
        // 即便 Host 处理这条请求的 future 在 HTTP 等待中被取消，原 ID 也不能重发。
        let mut pending = Box::pin(session.request(&original));
        let socket = tokio::select! {
            socket = receive_http(&listener, "post", path, b"x") => socket,
            result = &mut pending => panic!("upload did not reach Core: {result:?}"),
        };
        drop(pending);
        drop(socket);
        let known = json!({"uri":format!("areal://blob/{}", storage::digest(b"x")),"sizeBytes":1,"mimeType":"text/plain"});
        let first_success = fresh();
        for index in 0..65 {
            let new = if index == 0 { first_success.clone() } else { fresh() };
            let (value, ()) = tokio::join!(session.request(&new),
                serve_http(&listener, "post", path, b"x", known.clone(), || {}));
            assert_eq!(value.unwrap()["attachment"], known);
        }
        for (request, expected) in [(original, "SUBMISSION_UNKNOWN"), (first_success, "COMMAND_CONFLICT")] {
            tokio::select! {
                value = session.request(&request) => assert_eq!(value.unwrap_err().to_string(), expected),
                _ = listener.accept() => panic!("capacity or ordinary receipt eviction replayed a POST"),
            }
        }
        let first_retired = uuid::Uuid::new_v4().to_string();
        for index in 66..4096 {
            let generation = format!("ready-{index}");
            f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().identity.generation = generation.clone();
            let id = if index == 66 { first_retired.clone() } else { uuid::Uuid::new_v4().to_string() };
            let mut partial = local_chunk(&f, &id, "thread", 2, 0, b"x");
            partial["context"]["serviceGeneration"] = json!(generation);
            assert_eq!(session.request(&partial).await.unwrap()["receivedBytes"], 1);
        }
        for (id, expected) in [(uuid::Uuid::new_v4().to_string(), "CAPACITY_EXCEEDED"), (first_retired, "COMMAND_CONFLICT")] {
            let mut request = local_chunk(&f, &id, "thread", 1, 0, b"x");
            request["context"]["serviceGeneration"] = json!("ready-4095");
            tokio::select! {
                result = session.request(&request) => assert_eq!(result.unwrap_err().to_string(), expected),
                _ = listener.accept() => panic!("connection reused an expired upload ID"),
            }
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn superseded_uploads_release_capacity_without_retiring_an_unobserved_or_unrelated_project() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            {
                let mut slots = f.host.slots.borrow_mut();
                let mut registration = slots["project"].registration.clone();
                registration.project_id = "unchanged".into();
                let mut other = crate::server::Slot::imported(registration);
                let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
                other.writer = Some(writer);
                other.lifetime = Some(Rc::new(lifetime));
                other.state = "ready".into();
                other.service = slots["project"].service.clone();
                slots.insert("unchanged".into(), other);
            }
            let mut session = Session::local(f.host.clone(), "multi-project".into()).unwrap();
            let part = |id: &str, project: &str, generation: &str, thread: &str, offset: usize| {
                let mut value = local_chunk(&f, id, thread, 5, offset, b"x");
                value["context"]["projectId"] = json!(project);
                value["context"]["serviceGeneration"] = json!(generation);
                value
            };
            let old: Vec<_> = (0..3).map(|_| uuid::Uuid::new_v4().to_string()).collect();
            let stable = uuid::Uuid::new_v4().to_string();
            let new = uuid::Uuid::new_v4().to_string();
            let original = "core-generation";
            for id in &old {
                assert_eq!(
                    session
                        .request(&part(id, "project", original, "thread", 0))
                        .await
                        .unwrap()["receivedBytes"],
                    1
                );
            }
            assert_eq!(
                session
                    .request(&part(&stable, "unchanged", original, "thread", 0))
                    .await
                    .unwrap()["receivedBytes"],
                1
            );
            let in_other = part(&new, "unchanged", original, "thread", 0);
            assert_eq!(
                session
                    .request(&part(&new, "project", original, "other-thread", 0))
                    .await
                    .unwrap_err()
                    .to_string(),
                "CAPACITY_EXCEEDED"
            );
            assert_eq!(
                session
                    .request(&part(&new, "project", "replacement", "thread", 0))
                    .await
                    .unwrap_err()
                    .to_string(),
                "RESYNC_REQUIRED"
            );
            f.host.slots.borrow_mut().get_mut("project").unwrap().state = "unavailable".into();
            assert_eq!(
                session
                    .request(&part(&new, "project", "replacement", "thread", 0))
                    .await
                    .unwrap_err()
                    .to_string(),
                "RESOURCE_UNAVAILABLE"
            );
            assert_eq!(
                session.request(&in_other).await.unwrap_err().to_string(),
                "CAPACITY_EXCEEDED"
            );
            f.host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
            assert_eq!(
                session
                    .request(&part(&old[0], "project", original, "thread", 1))
                    .await
                    .unwrap()["receivedBytes"],
                2
            );
            let (writer, owner) = {
                let mut slots = f.host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                let service = slot.service.as_mut().unwrap();
                service.identity.generation = "replacement".into();
                (slot.writer.take(), service.owner.take())
            };
            assert_eq!(
                session.request(&in_other).await.unwrap_err().to_string(),
                "CAPACITY_EXCEEDED"
            );
            f.host.slots.borrow_mut().get_mut("project").unwrap().writer = writer;
            assert_eq!(
                session.request(&in_other).await.unwrap_err().to_string(),
                "CAPACITY_EXCEEDED"
            );
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .service
                .as_mut()
                .unwrap()
                .owner = owner;
            // 只有原项目已经归属该 Host 的继任服务，才可为另一项目的请求释放全连接容量。
            assert_eq!(
                session.request(&in_other).await.unwrap()["receivedBytes"],
                1
            );
            assert_eq!(
                session
                    .request(&part(&stable, "unchanged", original, "thread", 1))
                    .await
                    .unwrap()["receivedBytes"],
                2
            );
            for id in &old {
                for offset in [0, 1] {
                    assert_eq!(
                        session
                            .request(&part(id, "project", "replacement", "thread", offset))
                            .await
                            .unwrap_err()
                            .to_string(),
                        "COMMAND_CONFLICT"
                    );
                }
            }
            assert_eq!(
                session
                    .request(&part(&old[0], "project", original, "thread", 0))
                    .await
                    .unwrap_err()
                    .to_string(),
                "RESYNC_REQUIRED"
            );
            assert_eq!(
                session
                    .request(&part(
                        &uuid::Uuid::new_v4().to_string(),
                        "project",
                        "replacement",
                        "thread",
                        0
                    ))
                    .await
                    .unwrap()["receivedBytes"],
                1
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn confirmed_upload_rechecks_original_identity_and_never_reposts_on_recovery() {
    tokio::task::LocalSet::new().run_until(async {
        // 两次均让 Core 先收到文件；一组能在原调用内重新观察 ready，另一组须等原作用域恢复。
        for can_confirm in [true, false] {
            let f = Fixture::new().await;
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let service = {
                let mut slots = f.host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                let id = Host::service_id(&slot.registration);
                let service = slot.service.as_mut().unwrap();
                service.identity.service_id = id;
                service.identity.generation = uuid::Uuid::new_v4().to_string();
                service.endpoint = format!("ws://{}/", listener.local_addr().unwrap());
                service.clone()
            };
            let directory = storage::registry(&f.host.home, &service.identity.service_id).unwrap();
            storage::private_dir(&directory).unwrap();
            storage::private_dir(&service.identity.data_dir).unwrap();
            let owner = storage::open_private(&service.identity.data_dir.join("service.lock"), true).unwrap();
            fs2::FileExt::try_lock_exclusive(&owner).unwrap();
            let status_task = if can_confirm {
                storage::write(&directory.join("service.json"), &service).unwrap();
                let path = tempfile::TempPath::try_from_path(storage::control_socket(&directory).unwrap()).unwrap();
                storage::private_dir(path.parent().unwrap()).unwrap();
                let control = tokio::net::UnixListener::bind(&path).unwrap();
                let service = service.clone();
                Some(tokio::task::spawn_local(async move {
                    let _socket_path = path;
                    let (stream, _) = control.accept().await.unwrap();
                    let (r, mut w) = stream.into_split();
                    let frame = tokio::io::BufReader::new(r).lines().next_line().await.unwrap().unwrap();
                    assert!(matches!(serde_json::from_str::<Request>(&frame).unwrap(), Request::Status { .. }));
                    let mut response = serde_json::to_vec(&Response::Ok { service: Box::new(service) }).unwrap();
                    response.push(b'\n');
                    w.write_all(&response).await.unwrap();
                }))
            } else {
                None
            };
            let bytes = b"fixture attachment";
            let uri = format!("areal://blob/{}", storage::digest(bytes));
            let upload = uuid::Uuid::new_v4().to_string();
            let mut remote = f.session("a");
            remote.gui_write = true;
            let mut request = f.request("attachment.upload", json!({"threadId":"thread","uploadId":upload,"mimeType":"text/plain","sizeBytes":bytes.len(),"offset":0,"base64":base64::engine::general_purpose::STANDARD.encode(bytes)}), None);
            request["context"] = json!({"projectId":f.alias,"gatewayGeneration":"gateway","grantRevision":1,"serviceGeneration":service.identity.generation});
            let writing = Fixture::dispatch(remote, request.clone());
            serve_http(&listener, "post", "/areal/blobs?threadid=thread", bytes,
                json!({"uri":uri,"sizeBytes":bytes.len(),"mimeType":"text/plain"}), || {
                    let mut slots = f.host.slots.borrow_mut();
                    let slot = slots.get_mut("project").unwrap();
                    slot.state = "unavailable".into();
                    slot.probe_failures = 2;
                }).await;
            let (mut remote, result) = if let Some(status) = status_task {
                let mut writing = writing;
                tokio::select! {
                    result = &mut writing => panic!("upload returned without observing its original Core: {:?}", result.unwrap().1),
                    () = serve_http(&listener, "get", "/areal/service", &[], serde_json::to_value(&service.identity).unwrap(), || {}) => {},
                }
                status.await.unwrap();
                let result = writing.await.unwrap();
                assert_eq!(f.host.slots.borrow()["project"].state, "ready");
                assert!(result.1.is_ok(), "{:?}", result.1);
                result
            } else {
                let (remote, result) = writing.await.unwrap();
                assert_eq!(result.unwrap_err().to_string(), "CORE_UNAVAILABLE");
                assert_eq!(f.host.slots.borrow()["project"].state, "unavailable");
                f.host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
                (remote, Ok(Value::Null))
            };
            let receipt = tokio::select! {
                value = remote.request(&request) => value.unwrap(),
                result = listener.accept() => panic!("recovery sent a second POST: {}", result.is_ok()),
            };
            assert_eq!(receipt["attachment"]["uri"], uri);
            if can_confirm { assert_eq!(receipt, result.unwrap()); }
            let mut changed = request.clone();
            changed["params"]["base64"] = json!(base64::engine::general_purpose::STANDARD.encode(vec![0; bytes.len()]));
            assert_eq!(remote.request(&changed).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
            f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().identity.generation = "replacement".into();
            assert_eq!(remote.request(&request).await.unwrap_err().to_string(), "RESYNC_REQUIRED");
            changed = request.clone();
            changed["context"]["serviceGeneration"] = json!("replacement");
            assert_eq!(remote.request(&changed).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
            f.grant("a", |grant| grant["status"] = json!("revoked"));
            assert_eq!(remote.request(&request).await.unwrap_err().to_string(), "GRANT_CHANGED");
        }
    }).await;
}
