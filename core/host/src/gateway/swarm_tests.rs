use super::*;

type Peer = mpsc::UnboundedSender<CoreResponse>;
fn inspection(turn: Option<&str>, live: bool) -> Value {
    json!({"threadId":"thread","configuration":{"options":{},"revision":1},"activeTurnId":turn,"hasLiveManagedProcesses":live})
}
fn notify(peer: &Peer, method: &str) {
    peer.send(CoreResponse::Message(
        json!({"method":method,"params":{"threadId":"thread","turn":{"id":"active"}}}),
    ))
    .unwrap();
}
async fn next(feed: &swarm::Feed) -> Value {
    let event = tokio::time::timeout(Duration::from_secs(5), feed.next())
        .await
        .expect("Swarm event");
    event["params"].clone()
}
impl Fixture {
    pub(super) async fn swarm_refresh(&mut self, turn: Option<&str>, live: bool) {
        self.call("areal/thread/inspect")
            .await
            .reply(inspection(turn, live));
        self.call("areal/interaction/list")
            .await
            .reply(json!({"data":[]}));
    }
    async fn swarm_observe(&mut self) -> Peer {
        let observe = self.call("areal/thread/observe").await;
        assert_eq!(observe.request["params"]["threadId"], "thread");
        let peer = observe.responses.clone();
        observe.reply(json!({"thread":{"id":"thread"}}));
        peer
    }
    async fn swarm_attach(&mut self, live: bool) {
        self.call("areal/thread/inspect")
            .await
            .reply(inspection(None, false));
        self.call("areal/thread/swarm/attach")
            .await
            .reply(json!({"hostGeneration":"binding"}));
        self.swarm_refresh(None, live).await;
    }
    pub(super) async fn open_swarm(&mut self, live: bool) -> (Value, Peer) {
        self.host.gateway.enable_swarm.set(true);
        let host = self.host.clone();
        let open = tokio::task::spawn_local(async move {
            host.swarm_request(
                &swarm::Feed::default(),
                "swarm.open",
                &json!({"logicalProjectId":"project","parentThreadId":"thread"}),
            )
            .await
            .unwrap()
        });
        self.call("areal/thread/inspect")
            .await
            .reply(inspection(None, false));
        let peer = self.swarm_observe().await;
        self.swarm_attach(live).await;
        let snapshot = open.await.unwrap();
        assert_eq!(snapshot["members"][0]["target"]["bound"], true);
        (snapshot["swarmId"].clone(), peer)
    }
    async fn swarm_feed(&self, id: &Value) -> swarm::Feed {
        let feed = swarm::Feed::default();
        self.host
            .swarm_request(&feed, "swarm.subscribe", &json!({"swarmId":id}))
            .await
            .unwrap();
        feed
    }
    async fn swarm_callback(&mut self, peer: &Peer, tool: &str, args: Value) -> Value {
        peer.send(CoreResponse::Message(json!({"id":"call","method":"item/tool/call","params":{"threadId":"thread","hostGeneration":"binding","tool":tool,"arguments":args}}))).unwrap();
        let response = tokio::time::timeout(Duration::from_secs(5), self.calls.recv())
            .await
            .unwrap()
            .unwrap()
            .request;
        assert_eq!(response["id"], "call");
        response["result"].clone()
    }
}

#[tokio::test]
async fn if_idle_refuses_swarm_delivery_then_running_member_turn() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (id, peer) = f.open_swarm(false).await;
            crate::server::tests::activation_recovery::seed_dead_host_stop(&f.host).unwrap();
            let feed = f.swarm_feed(&id).await;
            let host = f.host.clone();
            let send = tokio::task::spawn_local(async move {
                host.swarm_request(
                    &swarm::Feed::default(),
                    "swarm.member.send",
                    &json!({"swarmId":id,"memberId":"coordinator","text":"work"}),
                )
                .await
                .unwrap()
            });
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(None, false));
            let submit = f.call("areal/turn/submit").await;
            let assert_blocked = async |host: &Host| {
                let receipt = crate::server::tests::stop_if_idle(host).await;
                assert_eq!(receipt["state"], "blocked");
                assert_eq!(receipt["message"], "Host has active Swarm work");
                assert_eq!(receipt["projects"], json!([]));
                host.admission().unwrap();
            };
            assert_blocked(&f.host).await;
            submit.reply(json!({"turn":{"id":"active"}}));
            f.swarm_refresh(Some("active"), false).await;
            assert_eq!(send.await.unwrap()["turnId"], "active");
            assert_eq!(next(&feed).await["state"], "working");
            assert_blocked(&f.host).await;

            notify(&peer, "areal/interaction/requested");
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(None, false));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[{"status":"pending","requestId":"approval"}]}));
            assert_eq!(next(&feed).await["blockedReason"], "permission_pending");
            assert_blocked(&f.host).await;
        })
        .await;
}

#[tokio::test]
async fn swarm_reconnect_observes_active_turn_then_reattaches_after_completion() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (id, peer) = f.open_swarm(false).await;
            let feed = f.swarm_feed(&id).await;
            peer.send(CoreResponse::Disconnect).unwrap();
            let lost = next(&feed).await;
            assert_eq!(lost["blockedReason"], "CORE_UNAVAILABLE");
            assert_eq!(lost["target"]["bound"], false);
            let current = f.swarm_observe().await;
            assert!(!current.same_channel(&peer));
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(Some("active"), false));
            let busy = next(&feed).await;
            assert_eq!(busy["state"], "working");
            assert_eq!(busy["target"]["bound"], false);
            let receipt = crate::server::tests::stop_if_idle(&f.host).await;
            assert_eq!(receipt["state"], "blocked", "{receipt}");
            assert_eq!(receipt["message"], "Host has active Swarm work");
            assert_eq!(receipt["projects"], json!([]));
            f.host.admission().unwrap();
            notify(&current, "turn/completed");
            f.swarm_observe().await;
            f.swarm_attach(false).await;
            let rebound = next(&feed).await;
            assert_eq!(rebound["state"], "waiting");
            assert_eq!(rebound["target"]["bound"], true);
            assert!(!f.host.swarm_blocks_host_stop().unwrap());
            let rejection = f
                .swarm_callback(
                    &current,
                    "board_post",
                    json!({"resolveAskId":"interaction"}),
                )
                .await;
            assert_eq!(rejection["success"], false);
            assert_eq!(
                rejection["structuredContent"]["error"]["code"],
                "FORBIDDEN_APPROVAL_BYPASS"
            );
            assert_eq!(
                f.swarm_callback(&current, "board_read", json!({"sinceSeq":0}))
                    .await["success"],
                true
            );
            // connect_test_core 只模拟了写者，没有可供停机结算的 service.json。
            f.host.slots.borrow_mut().get_mut("project").unwrap().writer = None;
            let receipt = crate::server::tests::stop_if_idle(&f.host).await;
            assert!(crate::server::completed_stop(&receipt), "{receipt}");
        })
        .await;
}

#[tokio::test]
async fn swarm_fired_bell_behind_member_send_never_starts_an_extra_turn() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (id, peer) = f.open_swarm(false).await;
            let feed = f.swarm_feed(&id).await;
            let armed = f
                .swarm_callback(&peer, "swarm_wait", json!({"condition":"mentions"}))
                .await;
            assert_eq!(armed["structuredContent"]["status"], "armed");
            let host = f.host.clone();
            let dm = json!({"swarmId":id,"memberId":"coordinator","text":"take over"});
            let send = tokio::task::spawn_local(async move {
                host.swarm_request(&swarm::Feed::default(), "swarm.member.send", &dm)
                    .await
                    .unwrap()
            });
            let held = f.call("areal/thread/inspect").await;
            f.host
                .swarm_request(
                    &feed,
                    "swarm.board.post",
                    &json!({"swarmId":id,"text":"wake","mentions":["coordinator"]}),
                )
                .await
                .unwrap();
            assert_eq!(next(&feed).await["event"], "swarm.board.posted");
            held.reply(inspection(None, false));
            let submit = f.call("areal/turn/submit").await;
            assert!(submit.request.to_string().contains("take over"));
            submit.reply(json!({"turn":{"id":"active"}}));
            f.swarm_refresh(Some("active"), false).await;
            assert_eq!(send.await.unwrap()["turnId"], "active");
            assert_eq!(next(&feed).await["state"], "working");
            // 先让已触发的门铃观察到接管轮，再结束私聊。若旧门铃复活，需求会保持为真。
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(Some("active"), false));
            notify(&peer, "turn/completed");
            f.swarm_refresh(None, false).await;
            assert_eq!(next(&feed).await["state"], "waiting");
            assert!(!f.host.swarm_demand(None).unwrap());
            assert!(matches!(
                f.calls.try_recv(),
                Err(mpsc::error::TryRecvError::Empty)
            ));
        })
        .await;
}

#[tokio::test]
async fn swarm_restart_resumes_closing_and_interrupts_on_a_fresh_subscription() {
    // 第一代只持久化 closing，销毁 LocalSet，确保旧 drain 没有机会发中止请求。
    let (root, id, previous) = tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (id, peer) = f.open_swarm(false).await;
            let feed = f.swarm_feed(&id).await;
            notify(&peer, "turn/started");
            f.swarm_refresh(Some("active"), false).await;
            assert_eq!(next(&feed).await["state"], "working");
            let receipt = f
                .host
                .swarm_request(&feed, "swarm.close", &json!({"swarmId":id}))
                .await
                .unwrap();
            assert_eq!(receipt["status"], "closing");
            let root = std::mem::replace(&mut f.root, tempfile::tempdir().unwrap());
            (root, id, f.host.identity.generation.clone())
        })
        .await;
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let endpoint = f.host.slots.borrow()["project"]
                .service
                .as_ref()
                .unwrap()
                .endpoint
                .clone();
            let host = Rc::new(crate::server::schedules::tests::fixture(root.path()));
            assert_ne!(host.identity.generation, previous);
            host.gateway.enable_swarm.set(true);
            let service = Fixture::service(&host, endpoint);
            let close = host
                .schedules
                .connections
                .connect_test_core(host.clone(), "project", service)
                .await
                .unwrap();
            swarm::start(&host);
            assert!(host.gateway.swarm.get().is_some());
            assert!(host.swarm_demand(Some("project")).unwrap());
            let feed = swarm::Feed::default();
            let sub = host
                .swarm_request(&feed, "swarm.subscribe", &json!({"swarmId":id}))
                .await
                .unwrap();
            assert_eq!(sub["snapshot"]["status"], "closing");
            let peer = f.swarm_observe().await;
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(Some("active"), false));
            let interrupt = f.call("turn/interrupt").await;
            assert_eq!(
                interrupt.request["params"],
                json!({"threadId":"thread","turnId":"active"})
            );
            interrupt.reply(json!({}));
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(Some("active"), false));
            notify(&peer, "turn/completed");
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(None, false));
            assert_eq!(next(&feed).await["state"], "retired");
            assert_eq!(next(&feed).await["status"], "closing");
            assert_eq!(next(&feed).await["status"], "closed");
            assert!(!host.swarm_demand(None).unwrap());
            close();
        })
        .await;
}

#[tokio::test]
async fn swarm_rejected_model_does_not_poison_future_refreshes() {
    tokio::task::LocalSet::new()
        .run_until(check_model_rejection())
        .await;
}
async fn check_model_rejection() {
    let mut f = Fixture::new().await;
    let (id, peer) = f.open_swarm(false).await;
    let feed = f.swarm_feed(&id).await;
    let host = f.host.clone();
    let params = json!({"swarmId":id,"memberId":"coordinator","action":"setModel","model":{"providerId":"missing","modelId":"invalid"}});
    let set = tokio::task::spawn_local(async move {
        host.swarm_request(&swarm::Feed::default(), "swarm.member.control", &params)
            .await
    });
    f.swarm_refresh(None, false).await;
    f.call("areal/thread/configure")
        .await
        .invalid("Unknown model");
    assert_eq!(
        set.await
            .unwrap()
            .unwrap_err()
            .downcast_ref::<crate::wire::Error>()
            .unwrap()
            .code,
        "INVALID_PARAMS"
    );
    let current = f
        .host
        .swarm_request(&feed, "swarm.read", &json!({"swarmId":id}))
        .await
        .unwrap();
    assert!(current["members"][0].get("desiredModel").is_none());
    notify(&peer, "turn/started");
    f.swarm_refresh(Some("active"), false).await;
    assert_eq!(next(&feed).await["state"], "working");
    notify(&peer, "turn/completed");
    f.swarm_refresh(None, false).await;
    assert_eq!(next(&feed).await["state"], "waiting");
}

#[tokio::test]
async fn swarm_task_parent_inherits_profile_and_releases_task_subscription() {
    tokio::task::LocalSet::new()
        .run_until(check_task_parent())
        .await;
}
async fn check_task_parent() {
    let mut f = Fixture::new().await;
    f.host.gateway.enable_swarm.set(true);
    let host = f.host.clone();
    let open = tokio::task::spawn_local(async move {
        host.swarm_request(
            &swarm::Feed::default(),
            "swarm.open",
            &json!({"logicalProjectId":"project","parentThreadId":"thread"}),
        )
        .await
        .unwrap()
    });
    let mut profile = inspection(None, false);
    profile["configuration"]["readOnly"] = json!(true);
    f.call("areal/thread/inspect").await.reply(profile.clone());
    f.call("areal/thread/observe")
        .await
        .reply(json!({"thread":{"id":"thread"},"ownership":{"taskId":"owner","runId":"run"}}));
    let subscribe = f.call("areal/task/subscribe").await;
    assert_eq!(subscribe.request["params"]["taskId"], "owner");
    subscribe.reply(json!({"id":"owner","runs":[{"id":"run","status":"running"}]}));
    f.call("areal/thread/inspect").await.reply(profile);
    let configure = f.call("areal/thread/configure").await;
    assert_eq!(configure.request["params"]["options"]["readOnly"], true);
    configure.reply(json!({}));
    let attach = f.call("areal/thread/swarm/attach").await;
    assert!(
        !attach.request["params"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "swarm_manage")
    );
    let peer = attach.responses.clone();
    attach.reply(json!({"hostGeneration":"binding"}));
    f.swarm_refresh(None, false).await;
    let snapshot = open.await.unwrap();
    assert_eq!(snapshot["members"][0]["target"]["readOnly"], true);
    let id = &snapshot["swarmId"];
    let feed = f.swarm_feed(id).await;
    let denied = f
        .swarm_callback(&peer, "swarm_manage", json!({"action":"close"}))
        .await;
    assert_eq!(denied["structuredContent"]["error"]["code"], "FORBIDDEN");
    f.host
        .swarm_request(&feed, "swarm.close", &json!({"swarmId":id}))
        .await
        .unwrap();
    f.swarm_observe().await;
    f.call("areal/thread/inspect")
        .await
        .reply(inspection(None, false));
    f.call("areal/thread/swarm/detach").await.reply(json!({}));
    let remove = f.call("areal/task/unsubscribe").await;
    assert_eq!(remove.request["params"]["taskId"], "owner");
    remove.reply(json!({"removed":true}));
    while next(&feed).await["status"] != "closed" {}
}

async fn start_closing_turn(f: &mut Fixture, peer: &Peer) {
    let reply = f
        .swarm_callback(peer, "swarm_manage", json!({"action":"close"}))
        .await;
    assert_eq!(reply["success"], true);
    assert_eq!(reply["structuredContent"]["status"], "closing");
}

async fn check_closing_turn(f: &mut Fixture, peer: &Peer) {
    f.swarm_observe().await;
    f.call("areal/thread/inspect")
        .await
        .reply(inspection(Some("summary"), false));
    // 同一连接再走一次回调，确保前一条 inspect 已处理且工具仍绑定，关闭后不能再发消息。
    let rejected = f
        .swarm_callback(peer, "board_post", json!({"text":"late"}))
        .await;
    assert_eq!(rejected["success"], false);
    assert_eq!(
        rejected["structuredContent"]["error"]["code"],
        "SWARM_CLOSING"
    );
}

async fn finish_closing_turn(f: &mut Fixture, feed: &swarm::Feed) {
    f.call("areal/thread/inspect")
        .await
        .reply(inspection(None, false));
    let detach = f.call("areal/thread/swarm/detach").await;
    assert_eq!(detach.request["params"]["threadId"], "thread");
    detach.reply(json!({}));
    assert_eq!(next(feed).await["state"], "retired");
    assert_eq!(next(feed).await["status"], "closing");
    assert_eq!(next(feed).await["status"], "closed");
    assert!(!f.host.swarm_demand(None).unwrap());
}

#[tokio::test]
async fn swarm_coordinator_close_retires_worker_before_summary_completes() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let (id, peer) = f.open_swarm(false).await;
        let host = f.host.clone();
        let args = json!({"swarmId":id,"name":"worker","role":"reviewer","brief":"verify","readOnly":true,"workspaceMode":"inherit","contextMode":"fresh"});
        let spawn = tokio::task::spawn_local(async move {
            host.swarm_request(&swarm::Feed::default(), "swarm.member.spawn", &args).await.unwrap()
        });
        f.call("areal/thread/start").await.reply(json!({"thread":{"id":"child"}}));
        f.call("areal/thread/observe").await.reply(json!({"thread":{"id":"child"}}));
        let child = |turn: Option<&str>| json!({"threadId":"child","configuration":{"options":{"readOnly":true},"revision":1},"activeTurnId":turn,"hasLiveManagedProcesses":false});
        f.call("areal/thread/inspect").await.reply(child(None));
        f.call("areal/thread/swarm/attach").await.reply(json!({"hostGeneration":"worker-binding"}));
        f.call("areal/thread/inspect").await.reply(child(None));
        f.call("areal/turn/submit").await.reply(json!({"turn":{"id":"work"}}));
        f.call("areal/thread/inspect").await.reply(child(Some("work")));
        f.call("areal/interaction/list").await.reply(json!({"data":[]}));
        assert_eq!(spawn.await.unwrap()["state"], "working");
        let feed = f.swarm_feed(&id).await;
        start_closing_turn(&mut f, &peer).await;
        assert_eq!(next(&feed).await["status"], "closing");
        f.call("areal/thread/observe").await.reply(json!({"thread":{"id":"child"}}));
        f.call("areal/queue/list").await.reply(json!({"items":[]}));
        f.call("areal/thread/inspect").await.reply(child(Some("work")));
        let interrupt = f.call("turn/interrupt").await;
        assert_eq!(interrupt.request["params"], json!({"threadId":"child","turnId":"work"}));
        interrupt.reply(json!({}));
        f.call("areal/thread/inspect").await.reply(child(None));
        f.call("areal/thread/closeResources").await.reply(json!({}));
        f.call("areal/thread/inspect").await.reply(child(None));
        let detach = f.call("areal/thread/swarm/detach").await;
        assert_eq!(detach.request["params"]["threadId"], "child");
        detach.reply(json!({}));
        let retired = next(&feed).await;
        assert_eq!(retired["memberId"], "worker");
        assert_eq!(retired["state"], "retired");
        assert_eq!(next(&feed).await["status"], "closing");
        check_closing_turn(&mut f, &peer).await;
        notify(&peer, "turn/completed");
        finish_closing_turn(&mut f, &feed).await;
    }).await;
}

#[tokio::test]
async fn swarm_user_close_interrupts_graceful_coordinator_close() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (id, peer) = f.open_swarm(false).await;
            let feed = f.swarm_feed(&id).await;
            start_closing_turn(&mut f, &peer).await;
            assert_eq!(next(&feed).await["status"], "closing");
            check_closing_turn(&mut f, &peer).await;
            f.host
                .swarm_request(&feed, "swarm.close", &json!({"swarmId":id}))
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(1), async {
                f.call("areal/thread/inspect")
                    .await
                    .reply(inspection(Some("summary"), false));
                let interrupt = f.call("turn/interrupt").await;
                assert_eq!(
                    interrupt.request["params"],
                    json!({"threadId":"thread","turnId":"summary"})
                );
                interrupt.reply(json!({}));
            })
            .await
            .expect("user close must wake the drain before the periodic check");
            finish_closing_turn(&mut f, &feed).await;
        })
        .await;
}

#[tokio::test]
async fn swarm_graceful_close_recovers_after_coordinator_disconnect() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (id, peer) = f.open_swarm(false).await;
            let feed = f.swarm_feed(&id).await;
            start_closing_turn(&mut f, &peer).await;
            assert_eq!(next(&feed).await["status"], "closing");
            check_closing_turn(&mut f, &peer).await;
            peer.send(CoreResponse::Disconnect).unwrap();
            assert_eq!(next(&feed).await["blockedReason"], "CORE_UNAVAILABLE");
            let recovery = f.swarm_observe().await;
            assert!(!peer.same_channel(&recovery));
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(Some("summary"), false));
            let interrupt = f.call("turn/interrupt").await;
            assert_eq!(interrupt.request["params"]["turnId"], "summary");
            interrupt.reply(json!({}));
            f.call("areal/thread/inspect")
                .await
                .reply(inspection(None, false));
            // 原连接已失效，新连接未绑定工具，不能跨连接 detach。
            assert_eq!(next(&feed).await["state"], "retired");
            assert_eq!(next(&feed).await["status"], "closing");
            assert_eq!(next(&feed).await["status"], "closed");
            assert!(!f.host.swarm_demand(None).unwrap());
        })
        .await;
}
