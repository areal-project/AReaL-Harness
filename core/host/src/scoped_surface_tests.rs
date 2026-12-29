use super::*;

async fn parent(f: &Fixture, scopes: &[&str]) -> (ClientSocket, String) {
    f.host.gateway.workbench.test_source("host");
    let endpoint = f.host.loopback.endpoint().unwrap();
    let key = browser_key();
    let (_, pending) = browser_post(
        &endpoint,
        &endpoint.origin,
        "challenge",
        browser_params(&key),
    )
    .await;
    let grant = f
        .client()
        .await
        .approve_browser_with_scopes(pending["requestId"].as_str().unwrap(), scopes)
        .await
        .unwrap();
    let ticket = browser_ticket(f, &key).await;
    let mut socket = connect(&ticket, &ticket.origin).await;
    let mut msg = hello(&ticket);
    msg["params"]["capabilities"] = json!(["gui-read-v1", "gui-write-v1"]);
    write(&mut socket, msg).await;
    let result = read(&mut socket).await;
    assert!(result["result"]["connectionId"].is_string());
    (socket, grant.device_id)
}

async fn local_parent(f: &Fixture, writable: bool) -> (ClientSocket, Value) {
    f.host.gateway.workbench.test_source("host");
    let endpoint = f.host.loopback.endpoint().unwrap();
    let ticket = f.local_ticket(&endpoint.origin).unwrap();
    let mut socket = connect(&ticket, &ticket.origin).await;
    let mut message = hello(&ticket);
    message["params"]["capabilities"] = if writable {
        json!(["gui-read-v1", "gui-write-v1"])
    } else {
        json!(["gui-read-v1"])
    };
    write(&mut socket, message).await;
    let greeting = read(&mut socket).await;
    assert!(greeting["result"]["connectionId"].is_string(), "{greeting}");
    (socket, greeting)
}

async fn call(socket: &mut ClientSocket, method: &str, params: Value) -> Value {
    let mut msg = json!({"version":1,"id":"call","method":method,"params":params});
    if method.ends_with(".command") && method != "desktop.command" {
        msg["commandId"] = json!(uuid::Uuid::new_v4().to_string());
    }
    write(socket, msg).await;
    let response = read(socket).await;
    assert_eq!(response["id"], "call", "unexpected push {response}");
    response
}

fn target(surface: &str) -> Value {
    let mut value = json!({"windowInstanceId":uuid::Uuid::new_v4().to_string(),"committedDocumentGeneration":1,"surface":surface});
    if surface == "trajectory" {
        value["projectId"] = json!("project");
        value["threadId"] = json!("thread1");
    }
    value
}
async fn mint(parent: &mut ClientSocket, target: &Value) -> Value {
    let result = call(parent, "web.mintSurfaceBootstrap", target.clone()).await;
    assert!(
        result["result"]["bootstrapGrant"].is_string(),
        "{:?}",
        result["error"]
    );
    json!({"windowInstanceId":target["windowInstanceId"],"committedDocumentGeneration":target["committedDocumentGeneration"],"bootstrapGrant":result["result"]["bootstrapGrant"]})
}
async fn ticket(parent: &mut ClientSocket, target: &Value) -> Value {
    let grant = mint(parent, target).await;
    let result = call(parent, "web.redeemSurfaceBootstrap", grant).await;
    assert!(
        result["result"]["scopedWsTicket"].is_string(),
        "{:?}",
        result["error"]
    );
    result["result"].clone()
}
async fn open(ticket: &Value, cookie: bool) -> ClientSocket {
    let mut request = ticket["websocketUrl"]
        .as_str()
        .unwrap()
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        "origin",
        ticket["origin"].as_str().unwrap().parse().unwrap(),
    );
    if cookie {
        request
            .headers_mut()
            .insert("cookie", "fixture=1".parse().unwrap());
    }
    let mut socket = tokio_tungstenite::connect_async(request).await.unwrap().0;
    write(&mut socket,json!({"version":1,"id":"h","method":"hello","params":{"protocolVersions":[1],"expectedGeneration":ticket["generation"],"ticket":ticket["scopedWsTicket"],"capabilities":["gui-read-v1","gui-write-v1","surface-v1","nativeNshDesktopV1","browserServiceV1","browserPageV1","browserFramesV1","browserInteractiveV1"]}})).await;
    socket
}
async fn scoped(parent: &mut ClientSocket, target: &Value) -> ClientSocket {
    let mut socket = open(&ticket(parent, target).await, false).await;
    assert_eq!(
        read(&mut socket).await["result"]["capabilities"],
        json!(["surface-v1"])
    );
    socket
}
async fn deny(socket: &mut ClientSocket, method: &str, params: Value) {
    assert_eq!(
        call(socket, method, params).await["error"]["code"],
        "FORBIDDEN",
        "{method}"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn trajectory_root_and_cursor_only() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::start().await;
            browser_project(&mut f).await;
            let service = f.host.slots.borrow()["project"].service.clone().unwrap();
            let close = f
                .host
                .schedules
                .connections
                .connect_test_core(f.host.clone(), "project", service)
                .await
                .unwrap();
            let (mut main, _) = parent(&f, &["observe", "manage"]).await;
            let mut ws = scoped(&mut main, &target("trajectory")).await;
            let session = call(&mut ws, "web.surfaceSession", json!({})).await;
            let view = &session["result"]["snapshot"];
            assert_eq!(
                view["projects"][0]["summaries"]["items"][0]["id"], "thread1",
                "{session}"
            );
            assert_eq!(view["navigation"], json!([]));
            let params =
                json!({"operation":"executionTrace","projectId":"project","threadId":"thread1"});
            let result = call(&mut ws, "manage.read", params.clone()).await;
            assert_eq!(result["result"]["title"], "root trace", "{result}");
            assert!(!result.to_string().contains("hidden"));
            let mut page = params.clone();
            page["cursor"] = result["result"]["page"]["nextCursor"].clone();
            assert_eq!(
                call(&mut ws, "manage.read", page).await["result"]["threadId"],
                "thread1"
            );
            let list =
                json!({"operation":"executions","projectId":"project","parentThreadId":"thread1"});
            assert_eq!(
                call(&mut ws, "manage.read", list.clone()).await["result"],
                json!({"data":[],"nextOffset":null})
            );
            for (key, id) in [
                ("projectId", "projB"),
                ("threadId", "thread2"),
                ("executionId", "foreign"),
                ("workerThreadId", "alien"),
                ("cursor", "foreign"),
            ] {
                let mut bad = params.clone();
                bad[key] = json!(id);
                deny(&mut ws, "manage.read", bad).await;
            }
            for change in [json!({"parentThreadId":"thread2"}), json!({"offset":1})] {
                let mut bad = list.clone();
                bad.as_object_mut()
                    .unwrap()
                    .extend(change.as_object().unwrap().clone());
                deny(&mut ws, "manage.read", bad).await;
            }
            for (method, params) in [
                ("shell.subscribe", json!({})),
                ("session.open", json!({"threadId":"thread2"})),
                ("trajectory.read", json!({"operation":"status"})),
                ("manage.command", json!({"operation":"taskRunNow"})),
                (
                    "library.command",
                    json!({"operation":"settings","key":"preventSleep","value":true}),
                ),
                ("desktop.command", json!({"command":"manage"})),
                ("bots.read", json!({"operation":"status"})),
            ] {
                deny(&mut ws, method, params).await;
            }
            close();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn settings_snapshot_write_receipt_delta_and_scoped_denials() {
    let scenario = async {
        let f = Fixture::start().await;
        let (mut main, _) = parent(&f, &["observe", "manage"]).await;
        crate::server::library_store::change(&f.host, "host", |state| {
            state["settings"] = json!({
                "preventSleep":false,"privateSetting":"hidden",
                "httpProxy":"http://hidden.invalid","httpProxyNoProxy":"hidden.invalid",
                "httpProxyCaCertPath":""
            });
            state["projects"]["hidden"] = json!({"title":"hidden"});
            Ok(())
        })
        .unwrap();
        let mut ws = scoped(&mut main, &target("settings")).await;
        let initial = call(&mut ws, "shell.subscribe", json!({})).await;
        assert_eq!(
            initial["result"]["snapshot"]["navigation"][0]["settings"],
            json!({"preventSleep":false}),
            "{initial}"
        );
        assert!(!initial.to_string().contains("hidden"));
        for key in ["httpProxy", "httpProxyNoProxy", "httpProxyCaCertPath"] {
            deny(
                &mut ws,
                "library.command",
                json!({"operation":"settings","key":key,"value":""}),
            )
            .await;
        }
        for method in [
            "web.mintSurfaceBootstrap",
            "web.redeemSurfaceBootstrap",
            "web.revokeSurfaceBootstrap",
            "session.open",
            "artifact.read",
            "tasks.read",
            "host.status",
            "bots.read",
            "desktop.command",
        ] {
            deny(&mut ws, method, json!({})).await;
        }
        deny(
            &mut ws,
            "library.command",
            json!({"operation":"createSection","title":"hidden"}),
        )
        .await;
        let reply = call(
            &mut ws,
            "library.command",
            json!({"operation":"settings","key":"preventSleep","value":true}),
        )
        .await;
        assert_eq!(reply["result"]["admissionState"], "accepted", "{reply}");
        assert!(!reply.to_string().contains("hidden"));
        let delta = read(&mut ws).await;
        assert_eq!(
            delta["params"]["delta"]["navigation"]["upsert"][0]["settings"]["preventSleep"], true,
            "{delta}"
        );
        assert!(!delta.to_string().contains("hidden"));
        assert_eq!(
            crate::server::library_store::read_source(&f.host, "host").unwrap()["settings"]["preventSleep"],
            true
        );
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

async fn revoke(reason: &str) {
    revoke_for(reason, false).await;
}

async fn revoke_for(reason: &str, local: bool) {
    let scenario = async {
        let f = Fixture::start().await;
        let (mut main, device) = if local {
            let (main, greeting) = local_parent(&f, true).await;
            assert_eq!(
                greeting["result"]["scopes"],
                json!(["observe", "submit", "approve", "manage"])
            );
            assert_eq!(
                f.host
                    .clients
                    .borrow()
                    .get(greeting["result"]["connectionId"].as_str().unwrap()),
                Some(&None)
            );
            (main, None)
        } else {
            let (main, device) = parent(&f, &["observe", "manage"]).await;
            (main, Some(device))
        };
        let target = target("settings");
        let grant = mint(&mut main, &target).await;
        let unspent = ticket(&mut main, &target).await;
        let mut active = scoped(&mut main, &target).await;
        assert_eq!(f.host.loopback.surfaces.borrow().entry_count(), 3);
        match reason {
            "explicit" | "advanced" => {
                let params = json!({
                    "windowInstanceId": target["windowInstanceId"],
                    "committedDocumentGeneration": if reason == "advanced" { 2 } else { 1 }
                });
                let response = call(&mut main, "web.revokeSurfaceBootstrap", params).await;
                assert_eq!(response["result"]["revoked"], true);
            }
            "device" => {
                f.client()
                    .await
                    .revoke_browser(&device.unwrap())
                    .await
                    .unwrap();
            }
            "switch" => {
                let mut next = target.clone();
                next["committedDocumentGeneration"] = json!(2);
                next["surface"] = json!("bots");
                mint(&mut main, &next).await;
            }
            "parent" => main.close(None).await.unwrap(),
            _ => unreachable!(),
        }
        closed(&mut active).await;
        assert_eq!(
            f.host.loopback.surfaces.borrow().entry_count(),
            usize::from(reason == "switch")
        );
        closed(&mut open(&unspent, false).await).await;
        let endpoint = f.host.loopback.endpoint().unwrap();
        assert_eq!(
            browser_post(&endpoint, &endpoint.origin, "surface-ticket", grant)
                .await
                .0,
            403
        );
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_writer_revokes_grant_unused_ticket_and_live_socket() {
    for reason in ["parent", "explicit", "switch"] {
        revoke_for(reason, true).await;
    }
}

#[tokio::test(flavor = "current_thread")]
async fn local_windows_keep_surface_limits_after_unrelated_device_revocation() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::start().await;
        browser_project(&mut f).await;
        let device = approve_browser(&f, &browser_key()).await;
        let (mut main, _) = local_parent(&f, true).await;
        let mut settings = scoped(&mut main, &target("settings")).await;
        let tasks = ticket(&mut main, &target("tasks")).await;
        let bots = mint(&mut main, &target("bots")).await;
        f.client().await.revoke_browser(&device).await.unwrap();
        deny(&mut settings, "library.command", json!({"operation":"settings","key":"httpProxy","value":""})).await;
        deny(&mut settings, "library.command", json!({"operation":"createSection","title":"other"})).await;
        deny(&mut settings, "session.open", json!({})).await;
        let mut tasks = open(&tasks, false).await;
        assert_eq!(read(&mut tasks).await["result"]["capabilities"], json!(["surface-v1"]));
        deny(&mut tasks,"manage.command",json!({"operation":"processStart"})).await;
        deny(&mut tasks,"desktop.command",json!({"command":"manage"})).await;
        let redeemed = call(&mut main, "web.redeemSurfaceBootstrap", bots).await;
        let mut bots = open(&redeemed["result"], false).await;
        assert_eq!(read(&mut bots).await["result"]["capabilities"], json!(["surface-v1"]));
        deny(&mut bots, "tasks.read", json!({})).await;
        let mut trace = scoped(&mut main, &target("trajectory")).await;
        for (key, value) in [("threadId","thread2"), ("cursor","foreign")] {
            let mut params = json!({"operation":"executionTrace","projectId":"project","threadId":"thread1"});
            params[key] = json!(value);
            deny(&mut trace, "manage.read", params).await;
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_device_none_read_only_cannot_mint_mode_a_or_receive_write_scopes() {
    let scenario = async {
        let f = Fixture::start().await;
        let (mut main, greeting) = local_parent(&f, false).await;
        assert_eq!(greeting["result"]["scopes"], json!(["observe"]));
        assert_eq!(
            greeting["result"]["negotiatedCapabilities"],
            json!(["gui-read-v1"])
        );
        assert!(greeting["result"]["writeMethods"].is_null());
        let methods = greeting["result"]["methods"].as_array().unwrap();
        for method in [
            "web.mintSurfaceBootstrap",
            "web.redeemSurfaceBootstrap",
            "web.revokeSurfaceBootstrap",
        ] {
            assert!(!methods.contains(&json!(method)));
            deny(&mut main, method, target("settings")).await;
        }
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}
#[tokio::test(flavor = "current_thread")]
async fn explicit_revoke_all_three() {
    revoke("explicit").await;
}
#[tokio::test(flavor = "current_thread")]
async fn parent_disconnect_all_three() {
    revoke("parent").await;
}
#[tokio::test(flavor = "current_thread")]
async fn device_revoke_all_three() {
    revoke("device").await;
}
#[tokio::test(flavor = "current_thread")]
async fn document_switch_all_three() {
    revoke("switch").await;
}

#[tokio::test(flavor = "current_thread")]
async fn exact_public_static_routes_have_no_cookie_or_secret() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            let root = f.host.home.join("ui");
            storage::private_dir(&root).unwrap();
            let shell = "<div id=\"root\"></div>";
            std::fs::write(root.join("index.html"), shell).unwrap();
            f.host.loopback.ui_root.replace(http::snapshot(&root));
            std::fs::remove_file(root.join("index.html")).unwrap();
            let endpoint = f.host.loopback.endpoint().unwrap();
            let authority = endpoint.origin.strip_prefix("http://").unwrap();
            for (route, ok) in [
                ("/settings", true),
                ("/tasks", true),
                ("/bots", true),
                ("/trajectory?projectId=p-A&threadId=t_1", true),
                ("/trajectory", false),
                ("/trajectory?threadId=t&projectId=p", false),
                ("/trajectory?projectId=p%2D&threadId=t", false),
                ("/settings?ticket=x", false),
                ("/tasks?x=1", false),
            ] {
                let mut stream = TcpStream::connect(authority).await.unwrap();
                stream
                    .write_all(
                        format!(
                            "GET {route} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
                let mut response = String::new();
                stream.read_to_string(&mut response).await.unwrap();
                assert!(!response.to_ascii_lowercase().contains("set-cookie"));
                if ok {
                    assert!(response.starts_with("HTTP/1.1 200"), "{route}");
                    assert_eq!(response.split_once("\r\n\r\n").unwrap().1, shell);
                } else {
                    assert!(response.starts_with("HTTP/1.1 403"), "{route}");
                }
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn grant_and_ticket_single_use_expiry_authority_and_cookie() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            let endpoint = f.host.loopback.endpoint().unwrap();
            let (mut main, _) = parent(&f, &["observe", "manage"]).await;
            let (mut other, _) = parent(&f, &["observe", "manage"]).await;
            let (mut observer, _) = parent(&f, &["observe"]).await;
            let target = target("settings");
            deny(&mut observer, "web.mintSurfaceBootstrap", target.clone()).await;
            let mut constant = target.clone();
            constant["windowInstanceId"] = json!("manage");
            assert!(
                call(&mut main, "web.mintSurfaceBootstrap", constant)
                    .await
                    .get("error")
                    .is_some()
            );
            let grant = mint(&mut main, &target).await;
            deny(&mut other, "web.redeemSurfaceBootstrap", grant.clone()).await;
            let exchange =
                |params| browser_post(&endpoint, &endpoint.origin, "surface-ticket", params);
            assert_eq!(exchange(json!({})).await.0, 403);
            let mut wrong = grant.clone();
            wrong["committedDocumentGeneration"] = json!(2);
            assert_eq!(exchange(wrong).await.0, 403);
            for origin in ["http://localhost:1234", "http://127.0.0.1:1"] {
                assert_eq!(
                    browser_post(&endpoint, origin, "surface-ticket", grant.clone())
                        .await
                        .0,
                    403
                );
            }
            let (status, value) = exchange(grant.clone()).await;
            assert_eq!(status, 200);
            assert_eq!(exchange(grant).await.0, 403);
            for (field, wrong) in [
                ("origin", "http://127.0.0.1:1"),
                ("host", "127.0.0.1:1"),
                ("origin", "http://localhost:1234"),
            ] {
                let mut request = endpoint
                    .websocket_url
                    .clone()
                    .into_client_request()
                    .unwrap();
                request
                    .headers_mut()
                    .insert("origin", endpoint.origin.parse().unwrap());
                request.headers_mut().insert(field, wrong.parse().unwrap());
                assert!(tokio_tungstenite::connect_async(request).await.is_err());
            }
            closed(&mut open(&value, true).await).await;
            let mut ws = open(&value, false).await;
            assert!(read(&mut ws).await["result"]["connectionId"].is_string());
            closed(&mut open(&value, false).await).await;
            let expired = ticket(&mut main, &target).await;
            let pending = mint(&mut main, &target).await;
            f.host.loopback.surfaces.borrow_mut().expire_pending();
            assert_eq!(exchange(pending).await.0, 403);
            closed(&mut open(&expired, false).await).await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn tasks_offers_and_execution_permissions_follow_parent_device() {
    let scenario = async {
        let f = Fixture::start().await;
        for submit in [false, true] {
            let mut scopes = vec!["observe", "manage"];
            if submit {
                scopes.push("submit");
            }
            let (mut main, _) = parent(&f, &scopes).await;
            let issued = ticket(&mut main, &target("tasks")).await;
            let mut socket = open(&issued, false).await;
            let reply = read(&mut socket).await;
            let methods = reply["result"]["writeMethods"].as_array().unwrap();
            assert!(methods.contains(&json!("task.pause")));
            assert!(methods.contains(&json!("tasks.read")));
            assert_eq!(methods.contains(&json!("turn.stop")), submit);
            assert!(!methods.contains(&json!("bots.command")));
            let second = ticket(&mut main, &target("tasks")).await;
            let (principal, _watch) = f
                .host
                .loopback
                .surfaces
                .borrow_mut()
                .consume(
                    &f.host,
                    None,
                    second["scopedWsTicket"].as_str().unwrap(),
                    "test",
                )
                .unwrap();
            for (method, op, expected) in [
                ("tasks.read", "observe", true),
                ("task.pause", "", true),
                ("turn.stop", "", submit),
                ("manage.command", "taskRunNow", submit),
                ("manage.command", "taskResumeRun", submit),
                ("manage.command", "taskPause", true),
                ("manage.command", "processStart", false),
            ] {
                assert_eq!(
                    principal.allows(&f.host, &json!({"method":method,"params":{"operation":op}})),
                    expected,
                    "{method} {op}"
                );
            }
        }
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

#[tokio::test(flavor = "current_thread")]
async fn bots_push_reaches_only_bots_and_task_capabilities_intersect() {
    let scenario = async {
        let mut f = Fixture::start().await;
        browser_project(&mut f).await;
        let (mut main, _) = parent(&f, &["observe", "manage"]).await;
        let mut settings = scoped(&mut main, &target("settings")).await;
        let mut trajectory = scoped(&mut main, &target("trajectory")).await;
        let mut tasks = scoped(&mut main, &target("tasks")).await;
        let mut bots = scoped(&mut main, &target("bots")).await;
        for socket in [
            &mut main,
            &mut settings,
            &mut trajectory,
            &mut tasks,
            &mut bots,
        ] {
            deny(socket,"manage.read",json!({"operation":"resolveTaskRunThread","sourceProjectId":"project","taskId":"task"})).await;
            deny(
                socket,
                "bots.read",
                json!({"operation":"resolveWatchTarget","botId":"bot","watchId":"watch"}),
            )
            .await;
        }
        assert_eq!(
            call(&mut bots, "shell.subscribe", json!({})).await["result"]["snapshot"],
            json!({"projects":[],"navigation":[]})
        );
        let view = call(&mut tasks, "shell.subscribe", json!({})).await;
        assert_eq!(
            view["result"]["snapshot"]["projects"][0]["summaries"]["items"],
            json!([]),
            "{view}"
        );
        assert!(!view.to_string().contains(f.host.home.to_str().unwrap()));
        deny(
            &mut tasks,
            "manage.command",
            json!({"operation":"taskRunNow","projectId":"project"}),
        )
        .await;
        deny(&mut tasks, "turn.stop", json!({})).await;
        deny(
            &mut tasks,
            "tasks.read",
            json!({"operation":"observe","projectId":"unknown"}),
        )
        .await;
        deny(
            &mut tasks,
            "tasks.read",
            json!({"operation":"list","sourceId":"different"}),
        )
        .await;
        deny(
            &mut tasks,
            "manage.read",
            json!({"operation":"executionTrace"}),
        )
        .await;
        deny(&mut tasks, "desktop.command", json!({"command":"manage"})).await;
        let reply = call(
            &mut bots,
            "bots.command",
            json!({"operation":"configureGateway","gatewayUrl":"https://bot-gateway.example.com"}),
        )
        .await;
        assert_eq!(reply["result"]["admissionState"], "accepted", "{reply}");
        assert_eq!(read(&mut bots).await["method"], "bots.event");
        for socket in [&mut settings, &mut trajectory, &mut tasks] {
            deny(socket, "bots.read", json!({"operation":"status"})).await;
            assert!(
                tokio::time::timeout(Duration::from_millis(40), socket.next())
                    .await
                    .is_err()
            );
        }
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

#[tokio::test(flavor = "current_thread")]
async fn advanced_revoke_clears_older_documents_and_spares_newer_ones() {
    revoke("advanced").await;
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::start().await;
        let (mut main, _) = parent(&f, &["observe", "manage"]).await;
        let mut target = target("settings");
        target["committedDocumentGeneration"] = json!(3);
        let grant = mint(&mut main, &target).await;
        let unused = ticket(&mut main, &target).await;
        let mut live = scoped(&mut main, &target).await;
        let params = json!({"windowInstanceId":target["windowInstanceId"],"committedDocumentGeneration":2});
        assert_eq!(call(&mut main, "web.revokeSurfaceBootstrap", params).await["result"]["revoked"], true);
        assert!(call(&mut main, "web.redeemSurfaceBootstrap", grant).await["result"]["scopedWsTicket"].is_string());
        assert_eq!(read(&mut open(&unused, false).await).await["result"]["capabilities"], json!(["surface-v1"]));
        assert!(call(&mut live, "shell.subscribe", json!({})).await["result"]["snapshot"].is_object());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn scoped_ping_and_pong_keep_connection_alive() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            let (mut main, _) = parent(&f, &["observe", "manage"]).await;
            let mut ws = scoped(&mut main, &target("settings")).await;
            ws.send(Message::Ping(vec![42].into())).await.unwrap();
            let reply = tokio::time::timeout(Duration::from_secs(2), ws.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(reply, Message::Pong(vec![42].into()));
            ws.send(Message::Pong(vec![43].into())).await.unwrap();
            assert!(
                call(&mut ws, "shell.subscribe", json!({})).await["result"]["snapshot"].is_object()
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn scoped_executions_need_no_running_project() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            let params =
                json!({"operation":"executions","projectId":"offline","parentThreadId":"thread1"});
            let result = crate::server::manage_service::scoped_trace(
                &f.host,
                "offline",
                "thread1",
                &params,
                &mut Default::default(),
            )
            .await
            .unwrap();
            assert_eq!(result, json!({"data":[],"nextOffset":null}));
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_control_is_unavailable_on_paired_and_scoped_sockets() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::start().await;
            browser_project(&mut f).await;
            let (mut paired, _) = parent(&f, &["observe", "manage", "submit"]).await;
            let (mut http, _) = local_parent(&f, true).await;
            for main in [&mut http, &mut paired] {
                for method in ["web.nativeNshTicket", "web.nativeNshRevoke"] {
                    assert!(!known_loopback_method(method));
                    assert!(
                        call(
                            main,
                            method,
                            json!({"expectedGeneration":f.host.identity.generation})
                        )
                        .await["error"]
                            .is_object()
                    );
                }
                for name in ["settings", "tasks", "bots", "trajectory"] {
                    let mut ws = scoped(main, &target(name)).await;
                    for (method, args) in [
                        (
                            "web.nativeNshTicket",
                            json!({"expectedGeneration":f.host.identity.generation}),
                        ),
                        (
                            "web.nativeNshRevoke",
                            json!({"expectedGeneration":f.host.identity.generation}),
                        ),
                        ("browser.page.command", json!({"op":"input"})),
                        (
                            "browser.session.subscribe",
                            json!({"frames":true,"codec":"hybrid"}),
                        ),
                    ] {
                        deny(&mut ws, method, args).await;
                    }
                }
            }
            let mut surface = scoped(&mut paired, &target("settings")).await;
            for method in [
                "local_terminal.attach",
                "local_terminal.processStart",
                "local_terminal.processRead",
                "local_terminal.processSubscribe",
                "local_terminal.processAck",
                "local_terminal.processWrite",
                "local_terminal.processResize",
                "local_terminal.processTerminate",
                "local_terminal.processSubmission",
                "browser.native.register",
                "browser.native.focusChanged",
                "browser.native.result",
            ] {
                assert!(!known_loopback_method(method));
                assert!(call(&mut paired, method, json!({})).await["error"].is_object());
                deny(&mut surface, method, json!({})).await;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn settings_observer_explicit_read_only_ticket_never_inherits_writes() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            let (mut main, _) = parent(&f, &["observe"]).await;
            let mut request = target("settings");
            request["readOnly"] = json!(true);
            let mut ws = open(&ticket(&mut main, &request).await, false).await;
            let greeting = read(&mut ws).await;
            let caps = &greeting["result"]["scopedSettingsCapabilities"];
            assert_eq!(caps["writableOps"], json!([]));
            let view = call(&mut ws, "shell.subscribe", json!({})).await;
            assert_eq!(
                view["result"]["snapshot"]["scopedSettingsCapabilities"],
                *caps
            );
            assert_eq!(view["result"]["snapshot"]["navigation"], json!([]));
            deny(
                &mut ws,
                "library.command",
                json!({"sourceId":"host","operation":"settings","key":"preventSleep","value":true}),
            )
            .await;
            deny(
                &mut ws,
                "providers.read",
                json!({"sourceId":"host","operation":"list"}),
            )
            .await;
            request["surface"] = json!("bots");
            deny(&mut main, "web.mintSurfaceBootstrap", request).await;
        })
        .await;
}

async fn settings_ok(socket: &mut ClientSocket, method: &str, params: Value) -> Value {
    let response = call(socket, method, params.clone()).await;
    settings_result(method, &params, &response)
}

fn settings_result(method: &str, params: &Value, response: &Value) -> Value {
    assert!(
        response.get("result").is_some(),
        "{method} {params} {response}"
    );
    let result = &response["result"];
    for forbidden in [
        "hidden",
        "apiKey",
        "credential",
        "worktreeRoot",
        "configPath",
        "spool_dir",
        "endpoint",
        "records",
    ] {
        assert!(
            !result.to_string().contains(forbidden),
            "{method} {forbidden}"
        );
    }
    if method.ends_with(".command") && method != "desktop.command" {
        assert_eq!(result["method"], method);
        assert_eq!(result["admissionState"], "accepted");
        assert_eq!(result["submissionUnknown"], false, "{result}");
        assert_eq!(
            result["receipt"]["projects"].is_object(),
            method == "library.command"
        );
    }
    result.clone()
}

async fn settings_parent(f: &Fixture, local: bool) -> ClientSocket {
    if local {
        local_parent(f, true).await.0
    } else {
        parent(f, &["observe", "manage"]).await.0
    }
}

fn settings_source(f: &Fixture) -> String {
    let host = &f.host;
    let base = host.home.parent().unwrap();
    let profile = base.join("profile");
    let core = base.join("data");
    for path in [&profile, &core] {
        storage::private_dir(path).unwrap();
    }
    let desc = crate::workbench_owner::Source {
        profile: profile.clone(),
        core_home: core.clone(),
        // 过渡：到 0.2.0 删；沿用迁移夹具的来源字段。
        legacy_service_home: base.join("legacy"),
    };
    let source = host.registry.register_fixture(&desc);
    let config = core.join("config.toml");
    std::fs::write(
        &config,
        format!(
            r#"schema_version=2
[model]
provider='fixture'
name='first'
[model.providers.fixture]
endpoint='http://127.0.0.1:1/v1/responses'
protocol='responses'
models=[{{id='first'}},{{id='second'}}]
[trajectory]
enabled=true
endpoint='http://127.0.0.1:1/ingest'
spool_dir='{}'
"#,
            base.join("hidden").display()
        ),
    )
    .unwrap();
    host.gateway.workbench.set_test_source_and_options(&source,json!({"home":core,"config":config,"userHome":base,"configHome":core,"guiProfile":profile,"hostHome":host.home}));
    source
}

#[tokio::test(flavor = "current_thread")]
async fn settings_domain_writes_reopen_and_safe_reads() {
    let scenario = async {
        for local in [true, false] {
            let mut f = Fixture::start().await;
            let mut main = settings_parent(&f, local).await;
            let source = settings_source(&f);
            let mut ws = open(&ticket(&mut main, &target("settings")).await, false).await;
            let hello = read(&mut ws).await;
            let caps = &hello["result"]["scopedSettingsCapabilities"];
            assert_eq!(
                caps["pages"],
                json!([
                    "general",
                    "appearance",
                    "usage",
                    "plugins",
                    "browser",
                    "Worktrees",
                    "hooks",
                    "providers",
                    "session",
                    "Cloud",
                    "trajectory",
                    "mobile",
                    "Labs",
                    "diagnostics"
                ])
            );
            assert_eq!(
                caps["writableOps"],
                json!([
                    "library.command.settings",
                    "worktree.command.worktreeSettings",
                    "providers.command.default",
                    "providers.command.defaultAndApply",
                    "trajectory.command.setEnabled",
                    "trajectory.command.retry"
                ])
            );
            assert!(settings_ok(&mut ws, "analytics.read", json!({})).await["tokens"].is_number());
            for (cmd, op, field) in [
                ("resources", "hooks", "hooks"),
                ("resources", "status", "connected"),
                ("cloud", "status", "tokenConfigured"),
                ("remoteControl", "status", "deviceGrants"),
            ] {
                let v = settings_ok(
                    &mut ws,
                    "desktop.command",
                    json!({"sourceId":source,"command":cmd,"request":{"operation":op}}),
                )
                .await;
                assert!(v.get(field).is_some(), "{cmd} {op} {v}");
            }
            let list = json!({"sourceId":source,"operation":"list"});
            for (op, model) in [("default", "second"), ("defaultAndApply", "first")] {
                let before = settings_ok(&mut ws, "providers.read", list.clone()).await;
                assert_eq!(before["data"][0]["models"].as_array().unwrap().len(), 2);
                let cmd = json!({"sourceId":source,"operation":op,"expectedRevision":before["revision"],"model":{"providerId":"fixture","modelId":model}});
                let saved = settings_ok(&mut ws, "providers.command", cmd.clone()).await;
                let query = json!({"commandId":saved["commandId"]});
                deny(&mut ws, "command.read", query.clone()).await;
                let original = call(&mut main, "command.read", query).await;
                assert_eq!(
                    original["result"]["receipt"]["revision"],
                    saved["receipt"]["providerRevision"]
                );
                write(&mut ws,json!({"version":1,"id":"repeat","method":"providers.command","params":cmd,"commandId":saved["commandId"]})).await;
                assert_eq!(read(&mut ws).await["result"], saved);
                let mut reopened = scoped(&mut main, &target("settings")).await;
                let after = settings_ok(&mut reopened, "providers.read", list.clone()).await;
                assert_eq!(after["defaultModel"]["modelId"], model);
                assert_eq!(saved["receipt"]["providerRevision"], after["revision"]);
                assert_ne!(before["revision"], after["revision"]);
            }
            let status = json!({"sourceId":source,"operation":"status"});
            let before = settings_ok(&mut ws, "trajectory.read", status.clone()).await;
            assert_eq!(before["enabled"], true);
            for cmd in [
                json!({"sourceId":source,"operation":"setEnabled","expectedRevision":before["config_revision"],"enabled":false}),
                json!({"sourceId":source,"operation":"retry"}),
            ] {
                let saved = settings_ok(&mut ws, "trajectory.command", cmd).await;
                assert_eq!(saved["receipt"]["enabled"], false);
            }
            let mut reopened = scoped(&mut main, &target("settings")).await;
            assert_eq!(
                settings_ok(&mut reopened, "trajectory.read", status).await["enabled"],
                false
            );
            let root = f.host.home.join("hidden");
            storage::private_dir(&root).unwrap();
            crate::server::library_store::change(&f.host, &source, |state| {
                state["settings"]["worktrees"] = json!({"worktreeRoot":root});
                state["settings"]["projectlessDirectory"] = json!(root);
                Ok(())
            })
            .unwrap();
            let workspace = browser_project(&mut f).await;
            let core = crate::server::library_store::source_home(&f.host, &source).unwrap();
            let alias = "fedcba9876543210fedcba98";
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .registration
                .source = crate::ProjectSource::Gui {
                profile: core.parent().unwrap().join("profile"),
                legacy_project_id: alias.into(),
            };
            storage::write(
                &core.join("projects.json"),
                &json!([{"id":alias,"root":workspace}]),
            )
            .unwrap();
            let cmd = json!({"sourceId":source,"projectId":alias,"operation":"worktreeSettings","branchPrefix":"test","expectedRevision":0});
            let request = json!({"version":1,"id":"retry","commandId":uuid::Uuid::new_v4().to_string(),"method":"worktree.command","params":cmd});
            write(&mut reopened, request.clone()).await;
            let first = read(&mut reopened).await;
            let saved = settings_result("worktree.command", &cmd, &first);
            assert_eq!(saved["receipt"]["branchPrefix"], "test");
            assert_eq!(
                crate::server::library_store::read_source(&f.host, &source).unwrap()["settings"]["worktrees"]
                    ["worktreeRoot"],
                json!(root)
            );
            let mut values = json!({});
            for (key, value) in [
                ("preventSleep", json!(false)),
                ("terminalFontFamily", json!("Mono")),
                ("terminalInheritSystemProfile", json!(false)),
                ("busyEnter", json!("queue")),
                ("turnNotifications", json!("always")),
                ("notificationSound", json!("silent")),
                ("permissionNotifications", json!(true)),
                ("questionNotifications", json!(true)),
                ("taskNotifications", json!(true)),
                ("browserFullAddress", json!(true)),
                ("browserLinkTarget", json!("external")),
                ("browserLocalTarget", json!("internal")),
            ] {
                let saved = settings_ok(
                    &mut reopened,
                    "library.command",
                    json!({"sourceId":source,"operation":"settings","key":key,"value":value}),
                )
                .await;
                assert_eq!(saved["receipt"]["settings"], json!({}));
                values[key] = value;
            }
            let mut view = scoped(&mut main, &target("settings")).await;
            let snapshot = settings_ok(&mut view, "shell.subscribe", json!({})).await;
            assert_eq!(snapshot["snapshot"]["scopedSettingsCapabilities"], *caps);
            assert_eq!(snapshot["snapshot"]["navigation"][0]["settings"], values);
            assert_eq!(
                settings_ok(&mut view, "projectless.summary", json!({})).await,
                json!({"directoryConfigured":true})
            );
            let trees = settings_ok(
                &mut view,
                "worktree.read",
                json!({"sourceId":source,"operation":"worktreeList"}),
            )
            .await;
            assert_eq!(trees["settings"]["branchPrefix"], "test");
            assert_eq!(trees["revision"], 1);
            let changed = root.join("concurrent");
            crate::server::library_store::change(&f.host, &source, |state| {
                state["settings"]["worktrees"]["worktreeRoot"] = json!(changed);
                state["settings"]["worktreeRevision"] = json!(2);
                Ok(())
            })
            .unwrap();
            write(&mut reopened, request).await;
            assert_eq!(read(&mut reopened).await["result"], saved);
            assert_eq!(
                crate::server::library_store::read_source(&f.host, &source).unwrap()["settings"]["worktrees"]
                    ["worktreeRoot"],
                json!(changed)
            );
        }
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

#[tokio::test(flavor = "current_thread")]
async fn settings_project_reads_are_bound_and_redacted() {
    let scenario = async {
        for local in [true, false] {
            let mut f = Fixture::start().await;
            let mut main = settings_parent(&f, local).await;
            let source = settings_source(&f);
            let workspace = browser_project(&mut f).await;
            let core = crate::server::library_store::source_home(&f.host, &source).unwrap();
            let alias = "fedcba9876543210fedcba98";
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .registration
                .source = crate::ProjectSource::Gui {
                profile: core.parent().unwrap().join("profile"),
                legacy_project_id: alias.into(),
            };
            storage::write(
                &core.join("projects.json"),
                &json!([{"id":alias,"root":workspace}]),
            )
            .unwrap();
            crate::server::session_commands::record_thread_owner(&core, alias, "thread1");
            storage::private_dir(&workspace.join(".agents/plugins")).unwrap();
            storage::private_dir(&workspace.join("pkg/.codex-plugin")).unwrap();
            storage::write(
                &workspace.join(".agents/plugins/marketplace.json"),
                &json!({"name":"local","plugins":[{"name":"sample","source":"./pkg"}]}),
            )
            .unwrap();
            storage::write(
                &workspace.join("pkg/.codex-plugin/plugin.json"),
                &json!({"name":"sample","description":"hidden"}),
            )
            .unwrap();
            let saved = f
                .host
                .home
                .join("host/launch")
                .join(storage::digest(b"project"))
                .join("inputs.json");
            storage::private_dir(saved.parent().unwrap()).unwrap();
            storage::write(
                &saved,
                &crate::LaunchInputs {
                    workspace: workspace.clone(),
                    cwd: workspace.clone(),
                    config_home: core.clone(),
                    homedir: Some(core.clone()),
                    config_path: None,
                    deployment_path: None,
                    schedule_preparation: None,
                    environment: Default::default(),
                    credential_names: vec![],
                    options: Default::default(),
                },
            )
            .unwrap();
            let store =
                areal_plugins::Store::open_user(core.join("plugins"), Some(core.clone())).unwrap();
            store
                .save_local_mcp(
                    "docs",
                    &json!({"command":"hidden-mcp"}),
                    store.list().unwrap().revision,
                )
                .unwrap();
            let mut ws = scoped(&mut main, &target("settings")).await;
            let cold = settings_ok(
                &mut ws,
                "worktree.read",
                json!({"sourceId":source,"projectId":alias,"operation":"worktreeOptions"}),
            )
            .await;
            assert!(cold["settings"].is_object() && cold.get("defaultRoot").is_none());
            let service = f.host.slots.borrow()["project"].service.clone().unwrap();
            let close = f
                .host
                .schedules
                .connections
                .connect_test_core(f.host.clone(), "project", service)
                .await
                .unwrap();
            for (method, mut query, field) in [
                ("plugins.read", json!({"operation":"plugins"}), "data"),
                (
                    "plugins.read",
                    json!({"operation":"plugin","id":"sample@local"}),
                    "id",
                ),
                ("plugins.read", json!({"operation":"mcp"}), "data"),
                ("manage.read", json!({"operation":"skills"}), "data"),
                (
                    "manage.read",
                    json!({"operation":"skill","skill":{"id":"example","revision":"r"}}),
                    "sizeBytes",
                ),
                (
                    "worktree.read",
                    json!({"operation":"worktreeOptions"}),
                    "settings",
                ),
                (
                    "worktree.read",
                    json!({"operation":"worktreeRead","requestId":uuid::Uuid::new_v4().to_string()}),
                    "state",
                ),
            ] {
                query["sourceId"] = json!(source);
                query["projectId"] = json!(alias);
                let value = settings_ok(&mut ws, method, query.clone()).await;
                assert!(value.get(field).is_some(), "{query} {value}");
                if query["operation"] == "mcp" {
                    assert_eq!(
                        value["data"],
                        json!([{"name":"docs","id":"docs@local-mcp"}])
                    );
                }
                query["projectId"] = json!("foreign");
                deny(&mut ws, method, query).await;
            }
            let inspect=settings_ok(&mut ws,"desktop.command",json!({"sourceId":source,"command":"manage","request":{"operation":"inspect","projectId":alias,"threadId":"thread1"}})).await;
            assert_eq!(inspect["configuration"]["options"]["readOnly"], true);
            let status = settings_ok(
                &mut ws,
                "desktop.command",
                json!({"sourceId":source,"command":"resources","request":{"operation":"status"}}),
            )
            .await;
            assert_eq!(status["host"]["generation"], f.host.identity.generation);
            assert_eq!(status["projects"][0]["observation"], "known", "{status}");
            close();
        }
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

#[tokio::test(flavor = "current_thread")]
async fn settings_browser_projections_are_context_free_and_generation_bound() {
    let scenario = async {
        for (mode, effective, reason) in [
            ("auto", "hostChromium", "autoResolved"),
            ("hostChromium", "hostChromium", "pinnedHostChromium"),
            ("disabledForExternalMcp", "disabled", "disabledByConfig"),
            ("bad", "disabled", "invalidConfig"),
        ] {
            let f = Fixture::start().await;
            let path = f.host.home.join("host/browser-provider.json");
            storage::write(&path, &json!({"browserProviderMode":mode})).unwrap();
            f.host.browsers().init(&f.host);
            for local in [true, false] {
                let mut main = settings_parent(&f, local).await;
                let mut ws = scoped(&mut main, &target("settings")).await;
                let runtime = settings_ok(&mut ws, "browser.runtime.status", json!({})).await;
                assert_eq!(runtime["phase"], "missing");
                assert_eq!(
                    runtime["recoveryAction"],
                    if runtime["canManage"] == true {
                        "provisionStore"
                    } else {
                        "unavailable"
                    }
                );
                let provider = settings_ok(&mut ws, "browser.provider.effective", json!({})).await;
                assert_eq!(
                    provider,
                    json!({"configuredMode":(mode!="bad").then_some(mode),"effectiveMode":effective,"reason":reason,"restartRequiredToApply":false})
                );
                let snapshot = settings_ok(&mut ws, "shell.subscribe", json!({})).await;
                assert_eq!(snapshot["snapshot"]["browserProviderEffective"], provider);
                storage::write(
                    &path,
                    &json!({"browserProviderMode":if mode=="auto" {"hostChromium"}else{"auto"}}),
                )
                .unwrap();
                let changed = settings_ok(&mut ws, "browser.provider.effective", json!({})).await;
                assert_eq!(changed["restartRequiredToApply"], true);
                assert_eq!(changed["reason"], reason);
                storage::write(&path, &json!({"browserProviderMode":mode})).unwrap();
            }
        }
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

#[tokio::test(flavor = "current_thread")]
async fn settings_rejects_unsafe_fields_and_cross_surface_operations() {
    let scenario = async {
        for local in [true, false] {
            let mut f = Fixture::start().await;
            browser_project(&mut f).await;
            let mut main = settings_parent(&f, local).await;
            let mut limited = target("settings");
            limited["readOnly"] = json!(true);
            let mut read_only = open(&ticket(&mut main, &limited).await, false).await;
            let hello = read(&mut read_only).await;
            assert_eq!(
                hello["result"]["scopedSettingsCapabilities"]["writableOps"],
                json!([])
            );
            assert_eq!(
                settings_ok(&mut read_only, "projectless.summary", json!({})).await["directoryConfigured"],
                false
            );
            deny(
                &mut read_only,
                "trajectory.command",
                json!({"sourceId":"host","operation":"retry"}),
            )
            .await;
            deny(
                &mut read_only,
                "library.command",
                json!({"sourceId":"host","operation":"settings","key":"preventSleep","value":true}),
            )
            .await;
            let mut ws = scoped(&mut main, &target("settings")).await;
            for method in [
                "command.read",
                "bots.event",
                "bots.command",
                "tasks.read",
                "analytics.sync",
                "host.stop",
                "hostLifecycle",
                "browser.runtime.install",
                "browser.runtime.import",
                "browser.runtime.cancel",
                "browser.runtime.prune",
                "browser.profile.command",
                "browser.profile.query",
                "profile.clearAll",
                "pluginArchive",
                "providers.revealKey",
                "worktree.project.add",
            ] {
                deny(&mut ws, method, json!({})).await;
            }
            for op in [
                "save",
                "saveAndApply",
                "probe",
                "discover",
                "revealKey",
                "authorizeStorage",
                "resetStorage",
                "apply",
                "remove",
            ] {
                deny(
                    &mut ws,
                    "providers.command",
                    json!({"operation":op,"sourceId":"host","expectedRevision":"r"}),
                )
                .await;
            }
            for op in [
                "pluginInstall",
                "pluginConfigure",
                "pluginArchive",
                "mcpSave",
                "mcpRemove",
            ] {
                for method in ["plugins.command", "plugins.read", "manage.read"] {
                    deny(
                        &mut ws,
                        method,
                        json!({"operation":op,"sourceId":"host","projectId":"project"}),
                    )
                    .await;
                }
            }
            for (cmd, op) in [
                ("resources", "hooksSave"),
                ("resources", "mcpSave"),
                ("manage", "configure"),
                ("manage", "executionTrace"),
                ("configure", ""),
                ("cloud", "save"),
                ("cloud", "switch"),
                ("remoteControl", "approve"),
                ("remoteControl", "revoke"),
                ("remoteControl", "grant"),
                ("remoteControl", "enable"),
                ("projectless", "directory"),
                ("profile", "clearAll"),
                ("profile", "clearCache"),
                ("profile", "importChrome"),
                ("hostLifecycle", "stop"),
                ("workspace", "addProject"),
                ("workspace", "chooseProjectDirectory"),
            ] {
                deny(
                    &mut ws,
                    "desktop.command",
                    json!({"sourceId":"host","command":cmd,"request":{"operation":op}}),
                )
                .await;
            }
            for key in [
                "showInMenuBar",
                "httpProxy",
                "worktreeRoot",
                "projectlessDirectory",
                "fileOpenTarget",
                "unlisted",
            ] {
                deny(
                    &mut ws,
                    "library.command",
                    json!({"sourceId":"host","operation":"settings","key":key,"value":true}),
                )
                .await;
            }
            let provider = json!({"sourceId":"host","operation":"defaultAndApply","model":{"providerId":"a","modelId":"b"},"expectedRevision":"r"});
            for name in ["apiKey", "credential", "connection", "unknown"] {
                for nested in [true, false] {
                    let mut bad = provider.clone();
                    if nested {
                        bad["model"][name] = json!("hidden")
                    } else {
                        bad[name] = json!("hidden")
                    }
                    deny(&mut ws, "providers.command", bad).await;
                }
            }
            let tree = json!({"sourceId":"host","operation":"worktreeSettings","projectId":"project","expectedRevision":0,"branchPrefix":"ok"});
            for key in ["worktreeRoot", "sourceRoot", "root", "directory"] {
                let mut bad = tree.clone();
                bad[key] = json!("/hidden");
                deny(&mut ws, "worktree.command", bad).await;
            }
            for (method, params) in [
                ("worktree.command", tree.clone()),
                ("providers.command", provider.clone()),
            ] {
                for field in ["expectedRevision", "sourceId", "projectId"] {
                    let mut bad = params.clone();
                    if bad.as_object_mut().unwrap().remove(field).is_some() {
                        deny(&mut ws, method, bad).await;
                    }
                }
                let mut bad = params;
                bad["sourceId"] = json!("other");
                deny(&mut ws, method, bad).await;
            }
            for (method, params) in [
                (
                    "desktop.command",
                    json!({"sourceId":"host","command":"configure","request":{}}),
                ),
                (
                    "desktop.command",
                    json!({"sourceId":"host","command":"resources","request":{"operation":"hooks","hooks":[]}}),
                ),
                (
                    "desktop.command",
                    json!({"sourceId":"host","command":"remoteControl","request":{"operation":"status","approve":true}}),
                ),
                (
                    "desktop.command",
                    json!({"sourceId":"other","command":"cloud","request":{"operation":"status"}}),
                ),
                (
                    "trajectory.read",
                    json!({"sourceId":"host","operation":"status","projectId":"other"}),
                ),
                (
                    "trajectory.command",
                    json!({"sourceId":"host","operation":"setEnabled","enabled":true}),
                ),
                (
                    "providers.read",
                    json!({"sourceId":"host","operation":"list","recheck":true}),
                ),
                (
                    "manage.read",
                    json!({"sourceId":"host","operation":"executionTrace","projectId":"project"}),
                ),
                (
                    "worktree.command",
                    json!({"sourceId":"host","operation":"worktreeDelete","projectId":"project"}),
                ),
                (
                    "worktree.read",
                    json!({"sourceId":"host","operation":"worktreeRead","snapshotOnly":false,"projectId":"project","requestId":uuid::Uuid::new_v4().to_string()}),
                ),
                ("analytics.read", json!({"sync":true})),
                ("browser.runtime.status", json!({"profile":"hidden"})),
                ("shell.subscribe", json!({"projectId":"project"})),
            ] {
                deny(&mut ws, method, params).await;
            }
            for key in ["commandId", "context", "extra"] {
                let mut raw = json!({"version":1,"id":"unsafe","method":"desktop.command","params":{"sourceId":"host","command":"cloud","request":{"operation":"status"}}});
                raw[key] = json!("wrong");
                write(&mut ws, raw).await;
                assert_eq!(read(&mut ws).await["error"]["code"], "FORBIDDEN");
            }
            for surface in ["tasks", "bots", "trajectory"] {
                let mut other = scoped(&mut main, &target(surface)).await;
                for (method, params) in [
                    ("browser.provider.effective", json!({})),
                    ("browser.runtime.status", json!({})),
                    ("projectless.summary", json!({})),
                    ("analytics.read", json!({})),
                    (
                        "manage.read",
                        json!({"sourceId":"host","operation":"skills","projectId":"project"}),
                    ),
                    ("providers.command", provider.clone()),
                    ("worktree.command", tree.clone()),
                    (
                        "trajectory.command",
                        json!({"sourceId":"host","operation":"retry"}),
                    ),
                    (
                        "desktop.command",
                        json!({"sourceId":"host","command":"resources","request":{"operation":"status"}}),
                    ),
                ] {
                    deny(&mut other, method, params).await;
                }
            }
        }
    };
    tokio::task::LocalSet::new().run_until(scenario).await;
}

fn vectors() -> Vec<Value> {
    serde_json::from_str(include_str!(
        "../../../schemas/surface-v2-contract-vectors.json"
    ))
    .unwrap()
}
async fn native_surface(
    f: &Fixture,
) -> (tokio::io::BufReader<tokio::net::UnixStream>, ClientSocket) {
    let mut control = nsh_parent(&f.host).await;
    let ticket: LocalWebTicketResult = serde_json::from_value(
        nsh_control(
            &mut control,
            "web.nativeNshTicket",
            json!({"expectedGeneration":f.host.identity.generation}),
        )
        .await["result"]
            .clone(),
    )
    .unwrap();
    let mut ws = connect(&ticket, NSH_ORIGIN).await;
    let mut msg = hello(&ticket);
    msg["params"]["capabilities"] = json!(["gui-read-v1", "gui-write-v1", "surfaceV2"]);
    write(&mut ws, msg).await;
    let response = read(&mut ws).await;
    assert!(
        response["result"]["negotiatedCapabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("surfaceV2"))
    );
    (control, ws)
}
async fn upgrade(value: &Value, origin: &str, cookie: bool) -> Result<ClientSocket, u16> {
    let mut req = value["websocketUrl"]
        .as_str()
        .unwrap()
        .into_client_request()
        .unwrap();
    req.headers_mut().insert("origin", origin.parse().unwrap());
    if cookie {
        req.headers_mut()
            .insert("cookie", "fixture=1".parse().unwrap());
    }
    tokio_tungstenite::connect_async(req)
        .await
        .map(|v| v.0)
        .map_err(|e| match e {
            tokio_tungstenite::tungstenite::Error::Http(r) => r.status().as_u16(),
            _ => 0,
        })
}
async fn child(socket: &mut ClientSocket, t: &Value, caps: &Value) {
    write(socket,json!({"version":1,"id":"h","method":"hello","params":{"protocolVersions":[1],"expectedGeneration":t["generation"],"ticket":t["scopedWsTicket"],"capabilities":caps}})).await;
}

#[tokio::test(flavor = "current_thread")]
async fn surface_v2_contract() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::start().await;
            browser_project(&mut f).await;
            let (mut paired, _) = parent(&f, &["observe", "manage"]).await;
            let (mut ordinary, _) = local_parent(&f, true).await;
            let (control, mut ws) = native_surface(&f).await;
            let electron_ticket = f.client().await.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut electron = connect(&electron_ticket, ELECTRON_ORIGIN).await;
            let mut msg = hello(&electron_ticket);
            msg["params"]["capabilities"] = json!(["gui-read-v1", "gui-write-v1", "surfaceV2"]);
            write(&mut electron, msg).await;
            assert!(
                !read(&mut electron).await["result"]["negotiatedCapabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("surfaceV2"))
            );
            let rows = vectors();
            let v = &rows[1];
            let u = v["pageOrigin"].as_str().unwrap();
            for r in rows.iter().filter(|r| r["stage"] == "mint") {
                let mut input = r["mint"].clone();
                if r["name"] == "same" {
                    input["pageOrigin"] = json!(f.host.loopback.endpoint().unwrap().origin);
                }
                let p = match r["parent"].as_str().unwrap() {
                    "nativeNsh" => &mut ws,
                    "paired" => &mut paired,
                    "electron" => &mut electron,
                    "remote" => {
                        assert!(
                            f.host
                                .loopback
                                .surface_control(
                                    &f.host,
                                    "remote",
                                    None,
                                    "web.mintSurfaceBootstrap",
                                    input
                                )
                                .is_err()
                        );
                        continue;
                    }
                    _ => &mut ordinary,
                };
                let res = call(p, "web.mintSurfaceBootstrap", input).await;
                assert_eq!(res["error"]["code"], r["error"], "{}", r["name"]);
            }
            for kind in ["bots", "trajectory", "settings", "tasks"] {
                let mut input = target(kind);
                input["pageOrigin"] = json!(u);
                let grant = mint(&mut ws, &input).await;
                assert!(
                    f.host
                        .loopback
                        .redeem_surface(&f.host, None, grant.clone())
                        .is_err()
                );
                deny(&mut ordinary, "web.redeemSurfaceBootstrap", grant.clone()).await;
                let t = call(&mut ws, "web.redeemSurfaceBootstrap", grant).await["result"].clone();
                assert_eq!(t["surfaceProtocol"], "surface-v2");
                assert_eq!(t["pageOrigin"], u);
                assert_eq!(t["origin"], f.host.loopback.endpoint().unwrap().origin);
                assert_eq!(upgrade(&t, u, true).await.err(), Some(403));
                assert_eq!(
                    upgrade(&t, "http://127.0.0.1:1", false).await.err(),
                    Some(403)
                );
                for row in rows.iter().filter(|r| r["stage"] == "hello") {
                    let mut sock = upgrade(&t, u, false).await.unwrap();
                    child(&mut sock, &t, &row["hello"]).await;
                    closed(&mut sock).await;
                }
                let mut wrong = open(&t, false).await;
                closed(&mut wrong).await;
                let mut live = upgrade(&t, u, false).await.unwrap();
                child(&mut live, &t, &v["hello"]).await;
                assert_eq!(read(&mut live).await["result"]["capabilities"], v["echo"]);
                assert_eq!(upgrade(&t, u, false).await.err(), Some(403));
            }
            let pending = ticket(&mut ws, &v["mint"]).await;
            drop(control);
            closed(&mut ws).await;
            assert_eq!(upgrade(&pending, u, false).await.err(), Some(403));
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn surface_v2_quota_and_breaker() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            f.host.gateway.workbench.test_source("host");
            let (_control, mut ws) = native_surface(&f).await;
            let v = &vectors()[1];
            let u = v["pageOrigin"].as_str().unwrap();
            let t = ticket(&mut ws, &v["mint"]).await;
            let mut slow = Vec::new();
            for _ in 0..4 {
                slow.push(upgrade(&t, u, false).await.unwrap());
            }
            assert_eq!(upgrade(&t, u, false).await.err(), Some(503));
            let _normal = local_parent(&f, true).await;
            tokio::time::timeout(Duration::from_secs(5), async {
                for mut s in slow {
                    assert!(!matches!(s.next().await, Some(Ok(Message::Text(_)))));
                }
            })
            .await
            .unwrap();
            deny(&mut ws, "web.mintSurfaceBootstrap", v["mint"].clone()).await;
            assert_eq!(upgrade(&t, u, false).await.err(), Some(403));
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn surface_v2_breaker_preserves_live_and_other_origins() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            f.host.gateway.workbench.test_source("host");
            let (_control, mut ws) = native_surface(&f).await;
            let v = &vectors()[1];
            let u = v["pageOrigin"].as_str().unwrap();
            let first = ticket(&mut ws, &v["mint"]).await;
            let mut live = upgrade(&first, u, false).await.unwrap();
            child(&mut live, &first, &v["hello"]).await;
            assert_eq!(read(&mut live).await["result"]["capabilities"], v["echo"]);
            let mut pending = target("tasks");
            pending["pageOrigin"] = json!(u);
            let second = ticket(&mut ws, &pending).await;
            for _ in 0..3 {
                let mut bad = upgrade(&second, u, false).await.unwrap();
                child(&mut bad, &first, &v["hello"]).await;
                closed(&mut bad).await;
            }
            assert_eq!(upgrade(&second, u, false).await.err(), Some(403));
            pending["pageOrigin"] = json!("http://127.0.0.1:45125");
            let _ = mint(&mut ws, &pending).await;
            assert!(call(&mut live, "shell.subscribe", json!({})).await["result"].is_object());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn surface_v2_plain_keep_alive_cannot_hold_upgrade_slots() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::start().await;
            f.host.gateway.workbench.test_source("host");
            let (_control, mut ws) = native_surface(&f).await;
            let v = &vectors()[1];
            let u = v["pageOrigin"].as_str().unwrap();
            let t = ticket(&mut ws, &v["mint"]).await;
            let endpoint = f.host.loopback.endpoint().unwrap();
            let authority = endpoint.origin.strip_prefix("http://").unwrap();
            let mut clients = Vec::new();
            for _ in 0..5 {
                let mut stream = BufReader::new(TcpStream::connect(authority).await.unwrap());
                let request = format!("GET /host/socket HTTP/1.1\r\nHost: {authority}\r\nOrigin: {u}\r\nConnection: keep-alive\r\n\r\n");
                stream.get_mut().write_all(request.as_bytes()).await.unwrap();
                let mut head = String::new();
                while !head.ends_with("\r\n\r\n") {
                    assert_ne!(stream.read_line(&mut head).await.unwrap(), 0);
                }
                clients.push((stream, head));
            }
            let mut live = upgrade(&t, u, false).await.unwrap();
            child(&mut live, &t, &v["hello"]).await;
            assert_eq!(read(&mut live).await["result"]["capabilities"], v["echo"]);
            for (mut stream, head) in clients {
                assert!(head.starts_with("HTTP/1.1 403"));
                assert!(head.to_ascii_lowercase().contains("\r\nconnection: close\r\n"));
                assert_eq!(tokio::time::timeout(Duration::from_secs(1), stream.read(&mut [0])).await.unwrap().unwrap(), 0);
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_v2_scoped_parent_rejects_foreign_reuse_cookie_and_cross_owner() {
    tokio::task::LocalSet::new().run_until(async{
        let f=Fixture::start().await;
        let host=&f.host;
        let (mut a,_)=v2_parent(host).await;
        let (mut b,_)=v2_parent(host).await;
        let v=&vectors()[1];
        let origin=v["pageOrigin"].as_str().unwrap();
        for read_only in [false,true]{
            let mut input=target("settings");
            input["readOnly"]=json!(read_only);
            input["pageOrigin"]=json!(origin);
            let mint=v2_call(&mut a,host,"web.mintSurfaceBootstrap",input.clone()).await;
            assert!(mint["result"]["bootstrapGrant"].is_string(),"{:?}",mint["error"]);
            let grant=json!({"windowInstanceId":input["windowInstanceId"],"committedDocumentGeneration":1,"bootstrapGrant":mint["result"]["bootstrapGrant"]});
            let redeem="web.redeemSurfaceBootstrap";
            assert!(v2_call(&mut b,host,redeem,grant.clone()).await["error"].is_object());
            let response=v2_call(&mut a,host,redeem,grant.clone()).await;
            let t=&response["result"];
            assert_eq!(t["surfaceProtocol"],"surface-v2","{:?}",response["error"]);
            assert!(v2_call(&mut a,host,redeem,grant).await["error"].is_object());
            assert_eq!(upgrade(t,origin,true).await.err(),Some(403));
            assert_eq!(upgrade(t,"http://127.0.0.1:1",false).await.err(),Some(403));
            let mut ws=upgrade(t,origin,false).await.unwrap();
            child(&mut ws,t,&v["hello"]).await;
            let greeting=read(&mut ws).await;
            let caps=&greeting["result"]["scopedSettingsCapabilities"];
            assert_eq!(caps["pages"],json!(["general","appearance","usage","plugins","browser","Worktrees","hooks","providers","session","Cloud","trajectory","mobile","Labs","diagnostics"]));
            assert_eq!(caps["writableOps"].as_array().unwrap().len(),if read_only{0}else{6});
            assert_eq!(upgrade(t,origin,false).await.err(),Some(403));
            deny(&mut ws,"providers.revealKey",json!({})).await;
            deny(&mut ws,"providers.command",json!({"operation":"remove"})).await;
            if read_only {
                for (method,op) in [("library.command","settings"),("worktree.command","worktreeSettings"),("providers.command","default"),("providers.command","defaultAndApply"),("trajectory.command","setEnabled"),("trajectory.command","retry")]{
                    deny(&mut ws,method,json!({"operation":op})).await;
                }
            }
            if !read_only{
                let result=v2_call(&mut a,host,"web.revokeSurfaceBootstrap",json!({"windowInstanceId":input["windowInstanceId"],"committedDocumentGeneration":1})).await;
                assert_eq!(result["result"]["revoked"],true);
            }else{
                v2_call(&mut a,host,"web.nativeRevoke",json!({})).await;
            }
            closed(&mut ws).await;
        }
    }).await;
}
