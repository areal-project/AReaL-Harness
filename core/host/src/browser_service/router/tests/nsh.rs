use super::*;
use crate::{server, wire};
use futures_util::{SinkExt, StreamExt};
use tokio::{
    io::BufReader,
    net::{TcpStream, UnixStream},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream,
    tungstenite::{Message, client::IntoClientRequest},
};

struct Peer {
    _parent: BufReader<UnixStream>,
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    id: String,
}
impl Peer {
    async fn connect(host: &Rc<Host>, origin: &str) -> Self {
        let (client, server) = UnixStream::pair().unwrap();
        tokio::task::spawn_local(server::connection_loop(host.clone(), server));
        let mut parent = BufReader::new(client);
        wire::write(parent.get_mut(),&json!({"version":1,"id":"h","method":"hello","params":{"protocolVersions":[1],"capabilities":["nativeDesktopV2"],"authToken":host.token}})).await.unwrap();
        let hello = wire::read(&mut parent).await.unwrap().unwrap();
        wire::write(parent.get_mut(),&json!({"version":1,"id":"t","method":"web.ticket","params":{"origin":origin,"expectedGeneration":host.identity.generation,"ownerNonce":hello["result"]["ownerNonce"]}})).await.unwrap();
        let ticket = wire::read(&mut parent).await.unwrap().unwrap();
        let mut request = ticket["result"]["websocketUrl"]
            .as_str()
            .unwrap()
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("origin", origin.parse().unwrap());
        let (socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        let mut peer = Self {
            _parent: parent,
            socket,
            id: String::new(),
        };
        let response=peer.rpc("hello",json!({"protocolVersions":[1],"expectedGeneration":host.identity.generation,"ticket":ticket["result"]["ticket"],"capabilities":["gui-read-v1","gui-write-v1","domainsV1"]})).await;
        peer.id = response["result"]["connectionId"]
            .as_str()
            .expect("handshake")
            .into();
        peer
    }
    async fn rpc(&mut self, method: &str, params: Value) -> Value {
        let id = uuid();
        self.socket
            .send(Message::Text(
                json!({"version":1,"id":id,"method":method,"params":params})
                    .to_string()
                    .into(),
            ))
            .await
            .unwrap();
        loop {
            let frame = tokio::time::timeout(Duration::from_secs(5), self.socket.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            let reply: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            if reply["id"] == id {
                return reply;
            }
        }
    }
    async fn register(&mut self) {
        let r = self
            .rpc(
                "domain.nsh_browser.register",
                json!({"connectionId":self.id}),
            )
            .await;
        assert_eq!(r["result"]["accepted"], true, "{r}");
    }
    async fn next(&mut self) -> Value {
        self.rpc("domain.nsh_browser.next", json!({"connectionId":self.id}))
            .await["result"]["request"]
            .take()
    }
    async fn settle(&mut self, cmd: &Value, view: u32, extra: Value) -> bool {
        let mut reply = json!({"pageId":cmd["pageId"],"execId":cmd["execId"],"phase":"acquired","viewGen":view,"docEpoch":0,"committedDocEpoch":0,"navigationCommitted":false,"provisionalFailure":false,"captureGranted":false,"origin":"about:blank","nodes":[],"diagnostics":[]});
        reply
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        self.rpc("domain.nsh_browser.settle", reply).await["result"]["accepted"] == true
    }
}
fn admit(host: &Host, connection: &str, thread: &str) {
    let router = &host.browsers().router;
    let provider = router.choose("project", "g", None, connection).unwrap();
    router
        .pending("project", "g", thread, provider)
        .unwrap()
        .commit(router, thread, Some("lease"));
}
async fn prepare(host: &Host, thread: &str) -> Value {
    let mut req = call("describe", json!({}));
    req["threadId"] = json!(thread);
    req.as_object_mut().unwrap().remove("itemId");
    browser_callback(host, "project", "g", Some("lease"), PREPARE, &req, || true)
        .await
        .unwrap()
}
async fn start(root: &std::path::Path) -> Rc<Host> {
    let host = Rc::new(fixture(root));
    let mut listener = server::loopback::bind(host.clone(), true).await.unwrap();
    tokio::task::spawn_local(async move { listener.run().await.unwrap() });
    assert!(host.browsers().runtime_status().dependency.is_some());
    host
}
#[tokio::test]
async fn nsh_browser_parent_isolation_lazy_acquisition_and_shared_project_legacy() {
    tokio::task::LocalSet::new().run_until(async{
        let root=tempfile::tempdir().unwrap();
        let host=start(root.path()).await;
        let mut a=Peer::connect(&host,"areal-nsh://app").await;
        let mut b=Peer::connect(&host,"areal-nsh://app").await;
        assert!(b.rpc("domain.nsh_browser.register",json!({"connectionId":a.id})).await["error"].is_object());
        a.register().await;
        b.register().await;
        let router=&host.browsers().router;
        admit(&host,&a.id,"a");admit(&host,&a.id,"b");admit(&host,"legacy","l");
        assert!(matches!(router.bound("project","g","l"),Some(HostChromium)));
        let NativeWebView(bound)=router.bound("project","g","a").unwrap() else{panic!()};
        // Deferred dispatch has only a command UUID. A second window has its own channel.
        for caller in [uuid(), b.id.clone()] {
            let NativeWebView(followup)=router.choose("project","g",Some("a"),&caller).unwrap() else{panic!()};
            assert!(Rc::ptr_eq(&followup,&bound));
            assert_eq!(followup.connection,a.id);
        }
        let mut legacy=call("describe",json!({}));
        legacy.as_object_mut().unwrap().remove("itemId");
        let skip=host.browsers().tool(&host,"project","lease",PREPARE,&legacy).await.unwrap();
        assert_eq!(skip,json!({"providerKind":"legacy_browser","skipPlanToken":true}));
        for thread in ["a","b"] {
            let NativeWebView(page)=router.bound("project","g",thread).unwrap() else{panic!()};
            let Transport::Nsh{view,..}=&page.transport else{panic!()};
            assert_eq!(view.id.get(),0);
            assert_eq!(page.lease.borrow().as_deref(),Some("lease"));
        }
        let (one,two,_,())=tokio::join!(prepare(&host,"a"),prepare(&host,"b"),prepare(&host,"a"),async{
            for id in [1,2]{
                let cmd=a.next().await;
                assert_eq!(cmd["op"],"acquireTab");
                assert!(!b.settle(&cmd,id,json!({})).await);
                assert!(a.settle(&cmd,id,json!({})).await);
            }
        });
        assert_eq!(one["providerKind"],"native_webview");
        assert_eq!(two["currentOrigin"],"about:blank");
        assert_ne!(one["pageId"],two["pageId"]);
        assert_ne!(one["pageGeneration"],two["pageGeneration"]);
        let revoke=json!({"pageId":one["pageId"],"viewGen":one["pageGeneration"],"docEpoch":0,"origin":"about:blank"});
        assert_eq!(a.rpc("domain.nsh_browser.revokeView",revoke).await["result"]["accepted"],true);
        let (restored,())=tokio::join!(prepare(&host,"a"),async{
            let cmd=a.next().await;
            assert!(a.settle(&cmd,3,json!({})).await);
        });
        assert_eq!(restored["pageGeneration"],3);
        assert_eq!(restored["pageId"],one["pageId"]);
        let id=a.id.clone();drop(a);
        tokio::time::timeout(Duration::from_secs(2),async {while router.offers_nsh(&id){tokio::task::yield_now().await;}}).await.unwrap();
        assert!(matches!(router.bound("project","g","a"),Some(NativeWebView(_))));
    }).await;
}

#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "Foreground AppKit integration. Run explicitly on a macOS desktop."]
async fn nsh_browser_real_webkit() {
    tokio::task::LocalSet::new().run_until(real_webkit()).await
}

#[cfg(target_os = "macos")]
async fn real_webkit() {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
    let root = tempfile::tempdir().unwrap();
    let host = start(root.path()).await;
    let mut peer = Peer::connect(&host, "areal-nsh://app").await;
    peer.register().await;
    admit(&host, &peer.id, "thread");
    let mut child = tokio::process::Command::new("python3")
        .current_dir(std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .args([
            "clients/nsh/ext/areal-nsh-native/browser-webkit/tests/agent.py",
            "--provider",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let url = output.next_line().await.unwrap().unwrap();
    assert!(url.starts_with("http://127.0.0.1:"));
    let auth_file = host.home.join("auth-test");
    areal_local_service::storage::write(
        &auth_file,
        &json!({"principals":[{"id":"desktop-owner","token":uuid()}]}),
    )
    .unwrap();
    host.slots.borrow_mut().get_mut("project").unwrap().service =
        Some(areal_protocol::service::Service {
            identity: areal_protocol::service::Identity {
                protocol_version: 1,
                service_id: uuid(),
                generation: "g".into(),
                workspace: root.path().into(),
                data_dir: host.home.clone(),
                config_fingerprint: String::new(),
            },
            owner: None,
            endpoint: url.replacen("http", "ws", 1),
            web_url: String::new(),
            log_file: host.home.join("test.log"),
            auth_file,
            host_pid: std::process::id(),
            core_pid: std::process::id(),
            state: areal_protocol::service::State::Ready,
        });
    let mut page = Value::Null;
    let mut obs = Value::Null;
    for (op, kind) in [
        ("describe", ""),
        ("navigate", ""),
        ("observe", ""),
        ("act", "fill"),
        ("observe", ""),
        ("act", "click"),
        ("capture", ""),
    ] {
        let p = match op {
            "describe" => json!({}),
            "navigate" => json!({"pageId":page,"url":url}),
            "observe" => json!({"pageId":page,"budget":{"textBytes":5000}}),
            "act" => {
                json!({"pageId":page,"snapshotId":obs["snapshotId"],"action":{"kind":kind,"ref":if kind=="click"{"r1"}else{"r2"},"value":"hello"}})
            }
            _ => json!({"pageId":page,"scope":"viewport"}),
        };
        let mut req = call(op, p);
        let mut query = req.clone();
        if op == "describe" {
            query.as_object_mut().unwrap().remove("itemId");
        }
        let prep = browser_callback(
            &host,
            "project",
            "g",
            Some("lease"),
            PREPARE,
            &query,
            || true,
        );
        let plan = if op == "describe" {
            let (plan, ()) = tokio::join!(prep, async {
                let cmd = peer.next().await;
                assert_eq!(cmd["op"], "acquireTab");
                assert!(peer.settle(&cmd, 1, json!({})).await);
            });
            plan
        } else {
            prep.await
        }
        .unwrap();
        assert_eq!(
            plan["providerKind"], "native_webview",
            "{op} prepare {plan}"
        );
        page = plan["pageId"].clone();
        req["browserApproval"] = json!({"plan":plan});
        let execute = browser_callback(&host, "project", "g", Some("lease"), CALL, &req, || true);
        let response = if op == "describe" {
            execute.await
        } else {
            let (r, ()) = tokio::join!(execute, async {
                let cmd = peer.next().await;
                assert_eq!(cmd["op"], op);
                input
                    .write_all(format!("{cmd}\n").as_bytes())
                    .await
                    .unwrap();
                let result: Value =
                    serde_json::from_str(&output.next_line().await.unwrap().unwrap()).unwrap();
                assert_eq!(result["phase"], "completed", "{op} {:?}", result["code"]);
                if op == "navigate" {
                    assert_eq!(result["navigationCommitted"], true)
                }
                if kind == "click" {
                    assert_eq!(result["dialog"], "alert")
                }
                assert!(peer.settle(&cmd, 1, result).await);
            });
            r
        }
        .unwrap();
        assert_eq!(
            response["success"], true,
            "{op} {:?}",
            response["structuredContent"]
        );
        if op == "navigate" {
            let NativeWebView(binding) = host
                .browsers()
                .router
                .bound("project", "g", "thread")
                .unwrap()
            else {
                panic!()
            };
            let Transport::Nsh { view, .. } = &binding.transport else {
                panic!()
            };
            let origin = view.origin.borrow().clone();
            let grant=peer.rpc("domain.nsh_browser.captureGrant",json!({"pageId":page,"viewGen":1,"docEpoch":view.epoch.get(),"origin":origin,"enabled":true})).await;
            assert_eq!(grant["result"]["accepted"], true);
        }
        if op == "observe" {
            obs = serde_json::from_str(response["contentItems"][0]["text"].as_str().unwrap())
                .unwrap();
            assert_eq!(obs["nodes"][0]["ref"], "r1");
            assert_eq!(obs["nodes"][0]["name"], "Dialog");
        }
        if op == "capture" {
            assert_eq!(
                response["contentItems"][1]["media"]["mimeType"],
                "image/png"
            )
        }
        let replay = browser_callback(&host, "project", "g", Some("lease"), CALL, &req, || true)
            .await
            .unwrap();
        assert_eq!(replay["structuredContent"]["dispatch"], "not_sent");
    }
    drop(input);
    assert!(child.wait().await.unwrap().success());
}

#[tokio::test]
async fn nsh_browser_deadline_releases_late_view_and_lost_execution_never_replays() {
    tokio::task::LocalSet::new()
        .run_until(deadline_and_unknown())
        .await;
}
async fn deadline_and_unknown() {
    let root = tempfile::tempdir().unwrap();
    let host = start(root.path()).await;
    let mut peer = Peer::connect(&host, "areal-nsh://app").await;
    peer.register().await;
    admit(&host, &peer.id, "thread");
    let (late, ()) = tokio::join!(prepare(&host, "thread"), async {
        let cmd = peer.next().await;
        tokio::time::sleep(Duration::from_millis(12100)).await;
        assert!(!peer.settle(&cmd, 1, json!({})).await);
        let release = peer.next().await;
        assert_eq!(release["op"], "releaseTab");
        assert_eq!(release["execId"], cmd["execId"]);
    });
    assert_eq!(late["error"], "BROWSER_ACQUIRE_TIMEOUT");
    let (busy, ()) = tokio::join!(prepare(&host, "thread"), async {
        let cmd = peer.next().await;
        assert!(
            peer.settle(
                &cmd,
                0,
                json!({"phase":"refused_not_sent","code":"browser_capacity_busy"})
            )
            .await
        );
        assert_eq!(peer.next().await["op"], "releaseTab");
    });
    assert_eq!(
        busy,
        json!({"error":"CONTROL_BUSY","details":{"reason":"browser_capacity_busy"}})
    );
    let (plan, ()) = tokio::join!(prepare(&host, "thread"), async {
        let cmd = peer.next().await;
        assert!(peer.settle(&cmd, 2, json!({})).await);
    });
    let mut req = call(
        "navigate",
        json!({"pageId":plan["pageId"],"url":"http://localhost:1234/"}),
    );
    let plan = browser_callback(&host, "project", "g", Some("lease"), PREPARE, &req, || true)
        .await
        .unwrap();
    req["browserApproval"] = json!({"plan":plan});
    let execute = || browser_callback(&host, "project", "g", Some("lease"), CALL, &req, || true);
    let (reply, ()) = tokio::join!(execute(), async {
        let cmd = peer.next().await;
        assert_eq!(cmd["op"], "navigate");
        let revoke =
            json!({"pageId":cmd["pageId"],"viewGen":2,"docEpoch":0,"origin":"about:blank"});
        assert_eq!(
            peer.rpc("domain.nsh_browser.revokeView", revoke).await["result"]["accepted"],
            false
        );
        // Drop the reply after delivery. The timeout must not enqueue the request again.
    });
    assert_eq!(
        reply.unwrap()["structuredContent"],
        json!({"dispatch":"unknown","code":"outcome_unknown"})
    );
    assert_eq!(
        execute().await.unwrap()["structuredContent"]["dispatch"],
        "not_sent"
    );
    assert!(peer.next().await.is_null());
}

#[tokio::test]
async fn nsh_browser_exposes_registered_codes_with_specific_reasons() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let host = start(root.path()).await;
        let mut peer = Peer::connect(&host, "areal-nsh://app").await;
        peer.register().await;
        admit(&host, &peer.id, "thread");
        let (plan, ()) = tokio::join!(prepare(&host, "thread"), async {
            let cmd = peer.next().await;
            assert!(peer.settle(&cmd, 1, json!({})).await);
        });
        for (op, code, reason) in [
            ("capture", "FORBIDDEN", "capture_not_granted"),
            ("wait", "CONFLICT", "stale_snapshot"),
            ("newPage", "INVALID_PARAMS", "unsupported_operation"),
        ] {
            let req = call(op, json!({"pageId":plan["pageId"],"scope":"viewport"}));
            let result = browser_callback(&host,"project","g",Some("lease"),PREPARE,&req,||true).await.unwrap();
            assert_eq!(result,json!({"error":code,"details":{"reason":reason}}));
        }
        let mut req = call("observe", json!({"pageId":plan["pageId"],"budget":{"textBytes":512}}));
        let observe = browser_callback(&host,"project","g",Some("lease"),PREPARE,&req,||true).await.unwrap();
        req["browserApproval"]=json!({"plan":observe});
        let (result, ()) = tokio::join!(browser_callback(&host,"project","g",Some("lease"),CALL,&req,||true), async {
            let cmd = peer.next().await;
            assert_eq!(cmd["op"], "observe");
            assert!(peer.settle(&cmd,1,json!({"phase":"completed"})).await);
        });
        assert_eq!(result.unwrap()["structuredContent"],json!({"code":"INVALID_PARAMS","details":{"reason":"invalid_observation"},"dispatch":"confirmed"}));
    }).await;
}

#[tokio::test]
async fn nsh_browser_capture_grant_never_survives_an_origin_change() {
    tokio::task::LocalSet::new().run_until(async {
        let root = tempfile::tempdir().unwrap();
        let host = start(root.path()).await;
        let mut peer = Peer::connect(&host, "areal-nsh://app").await;
        peer.register().await;
        admit(&host, &peer.id, "thread");
        let (plan, ()) = tokio::join!(prepare(&host, "thread"), async {
            let cmd = peer.next().await;
            assert!(peer.settle(&cmd, 1, json!({})).await);
        });
        let page = &plan["pageId"];
        let local = "http://localhost:3000";
        let external = "https://example.org";
        let state = |epoch, origin: &str| json!({"pageId":page,"viewGen":1,"docEpoch":epoch,"origin":origin});
        let capture = call("capture",json!({"pageId":page,"scope":"viewport"}));
        let check = || browser_callback(&host,"project","g",Some("lease"),PREPARE,&capture,||true);
        for epoch in [1, 3] {
            assert_eq!(peer.rpc("domain.nsh_browser.invalidated",state(epoch,local)).await["result"]["accepted"],true);
            assert_eq!(check().await.unwrap()["details"]["reason"],"capture_not_granted");
            let mut grant = state(epoch, local);
            grant["enabled"] = json!(true);
            assert_eq!(peer.rpc("domain.nsh_browser.captureGrant",grant).await["result"]["accepted"],true);
            assert_eq!(check().await.unwrap()["canonicalOp"],"capture");
            if epoch == 1 {
                let mut nav = call("navigate",json!({"pageId":page,"url":external}));
                let plan = browser_callback(&host,"project","g",Some("lease"),PREPARE,&nav,||true).await.unwrap();
                nav["browserApproval"]=json!({"plan":plan});
                let (reply, ()) = tokio::join!(browser_callback(&host,"project","g",Some("lease"),CALL,&nav,||true), async {
                    let cmd=peer.next().await;
                    assert_eq!(cmd["op"],"navigate");
                    assert!(peer.settle(&cmd,1,json!({"phase":"completed","origin":external,"docEpoch":2,"navigationCommitted":true,"committedDocEpoch":2})).await);
                });
                assert_eq!(reply.unwrap()["success"],true);
            } else {
                assert_eq!(peer.rpc("domain.nsh_browser.invalidated",state(4,external)).await["result"]["accepted"],true);
            }
            assert_eq!(check().await.unwrap()["details"]["reason"],"capture_not_granted");
        }
        assert_eq!(peer.rpc("domain.nsh_browser.invalidated",state(5,local)).await["result"]["accepted"],true);
        assert_eq!(check().await.unwrap()["details"]["reason"],"capture_not_granted");
    }).await;
}
