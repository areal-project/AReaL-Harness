#[path = "adapter_tests.rs"]
mod adapter_tests;
#[path = "native_creation_recovery_tests.rs"]
mod native_creation_recovery_tests;

#[path = "creation_recovery_tests.rs"]
mod creation_recovery_tests;

#[path = "artifact_tests.rs"]
mod artifact_tests;

#[path = "deferred_tests.rs"]
mod deferred_tests;

#[path = "composer_controls_tests.rs"]
mod composer_controls_tests;

#[path = "rapid_send_burst_tests.rs"]
mod rapid_send_burst_tests;

#[path = "queue_tests.rs"]
mod queue_tests;

#[path = "upload_settlement_tests.rs"]
mod upload_settlement_tests;

use super::*;
use areal_local_service::storage;
use areal_protocol::service::{Service, State};
use futures_util::{SinkExt, StreamExt};
use std::os::unix::fs::PermissionsExt;
use tokio::{net::TcpListener, sync::mpsc, task::AbortHandle};
use tokio_tungstenite::tungstenite::Message;

const ORIGINAL_DIGEST: &str = "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd";

#[test]
fn oversized_input_rejection_preserves_its_public_reason() {
    let mut record = json!({"method":"areal/turn/start","operationId":"native-request",
        "admissionState":"rejected","remote":{"method":"session.send","target":{"threadId":"thread"}},
        "error":{"code":-32001,"message":"input exceeds 1 MiB",
            "data":{"reason":"INPUT_LIMIT_EXCEEDED","outcome":{"kind":"rejected"}}}});
    let result = Session::command_view(Some(&record), "original-command");
    assert_eq!(result["admissionState"], "rejected");
    assert_eq!(result["submissionUnknown"], false);
    assert_eq!(result["error"]["code"], "INPUT_LIMIT_EXCEEDED");
    assert_eq!(result["nativeRequestId"], "native-request");
    record["error"]["data"]["reason"] = json!("taskHotStateCapacity");
    assert_eq!(
        Session::command_view(Some(&record), "original-command")["error"]["code"],
        "CAPACITY_EXCEEDED"
    );
}

#[test]
fn unavailable_tool_host_retains_determinate_rejection() {
    let mut record = json!({"method":"areal/turn/start","operationId":"native-request",
        "admissionState":"rejected","remote":{"method":"session.send","target":{"threadId":"thread"}},
        "error":{"code":-32602,"message":"private diagnostic must not be forwarded",
            "data":{"reason":"TOOL_HOST_UNAVAILABLE","outcome":{"kind":"rejected"}}}});
    let unavailable = Session::command_view(Some(&record), "original-command");
    assert_eq!(unavailable["admissionState"], "rejected");
    assert_eq!(unavailable["submissionUnknown"], false);
    assert_eq!(unavailable["error"]["code"], "CAPABILITY_UNAVAILABLE");
    assert_eq!(unavailable["nativeRequestId"], "native-request");
    assert!(!unavailable.to_string().contains("private diagnostic"));
    record["error"]["data"]["reason"] = json!("MODEL_REASONING_EFFORT_UNSUPPORTED");
    let effort = Session::command_view(Some(&record), "original-command");
    assert_eq!(
        effort["error"]["code"],
        "MODEL_REASONING_EFFORT_UNSUPPORTED"
    );
    assert_eq!(
        effort["error"]["message"],
        "当前模型不支持所选思考强度，请改选支持的档位或默认配置"
    );
    assert!(!effort.to_string().contains("private diagnostic"));
    record["error"]["data"]["reason"] = json!("REQUEST_REJECTED");
    assert_eq!(
        Session::command_view(Some(&record), "original-command")["error"]["code"],
        "INVALID_PARAMS"
    );
}

#[test]
fn configuration_rejections_preserve_safe_public_causes() {
    for (reason, expected) in [
        ("CREDENTIAL_UNAVAILABLE", "PROVIDER_CREDENTIAL_REQUIRED"),
        (
            "MODEL_CREDENTIAL_UNAVAILABLE",
            "PROVIDER_CREDENTIAL_REQUIRED",
        ),
        (
            "EXECUTION_CONFIGURATION_UNAVAILABLE",
            "EXECUTION_CONFIGURATION_UNAVAILABLE",
        ),
    ] {
        let record = json!({"method":"areal/turn/start","admissionState":"rejected",
            "remote":{"method":"session.send"},
            "error":{"code":-32602,"message":"private credential details", "data":{"reason":reason}}});
        let result = Session::command_view(Some(&record), "original");
        assert_eq!(result["error"]["code"], expected);
        assert_eq!(result["submissionUnknown"], false);
        assert!(!result.to_string().contains("private credential"));
    }
}

enum CoreResponse {
    Message(Value),
    Disconnect,
}

struct CoreCall {
    request: Value,
    responses: mpsc::UnboundedSender<CoreResponse>,
}
impl CoreCall {
    fn reply(self, result: Value) {
        self.responses
            .send(CoreResponse::Message(
                json!({"id":self.request["id"],"result":result}),
            ))
            .unwrap();
    }
    fn reject(self) {
        self.responses.send(CoreResponse::Message(json!({"id":self.request["id"],"error":{"code":-32009,"message":"original interaction already answered"}}))).unwrap();
    }
    fn invalid(self, message: &str) {
        self.responses
            .send(CoreResponse::Message(
                json!({"id":self.request["id"],"error":{"code":-32602,"message":message}}),
            ))
            .unwrap();
    }
    fn disconnect(self) {
        self.responses.send(CoreResponse::Disconnect).unwrap();
    }
}

struct Fixture {
    root: tempfile::TempDir,
    host: Rc<Host>,
    source: String,
    alias: String,
    calls: mpsc::UnboundedReceiver<CoreCall>,
    server: AbortHandle,
    close: Box<dyn Fn()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        (self.close)();
        self.server.abort();
    }
}
impl Fixture {
    async fn new() -> Self {
        Self::with_write_hook(None).await
    }
    async fn with_write_hook(hook: Option<std::sync::Arc<dyn Fn() + Send + Sync>>) -> Self {
        Self::with_core(hook, None).await
    }
    async fn with_core(
        hook: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
        blob_http: Option<mpsc::UnboundedSender<tokio::net::TcpStream>>,
    ) -> Self {
        Self::with_server(hook, blob_http, None).await
    }
    async fn with_server(
        hook: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
        blob_http: Option<mpsc::UnboundedSender<tokio::net::TcpStream>>,
        engine: Option<std::sync::Arc<areal_engine::Engine>>,
    ) -> Self {
        Self::with_server_in(tempfile::tempdir().unwrap(), hook, blob_http, engine).await
    }
    async fn with_server_in(
        root: tempfile::TempDir,
        hook: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
        blob_http: Option<mpsc::UnboundedSender<tokio::net::TcpStream>>,
        engine: Option<std::sync::Arc<areal_engine::Engine>>,
    ) -> Self {
        let mut host = crate::server::schedules::tests::fixture(root.path());
        Rc::get_mut(&mut host.registry).unwrap().vault =
            crate::vault::Vault::isolated_files(&host.home);
        let source = crate::workbench_owner::Source {
            profile: root.path().join("profile"),
            core_home: root.path().join("legacy-core"),
            legacy_service_home: root.path().join("legacy-service"),
        };
        storage::private_dir(&source.profile).unwrap();
        storage::private_dir(&source.core_home).unwrap();

        host.registry.register_fixture(&source);
        let source = host.registry.source(source, &[]).unwrap()["sourceId"]
            .as_str()
            .unwrap()
            .to_owned();
        let registration = host.slots.borrow()["project"].registration.clone();
        let launch_dir = host
            .home
            .join("host/launch")
            .join(storage::digest(b"project"));
        storage::private_dir(&launch_dir).unwrap();
        storage::write(
            &launch_dir.join("inputs.json"),
            &crate::LaunchInputs {
                workspace: registration.workspace.clone(),
                cwd: registration.workspace.clone(),
                config_home: host.home.clone(),
                homedir: None,
                config_path: None,
                deployment_path: None,
                schedule_preparation: None,
                environment: Default::default(),
                credential_names: vec![],
                options: Default::default(),
            },
        )
        .unwrap();
        let alias = host
            .registry
            .remote_projects(&source, &[registration])
            .unwrap()
            .remove(0);
        let identity = base64::engine::general_purpose::STANDARD.encode(
            libp2p_identity::Keypair::ed25519_from_bytes([9u8; 32])
                .unwrap()
                .to_protobuf_encoding()
                .unwrap(),
        );
        let config = json!({"identity":identity,"directEnabled":true,"deviceGrants":[
            {"devicePeerId":"a","status":"active","revision":1,"projectIds":[alias],"capabilities":["observe","answer","submit"]},
            {"devicePeerId":"b","status":"active","revision":1,"projectIds":[alias],"capabilities":["observe","answer","submit"]}
        ]});
        host.remote
            .dispatch(
                "remote.acquire",
                json!({"sourceId":source}),
                "fixture",
                &host.identity.generation,
                &host.registry,
                std::slice::from_ref(&alias),
            )
            .unwrap();
        host.remote.dispatch("remote.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"expectedRevision":0,"sourceId":source,"config":config}), "fixture", &host.identity.generation, &host.registry, std::slice::from_ref(&alias)).unwrap();
        host.remote.disconnect("fixture");
        host.remote.handoff(json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation,"sourceId":source,"expectedRevision":1}), &host.identity, &host.registry).unwrap();
        *host.gateway.generation.borrow_mut() = "gateway".into();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("ws://{}/", listener.local_addr().unwrap());
        let (incoming, calls) = mpsc::unbounded_channel();
        let server = tokio::task::spawn_local(async move {
            if let Some(engine) = engine {
                areal_app_server::serve(listener, engine, tokio_util::sync::CancellationToken::new()).await.unwrap();
                return;
            }
            let mut connections = tokio::task::JoinSet::new();
            let mut connected = false;
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                if connected && let Some(http) = &blob_http {
                    http.send(stream).unwrap();
                    continue;
                }
                connected = true;
                let incoming = incoming.clone();
                connections.spawn_local(async move {
                    let socket = tokio_tungstenite::accept_hdr_async(stream,
                        OwnerHeaders).await.unwrap();
                    let (mut writer, mut reader) = socket.split();
                    let (responses, mut outgoing) = mpsc::unbounded_channel();
                    loop {
                        tokio::select! {
                            response = outgoing.recv() => match response {
                                Some(CoreResponse::Message(value)) => {
                                    if writer.send(Message::Text(value.to_string().into())).await.is_err() { break; }
                                }
                                Some(CoreResponse::Disconnect) | None => {
                                    let _ = writer.close().await;
                                    break;
                                }
                            },
                            message = reader.next() => {
                                let Some(Ok(Message::Text(text))) = message else { break; };
                                let request: Value = serde_json::from_str(&text).unwrap();
                                if request["method"] == "initialized" { continue; }
                                if request["method"] == "initialize" || request["method"] == "areal/subscription/remove" {
                                    writer.send(Message::Text(json!({"id":request["id"],"result":{}}).to_string().into())).await.unwrap();
                                    continue;
                                }
                                if incoming.send(CoreCall { request, responses: responses.clone() }).is_err() { break; }
                            }
                        }
                    }
                });
            }
        }).abort_handle();
        Rc::get_mut(&mut host.registry).unwrap().vault.before_write = hook;
        let host = Rc::new(host);
        let service = Self::service(&host, endpoint);
        let close = host
            .schedules
            .connections
            .connect_test_core(host.clone(), "project", service)
            .await
            .unwrap();
        Self {
            root,
            host,
            source,
            alias,
            calls,
            server,
            close,
        }
    }
    fn service(host: &Host, endpoint: String) -> Service {
        let registration = host.slots.borrow()["project"].registration.clone();
        let service = Service {
            identity: areal_protocol::service::Identity {
                protocol_version: 1,
                service_id: "original-service".into(),
                generation: "core-generation".into(),
                workspace: registration.workspace,
                data_dir: registration.data_dir,
                config_fingerprint: "fixture".into(),
            },
            owner: Some(host.owner()),
            endpoint,
            web_url: String::new(),
            auth_file: host.home.join("core-auth.json"),
            log_file: host.home.join("core.log"),
            host_pid: 1,
            core_pid: 2,
            state: State::Ready,
        };
        storage::write(
            &service.auth_file,
            &json!({"principals":[{"id":"desktop-owner","token":"original-owner-token"}]}),
        )
        .unwrap();
        let mut slots = host.slots.borrow_mut();
        let slot = slots.get_mut("project").unwrap();
        slot.service = Some(service.clone());
        slot.state = "ready".into();
        service
    }
    async fn reconnect(&mut self) {
        let service = self.host.slots.borrow()["project"].service.clone().unwrap();
        self.close = self
            .host
            .schedules
            .connections
            .connect_test_core(self.host.clone(), "project", service)
            .await
            .unwrap();
    }
    fn session(&self, peer: &str) -> Session {
        let snapshot = self.host.remote.snapshot(&self.host.registry).unwrap();
        Session {
            host: self.host.clone(),
            peer: peer.into(),
            grant: gateway_owner::grant(&snapshot["config"], peer).unwrap(),
            generation: "gateway".into(),
            connection: uuid::Uuid::new_v4().to_string(),
            host_peer: wire::Identity::from_base64(
                snapshot["config"]["identity"].as_str().unwrap(),
            )
            .unwrap()
            .peer()
            .to_string(),
            transport: gateway_owner::transport_key(
                &snapshot["config"],
                gateway_owner::TransportKind::Direct,
            ),
            kind: gateway_owner::TransportKind::Direct,
            source_id: self.source.clone(),
            viewer: None,
            shell: None,
            gui_read: false,
            domains_v1: false,
            domain_watches: crate::domains::watch::DomainWatchFeed::new(),
            swarm_feed: Default::default(),
            swarm_v1: false,
            gui_write: false,
            capabilities_v1: false,
            catalog_v1: false,
            deferred_send: false,
            adapter_subscriptions: Default::default(),
            session_open_auto: false,
            activation_errors: false,
            conversation_text_append: false,
            local: false,
            browser_device: None,
            uploads: Default::default(),
            download: None,
            token_key: [7; 32],
        }
    }
    fn grant(&self, peer: &str, mutate: impl FnOnce(&mut Value)) {
        let snapshot = self.host.remote.snapshot(&self.host.registry).unwrap();
        let mut config = snapshot["config"].clone();
        let grant = config["deviceGrants"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|grant| grant["devicePeerId"] == peer)
            .unwrap();
        mutate(grant);
        self.host.remote.dispatch("remote.gateway.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":self.host.identity.generation,"expectedRevision":snapshot["revision"],"sourceId":self.source,"config":config}), "fixture", &self.host.identity.generation, &self.host.registry, std::slice::from_ref(&self.alias)).unwrap();
    }
    async fn workspace_admission(&mut self) {
        let root = self.host.slots.borrow()["project"]
            .registration
            .workspace
            .clone();
        let thread = self.call("thread/read").await;
        assert_eq!(
            thread.request["params"],
            json!({"threadId":"thread","includeTurns":false})
        );
        thread.reply(json!({"thread":{"id":"thread","sessionId":"thread","cwd":root,"desktop":{"configuration":{"options":{}}}}}));
        let catalog = self.call("areal/task/list").await;
        assert_eq!(catalog.request["params"]["limit"], 100);
        catalog.reply(json!({"data":[],"nextCursor":null,"hasMore":false}));
    }
    async fn call(&mut self, method: &str) -> CoreCall {
        let call = tokio::time::timeout(Duration::from_secs(5), self.calls.recv())
            .await
            .unwrap_or_else(|_| panic!("Core peer did not receive {method}"))
            .unwrap();
        assert_eq!(call.request["method"], method);
        call
    }
    fn request(&self, method: &str, params: Value, command: Option<&str>) -> Value {
        let mut request = json!({"id":uuid::Uuid::new_v4().to_string(),"method":method,"params":params,"context":{"projectId":self.alias}});
        if let Some(command) = command {
            request["commandId"] = json!(command);
            request["context"]["gatewayGeneration"] = json!("gateway");
            request["context"]["grantRevision"] = json!(1);
            request["context"]["serviceGeneration"] = json!("core-generation");
        }
        request
    }
    fn native_read_request(&self, method: &str, params: Value) -> Value {
        let mut request = self.request(method, params, None);
        request["context"]["projectId"] = json!("project");
        request
    }
    fn item(status: &str) -> Value {
        json!({"threadId":"thread","turnId":"turn","requestId":"interaction","kind":"approval","status":status,"expiresAt":4_000_000_000u64,"argumentsDigest":ORIGINAL_DIGEST,"tool":"fs_create","generation":1,"effectiveArguments":{"path":"original.txt","text":"original"},"effectivePermissions":[]})
    }
    fn target() -> Value {
        json!({"threadId":"thread","turnId":"turn","interactionId":"interaction"})
    }
    fn capabilities() -> Value {
        json!({"features":{"atomicObserveOwnership":true,"turnStartAdmissionGuard":true,"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch"}}},"methods":["areal/thread/configure","areal/turn/start","areal/request/read"]})
    }
    fn idle_thread(revision: u64) -> Value {
        json!({"thread":{"id":"thread","status":{"type":"idle"},"turns":[{"id":"turn","status":"completed","items":[]}],"desktop":{"configuration":{"revision":revision}}},"ownership":{"kind":"ordinary"}})
    }
    fn answer(&self, token: Value, command: &str) -> Value {
        let mut params = Self::target();
        params["argumentsDigest"] = json!(ORIGINAL_DIGEST);
        params["decision"] = json!("allowOnce");
        params["reviewToken"] = token;
        self.request("interaction.respond", params, Some(command))
    }
    async fn review(&mut self, mut session: Session) -> (Session, Value) {
        let request = self.request("attention.read", Self::target(), None);
        let reading = tokio::task::spawn_local(async move {
            let result = session.request(&request).await.unwrap();
            (session, result)
        });
        self.call("areal/interaction/list")
            .await
            .reply(json!({"data":[Self::item("pending")]}));
        let (session, detail) = reading.await.unwrap();
        assert_eq!(detail["complete"], true);
        (session, detail["reviewToken"].clone())
    }
    fn dispatch(
        mut session: Session,
        request: Value,
    ) -> tokio::task::JoinHandle<(Session, Result<Value>)> {
        tokio::task::spawn_local(async move {
            let result = session.request(&request).await;
            (session, result)
        })
    }
}

#[tokio::test(flavor = "current_thread")]
async fn lost_core_response_keeps_original_unknown_without_replay_or_cross_device_leak() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let (session, token) = f.review(f.session("a")).await;
        let command = uuid::Uuid::new_v4().to_string();
        let request = f.answer(token, &command);
        let answering = Fixture::dispatch(session, request.clone());
        f.call("areal/interaction/list").await.reply(json!({"data":[Fixture::item("pending")]}));
        let call = f.call("areal/interaction/respond").await;
        assert_eq!(call.request["params"], json!({"threadId":"thread","turnId":"turn","requestId":"interaction","decision":"allowOnce","argumentsDigest":ORIGINAL_DIGEST}));
        call.disconnect();
        let (session, result) = answering.await.unwrap();
        let original = result.unwrap();
        assert_eq!(original["admissionState"], "unknown");
        assert!(original.get("receipt").is_none());
        assert_eq!(original["submissionUnknown"], true);
        f.reconnect().await;
        for request in [request, f.request("command.read", json!({"commandId":command}), None)] {
            let reading = Fixture::dispatch(f.session("a"), request);
            f.call("areal/interaction/list").await.reply(json!({"data":[Fixture::item("answered")]}));
            let (_, result) = reading.await.unwrap();
            let result = result.unwrap();
            assert_eq!(result["admissionState"], "unknown");
            assert_eq!(result["operationId"], original["operationId"]);
            assert_eq!(result["observedState"]["status"], "answered");
            assert_eq!(result["observedState"]["provesCommandAdmission"], false);
            assert!(result.get("receipt").is_none());
        }
        let mut other = f.session("b");
        assert_eq!(other.request(&f.request("command.read", json!({"commandId":command}), None)).await.unwrap()["admissionState"], "notFound");
        f.grant("a", |grant| grant["capabilities"] = json!(["observe"]));
        let mut session = session;
        assert_eq!(session.request(&f.request("command.read", json!({"commandId":command}), None)).await.unwrap_err().to_string(), "FORBIDDEN");
        assert!(f.calls.try_recv().is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn two_preflighted_devices_keep_distinct_original_outcomes_and_one_core_answer() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (a, token_a) = f.review(f.session("a")).await;
            let (b, token_b) = f.review(f.session("b")).await;
            let command_a = uuid::Uuid::new_v4().to_string();
            let command_b = uuid::Uuid::new_v4().to_string();
            let mut one = Fixture::dispatch(a, f.answer(token_a, &command_a));
            let mut two = Fixture::dispatch(b, f.answer(token_b, &command_b));
            let preflight_a = f.call("areal/interaction/list").await;
            let preflight_b = f.call("areal/interaction/list").await;
            preflight_a.reply(json!({"data":[Fixture::item("pending")]}));
            preflight_b.reply(json!({"data":[Fixture::item("pending")]}));
            let first = f.call("areal/interaction/respond").await;
            let second = tokio::select! {
                call = f.call("areal/interaction/respond") => call,
                done = &mut one => panic!("first original command returned before both Core dispatches: {:?}", done.unwrap().1),
                done = &mut two => panic!("second original command returned before both Core dispatches: {:?}", done.unwrap().1),
            };
            assert_eq!(first.request["params"], second.request["params"]);
            first.reply(json!({"answered":true,"requestId":"interaction"}));
            second.reject();
            for _ in 0..2 {
                f.call("areal/interaction/list")
                    .await
                    .reply(json!({"data":[Fixture::item("answered")]}));
            }
            let (mut a, one) = one.await.unwrap();
            let (_, two) = two.await.unwrap();
            let one = one.unwrap();
            let two = two.unwrap();
            assert_eq!(one["commandId"], command_a);
            assert_eq!(two["commandId"], command_b);
            for result in [&one, &two] {
                assert_eq!(result["target"]["threadId"], "thread");
                assert_eq!(result["target"]["turnId"], "turn");
                assert_eq!(result["target"]["interactionId"], "interaction");
                assert_eq!(result["target"]["argumentsDigest"], ORIGINAL_DIGEST);
            }
            let mut states = [
                one["admissionState"].as_str().unwrap(),
                two["admissionState"].as_str().unwrap(),
            ];
            states.sort();
            assert_eq!(states, ["accepted", "rejected"]);
            assert_ne!(one["operationId"], two["operationId"]);
            let rejected = if one["admissionState"] == "rejected" {
                &one
            } else {
                &two
            };
            assert_eq!(rejected["error"]["code"], "TARGET_CHANGED");
            assert_eq!(
                a.request(&f.request("command.read", json!({"commandId":command_b}), None))
                    .await
                    .unwrap()["admissionState"],
                "notFound"
            );
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn delayed_duplicate_preflight_returns_original_durable_outcome_without_dispatch() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (a, token) = f.review(f.session("a")).await;
            let (second, second_token) = f.review(f.session("a")).await;
            let command = uuid::Uuid::new_v4().to_string();
            let request = f.answer(token, &command);
            let delayed = Fixture::dispatch(a, request.clone());
            let held = f.call("areal/interaction/list").await;
            let first = Fixture::dispatch(second, f.answer(second_token, &command));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("pending")]}));
            f.call("areal/interaction/respond")
                .await
                .reply(json!({"answered":true,"requestId":"interaction"}));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("answered")]}));
            let (_, accepted) = first.await.unwrap();
            let accepted = accepted.unwrap();
            assert_eq!(accepted["admissionState"], "accepted");
            held.reply(json!({"data":[Fixture::item("pending")]}));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("answered")]}));
            let (_, duplicate) = delayed.await.unwrap();
            assert_eq!(duplicate.unwrap(), accepted);
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn detail_and_original_command_observation_fence_final_grant_and_service_identity() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for mode in ["revoke", "generation"] {
                let mut f = Fixture::new().await;
                let reading = Fixture::dispatch(
                    f.session("a"),
                    f.request("attention.read", Fixture::target(), None),
                );
                let held = f.call("areal/interaction/list").await;
                if mode == "revoke" {
                    f.grant("a", |grant| grant["status"] = json!("revoked"));
                } else {
                    f.host
                        .slots
                        .borrow_mut()
                        .get_mut("project")
                        .unwrap()
                        .service
                        .as_mut()
                        .unwrap()
                        .identity
                        .generation = "replacement".into();
                }
                held.reply(json!({"data":[Fixture::item("pending")]}));
                let (_, result) = reading.await.unwrap();
                assert!(result.is_err(), "{mode}");
                assert!(
                    f.host.journal.native_snapshot("project").await.unwrap().1["pending"]
                        .as_array()
                        .unwrap()
                        .is_empty()
                );
            }
            for mode in ["capability", "generation"] {
                let mut f = Fixture::new().await;
                let (session, token) = f.review(f.session("a")).await;
                let command = uuid::Uuid::new_v4().to_string();
                let answering = Fixture::dispatch(session, f.answer(token, &command));
                f.call("areal/interaction/list")
                    .await
                    .reply(json!({"data":[Fixture::item("pending")]}));
                f.call("areal/interaction/respond")
                    .await
                    .reply(json!({"answered":true}));
                f.call("areal/interaction/list")
                    .await
                    .reply(json!({"data":[Fixture::item("answered")]}));
                let (session, accepted) = answering.await.unwrap();
                assert_eq!(accepted.unwrap()["admissionState"], "accepted");
                let reading = Fixture::dispatch(
                    session,
                    f.request("command.read", json!({"commandId":command}), None),
                );
                let held = f.call("areal/interaction/list").await;
                if mode == "capability" {
                    f.grant("a", |grant| grant["capabilities"] = json!(["observe"]));
                } else {
                    f.host
                        .slots
                        .borrow_mut()
                        .get_mut("project")
                        .unwrap()
                        .service
                        .as_mut()
                        .unwrap()
                        .identity
                        .generation = "replacement".into();
                }
                held.reply(json!({"data":[Fixture::item("answered")]}));
                let (_, result) = reading.await.unwrap();
                assert!(result.is_err(), "{mode}");
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn revocation_during_preflight_prevents_dispatch_and_after_dispatch_preserves_receipt() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (session, token) = f.review(f.session("a")).await;
            let command = uuid::Uuid::new_v4().to_string();
            let answering = Fixture::dispatch(session, f.answer(token, &command));
            let held = f.call("areal/interaction/list").await;
            f.grant("a", |grant| grant["status"] = json!("revoked"));
            held.reply(json!({"data":[Fixture::item("pending")]}));
            assert_eq!(
                answering.await.unwrap().1.unwrap_err().to_string(),
                "GRANT_CHANGED"
            );
            assert!(f.calls.try_recv().is_err());
            assert!(
                f.host.journal.native_snapshot("project").await.unwrap().1["pending"]
                    .as_array()
                    .unwrap()
                    .is_empty()
            );
            f.grant("a", |grant| grant["status"] = json!("active"));
            let (session, token) = f.review(f.session("a")).await;
            let command = uuid::Uuid::new_v4().to_string();
            let answering = Fixture::dispatch(session, f.answer(token, &command));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("pending")]}));
            let held = f.call("areal/interaction/respond").await;
            f.grant("a", |grant| grant["status"] = json!("revoked"));
            held.reply(json!({"answered":true,"requestId":"interaction"}));
            assert_eq!(
                answering.await.unwrap().1.unwrap_err().to_string(),
                "GRANT_CHANGED"
            );
            f.grant("a", |grant| grant["status"] = json!("active"));
            let reading = Fixture::dispatch(
                f.session("a"),
                f.request("command.read", json!({"commandId":command}), None),
            );
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("answered")]}));
            let recovered = reading.await.unwrap().1.unwrap();
            assert_eq!(recovered["admissionState"], "accepted");
            assert_eq!(recovered["receipt"]["requestId"], "interaction");
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn lost_outcome_write_stays_unknown_after_same_home_owner_reconstruction() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (session, token) = f.review(f.session("a")).await;
            let command = uuid::Uuid::new_v4().to_string();
            let request = f.answer(token, &command);
            let answering = Fixture::dispatch(session, request.clone());
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("pending")]}));
            let held = f.call("areal/interaction/respond").await;
            let (revision, pending) = f.host.journal.native_snapshot("project").await.unwrap();
            assert_eq!(pending["pending"].as_array().unwrap().len(), 1);
            let operation = pending["pending"][0]["operationId"].clone();
            crate::journal::FAIL_RECORD_WRITES.with(|fail| fail.set(true));
            held.reply(json!({"answered":true,"requestId":"interaction"}));
            let (_, result) = answering.await.unwrap();
            crate::journal::FAIL_RECORD_WRITES.with(|fail| fail.set(false));
            assert!(result.is_err());
            assert_eq!(
                f.host.journal.native_snapshot("project").await.unwrap(),
                (revision, pending)
            );
            let service = f.host.slots.borrow()["project"].service.clone().unwrap();
            (f.close)();
            let old_host = Rc::downgrade(&f.host);
            let mut restarted = crate::server::schedules::tests::fixture(f.root.path());
            Rc::get_mut(&mut restarted.registry).unwrap().vault =
                crate::vault::Vault::isolated_files(&restarted.home);
            assert!(restarted.remote.snapshot(&restarted.registry).is_err());
            restarted
                .remote
                .snapshot_async(&restarted.registry)
                .await
                .unwrap();
            *restarted.gateway.generation.borrow_mut() = "gateway".into();
            {
                let mut slots = restarted.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.service = Some(service.clone());
                slot.state = "ready".into();
            }
            f.host = Rc::new(restarted);
            f.close = f
                .host
                .schedules
                .connections
                .connect_test_core(f.host.clone(), "project", service)
                .await
                .unwrap();
            tokio::task::yield_now().await;
            assert!(old_host.upgrade().is_none());
            for request in [
                request,
                f.request("command.read", json!({"commandId":command}), None),
            ] {
                let reading = Fixture::dispatch(f.session("a"), request);
                f.call("areal/interaction/list")
                    .await
                    .reply(json!({"data":[Fixture::item("answered")]}));
                let (_, result) = reading.await.unwrap();
                let result = result.unwrap();
                assert_eq!(result["admissionState"], "unknown");
                assert_eq!(result["operationId"], operation);
                assert_eq!(result["observedState"]["provesCommandAdmission"], false);
                assert!(result.get("receipt").is_none());
            }
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn create_pending_write_failure_prevents_core_mutation() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let command = uuid::Uuid::new_v4().to_string();
        let creating = Fixture::dispatch(f.session("a"), f.request("session.create", json!({}), Some(&command)));
        let caps = f.call("areal/capabilities").await;
        let before = f.host.journal.native_snapshot("project").await.unwrap();
        crate::journal::FAIL_RECORD_WRITES.with(|fail| fail.set(true));
        caps.reply(json!({"features":{"threadStartAdmissionGuard":true,"permissionPresets":true,"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch","coreInstanceId":"instance"}}},"methods":["areal/thread/start","areal/request/read"]}));
        let (_, result) = creating.await.unwrap();
        crate::journal::FAIL_RECORD_WRITES.with(|fail| fail.set(false));
        assert!(result.unwrap_err().chain().any(|error| error.downcast_ref::<std::io::Error>().is_some_and(|error| error.kind() == std::io::ErrorKind::PermissionDenied)));
        assert_eq!(f.host.journal.native_snapshot("project").await.unwrap(), before);
        assert!(f.calls.try_recv().is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn create_lost_outcome_recovers_original_receipt_after_owner_reconstruction() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let command = uuid::Uuid::new_v4().to_string();
        let request = f.request("session.create", json!({}), Some(&command));
        let mut creating = Fixture::dispatch(f.session("a"), request.clone());
        f.call("areal/capabilities").await.reply(json!({"features":{"threadStartAdmissionGuard":true,"permissionPresets":true,"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"11111111-1111-4111-8111-111111111111","coreInstanceId":"22222222-2222-4222-8222-222222222222"}}},"methods":["areal/thread/start","areal/request/read"]}));
        let held = tokio::select! {
            call = f.call("areal/thread/start") => call,
            done = &mut creating => panic!("creation ended before dispatch: {:?}", done.unwrap().1),
        };
        let (revision, pending) = f.host.journal.native_snapshot("project").await.unwrap();
        let record = &pending["pending"][0];
        let operation = record["operationId"].clone();
        assert_eq!(held.request["params"]["requestId"], operation);
        let digest = record["nativeDigest"].clone();
        crate::journal::FAIL_RECORD_WRITES.with(|fail| fail.set(true));
        held.reply(json!({"thread":{"id":"created-thread"}}));
        let (_, result) = creating.await.unwrap();
        crate::journal::FAIL_RECORD_WRITES.with(|fail| fail.set(false));
        let unknown = result.unwrap();
        assert_eq!(unknown["commandId"], command);
        assert_eq!(unknown["operationId"], operation);
        assert_eq!(unknown["admissionState"], "unknown");
        assert_eq!(unknown["submissionUnknown"], true);
        assert!(unknown.get("threadId").is_none());
        assert!(unknown.get("receipt").is_none());
        assert_eq!(f.host.journal.native_snapshot("project").await.unwrap(), (revision, pending));
        let service = f.host.slots.borrow()["project"].service.clone().unwrap();
        (f.close)();
        let old_host = Rc::downgrade(&f.host);
        let mut restarted = crate::server::schedules::tests::fixture(f.root.path());
        Rc::get_mut(&mut restarted.registry).unwrap().vault = crate::vault::Vault::isolated_files(&restarted.home);
        assert!(restarted.remote.snapshot(&restarted.registry).is_err());
        restarted.remote.snapshot_async(&restarted.registry).await.unwrap();
        *restarted.gateway.generation.borrow_mut() = "gateway".into();
        {
            let mut slots = restarted.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.service = Some(service.clone());
            slot.state = "ready".into();
        }
        f.host = Rc::new(restarted);
        f.close = f.host.schedules.connections.connect_test_core(f.host.clone(), "project", service).await.unwrap();
        tokio::task::yield_now().await;
        assert!(old_host.upgrade().is_none());
        let reading = Fixture::dispatch(f.session("a"), f.request("command.read", json!({"commandId":command}), None));
        f.call("areal/capabilities").await.reply(json!({"features":{"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"11111111-1111-4111-8111-111111111111","coreInstanceId":"22222222-2222-4222-8222-222222222222"}}}}));
        let query = f.call("areal/request/read").await;
        assert_eq!(query.request["params"], json!({"requestId":operation,"creationAdmission":{"identity":"store","journalEpoch":"11111111-1111-4111-8111-111111111111","coreInstanceId":"22222222-2222-4222-8222-222222222222"}}));
        query.reply(json!({"data":[{"requestId":operation,"method":"areal/thread/start","digest":digest,"identity":"store","status":"completed","threadId":"created-thread","operation":{"requestId":operation,"method":"areal/thread/start","target":{"kind":"thread","threadId":"created-thread"}}}]}));
        let (_, recovered) = reading.await.unwrap();
        let recovered = recovered.unwrap();
        assert_eq!(recovered["commandId"], command);
        assert_eq!(recovered["operationId"], operation);
        assert_eq!(recovered["admissionState"], "accepted");
        assert_eq!(recovered["receipt"]["threadId"], "created-thread");
        let (_, duplicate) = Fixture::dispatch(f.session("a"), request).await.unwrap();
        assert_eq!(duplicate.unwrap(), recovered);
        assert!(f.calls.try_recv().is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn stop_lost_response_keeps_original_unknown_without_redispatch() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        f.grant("a", |grant| grant["capabilities"] = json!(["observe", "answer", "submit", "interrupt"]));
        let command = uuid::Uuid::new_v4().to_string();
        let request = f.request("turn.stop", json!({"threadId":"thread","expectedTurnId":"turn"}), Some(&command));
        let stopping = Fixture::dispatch(f.session("a"), request.clone());
        f.call("areal/capabilities").await.reply(json!({"features":{"turnInterruptAdmissionGuard":true,"atomicObserveOwnership":true},"methods":["turn/interrupt"]}));
        f.call("areal/thread/observe").await.reply(json!({"thread":{"id":"thread","status":{"type":"active"},"turns":[{"id":"turn","status":"inProgress","items":[]}]},"ownership":{"kind":"ordinary"}}));
        let interrupt = f.call("turn/interrupt").await;
        assert_eq!(interrupt.request["params"], json!({"threadId":"thread","turnId":"turn","admissionGuard":{"ordinarySession":true}}));
        interrupt.disconnect();
        let (_, result) = stopping.await.unwrap();
        let original = result.unwrap();
        assert_eq!(original["admissionState"], "unknown");
        f.reconnect().await;
        for request in [request, f.request("command.read", json!({"commandId":command}), None)] {
            let (_, result) = Fixture::dispatch(f.session("a"), request).await.unwrap();
            let result = result.unwrap();
            assert_eq!(result["admissionState"], "unknown");
            assert_eq!(result["commandId"], command);
            assert_eq!(result["operationId"], original["operationId"]);
        }
        assert!(f.calls.try_recv().is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn unknown_original_answer_allows_settled_ordinary_operations_but_not_unknown_submission() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let (session, token) = f.review(f.session("a")).await;
        let command = uuid::Uuid::new_v4().to_string();
        let answering = Fixture::dispatch(session, f.answer(token, &command));
        f.call("areal/interaction/list").await.reply(json!({"data":[Fixture::item("pending")]}));
        f.call("areal/interaction/respond").await.disconnect();
        let (session, unknown) = answering.await.unwrap();
        let original = unknown.unwrap();
        assert_eq!(original["admissionState"], "unknown");
        f.reconnect().await;
        let configure = f.request("session.control", json!({"threadId":"thread","operation":"configure","expectedRevision":1,"values":{"model":{"providerId":"fixture","modelId":"fixture"}}}), Some(&uuid::Uuid::new_v4().to_string()));
        let configuring = Fixture::dispatch(session, configure);
        let mut caps = Fixture::capabilities();
        caps["features"]["turnEnqueueAdmissionGuard"] = json!(true);
        caps["methods"].as_array_mut().unwrap().push(json!("areal/turn/enqueue"));
        f.call("areal/capabilities").await.reply(caps);
        f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
        f.call("areal/thread/inspect").await.reply(json!({"configuration":{"revision":1}}));
        let configuration = f.call("areal/thread/configure").await;
        assert_eq!(configuration.request["params"]["threadId"], "thread");
        assert_eq!(configuration.request["params"]["expectedRevision"], 1);
        configuration.reply(json!({"revision":2}));
        let (session, configured) = configuring.await.unwrap();
        assert_eq!(configured.unwrap()["admissionState"], "accepted");
        let send = f.request("session.send", json!({"threadId":"thread","expectedConfigRevision":2,"text":"later"}), Some(&uuid::Uuid::new_v4().to_string()));
        let sending = Fixture::dispatch(session, send);
        f.call("areal/thread/observe").await.reply(Fixture::idle_thread(2));
        f.workspace_admission().await;
        let turn = f.call("areal/turn/start").await;
        assert_eq!(turn.request["params"]["threadId"], "thread");
        assert_eq!(turn.request["params"]["input"], json!([{"type":"text","text":"later","text_elements":[]}]));
        turn.reply(json!({"turn":{"id":"later-turn"}}));
        let (session, sent) = sending.await.unwrap();
        let sent = sent.unwrap();
        assert_eq!(sent["admissionState"], "accepted");
        assert_eq!(sent["turnId"], "later-turn");
        // 客户端不指定立即发还是排队：Host 看到有进行中的轮次，就排到这一轮后面。
        let queued = f.request("session.send", json!({"threadId":"thread","expectedConfigRevision":2,"text":"while busy"}), Some(&uuid::Uuid::new_v4().to_string()));
        let queueing = Fixture::dispatch(session, queued);
        f.call("areal/thread/observe").await.reply(json!({"thread":{"id":"thread","status":{"type":"active"},"turns":[{"id":"busy","status":"inProgress","items":[]}],"desktop":{"configuration":{"revision":2}}},"ownership":{"kind":"ordinary"}}));
        f.workspace_admission().await;
        let enqueue = f.call("areal/turn/enqueue").await;
        assert_eq!(enqueue.request["params"]["admissionGuard"]["expectedTurnId"], "busy");
        enqueue.reply(json!({"queueItemId":"queued-item"}));
        let (session, queued) = queueing.await.unwrap();
        let queued = queued.unwrap();
        assert_eq!(queued["admissionState"], "accepted");
        assert_eq!(queued["receipt"]["queueItemId"], "queued-item");
        let reading = Fixture::dispatch(session, f.request("command.read", json!({"commandId":command}), None));
        f.call("areal/interaction/list").await.reply(json!({"data":[Fixture::item("answered")]}));
        let (session, recovered) = reading.await.unwrap();
        let recovered = recovered.unwrap();
        assert_eq!(recovered["operationId"], original["operationId"]);
        assert_eq!(recovered["admissionState"], "unknown");
        let ordinary = f.request("session.send", json!({"threadId":"thread","expectedConfigRevision":2,"text":"unresolved"}), Some(&uuid::Uuid::new_v4().to_string()));
        let sending = Fixture::dispatch(session, ordinary);
        f.call("areal/thread/observe").await.reply(Fixture::idle_thread(2));
        f.workspace_admission().await;
        f.call("areal/turn/start").await.disconnect();
        let (session, unresolved) = sending.await.unwrap();
        assert_eq!(unresolved.unwrap()["admissionState"], "unknown");
        f.reconnect().await;
        let next = f.request("session.send", json!({"threadId":"thread","expectedConfigRevision":2,"text":"blocked"}), Some(&uuid::Uuid::new_v4().to_string()));
        let sending = Fixture::dispatch(session, next);
        f.call("areal/capabilities").await.reply(Fixture::capabilities());
        f.call("areal/thread/observe").await.reply(Fixture::idle_thread(2));
        assert_eq!(sending.await.unwrap().1.unwrap_err().to_string(), "SUBMISSION_UNKNOWN");
        assert!(f.calls.try_recv().is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn rc07_approval_digest_mismatch_is_target_changed_before_journal_admission() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let (session, token) = f.review(f.session("a")).await;
            let before = f.host.journal.native_snapshot("project").await.unwrap();
            let mut request = f.answer(token, &uuid::Uuid::new_v4().to_string());
            request["params"]["argumentsDigest"] = json!("f".repeat(64));
            let answering = Fixture::dispatch(session, request);
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("pending")]}));
            assert_eq!(
                answering.await.unwrap().1.unwrap_err().to_string(),
                "TARGET_CHANGED"
            );
            assert_eq!(
                f.host.journal.native_snapshot("project").await.unwrap(),
                before
            );
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn rc07_questions_require_exact_keys_options_and_utf8_budget_before_admission() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut question = Fixture::item("pending");
            question["kind"] = json!("question");
            question["argumentsDigest"] = Value::Null;
            question["questions"] = json!([
                {"id":"choice","title":"Pick","options":["a","b"],"allowFreeText":false},
                {"id":"text","title":"Explain","options":[],"allowFreeText":true}
            ]);
            let reading = Fixture::dispatch(
                f.session("a"),
                f.request("attention.read", Fixture::target(), None),
            );
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[question]}));
            let (mut session, detail) = reading.await.unwrap();
            let token = detail.unwrap()["reviewToken"].clone();
            let before = f.host.journal.native_snapshot("project").await.unwrap();
            for answers in [
                json!({"choice":"a"}),
                json!({"choice":"a","text":"ok","extra":"bad"}),
                json!({"choice":"other","text":"ok"}),
                json!({"choice":"a","text":"界".repeat(1365)+"ab"}),
            ] {
                let mut params = Fixture::target();
                params["answers"] = answers;
                params["reviewToken"] = token.clone();
                let request = f.request(
                    "interaction.respond",
                    params,
                    Some(&uuid::Uuid::new_v4().to_string()),
                );
                let mut answering = Fixture::dispatch(session, request);
                let completed = tokio::select! {
                    result = &mut answering => result.unwrap(),
                    call = f.calls.recv() => {
                        let call = call.unwrap();
                        assert_eq!(call.request["method"], "areal/interaction/list");
                        call.reply(json!({"data":[question]}));
                        tokio::select! {
                            result = &mut answering => result.unwrap(),
                            call = f.calls.recv() => {
                                let call = call.unwrap();
                                assert_eq!(call.request["method"], "areal/interaction/respond");
                                call.invalid("answers do not match the questions");
                                f.call("areal/interaction/list").await.reply(json!({"data":[question]}));
                                answering.await.unwrap()
                            }
                        }
                    }
                };
                session = completed.0;
                assert_eq!(completed.1.unwrap_err().to_string(), "INVALID_PARAMS");
                assert_eq!(f.host.journal.native_snapshot("project").await.unwrap(), before);
            }
            let answers = json!({"choice":"a","text":"界".repeat(1365)+"a"});
            assert_eq!(answers["text"].as_str().unwrap().len(), 4096);
            let mut params = Fixture::target();
            params["answers"] = answers.clone();
            params["reviewToken"] = token;
            let request = f.request(
                "interaction.respond",
                params,
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let answering = Fixture::dispatch(session, request);
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[question]}));
            let call = f.call("areal/interaction/respond").await;
            assert_eq!(call.request["params"]["answers"], answers);
            assert!(call.request["params"].get("decision").is_none());
            assert!(call.request["params"].get("argumentsDigest").is_none());
            call.reply(json!({"answers":answers}));
            question["status"] = json!("answered");
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[question]}));
            assert_eq!(
                answering.await.unwrap().1.unwrap()["admissionState"],
                "accepted"
            );
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn rc07_deny_preserves_atomic_target_without_read_budget_and_retains_core_invalid_params() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let mut oversized = Fixture::item("pending");
        oversized["effectiveArguments"]["text"] = json!("x".repeat(4 * 1024 * 1024));
        let reading = Fixture::dispatch(f.session("a"), f.request("attention.read", Fixture::target(), None));
        f.call("areal/interaction/list").await.reply(json!({"data":[oversized]}));
        let (mut session, unreadable) = reading.await.unwrap();
        assert_eq!(unreadable.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
        for reason in [None, Some("approval requires the current digest and a supported decision"), Some("question requires answers only")] {
            let mut params = Fixture::target();
            params["decision"] = json!("deny");
            params["argumentsDigest"] = json!(ORIGINAL_DIGEST);
            let request = f.request("interaction.respond", params, Some(&uuid::Uuid::new_v4().to_string()));
            let answering = Fixture::dispatch(session, request);
            let call = f.call("areal/interaction/respond").await;
            assert_eq!(call.request["params"], json!({"threadId":"thread","turnId":"turn","requestId":"interaction","decision":"deny","argumentsDigest":ORIGINAL_DIGEST}));
            match reason {
                None => call.reply(json!({"decision":"deny","argumentsDigest":ORIGINAL_DIGEST})),
                Some(reason) => call.invalid(reason),
            }
            f.call("areal/interaction/list").await.reply(json!({"data":[oversized]}));
            let completed = answering.await.unwrap();
            session = completed.0;
            let result = completed.1.unwrap();
            assert_eq!(result["target"]["interactionId"], "interaction");
            assert_eq!(result["observedState"]["status"], "unavailable");
            match reason {
                None => assert_eq!(result["admissionState"], "accepted"),
                Some(_) => {
                    assert_eq!(result["admissionState"], "rejected");
                    assert_eq!(result["error"]["coreCode"], -32602);
                    assert_eq!(result["error"]["code"], "INVALID_PARAMS");
                }
            }
        }
        assert!(f.calls.try_recv().is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn rc07_missing_thread_is_target_changed_after_final_identity_checks() {
    tokio::task::LocalSet::new().run_until(async {
        for mode in ["missing", "revoked", "generation"] {
            let mut f = Fixture::new().await;
            let reading = Fixture::dispatch(f.session("a"), f.request("attention.read", Fixture::target(), None));
            let call = f.call("areal/interaction/list").await;
            if mode == "revoked" {
                f.grant("a", |grant| grant["status"] = json!("revoked"));
            }
            if mode == "generation" {
                f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().identity.generation = "replacement".into();
            }
            call.responses.send(CoreResponse::Message(json!({"id":call.request["id"],"error":{"code":-32004,"message":"thread not found"}}))).unwrap();
            let expected = match mode {
                "revoked" => "GRANT_CHANGED",
                "generation" => "RESYNC_REQUIRED",
                _ => "TARGET_CHANGED",
            };
            assert_eq!(reading.await.unwrap().1.unwrap_err().to_string(), expected);
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn rc07_stale_cursor_rejects_same_digest_body_change_and_replaced_core_generation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for mode in ["body", "generation"] {
                let mut f = Fixture::new().await;
                let mut item = Fixture::item("pending");
                item["effectiveArguments"]["text"] = json!("x".repeat(40000));
                let reading = Fixture::dispatch(
                    f.session("a"),
                    f.request("attention.read", Fixture::target(), None),
                );
                f.call("areal/interaction/list")
                    .await
                    .reply(json!({"data":[item]}));
                let (session, page) = reading.await.unwrap();
                let page = page.unwrap();
                assert_eq!(page["complete"], false);
                assert_eq!(page["reviewToken"], Value::Null);
                assert!(page["nextCursor"].is_string());
                assert_eq!(page["argumentsDigest"], ORIGINAL_DIGEST);
                let connection = session.connection.clone();
                let core_identity = f
                    .host
                    .schedules
                    .connections
                    .shared_identity(&f.host, "project")
                    .unwrap();
                let journal = f.host.journal.native_snapshot("project").await.unwrap();
                if mode == "body" {
                    item["effectiveArguments"]["text"] =
                        json!("x".repeat(40000) + "changed without digest");
                    assert_eq!(item["argumentsDigest"], ORIGINAL_DIGEST);
                    assert_eq!(
                        f.host
                            .schedules
                            .connections
                            .shared_identity(&f.host, "project")
                            .unwrap(),
                        core_identity
                    );
                } else {
                    f.host
                        .slots
                        .borrow_mut()
                        .get_mut("project")
                        .unwrap()
                        .service
                        .as_mut()
                        .unwrap()
                        .identity
                        .generation = "replacement".into();
                    f.reconnect().await;
                    let replacement = f
                        .host
                        .schedules
                        .connections
                        .shared_identity(&f.host, "project")
                        .unwrap();
                    assert_eq!(replacement.0, core_identity.0);
                    assert_eq!(replacement.1, "replacement");
                    assert_ne!(replacement.2, core_identity.2);
                }
                let mut params = Fixture::target();
                params["cursor"] = page["nextCursor"].clone();
                let reading = Fixture::dispatch(session, f.request("attention.read", params, None));
                f.call("areal/interaction/list")
                    .await
                    .reply(json!({"data":[item]}));
                let (session, result) = reading.await.unwrap();
                assert_eq!(session.connection, connection);
                assert_eq!(result.unwrap_err().to_string(), "TARGET_CHANGED", "{mode}");
                assert_eq!(
                    f.host.journal.native_snapshot("project").await.unwrap(),
                    journal
                );
                assert!(f.calls.try_recv().is_err());
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn conversation_view_negotiation_native_pages_and_selection_fencing() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let request = f.native_read_request("session.open", json!({"threadId":"thread","view":"conversation"}));
        let mut legacy = f.session("a");
        let legacy_description = legacy.describe(false);
        assert!(legacy_description.get("negotiatedCapabilities").is_none());
        assert_eq!(legacy_description["limits"]["nativeHistoryBytes"], json!(4 * 1024 * 1024));
        let legacy_request = f.request("session.open", json!({"threadId":"thread","view":"conversation"}), None);
        assert_eq!(legacy.request(&legacy_request).await.unwrap_err().to_string(), "INVALID_PARAMS");
        assert!(f.calls.try_recv().is_err());
        let mut session = f.session("a");
        session.gui_read = true;
        assert_eq!(session.describe(false)["negotiatedCapabilities"], json!(["gui-read-v1"]));
        let opening = Fixture::dispatch(session, request);
        f.call("areal/capabilities").await.reply(json!({"features":{"conversationObservation":true}}));
        let observe = f.call("areal/thread/observe").await;
        assert_eq!(observe.request["params"], json!({"threadId":"thread","mode":"conversation","maxBytes":131072}));
        let native = json!({"thread":{"id":"thread","archived":true,"desktop":{"configuration":{"model":{"id":"actual-model","contextWindow":100000}}},"turns":[{"id":"turn","sourceTurnId":"source-turn","items":[{"id":"deferred","sourceItemId":"original-item","type":"historyDeferred","cursor":"native-body","version":"native-version","preview":{"type":"dynamicToolCall","tool":"shell"}}]}]},"ownership":{"kind":"main"},"history":{"nextCursor":"native-next","complete":false},"window":{"source":"native-topology"}});
        let notifications = observe.responses.clone();
        let initial_revision = f.host.schedules.connections.shell_revision(&f.host, "project").unwrap();
        notifications.send(CoreResponse::Message(json!({"method":"item/agentMessage/delta","params":{"threadId":"thread","turnId":"turn","itemId":"answer","delta":"token"}}))).unwrap();
        observe.reply(native.clone());
        let (mut session, result) = opening.await.unwrap();
        let opened = result.unwrap();
        assert_eq!(opened["snapshot"], native);
        assert_eq!(opened["view"], "conversation");
        assert_eq!(opened["projectId"], "project");
        let prior = session.next_event().await.unwrap();
        assert!(session.event(prior).await.unwrap().is_none(), "pre-snapshot notifications must remain behind its barrier");
        assert_eq!(f.host.schedules.connections.shell_revision(&f.host, "project").unwrap(), initial_revision);
        notifications.send(CoreResponse::Message(json!({"method":"turn/completed","params":{"threadId":"thread","turn":{"id":"turn"}}}))).unwrap();
        session.next_event().await.unwrap();
        assert_eq!(f.host.schedules.connections.shell_revision(&f.host, "project").unwrap().2, initial_revision.2 + 1);
        let subscription = opened["subscriptionId"].clone();
        let reading = Fixture::dispatch(session, f.native_read_request("session.history", json!({"threadId":"thread","subscriptionId":subscription,"view":"inherited","cursor":"native-next","maxBytes":4096})));
        let history = f.call("areal/conversation/history").await;
        assert_eq!(history.request["params"], json!({"threadId":"thread","view":"inherited","cursor":"native-next","maxBytes":4096}));
        let page = json!({"data":[{"sourceTurnId":"source-turn","sourceItemId":"original-item","fragment":{"text":"native fragment","offset":0,"totalBytes":15}}],"nextCursor":"native-more","complete":false});
        history.reply(page.clone());
        let (mut session, read) = reading.await.unwrap();
        assert_eq!(read.unwrap()["page"], page);
        let wrong = f.native_read_request("session.history", json!({"threadId":"thread","subscriptionId":"prior-selection","view":"own"}));
        assert_eq!(session.request(&wrong).await.unwrap_err().to_string(), "INVALID_PARAMS");
        assert!(f.calls.try_recv().is_err());
        let closed = session.request(&f.native_read_request("subscription.close", json!({"subscriptionId":subscription}))).await.unwrap();
        assert_eq!(closed, json!({"closed":true}));
        assert!(session.viewer.is_none());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn conversation_open_discards_reply_after_grant_or_core_generation_changes() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for failure in ["grant", "generation"] {
                let mut f = Fixture::new().await;
                let mut session = f.session("a");
                session.gui_read = true;
                let opening = Fixture::dispatch(
                    session,
                    f.native_read_request(
                        "session.open",
                        json!({"threadId":"thread","view":"conversation"}),
                    ),
                );
                f.call("areal/capabilities")
                    .await
                    .reply(json!({"features":{"conversationObservation":true}}));
                let observe = f.call("areal/thread/observe").await;
                if failure == "grant" {
                    f.grant("a", |grant| grant["status"] = json!("revoked"));
                } else {
                    f.host
                        .slots
                        .borrow_mut()
                        .get_mut("project")
                        .unwrap()
                        .service
                        .as_mut()
                        .unwrap()
                        .identity
                        .generation = "replacement".into();
                }
                observe.reply(json!({"thread":{"id":"thread","turns":[]}}));
                let (session, result) = opening.await.unwrap();
                assert!(result.is_err(), "{failure}");
                assert!(session.viewer.is_none());
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn cold_project_create_reports_no_admission_for_new_command() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            f.host.slots.borrow_mut().get_mut("project").unwrap().state = "starting".into();
            let command = uuid::Uuid::new_v4().to_string();
            let request = f.request("session.create", json!({}), Some(&command));
            let error = f.session("a").request(&request).await.unwrap_err();
            assert_eq!(error.to_string(), "CORE_UNAVAILABLE");
            assert!(!submission_unknown("CORE_UNAVAILABLE", &error));
            assert!(submission_unknown(
                "CORE_UNAVAILABLE",
                &fail("CORE_UNAVAILABLE")
            ));
            let prior = insert_cold_dispatch(&f.host, "project");
            for expected in ["admissionUnknown", "readError"] {
                if expected == "readError" {
                    crate::records::write(
                        &crate::wire::operation_path(&f.host.home, &prior),
                        &json!({"corrupt":true}),
                    )
                    .unwrap();
                }
                let mut session = f.session("a");
                let error = session.request(&request).await.unwrap_err();
                let reply = session.format_error_response(&request, &error);
                assert_eq!(reply["error"]["code"], "CORE_UNAVAILABLE", "{reply}");
                assert!(!submission_unknown("CORE_UNAVAILABLE", &error));
                let old = f.host.read_operation(&prior);
                if expected == "readError" {
                    assert!(old.is_err());
                } else {
                    assert_eq!(old.unwrap().unwrap().receipt["state"], expected);
                }
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn outdated_generation_rejects_unadmitted_creation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let command = uuid::Uuid::new_v4().to_string();
            let mut request = f.request("session.create", json!({}), Some(&command));
            request["context"]["serviceGeneration"] = json!("outdated-core");
            let rejected = f.session("a").request(&request).await.unwrap();
            assert_eq!(rejected["commandId"], command);
            assert_eq!(rejected["admissionState"], "rejected");
            assert_eq!(rejected["submissionUnknown"], false);
            assert_eq!(rejected["error"]["code"], "RESYNC_REQUIRED");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_activation_requires_submit_and_preserves_schedule_pause() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            f.grant("a", |grant| {
                grant["capabilities"] = json!(["observe", "submit"])
            });
            let request = f.request("project.activate", json!({}), None);
            let ready = f.session("a").request(&request).await.unwrap();
            assert_eq!(ready["state"], "ready");
            assert_eq!(ready["serviceGeneration"], "core-generation");
            f.host.schedules.suppress("project", true).unwrap();
            let stopped = f.session("a").request(&request).await.unwrap();
            assert_eq!(stopped["state"], "ready");
            assert_eq!(stopped["serviceGeneration"], ready["serviceGeneration"]);
            assert!(f.host.schedules.suppressed("project"));
            f.grant("a", |grant| grant["capabilities"] = json!(["observe"]));
            assert_eq!(
                f.session("a")
                    .request(&request)
                    .await
                    .unwrap_err()
                    .to_string(),
                "FORBIDDEN"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_activation_waits_for_the_live_gate_without_borrowing_a_historical_id() {
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        let gate = f.host.gate("project").unwrap();
        let _starting = gate.write().await;
        { let mut slots = f.host.slots.borrow_mut(); let slot = slots.get_mut("project").unwrap();
          slot.state = "starting".into(); slot.service = None; }
        let original = uuid::Uuid::new_v4().to_string();
        crate::records::write(&crate::wire::operation_path(&f.host.home, &original), &json!({
            "digest":"original", "receipt":{"requestId":original,"method":"project.ensure","projectId":"project","state":"acceptedPending"},"evidence":{}
        })).unwrap();
        let request = f.request("project.activate", json!({}), None);
        let mut session=f.session("a");
        {
            let activating=session.request(&request);
            tokio::pin!(activating);
            assert!(futures_util::poll!(&mut activating).is_pending());
            let slots=f.host.slots.borrow();
            let live=slots["project"].live_ensure.as_ref().unwrap();
            assert_ne!(live.request_id,original);
            assert!(!live.admitted.get());
        }
        assert!(f.host.slots.borrow()["project"].live_ensure.is_none());
        assert_eq!(f.host.read_operation(&original).unwrap().unwrap().receipt["state"],"acceptedPending");
        assert_eq!(crate::records::list(&f.host.home.join("host/operations")).unwrap().len(), 1);
        assert!(f.host.gateway.workbench.active_source().is_none());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_activation_coalesces_live_in_flight_ensure_and_waits_for_completion() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let saved_service = f.host.slots.borrow()["project"].service.clone().unwrap();
            let live_id = uuid::Uuid::new_v4().to_string();
            let live_guard = f.host.install_live_ensure("project", &live_id).unwrap();
            {
                let mut slots = f.host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.state = "starting".into();
                slot.service = None;
            }
            let host = f.host.clone();
            let id_for_task = live_id.clone();
            tokio::task::spawn_local(async move {
                let _live = live_guard;
                tokio::time::sleep(Duration::from_millis(30)).await;
                crate::records::write(
                    &crate::wire::operation_path(&host.home, &id_for_task),
                    &json!({
                        "digest": "live",
                        "receipt": {
                            "requestId": id_for_task,
                            "method": "project.ensure",
                            "projectId": "project",
                            "state": "completed"
                        },
                        "evidence": {}
                    }),
                )
                .unwrap();
                {
                    let mut slots = host.slots.borrow_mut();
                    let slot = slots.get_mut("project").unwrap();
                    slot.state = "ready".into();
                    slot.service = Some(saved_service);
                }
                host.changed();
            });
            let request = f.request("project.activate", json!({}), None);
            let ready = f.session("a").request(&request).await.unwrap();
            assert_eq!(ready["state"], "ready");
            assert_eq!(ready["serviceGeneration"], "core-generation");
            assert_eq!(ready["activationId"], live_id);
            assert_eq!(
                crate::records::list(&f.host.home.join("host/operations"))
                    .unwrap()
                    .len(),
                1
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_activation_waits_for_live_idle_stop_and_never_replays_unknown_stop() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            // 场景 1：ifIdle 停止因 Core 忙被拒绝（blocked），原实例恢复 ready，唤醒直接复用旧代际。
            let stop_id = uuid::Uuid::new_v4().to_string();
            {
                let host = f.host.clone();
                let stop_req = stop_id.clone();
                let (done, _) = tokio::sync::watch::channel(false);
                let done = Rc::new(done);
                {
                    let mut slots = host.slots.borrow_mut();
                    let slot = slots.get_mut("project").unwrap();
                    slot.state = "stopping".into();
                    slot.live_idle_stop = Some(crate::server::LiveIdleStop {
                        request_id: stop_req.clone(),
                        service_generation: "core-generation".into(),
                        done: done.clone(),
                    });
                }
                tokio::task::spawn_local(async move {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    crate::records::write(
                        &crate::wire::operation_path(&host.home, &stop_req),
                        &json!({
                            "digest": "stop-blocked",
                            "receipt": {
                                "requestId": stop_req,
                                "method": "project.stop",
                                "projectId": "project",
                                "strategy": "ifIdle",
                                "state": "blocked"
                            },
                            "evidence": {}
                        }),
                    )
                    .unwrap();
                    {
                        let mut slots = host.slots.borrow_mut();
                        let slot = slots.get_mut("project").unwrap();
                        slot.state = "ready".into();
                        slot.live_idle_stop = None;
                    }
                    let _ = done.send(true);
                    host.changed();
                });
            }
            let request = f.request("project.activate", json!({}), None);
            let ready = f.session("a").request(&request).await.unwrap();
            assert_eq!(ready["state"], "ready");
            assert_eq!(ready["serviceGeneration"], "core-generation");

            // 场景 2：ifIdle 停止结果未知（admissionUnknown），绝不能启动后继代际。
            let unknown_stop_id = uuid::Uuid::new_v4().to_string();
            {
                let host = f.host.clone();
                let stop_req = unknown_stop_id.clone();
                let (done, _) = tokio::sync::watch::channel(false);
                let done = Rc::new(done);
                {
                    let mut slots = host.slots.borrow_mut();
                    let slot = slots.get_mut("project").unwrap();
                    slot.state = "stopping".into();
                    slot.live_idle_stop = Some(crate::server::LiveIdleStop {
                        request_id: stop_req.clone(),
                        service_generation: "core-generation".into(),
                        done: done.clone(),
                    });
                }
                tokio::task::spawn_local(async move {
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    crate::records::write(
                        &crate::wire::operation_path(&host.home, &stop_req),
                        &json!({
                            "digest": "stop-unknown",
                            "receipt": {
                                "requestId": stop_req,
                                "method": "project.stop",
                                "projectId": "project",
                                "strategy": "ifIdle",
                                "state": "admissionUnknown"
                            },
                            "evidence": {}
                        }),
                    )
                    .unwrap();
                    {
                        let mut slots = host.slots.borrow_mut();
                        let slot = slots.get_mut("project").unwrap();
                        slot.state = "stopped".into();
                        slot.service = None;
                        slot.live_idle_stop = None;
                    }
                    let _ = done.send(true);
                    host.changed();
                });
            }
            let pending = f.session("a").request(&request).await.unwrap();
            assert_eq!(pending["state"], "pending");
            assert_eq!(pending["reason"], "activationIncomplete");
            assert!(
                crate::records::list(&f.host.home.join("host/operations"))
                    .unwrap()
                    .iter()
                    .all(|path| {
                        let op: crate::server::Operation = crate::records::read(path).unwrap();
                        op.receipt["method"] != "project.ensure"
                    })
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn stopped_project_models_are_native_redacted_and_do_not_activate_execution() {
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        std::fs::write(f.host.home.join("config.toml"), "schema_version=2\n[model]\nprovider='fixture'\nname='saved-model'\n[model.providers.fixture]\nname='Saved provider'\nendpoint='https://private.example/v1/responses'\nprotocol='responses'\nmodels=[{id='saved-model',display_name='Saved model',parameters={}}]\n").unwrap();
        {
            let mut slots = f.host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.state = "stopped".into();
            slot.service = None;
        }
        let mut session = f.session("a");
        let request = f.request("project.models", json!({}), None);
        let result = session.request(&request).await.unwrap();
        assert_eq!(result["models"][0]["modelId"], "saved-model");
        assert_eq!(result["models"][0]["displayName"], "Saved model");
        assert!(!result.to_string().contains("private.example"));
        assert!(result.get("serviceGeneration").is_none());
        assert!(result.get("features").is_none());
        assert!(f.host.gateway.workbench.active_source().is_none());
        assert_eq!(f.host.slots.borrow()["project"].state, "stopped");
        assert!(serde_json::from_value::<areal_protocol::host::RemoteProjectModelsResult>(result).is_ok());
        storage::write(
            &f.host.registry.power_sources().unwrap()[&f.source].join("model-selection.json"),
            &json!({"model":{"providerId":"fixture","modelId":"saved-model"},"modelId":"saved-model","reasoningEffort":null,"acceptedAt":1}),
        )
        .unwrap();
        let mut gui_session = f.session("a");
        gui_session.gui_read = true;
        let gui_result = gui_session.request(&request).await.unwrap();
        assert_eq!(gui_result["lastAcceptedModel"]["model"]["modelId"], "saved-model");
        assert!(serde_json::from_value::<areal_protocol::host::RemoteProjectModelsResult>(gui_result).is_ok());

        // 损坏 model-selection.json 与跨来源损坏 vault-slots 均不能让健康模型目录消失。
        let selection_path = f.host.registry.power_sources().unwrap()[&f.source].join("model-selection.json");
        std::fs::write(&selection_path, b"{bad-selection-json").unwrap();
        let corrupt_slot = f.host.home.join("host/vault-slots/corrupt-foreign.json");
        std::fs::create_dir_all(corrupt_slot.parent().unwrap()).unwrap();
        std::fs::write(&corrupt_slot, b"{bad-slot-json").unwrap();
        let resilient = gui_session.request(&request).await.unwrap();
        assert_eq!(resilient["models"][0]["modelId"], "saved-model");
        assert_eq!(std::fs::read(&selection_path).unwrap(), b"{bad-selection-json");
        assert_eq!(std::fs::read(&corrupt_slot).unwrap(), b"{bad-slot-json");

        let mut denied = request;
        denied["context"]["projectId"] = json!("not-granted");
        assert_eq!(session.request(&denied).await.unwrap_err().to_string(), "FORBIDDEN");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_models_live_stopped_waking_live_false_validates_host_protocol_schema() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            std::fs::write(
                f.host.home.join("config.toml"),
                "schema_version=2\n[model]\nprovider='fixture'\nname='saved-model'\n[model.providers.fixture]\nname='Saved provider'\nendpoint='https://private.example/v1/responses'\nprotocol='responses'\nmodels=[{id='saved-model',display_name='Saved model',parameters={}}]\n",
            )
            .unwrap();
            let mut session = f.session("a");
            session.gui_read = true;
            let request = f.request("project.models", json!({}), None);

            // 1. Live Core declaring forkPreview: true -> emits full 14-bool features.
            let before_rev = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            let _ = session.request(&request).await.unwrap();
            f.call("areal/model/list").await.reply(json!({
                "data": [{"providerId": "fixture", "modelId": "live-1", "available": true}],
                "lastAcceptedModel": null
            }));
            f.call("areal/capabilities").await.reply(json!({
                "methods": ["thread/start", "turn/start", "areal/thread/fork", "areal/conversation/history"],
                "features": {
                    "conversationDerivationV1": { "workspaceModes": ["sharedCurrent"] }
                }
            }));
            f.call("areal/profile/list")
                .await
                .reply(json!({"data": []}));
            tokio::time::timeout(Duration::from_secs(2), async {
                while f
                    .host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .ok()
                    .as_deref()
                    == Some(before_rev.as_str())
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let live_true_val = session.request(&request).await.unwrap();
            let live_true: areal_protocol::host::RemoteProjectModelsResult =
                serde_json::from_value(live_true_val).expect("live-true schema");
            assert_eq!(live_true.features.as_ref().map(|f| f.fork_preview), Some(true));

            // 2. Stopped project -> persisted catalog MUST omit features (no partial object, no stale carryover).
            (f.close)();
            let saved_service = {
                let mut slots = f.host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.state = "stopped".into();
                slot.service.take()
            };
            let stopped_val = session.request(&request).await.unwrap();
            assert!(stopped_val.get("features").is_none());
            let stopped: areal_protocol::host::RemoteProjectModelsResult =
                serde_json::from_value(stopped_val).expect("stopped schema");
            assert!(stopped.features.is_none());

            // 3. Waking (new Core generation connected before capabilities arrive) -> MUST omit features.
            let mut waking_service = saved_service.unwrap();
            waking_service.identity.generation = "svc-gen-2".into();
            {
                let mut slots = f.host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.state = "ready".into();
                slot.service = Some(waking_service.clone());
            }
            f.close = f
                .host
                .schedules
                .connections
                .connect_test_core(f.host.clone(), "project", waking_service)
                .await
                .unwrap();
            let waking_rev = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            let waking_val = session.request(&request).await.unwrap();
            assert!(waking_val.get("features").is_none());
            let waking: areal_protocol::host::RemoteProjectModelsResult =
                serde_json::from_value(waking_val).expect("waking schema");
            assert!(waking.features.is_none());

            // 4. Live Core gen-2 declaring forkPreview: false -> fresh & existing clients see forkPreview=false.
            f.call("areal/model/list").await.reply(json!({
                "data": [{"providerId": "fixture", "modelId": "live-2", "available": true}],
                "lastAcceptedModel": null
            }));
            f.call("areal/capabilities").await.reply(json!({
                "methods": ["thread/start", "turn/start"],
                "features": {}
            }));
            f.call("areal/profile/list")
                .await
                .reply(json!({"data": []}));
            tokio::time::timeout(Duration::from_secs(2), async {
                while f
                    .host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .ok()
                    .as_deref()
                    == Some(waking_rev.as_str())
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let live_false_val = session.request(&request).await.unwrap();
            let live_false: areal_protocol::host::RemoteProjectModelsResult =
                serde_json::from_value(live_false_val).expect("live-false schema");
            assert_eq!(
                live_false.features.as_ref().map(|f| f.fork_preview),
                Some(false)
            );
            let mut fresh_client = f.session("b");
            fresh_client.gui_read = true;
            let fresh_val = fresh_client.request(&request).await.unwrap();
            let fresh: areal_protocol::host::RemoteProjectModelsResult =
                serde_json::from_value(fresh_val).expect("fresh client live-false schema");
            assert_eq!(fresh.features.as_ref().map(|f| f.fork_preview), Some(false));
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn online_model_catalog_preserves_corrupted_model_selection_file() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let selection_path =
                f.host.registry.power_sources().unwrap()[&f.source].join("model-selection.json");
            let corrupt_bytes = b"{corrupt-online-model-selection".to_vec();
            std::fs::write(&selection_path, &corrupt_bytes).unwrap();

            let mut session = f.session("a");
            session.gui_read = true;
            let request = f.request("project.models", json!({}), None);
            let before_rev = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            let _ = session.request(&request).await.unwrap();
            let accepted = json!({
                "model": {"providerId": "dynamic", "modelId": "live"},
                "modelId": "live",
                "reasoningEffort": null,
                "acceptedAt": 999
            });
            f.call("areal/model/list").await.reply(json!({
                "data": [{"providerId": "dynamic", "modelId": "live", "available": true}],
                "lastAcceptedModel": accepted
            }));
            f.call("areal/capabilities")
                .await
                .reply(json!({"methods": [], "features": {}}));
            f.call("areal/profile/list")
                .await
                .reply(json!({"data": []}));
            tokio::time::timeout(Duration::from_secs(2), async {
                while f
                    .host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .ok()
                    .as_deref()
                    == Some(before_rev.as_str())
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();

            // 在线 Core 返回有效 lastAcceptedModel 时，仍应返回观察值且不得覆写已损坏的原偏好文件。
            let result = session.request(&request).await.unwrap();
            assert_eq!(result["lastAcceptedModel"]["model"]["modelId"], "live");
            assert_eq!(std::fs::read(&selection_path).unwrap(), corrupt_bytes);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn model_catalog_without_core_metadata_propagates_resync_required_from_fallback() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let _ = f
                .host
                .registry
                .vault
                .replace_subscription_account(
                    &f.source,
                    &uuid::Uuid::new_v4().to_string(),
                    0,
                    json!({"kind": "registration", "payload": {"hostId": "urn:uuid:fixture"}}),
                    &f.host.registry,
                )
                .unwrap();
            let source_sub = crate::subscription::SourceSubscription::load_async(
                f.host.registry.clone(),
                f.source.clone(),
                crate::subscription::network::Network::new(Default::default()).unwrap(),
            )
            .await
            .unwrap();
            f.host
                .subscriptions
                .sources
                .borrow_mut()
                .insert(f.source.clone(), source_sub);
            let generation = f.host.slots.borrow()["project"]
                .service
                .as_ref()
                .unwrap()
                .identity
                .generation
                .clone();
            // 仅让第二次订阅读取（位于无 Core 元数据的 persisted_model_catalog 回退路径内）单次失败：
            // 首次与第三次读取均成功，若回退误吞错误则外层会成功返回，从而精确验证回退透传 RESYNC_REQUIRED。
            for local in [true, false] {
                let reads_before = f.host.registry.vault.backend_read_count();
                f.host
                    .registry
                    .vault
                    .read_failure_after
                    .store(1, std::sync::atomic::Ordering::SeqCst);
                f.host
                    .registry
                    .vault
                    .read_failure_once
                    .store(true, std::sync::atomic::Ordering::SeqCst);
                f.host
                    .registry
                    .vault
                    .read_failure
                    .set(Some("revisionConflict"));
                let mut session = f.session("a");
                session.local = local;
                let project = if local { "project" } else { f.alias.as_str() };
                let err = session
                    .model_catalog(project, &generation, || Ok(None))
                    .await
                    .unwrap_err();
                assert_eq!(err.to_string(), "RESYNC_REQUIRED", "local={local}");
                assert_eq!(
                    f.host.registry.vault.backend_read_count() - reads_before,
                    2,
                    "must stop immediately at the 2nd read inside persisted_model_catalog for local={local}"
                );
            }
            f.host.registry.vault.read_failure.set(None);
            f.host
                .registry
                .vault
                .read_failure_after
                .store(0, std::sync::atomic::Ordering::SeqCst);
            f.host
                .registry
                .vault
                .read_failure_once
                .store(false, std::sync::atomic::Ordering::SeqCst);
            f.host.close_subscriptions().await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_project_catalog_returns_before_core_metadata_and_discards_old_generation() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut session = f.session("a");
            session.gui_read = true;
            let request = f.request("project.models", json!({}), None);
            let mut reading = Fixture::dispatch(session, request.clone());
            let (mut session, first) =
                tokio::time::timeout(Duration::from_millis(50), &mut reading)
                    .await
                    .expect("model menu must not wait for Core metadata")
                    .unwrap();
            assert!(first.unwrap()["models"].is_array());
            let before = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            let models = f.call("areal/model/list").await;
            // Core 不回答时，后续读取也必须直接返回；不创建第二批元数据请求。
            assert!(
                tokio::time::timeout(Duration::from_millis(50), session.request(&request))
                    .await
                    .unwrap()
                    .is_ok()
            );
            models.reply(json!({"data":[{"providerId":"dynamic","modelId":"live"}]}));
            f.call("areal/capabilities")
                .await
                .reply(json!({"methods":[],"features":{}}));
            let profiles = f.call("areal/profile/list").await;
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .service
                .as_mut()
                .unwrap()
                .identity
                .generation = "replacement".into();
            profiles.reply(json!({"data":[{"id":"old-profile","revision":"1"}]}));
            assert_ne!(
                f.host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .ok(),
                Some(before)
            );
            f.reconnect().await;
            let mut session = f.session("a");
            session.gui_read = true;
            let result = session.request(&request).await.unwrap();
            assert!(!result.to_string().contains("old-profile"));
            assert!(!result.to_string().contains("dynamic"));
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_models_returns_resync_required_when_catalog_revision_advances_during_vault_wait() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let source = f.source.clone();
            let network = crate::subscription::network::Network::new(
                serde_json::from_value(json!({})).unwrap(),
            )
            .unwrap();
            let subscription = crate::subscription::SourceSubscription::load_async(
                f.host.registry.clone(),
                source.clone(),
                network,
            )
            .await
            .unwrap();
            f.host
                .subscriptions
                .sources
                .borrow_mut()
                .insert(source.clone(), subscription);

            // 先完成一次 Core 元数据预热，让 project.models 走 live metadata + async vault 路径。
            let mut session = f.session("a");
            session.gui_read = true;
            let request = f.request("project.models", json!({}), None);
            let _ = session.request(&request).await.unwrap();
            f.call("areal/model/list").await.reply(
                json!({"data":[{"providerId":"p1","modelId":"old-model","available":true}]}),
            );
            f.call("areal/capabilities")
                .await
                .reply(json!({"methods":[],"features":{}}));
            f.call("areal/profile/list").await.reply(json!({"data":[]}));
            // 等后台目录缓存落定。
            for _ in 0..20 {
                if f.host
                    .schedules
                    .connections
                    .model_metadata(&f.host, "project")
                    .unwrap()
                    .is_some()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
            assert!(
                f.host
                    .schedules
                    .connections
                    .model_metadata(&f.host, "project")
                    .unwrap()
                    .is_some()
            );

            // 占住 SubscriptionAccount 的 Vault 槽位锁，让 project.models 停在 subscription_model_catalog().await。
            let slot = crate::vault::Slot::SubscriptionAccount {
                source_id: source.clone(),
                provider_id: "openai".into(),
            };
            let hold = f.host.registry.vault.hold_slot_for_test(&slot).await;
            let mut in_flight = Fixture::dispatch(session, request.clone());
            tokio::task::yield_now().await;

            // 在同一 Core 代际下重连共享连接（推进 model_catalog_revision 但不改变 serviceGeneration）。
            let before = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            f.reconnect().await;
            assert_ne!(
                f.host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .unwrap(),
                before
            );

            drop(hold);
            let (_, response) = tokio::time::timeout(Duration::from_secs(2), &mut in_flight)
                .await
                .expect("project.models should finish once vault slot is released")
                .unwrap();
            assert_eq!(
                response.unwrap_err().to_string(),
                "RESYNC_REQUIRED",
                "superseded model catalog metadata must not be returned"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn session_model_projection_does_not_block_history_on_core_or_broken_desired_config() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            std::fs::write(f.host.home.join("config.toml"), "this is not valid toml").unwrap();
            let session = f.session("a");
            let result = tokio::time::timeout(
                Duration::from_millis(50),
                session.model_catalog(&f.alias, "core-generation", || Ok(None)),
            )
            .await
            .expect("history model projection cannot wait for Core")
            .unwrap();
            assert_eq!(result["models"], json!([]));
            let _pending = f.call("areal/model/list").await;
            assert!(
                session
                    .project_models(
                        &f.alias,
                        "core-generation",
                        &f.request("project.models", json!({}), None)
                    )
                    .await
                    .is_err(),
                "设置目录仍必须明确报告配置解析错误"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_model_metadata_publishes_only_the_current_revision_without_read_loops() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut session = f.session("a");
            session.gui_read = true;
            let request = f.request("project.models", json!({}), None);
            let before = f.host.read_models.shell(&f.host).await.unwrap();
            session.request(&request).await.unwrap();
            let first = f.call("areal/model/list").await;
            let mut changes = f.host.changes.subscribe();
            let revision = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            first
                .responses
                .send(CoreResponse::Message(
                    json!({"method":"areal/model/catalogChanged","params":{"revision":1}}),
                ))
                .unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                while f
                    .host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .unwrap()
                    == revision
                {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            let checking = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            first.reply(json!({"data":[{"providerId":"outdated","modelId":"old"}]}));
            f.call("areal/capabilities")
                .await
                .reply(json!({"methods":[],"features":{}}));
            f.call("areal/profile/list")
                .await
                .reply(json!({"data":[{"id":"old","revision":"1"}]}));
            let current = f.call("areal/model/list").await;
            let core_events = current.responses.clone();
            assert_eq!(
                f.host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .unwrap(),
                checking
            );
            let interim = session.request(&request).await.unwrap();
            assert!(!interim.to_string().contains("outdated"));
            current.reply(
                json!({"data":[{"providerId":"dynamic","modelId":"current","available":true}]}),
            );
            f.call("areal/capabilities")
                .await
                .reply(json!({"methods":[],"features":{"permissionPresets":true}}));
            f.call("areal/profile/list")
                .await
                .reply(json!({"data":[{"id":"current","revision":"2"}]}));
            tokio::time::timeout(Duration::from_secs(5), async {
                while f
                    .host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .unwrap()
                    == checking
                {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            let result = session.request(&request).await.unwrap();
            assert_eq!(result["models"][0]["modelId"], "current");
            assert_eq!(result["profiles"], json!([{"id":"current","revision":"2"}]));
            assert_eq!(result["features"]["permissionPresets"], true);
            // 同一代 Core 目录版本再递增、尚未重读完成时，不能丢失当前代已声明的能力。
            let after_first_publish = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            core_events
                .send(CoreResponse::Message(
                    json!({"method":"areal/model/catalogChanged","params":{"revision":2}}),
                ))
                .unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                while f
                    .host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .unwrap()
                    == after_first_publish
                {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            let reloading = session.request(&request).await.unwrap();
            assert_eq!(
                reloading["features"]["permissionPresets"], true,
                "同一代 Core 目录重读期间必须保留当前代能力"
            );
            assert_eq!(
                reloading["models"][0]["modelId"], "current",
                "同一代 Core 目录重读期间必须保留上一版已发布的实时模型目录"
            );
            assert_eq!(
                reloading["profiles"],
                json!([{"id":"current","revision":"2"}]),
                "同一代 Core 目录重读期间必须保留上一版已发布的 Profile 列表"
            );
            let third = f.call("areal/model/list").await;
            let pending = f
                .host
                .schedules
                .connections
                .model_catalog_revision(&f.host, "project")
                .unwrap();
            third.reply(
                json!({"data":[{"providerId":"dynamic","modelId":"current","available":true}]}),
            );
            f.call("areal/capabilities")
                .await
                .reply(json!({"methods":[],"features":{"permissionPresets":true}}));
            f.call("areal/profile/list")
                .await
                .reply(json!({"data":[{"id":"current","revision":"2"}]}));
            tokio::time::timeout(Duration::from_secs(5), async {
                while f
                    .host
                    .schedules
                    .connections
                    .model_catalog_revision(&f.host, "project")
                    .unwrap()
                    == pending
                {
                    changes.changed().await.unwrap();
                }
            })
            .await
            .unwrap();
            let after = f.host.read_models.shell(&f.host).await.unwrap();
            assert_ne!(
                before.projects[0].model_catalog_revision, after.projects[0].model_catalog_revision,
                "Shell 本地缓存必须反映元数据发布，客户端才能收到重读身份"
            );
            session.request(&request).await.unwrap();
            assert!(
                tokio::time::timeout(Duration::from_millis(25), f.calls.recv())
                    .await
                    .is_err(),
                "读取已发布目录不能再触发刷新循环"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_write_resolves_shared_project_identity_without_expanding_grants() {
    Box::pin(tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let command = uuid::Uuid::new_v4().to_string();
            let read = f.native_read_request("command.read", json!({"commandId":command}));
            let mut session = f.session("a");
            let request_size = std::mem::size_of_val(&session.request(&read));
            assert!(request_size < 64 * 1024, "Gateway request future must not embed domain execution state: {request_size} bytes");
            session.gui_read = true;
            assert_eq!(
                session.request(&read).await.unwrap_err().to_string(),
                "FORBIDDEN"
            );
            session.gui_write = true;
            assert_eq!(
                session.request(&read).await.unwrap()["admissionState"],
                "notFound"
            );
            for project in ["project".to_owned(), f.alias.clone()] {
                let mut models = f.request("project.models", json!({}), None);
                models["context"]["projectId"] = json!(project);
                if project == "project" {
                    let before = f.host.schedules.connections.model_catalog_revision(&f.host, "project").unwrap();
                    let mut changes = f.host.changes.subscribe();
                    let first = session.request(&models).await.unwrap();
                    assert!(first["profiles"].as_array().unwrap().is_empty());
                    f.call("areal/model/list").await.reply(json!({"data":[{"providerId":"fixture","modelId":"model","capabilities":null}],
                        "lastAcceptedModel":{"model":{"providerId":"fixture","modelId":"model"},"modelId":"model","acceptedAt":2,"reasoningEffort":null}}));
                    f.call("areal/capabilities").await.reply(json!({"methods":["areal/side/create","areal/side/close","areal/side/start"],
                        "features":{"permissionPresets":true,"sideExecutableV2":true,
                            "conversationDerivationV1":{"sideWorkspaceAccess":["readOnly"]}}}));
                    f.call("areal/profile/list").await.reply(json!({"data":[{"id":"reviewer","revision":"v1","private":"redacted"}]}));
                    tokio::time::timeout(Duration::from_secs(5), async {
                        while f.host.schedules.connections.model_catalog_revision(&f.host, "project").unwrap() == before {
                            changes.changed().await.unwrap();
                        }
                    }).await.unwrap();
                }
                let result = session.request(&models).await.unwrap();
                assert_eq!(result["profiles"], json!([{"id":"reviewer","revision":"v1"}]));
                assert_eq!(result["models"][0]["modelId"], "model");
                assert_eq!(result["lastAcceptedModel"]["acceptedAt"], 2);
                assert!(f.host.gateway.workbench.active_source().is_none());
                let features = &result["features"];
                assert_eq!(features["permissionPresets"], true);
                assert_eq!(features["permissionFullAccess"], false);
                // 声明了方法和功能才显示入口：侧边聊天可建、可读工作区，缺 context/read 就没有预览。
                assert_eq!(features["sideExecutableV2"], true);
                assert_eq!(features["sideWorkspaceRead"], true);
                assert_eq!(features["sidePreview"], false);
                assert_eq!(features["processes"], false);
                assert!(serde_json::from_value::<
                    areal_protocol::host::RemoteProjectModelsResult,
                >(result.clone())
                .is_ok());
            }
            let mut send = f.request(
                "session.send",
                json!({"threadId":"thread","expectedConfigRevision":1,"text":"shared identity"}),
                Some(&command),
            );
            send["context"]["projectId"] = json!("project");
            let sending = Fixture::dispatch(session, send);
            f.call("areal/capabilities")
                .await
                .reply(Fixture::capabilities());
            f.call("areal/thread/observe")
                .await
                .reply(Fixture::idle_thread(1));
            f.workspace_admission().await;
            let turn = f.call("areal/turn/start").await;
            assert_eq!(
                turn.request["params"]["input"][0]["text"],
                "shared identity"
            );
            turn.reply(json!({"turn":{"id":"shared-turn"}}));
            let (mut session, sent) = sending.await.unwrap();
            assert_eq!(sent.unwrap()["admissionState"], "accepted");
            assert_eq!(
                session.request(&read).await.unwrap()["admissionState"],
                "accepted"
            );
            let alias_read = f.request("command.read", json!({"commandId":command}), None);
            assert_eq!(
                session.request(&alias_read).await.unwrap()["admissionState"],
                "accepted"
            );
            let mut unknown = read.clone();
            unknown["context"]["projectId"] = json!("unregistered-project");
            assert_eq!(
                session.request(&unknown).await.unwrap_err().to_string(),
                "FORBIDDEN"
            );
            // 桌面命令通道只给本机已批准写入的网页；手机和远程即使有 gui-write 也拒绝。
            let desktop = json!({"id":"desktop","method":"desktop.command","params":{"sourceId":"source","command":"media","request":{"operation":"list","projectId":"project","threadId":"thread"}}});
            assert_eq!(session.request(&desktop).await.unwrap_err().to_string(), "FORBIDDEN");
            let reveal = json!({"operation":"revealKey","id":"fixture","expectedRevision":"revision"});
            let reveal_method = f.request(
                "providers.revealKey",
                json!({"id":"fixture","expectedRevision":"revision"}),
                None,
            );
            assert_eq!(
                Box::pin(session.request(&reveal_method)).await.unwrap_err().to_string(),
                "INVALID_PARAMS"
            );
            let reveal_command = json!({"id":"reveal","method":"desktop.command","params":{"command":"providers","request":reveal}});
            assert_eq!(
                Box::pin(session.request(&reveal_command)).await.unwrap_err().to_string(),
                "FORBIDDEN"
            );
            let mut local = f.session("a");
            local.local = true;
            assert_eq!(local.request(&desktop).await.unwrap_err().to_string(), "FORBIDDEN");
            // 从没开过桌面、没有可恢复的后台时，说明原因而不是笼统拒绝。
            local.gui_write = true;
            let error = local.request(&desktop).await.unwrap_err();
            assert_eq!(
                error.downcast_ref::<crate::wire::Error>().map(|error| error.code),
                Some("CAPABILITY_UNAVAILABLE")
            );
            // 已移除的命令在本机写会话中也不能再次派发。
            let retired = json!({"id":"desktop","method":"desktop.command","params":{"command":"history","request":{"operation":"acquire","projectId":"project","threadId":"thread"}}});
            assert_eq!(local.request(&retired).await.unwrap_err().to_string(), "INVALID_PARAMS");
            // 省略来源时，Host 仍要求存在已登记的当前来源。
            let unsourced = json!({"id":"providers","method":"providers.read","params":{"operation":"list"}});
            assert_eq!(local.request(&unsourced).await.unwrap_err().to_string(), "CAPABILITY_UNAVAILABLE");
            f.grant("a", |grant| grant["projectIds"] = json!([]));
            let mut denied = f.session("a");
            denied.gui_read = true;
            denied.gui_write = true;
            for request in [read, alias_read] {
                assert_eq!(
                    denied.request(&request).await.unwrap_err().to_string(),
                    "FORBIDDEN"
                );
            }
            assert!(f.calls.try_recv().is_err());
        }))
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_write_negotiation_accepts_desktop_rich_input_only_for_declaring_clients() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let rich = json!({"threadId":"thread","expectedConfigRevision":1,"text":"look","conversationQuotes":[{"text":"quoted"}],"contextParts":[{"type":"reviewComment","comment":{"id":"comment","path":"src/app.ts","root":"/workspace","scope":"branch","ref":"main","token":"token","head":"head","base":"base","side":"additions","start":3,"end":3,"snippet":"const value = 1;","body":"Please extract this value."}}],"attachments":[{"type":"image","url":"areal://blob/img_1"},{"type":"file","url":"areal://blob/doc-2","name":"spec.pdf","mimeType":"application/pdf","_meta":{"source":"snap"}}],"mcpContent":[{"type":"text","text":"tool note"}]});
            let legacy = f.session("a");
            assert!(legacy.describe(false).get("writeLimits").is_none());
            let (legacy, result) = Fixture::dispatch(legacy, f.request("session.send", rich.clone(), Some(&uuid::Uuid::new_v4().to_string()))).await.unwrap();
            assert_eq!(result.unwrap_err().to_string(), "INVALID_PARAMS");
            let long = json!({"threadId":"thread","expectedConfigRevision":1,"text":"x".repeat(64 * 1024 + 1)});
            let (_, result) = Fixture::dispatch(legacy, f.request("session.send", long.clone(), Some(&uuid::Uuid::new_v4().to_string()))).await.unwrap();
            assert_eq!(result.unwrap_err().to_string(), "INVALID_PARAMS");
            assert!(f.calls.try_recv().is_err());
            let mut session = f.session("a");
            session.gui_read = true;
            session.gui_write = true;
            let description = session.describe(false);
            assert_eq!(description["negotiatedCapabilities"], json!(["gui-read-v1", "gui-write-v1"]));
            assert_eq!(description["writeLimits"], write_limits());
            let (session, result) = Fixture::dispatch(session, f.request("session.send", long, Some(&uuid::Uuid::new_v4().to_string()))).await.unwrap();
            assert_eq!(result.unwrap_err().to_string(), "INVALID_PARAMS");
            let mut crowded = rich.clone();
            crowded["attachments"] = json!(vec![json!({"type":"image","url":"areal://blob/a"}); 17]);
            let (session, result) = Fixture::dispatch(session, f.request("session.send", crowded, Some(&uuid::Uuid::new_v4().to_string()))).await.unwrap();
            assert_eq!(result.unwrap_err().to_string(), "INVALID_PARAMS");
            let mut foreign = rich.clone();
            foreign["attachments"] = json!([{"type":"image","url":"https://example.com/a.png"}]);
            let (session, result) = Fixture::dispatch(session, f.request("session.send", foreign, Some(&uuid::Uuid::new_v4().to_string()))).await.unwrap();
            assert_eq!(result.unwrap_err().to_string(), "INVALID_PARAMS");
            assert!(f.calls.try_recv().is_err());
            let sending = Fixture::dispatch(session, f.request("session.send", rich, Some(&uuid::Uuid::new_v4().to_string())));
            f.call("areal/capabilities").await.reply(Fixture::capabilities());
            f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
            f.workspace_admission().await;
            let turn = f.call("areal/turn/start").await;
            let input = turn.request["params"]["input"].as_array().unwrap().clone();
            assert_eq!(input[0]["type"], "text");
            assert_eq!(input[0]["text"], "look");
            assert_eq!(input[0]["text_elements"], json!([]));
            assert_eq!(input[0]["contextParts"][0]["comment"]["body"], "Please extract this value.");
            assert_eq!(input[1]["text"], "# userselect:\n```userselect\n[{\"text\":\"quoted\"}]\n```");
            assert_eq!(input[2], json!({"type":"image","url":"areal://blob/img_1","detail":null}));
            assert_eq!(input[3], json!({"type":"file","url":"areal://blob/doc-2","name":"spec.pdf","mime_type":"application/pdf"}));
            assert_eq!(input[4]["mcpContent"], json!({"type":"text","text":"tool note"}));
            assert_eq!(input[5]["mcpContent"]["type"], "resource_link");
            assert_eq!(input[5]["mcpContent"]["_meta"], json!({"source":"snap"}));
            assert_eq!(input.len(), 6);
            turn.reply(json!({"turn":{"id":"rich-turn"}}));
            assert_eq!(sending.await.unwrap().1.unwrap()["admissionState"], "accepted");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_desktop_principal_sends_through_the_shared_journal_without_device_grants() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
            let generation = f.host.identity.generation.clone();
            let command = uuid::Uuid::new_v4().to_string();
            let mut send = f.request("session.send", json!({"threadId":"thread","expectedConfigRevision":1,"text":"from desktop"}), Some(&command));
            send["context"] = json!({"projectId":"project","gatewayGeneration":generation,"grantRevision":0,"serviceGeneration":"core-generation"});
            let mut alias = send.clone();
            alias["context"]["projectId"] = json!(f.alias);
            let (session, rejected) = Fixture::dispatch(session, alias).await.unwrap();
            assert_eq!(rejected.unwrap_err().to_string(), "FORBIDDEN");
            let old_steer = json!({"rustOwner":true,"method":"areal/queue/steer","params":{"requestId":"old-steer","threadId":"thread","queueItemId":"old-item","expectedTurnId":"finished-turn","expectedRevision":1}});
            f.host.journal.native_admit("project", old_steer.clone(), true).await.unwrap();
            let sending = Fixture::dispatch(session, send.clone());
            let mut caps = Fixture::capabilities();
            caps["features"]["ordinaryTurnSubmit"] = json!(true);
            caps["methods"].as_array_mut().unwrap().push(json!("areal/turn/submit"));
            f.call("areal/capabilities").await.reply(caps);
            f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
            f.workspace_admission().await;
            let turn = f.call("areal/turn/submit").await;
            assert_eq!(turn.request["params"]["intent"]["input"][0]["text"], "from desktop");
            turn.reply(json!({"turn":{"id":"desktop-turn"}}));
            let (session, sent) = sending.await.unwrap();
            assert_eq!(sent.unwrap()["admissionState"], "accepted");
            let (_, snapshot) = f.host.journal.native_snapshot("project").await.unwrap();
            assert_eq!(snapshot["pending"], json!([old_steer]));
            let record = snapshot["outcomes"].as_object().unwrap().values().chain(snapshot["pending"].as_array().unwrap()).find(|entry| entry["remote"]["commandId"] == command).unwrap().clone();
            assert_eq!(record["remote"]["devicePeerId"], LOCAL_PEER);
            assert_eq!(record["remote"]["projectId"], "project");
            let mut read = f.request("command.read", json!({"commandId":command}), None);
            read["context"]["projectId"] = json!("project");
            let remote = f.session("a");
            let (_, foreign) = Fixture::dispatch(remote, read.clone()).await.unwrap();
            assert!(foreign.is_err() || foreign.unwrap()["admissionState"] == "notFound");
            let prior=insert_cold_dispatch(&f.host,"project");
            let (session, recovered) = Fixture::dispatch(session, read).await.unwrap();
            assert_eq!(recovered.unwrap()["turnId"], "desktop-turn");
            let (session, replay)=Fixture::dispatch(session,send.clone()).await.unwrap();
            assert_eq!(replay.unwrap()["turnId"],"desktop-turn");
            send["commandId"]=json!(uuid::Uuid::new_v4().to_string());
            let bad=uuid::Uuid::new_v4().to_string();
            let path=crate::wire::operation_path(&f.host.home,&bad);
            crate::records::fixture::seed(&path,b"{broken",0);
            let miss=f.native_read_request("command.read",json!({"commandId":send["commandId"]}));
            let (session,missing)=Fixture::dispatch(session,miss).await.unwrap();
            assert_eq!(missing.unwrap()["admissionState"],"notFound");
            let fresh=Fixture::dispatch(session,send);
            f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
            f.workspace_admission().await;
            f.call("areal/turn/submit").await.reply(json!({"turn":{"id":"independent-turn"}}));
            assert_eq!(fresh.await.unwrap().1.unwrap()["turnId"],"independent-turn");
            assert_eq!(f.host.read_operation(&prior).unwrap().unwrap().receipt["state"],"admissionUnknown");
            assert!(f.host.read_operation(&bad).is_err());
            assert_eq!(crate::records::fixture::read(&path),b"{broken");
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_plugin_command_uses_the_original_send_receipt_for_turn_and_queue() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        f.host.gateway.workbench.test_source(&f.source);
        let mut session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
        let reference = json!({"pluginId":"example@local","componentId":"commands/review.md","installedDigest":"installed","arguments":"file with spaces.ts --strict"});
        let params = json!({"threadId":"thread","expectedConfigRevision":1,"text":"","command":reference});
        let command = uuid::Uuid::new_v4().to_string();
        let mut unscoped = f.request("session.send", params.clone(), Some(&command));
        unscoped["params"]["text"] = json!("A remote message");
        let (_, result) = Fixture::dispatch(f.session("a"), unscoped).await.unwrap();
        assert_eq!(result.unwrap_err().to_string(), "INVALID_PARAMS");
        let context = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,"grantRevision":0,"serviceGeneration":"core-generation"});
        let mut caps = Fixture::capabilities();
        caps["features"]["ordinaryTurnSubmit"] = json!(true);
        caps["methods"].as_array_mut().unwrap().push(json!("areal/turn/submit"));
        for queued in [false, true] {
            let command = uuid::Uuid::new_v4().to_string();
            let mut send = f.request("session.send", params.clone(), Some(&command));
            send["context"] = context.clone();
            let mut sending = Fixture::dispatch(session, send.clone());
            if !queued {
                tokio::select! {
                    call = f.call("areal/capabilities") => call.reply(caps.clone()),
                    result = &mut sending => panic!("plugin send settled before Core: {:?}", result.unwrap().1),
                }
            }
            let mut observed = Fixture::idle_thread(1);
            if queued {
                observed["thread"]["status"]["type"] = json!("active");
                observed["thread"]["turns"][0]["status"] = json!("inProgress");
            }
            f.call("areal/thread/observe").await.reply(observed);
            f.workspace_admission().await;
            let submit = f.call("areal/turn/submit").await;
            assert_eq!(submit.request["params"]["intent"], json!({"type":"message","input":[],"command":reference}));
            assert_eq!(submit.request["params"]["expectedConfigRevision"], 1);
            let operation = submit.request["params"]["requestId"].as_str().unwrap().to_owned();
            submit.reply(if queued { json!({"queueItemId":"plugin-queue"}) } else { json!({"turn":{"id":"plugin-turn"}}) });
            let (current, result) = sending.await.unwrap();
            let accepted = result.unwrap();
            assert_eq!(accepted["admissionState"], "accepted");
            assert_eq!(accepted["nativeRequestId"], operation);
            if queued {
                assert_eq!(accepted["receipt"]["queueItemId"], "plugin-queue");
                assert!(accepted.get("turnId").is_none());
            } else {
                assert_eq!(accepted["turnId"], "plugin-turn");
            }
            let (current, duplicate) = Fixture::dispatch(current, send.clone()).await.unwrap();
            assert_eq!(duplicate.unwrap(), accepted);
            let read = f.native_read_request("command.read", json!({"commandId":command}));
            let (current, recovered) = Fixture::dispatch(current, read).await.unwrap();
            assert_eq!(recovered.unwrap(), accepted);
            send["params"]["command"]["arguments"] = json!("different arguments");
            let (current, changed) = Fixture::dispatch(current, send).await.unwrap();
            assert_eq!(changed.unwrap_err().to_string(), "COMMAND_CONFLICT");
            session = current;
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_send_and_steer_dispatch_without_node_and_retain_original_receipts() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        f.host.gateway.workbench.test_source(&f.source);
        let session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
        let context = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,"grantRevision":0,"serviceGeneration":"core-generation"});
        let mut send = f.request("session.send", json!({"threadId":"thread","expectedConfigRevision":1,"text":"Continue"}), Some(&uuid::Uuid::new_v4().to_string()));
        send["context"] = context.clone();
        let sending = Fixture::dispatch(session, send.clone());
        let mut caps = Fixture::capabilities();
        caps["features"]["threadStartAdmissionGuard"] = json!(true);
        caps["features"]["permissionPresets"] = json!(true);
        caps["features"]["threadCreationJournal"]["binding"]["coreInstanceId"] = json!("instance");
        caps["methods"].as_array_mut().unwrap().push(json!("turn/steer"));
        caps["methods"].as_array_mut().unwrap().push(json!("areal/thread/start"));
        f.call("areal/capabilities").await.reply(caps);
        f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
        f.workspace_admission().await;
        let turn = f.call("areal/turn/start").await;
        let input = turn.request["params"]["input"][0]["text"].as_str().unwrap().to_owned();
        assert_eq!(input, "Continue");
        turn.reply(json!({"turn":{"id":"desktop-turn"}}));
        let (session, accepted) = sending.await.unwrap();
        let accepted = accepted.unwrap();
        let (session, duplicate) = Fixture::dispatch(session, send).await.unwrap();
        assert_eq!(duplicate.unwrap(), accepted);
        let mut steer = f.request("session.control", json!({"threadId":"thread","operation":"steer","expectedRevision":1,"values":{"text":"Adjust","expectedTurnId":"turn","conversationQuotes":[{"text":"quoted-message"}],"attachments":[{"type":"image","url":"areal://blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}],"mcpContent":[{"type":"text","text":"mcp-message"}]}}), Some(&uuid::Uuid::new_v4().to_string()));
        steer["context"] = context;
        let steering = Fixture::dispatch(session, steer.clone());
        f.call("areal/thread/observe").await.reply(json!({"thread":{"id":"thread","status":{"type":"active"},"turns":[{"id":"turn","status":"inProgress","items":[]}]},"ownership":{"kind":"ordinary"}}));
        f.workspace_admission().await;
        let turn = f.call("turn/steer").await;
        let text = turn.request["params"]["input"][0]["text"].as_str().unwrap();
        assert_eq!(turn.request["params"]["input"].as_array().unwrap().len(), 4);
        assert!(turn.request["params"]["input"].to_string().contains("quoted-message"));
        assert!(turn.request["params"]["input"].to_string().contains("mcp-message"));
        assert_eq!(text, "Adjust");
        turn.reply(json!({"turnId":"turn","itemId":"steered-item"}));
        let (session, result) = steering.await.unwrap();
        let result = result.unwrap();
        assert_eq!(result["admissionState"], "accepted");
        assert_eq!(result["turnId"], "turn");
        assert_eq!(result["receipt"]["messageId"], "steered-item");
        let (session, repeated) = Fixture::dispatch(session, steer.clone()).await.unwrap();
        assert_eq!(repeated.unwrap(), result);
        let creation_id = uuid::Uuid::new_v4().to_string();
        let mut create = f.request("session.create", json!({"requestId":creation_id,"parameters":{"reasoningEffort":"high","serviceTier":"fast"},"options":{"permissionPreset":"ask"},"model":{"providerId":"provider","modelId":"model"},"worktree":{"mode":"source"}}), Some(&creation_id));
        create["context"] = steer["context"].clone();
        let mut creating = Fixture::dispatch(session, create.clone());
        f.call("areal/server/status").await.reply(json!({"acceptingWork":true}));
        let native_create = tokio::select! { call = f.call("areal/thread/start") => call, result = &mut creating => panic!("local create returned before dispatch: {:?}", result.unwrap().1) };
        assert_eq!(native_create.request["params"]["requestId"], creation_id);
        assert_eq!(native_create.request["params"]["parameters"]["serviceTier"], "fast");
        let (_, native_pending) = f.host.journal.native_snapshot("project").await.unwrap();
        assert!(!native_pending["pending"].as_array().unwrap().iter().any(|entry| entry["method"] == "workbench/thread/create"));
        native_create.reply(json!({"thread":{"id":"original-created"}}));
        let (session, created) = creating.await.unwrap();
        let created = created.unwrap();
        assert_eq!(created["admissionState"], "accepted");
        assert_eq!(created["threadId"], "original-created");
        assert_eq!(created["nativeRequestId"], creation_id);
        assert_eq!(created["receipt"]["result"]["executionProjectId"], "project");
        let (_, command_complete) = f.host.journal.native_snapshot(&session.creation_command_scope("project")).await.unwrap();
        assert_eq!(command_complete["outcomes"][&creation_id]["method"], "workbench/thread/create");
        let (session, duplicate) = Fixture::dispatch(session, create).await.unwrap();
        assert_eq!(duplicate.unwrap(), created);
        // 旧远程客户端仍用原请求形状，执行来自同源后台。
        let mut remote = f.session("a");
        assert!(remote.uses_workbench_execution());
        remote.source_id = "another-source".into();
        assert!(!remote.uses_workbench_execution());
        remote.source_id = f.source.clone();
        let remote_send = f.request("session.send", json!({"threadId":"thread","expectedConfigRevision":1,"text":"Remote continue"}), Some(&uuid::Uuid::new_v4().to_string()));
        let sending = Fixture::dispatch(remote, remote_send.clone());
        f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
        // 已见执行中的轮次结束后，Host 会另读一次会话来刷新导航摘要。
        let root = f.host.slots.borrow()["project"].registration.workspace.clone();
        f.call("thread/read").await.reply(json!({"thread":{"id":"thread","sessionId":"thread","cwd":root,"desktop":{"configuration":{"options":{}}}}}));
        f.workspace_admission().await;
        let turn = f.call("areal/turn/start").await;
        let text = turn.request["params"]["input"][0]["text"].as_str().unwrap();
        assert_eq!(text, "Remote continue");
        turn.reply(json!({"turn":{"id":"remote-turn"}}));
        let (remote, accepted) = sending.await.unwrap();
        let accepted = accepted.unwrap();
        let (remote, repeated) = Fixture::dispatch(remote, remote_send).await.unwrap();
        assert_eq!(repeated.unwrap(), accepted);
        let remote_connection = remote.connection.clone();
        let mut creating = Fixture::dispatch(remote, f.request("session.create", json!({}), Some(&uuid::Uuid::new_v4().to_string())));
        let created = tokio::select! { call = f.call("areal/thread/start") => call, result = &mut creating => panic!("remote create returned before dispatch: {:?}", result.unwrap().1) };
        assert_eq!(created.request["params"]["options"]["permissionPreset"], "ask");
        created.reply(json!({"thread":{"id":"remote-created"}}));
        let (_, created) = creating.await.unwrap();
        assert_eq!(created.unwrap()["admissionState"], "accepted");
        drop(SessionSlot {host:f.host.clone(),peer:None,pending:false,connection:Some(remote_connection.clone())});
        steer["commandId"] = json!(uuid::Uuid::new_v4().to_string());
        let independent = Fixture::dispatch(session, steer);
        f.call("areal/thread/observe").await.reply(json!({"thread":{"id":"thread","status":{"type":"active"},"turns":[{"id":"turn","status":"inProgress","items":[]}]},"ownership":{"kind":"ordinary"}}));
        f.workspace_admission().await;
        f.call("turn/steer").await.reply(json!({"turnId":"turn"}));
        let (_, result) = independent.await.unwrap();
        assert_eq!(result.unwrap()["admissionState"],"accepted");
        assert!(f.calls.try_recv().is_err());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_write_uploads_attachments_in_chunks_and_replays_the_final_receipt() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let generation = f.host.identity.generation.clone();
            let upload = uuid::Uuid::new_v4().to_string();
            let bytes = b"%PDF-1.7\nhello attachment".to_vec();
            let chunk = |offset: usize, part: &[u8]| {
                let mut request = f.request("attachment.upload", json!({"threadId":"thread","uploadId":upload,"mimeType":"application/pdf","sizeBytes":bytes.len(),"offset":offset,"base64":base64::engine::general_purpose::STANDARD.encode(part)}), None);
                request["context"] = json!({"projectId":"project","gatewayGeneration":generation,"grantRevision":0,"serviceGeneration":"core-generation"});
                request
            };
            let (_, legacy) = Fixture::dispatch(f.session("a"), chunk(0, &bytes[..10])).await.unwrap();
            assert!(legacy.is_err());
            let session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
            let (session, first) = Fixture::dispatch(session, chunk(0, &bytes[..10])).await.unwrap();
            assert_eq!(first.unwrap()["receivedBytes"], 10);
            let (session, again) = Fixture::dispatch(session, chunk(0, &bytes[..10])).await.unwrap();
            assert_eq!(again.unwrap()["receivedBytes"], 10);
            let (session, changed) = Fixture::dispatch(session, chunk(0, b"0123456789")).await.unwrap();
            assert_eq!(changed.unwrap_err().to_string(), "COMMAND_CONFLICT");
            let (session, gap) = Fixture::dispatch(session, chunk(12, &bytes[12..])).await.unwrap();
            assert_eq!(gap.unwrap_err().to_string(), "TARGET_CHANGED");
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().endpoint = format!("ws://{}/", listener.local_addr().unwrap());
            let uri = format!("areal://blob/{:x}", <sha2::Sha256 as sha2::Digest>::digest(&bytes));
            let core = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    let mut byte = [0];
                    socket.read_exact(&mut byte).await.unwrap();
                    head.push(byte[0]);
                }
                let head = String::from_utf8(head).unwrap().to_lowercase();
                assert!(head.starts_with("post /areal/blobs?threadid=thread "));
                assert!(head.contains("authorization: bearer original-owner-token\r\n"));
                assert!(head.contains("content-type: application/pdf\r\n"));
                let mut body = vec![0; bytes.len()];
                socket.read_exact(&mut body).await.unwrap();
                assert_eq!(body, bytes);
                let reply = json!({"uri":uri,"mimeType":"application/pdf","sizeBytes":bytes.len()}).to_string();
                socket.write_all(format!("HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).as_bytes()).await.unwrap();
            };
            let ((session, done), _) = tokio::join!(async { Fixture::dispatch(session, chunk(10, &bytes[10..])).await.unwrap() }, core);
            let done = done.unwrap();
            assert_eq!(done["attachment"]["uri"], uri);
            assert_eq!(done["attachment"]["sizeBytes"], bytes.len());
            // 末块回复丢失后重发：直接拿回同一份回执，不再访问 Core。
            let (mut session, replay) = Fixture::dispatch(session, chunk(10, &bytes[10..])).await.unwrap();
            assert_eq!(replay.unwrap(), done);
            // 即使调用方从首块重传，也要核完整体内容，不能只凭相同的末块返回旧附件。
            let first = session.request(&chunk(0, b"0123456789")).await.unwrap();
            assert!(first.get("attachment").is_none());
            // 冲突回复也可能丢失；同一末块不能跳过刚刚失败的整文件校验。
            for _ in 0..2 {
                assert_eq!(session.request(&chunk(10, &bytes[10..])).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
            }
            let checks = async {
                assert_eq!(session.request(&chunk(0, &bytes[..7])).await.unwrap()["receivedBytes"], 7);
                assert_eq!(session.request(&chunk(7, &bytes[7..])).await.unwrap(), done);
                // 改变分块边界的整文件通过后，最新和最初的两种末块都可独立取回回复。
                for offset in [7, 10] {
                    assert_eq!(session.request(&chunk(offset, &bytes[offset..])).await.unwrap(), done);
                }
                let mut changed = bytes[7..].to_vec();
                changed[0] ^= 1;
                assert_eq!(session.request(&chunk(7, &changed)).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
                assert_eq!(session.request(&chunk(8, &bytes[8..])).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
                assert_eq!(session.request(&chunk(0, &bytes[..5])).await.unwrap()["receivedBytes"], 5);
                assert_eq!(session.request(&chunk(5, &bytes[5..])).await.unwrap(), done);
                assert_eq!(session.request(&chunk(7, &bytes[7..])).await.unwrap_err().to_string(), "COMMAND_CONFLICT");
                assert_eq!(session.request(&chunk(5, &bytes[5..])).await.unwrap(), done);
                assert_eq!(session.request(&chunk(10, &bytes[10..])).await.unwrap(), done);
            };
            tokio::select! {
                () = checks => {},
                _ = listener.accept() => panic!("confirmed upload reissued its POST"),
            }
            let mut foreign = Session::local(f.host.clone(), "other-connection".into()).unwrap();
            assert_eq!(foreign.request(&chunk(10, &bytes[10..])).await.unwrap_err().to_string(), "TARGET_CHANGED");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn attachment_read_chunks_are_bound_to_the_original_thread_and_connection() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().endpoint =
            format!("ws://{}/", listener.local_addr().unwrap());
        let limit = 256 * 1024;
        let bytes = vec![b'a'; 4 * limit + 17];
        let uri = format!("areal://blob/{:x}", <sha2::Sha256 as sha2::Digest>::digest(&bytes));
        let request = |thread: &str, offset: usize| {
            let mut request = f.request("attachment.read", json!({"threadId":thread,"uri":uri,"offset":offset}), None);
            request["context"] = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,"grantRevision":0,"serviceGeneration":"core-generation"});
            request
        };
        let body = bytes.clone();
        let expected_path = format!("get /areal/blobs/{}?threadid=thread ", uri.strip_prefix("areal://blob/").unwrap());
        let core = tokio::task::spawn_local(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            while !head.ends_with(b"\r\n\r\n") {
                let mut byte = [0];
                socket.read_exact(&mut byte).await.unwrap();
                head.push(byte[0]);
            }
            let head = String::from_utf8(head).unwrap().to_lowercase();
            assert!(head.starts_with(&expected_path));
            assert!(head.contains("authorization: bearer original-owner-token\r\n"));
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\n\r\n", body.len()).as_bytes()).await.unwrap();
            socket.write_all(&body).await.unwrap();
        });
        let mut session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
        let first = session.request(&request("thread", 0)).await.unwrap();
        core.await.unwrap();
        assert_eq!(first["nextOffset"], limit);
        assert!(serde_json::to_vec(&first).unwrap().len() < 1024 * 1024);
        let mut foreign = Session::local(f.host.clone(), "other-connection".into()).unwrap();
        assert!(foreign.request(&request("thread", limit)).await.is_err());
        assert!(session.request(&request("other-thread", limit)).await.is_err());
        for offset in (limit..bytes.len()).step_by(limit) {
            let result = session.request(&request("thread", offset)).await.unwrap();
            let end = (offset + limit).min(bytes.len());
            assert_eq!(result["offset"], offset);
            assert_eq!(result["nextOffset"], json!((end < bytes.len()).then_some(end)));
            assert_eq!(base64::engine::general_purpose::STANDARD.decode(result["base64"].as_str().unwrap()).unwrap(), bytes[offset..end]);
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn rejected_uploads_release_capacity_for_the_next_attachment() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        let generation = f.host.identity.generation.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        f.host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().endpoint = format!("ws://{}/", listener.local_addr().unwrap());
        let mut session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
        for _ in 0..4 {
            let mut request = f.request("attachment.upload", json!({"threadId":"thread","uploadId":uuid::Uuid::new_v4().to_string(),"mimeType":"text/plain","sizeBytes":1,"offset":0,"base64":"QQ=="}), None);
            request["context"] = json!({"projectId":"project","gatewayGeneration":generation,"grantRevision":0,"serviceGeneration":"core-generation"});
            let core = async {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    let mut byte = [0]; socket.read_exact(&mut byte).await.unwrap(); head.push(byte[0]);
                }
                let mut body = [0]; socket.read_exact(&mut body).await.unwrap();
                let reply = r#"{"error":{"code":-32602}}"#;
                socket.write_all(format!("HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{reply}", reply.len()).as_bytes()).await.unwrap();
            };
            let ((next, result), _) = tokio::join!(async { Fixture::dispatch(session, request).await.unwrap() }, core);
            assert_eq!(result.unwrap_err().to_string(), "ATTACHMENT_UNSUPPORTED");
            session = next;
        }
        let mut next = f.request("attachment.upload", json!({"threadId":"thread","uploadId":uuid::Uuid::new_v4().to_string(),"mimeType":"text/plain","sizeBytes":2,"offset":0,"base64":"QQ=="}), None);
        next["context"] = json!({"projectId":"project","gatewayGeneration":generation,"grantRevision":0,"serviceGeneration":"core-generation"});
        let (_, result) = Fixture::dispatch(session, next).await.unwrap();
        assert_eq!(result.unwrap()["receivedBytes"], 1);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn remembered_approvals_need_gui_write_and_core_permission() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut legacy = f.answer(json!("token"), &uuid::Uuid::new_v4().to_string());
            legacy["params"]["decision"] = json!("allowSession");
            let (_, rejected) = Fixture::dispatch(f.session("a"), legacy).await.unwrap();
            assert_eq!(rejected.unwrap_err().to_string(), "INVALID_PARAMS");
            let generation = f.host.identity.generation.clone();
            let mut session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
            for remember in [false, true] {
                let mut item = Fixture::item("pending");
                item["effectivePermissions"] = json!({"rememberAllowed":remember});
                let mut read = f.request("attention.read", Fixture::target(), None);
                read["context"] = json!({"projectId":"project"});
                let reading = Fixture::dispatch(session, read);
                f.call("areal/interaction/list").await.reply(json!({"data":[item.clone()]}));
                let (next, detail) = reading.await.unwrap();
                let detail = detail.unwrap();
                let mut answer = f.answer(detail["reviewToken"].clone(), &uuid::Uuid::new_v4().to_string());
                answer["params"]["decision"] = json!("allowProject");
                answer["context"] = json!({"projectId":"project","gatewayGeneration":generation,"grantRevision":0,"serviceGeneration":"core-generation"});
                let answering = Fixture::dispatch(next, answer);
                f.call("areal/interaction/list").await.reply(json!({"data":[item]}));
                if remember {
                    let call = f.call("areal/interaction/respond").await;
                    assert_eq!(call.request["params"]["decision"], "allowProject");
                    call.reply(json!({"answered":true,"requestId":"interaction"}));
                    let mut answered = Fixture::item("answered");
                    answered["effectivePermissions"] = json!({"rememberAllowed":true});
                    f.call("areal/interaction/list").await.reply(json!({"data":[answered]}));
                }
                let (next, result) = answering.await.unwrap();
                if remember {
                    assert_eq!(result.unwrap()["admissionState"], "accepted");
                } else {
                    assert_eq!(result.unwrap_err().to_string(), "INVALID_PARAMS");
                }
                session = next;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn gui_write_create_carries_permission_preset_and_profile_only_for_declaring_clients() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let options = json!({"permissionPreset":"autoReview","agentProfile":{"id":"reviewer","revision":"r3"}});
            let legacy = f.request("session.create", options.clone(), Some(&uuid::Uuid::new_v4().to_string()));
            let (_, rejected) = Fixture::dispatch(f.session("a"), legacy).await.unwrap();
            assert_eq!(rejected.unwrap_err().to_string(), "INVALID_PARAMS");
            let generation = f.host.identity.generation.clone();
            let mut create = f.request("session.create", options, Some(&uuid::Uuid::new_v4().to_string()));
            create["context"] = json!({"projectId":"project","gatewayGeneration":generation,"grantRevision":0,"serviceGeneration":"core-generation"});
            let session = Session::local(f.host.clone(), "local-connection".into()).unwrap();
            let creating = Fixture::dispatch(session, create);
            f.call("areal/capabilities").await.reply(json!({"features":{"threadStartAdmissionGuard":true,"permissionPresets":true,"threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch","coreInstanceId":"instance"}}},"methods":["areal/thread/start","areal/request/read"]}));
            f.call("areal/profile/list").await.reply(json!({"data":[{"id":"reviewer","revision":"r3"}]}));
            let start = f.call("areal/thread/start").await;
            assert_eq!(start.request["params"]["options"]["permissionPreset"], "autoReview");
            assert_eq!(start.request["params"]["agentProfile"], json!({"id":"reviewer","revision":"r3"}));
            // 只核对交给 Core 的参数；回执语义由已有创建恢复测试覆盖。
            creating.abort();
            drop(start);
        })
        .await;
}

struct OwnerHeaders;
impl tokio_tungstenite::tungstenite::handshake::server::Callback for OwnerHeaders {
    fn on_request(
        self,
        request: &tokio_tungstenite::tungstenite::handshake::server::Request,
        response: tokio_tungstenite::tungstenite::handshake::server::Response,
    ) -> Result<
        tokio_tungstenite::tungstenite::handshake::server::Response,
        tokio_tungstenite::tungstenite::handshake::server::ErrorResponse,
    > {
        assert_eq!(
            request.headers()["authorization"],
            "Bearer original-owner-token"
        );
        Ok(response)
    }
}

#[tokio::test(flavor = "current_thread")]
async fn permission_boundary_rejects_submit_only_create_and_configure() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        f.grant("a", |grant| grant["capabilities"] = json!(["observe", "submit"]));
        for options in [
            json!({"permissionPreset":"fullAccess"}),
            json!({"permissionPreset":"autoReview"}),
            json!({"preapprovedTools":["exec_command"]}),
        ] {
            for method in ["session.control", "session.create"] {
                let params = if method == "session.control" {
                    json!({"threadId":"thread","operation":"configure","expectedRevision":1,"values":{"options":options}})
                } else if options.get("preapprovedTools").is_some() {
                    json!({"options":options})
                } else { options.clone() };
                let request = f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()));
                let mut session = f.session("a");
                session.gui_write = true;
                let (_, result) = Fixture::dispatch(session, request).await.unwrap();
                assert_eq!(result.unwrap_err().to_string(), "FORBIDDEN", "{method}: {options}");
                assert!(f.calls.try_recv().is_err());
            }
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn project_list_boundary_preserves_local_visibility_and_remote_grants() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let request = json!({"id":"projects","method":"project.list","params":{}});
            let local = Session::local(f.host.clone(), "local-projects".into()).unwrap();
            let (_, result) = Fixture::dispatch(local, request.clone()).await.unwrap();
            let result = result.unwrap();
            assert_eq!(
                result["projects"].as_array().unwrap().len(),
                f.host.slots.borrow().len()
            );
            assert_eq!(result["projects"][0]["projectId"], "project");
            let (_, result) = Fixture::dispatch(f.session("a"), request.clone())
                .await
                .unwrap();
            assert_eq!(result.unwrap()["projects"][0]["projectId"], f.alias);
            f.grant("a", |grant| grant["projectIds"] = json!([]));
            let (_, result) = Fixture::dispatch(f.session("a"), request).await.unwrap();
            assert_eq!(result.unwrap()["projects"], json!([]));
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn configure_permission_boundary_requires_core_full_access_and_preserves_authorized_options()
{
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        for (index, (options, full_access)) in [
            (json!({"permissionPreset":"fullAccess"}), false),
            (json!({"permissionPreset":"fullAccess"}), true),
            (json!({"permissionPreset":"autoReview"}), false),
            (json!({"preapprovedTools":["exec_command"]}), false),
            (json!({"permissionPreset":"ask","preapprovedTools":[]}), false),
        ]
        .into_iter()
        .enumerate()
        {
            if index > 0 {
                f.reconnect().await;
            }
            let session = Session::local(f.host.clone(), "local-options".into()).unwrap();
            let mut request = f.request("session.control", json!({"threadId":"thread","operation":"configure","expectedRevision":1,"values":{"options":options}}), Some(&uuid::Uuid::new_v4().to_string()));
            request["context"] = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,"grantRevision":0,"serviceGeneration":"core-generation"});
            let configuring = Fixture::dispatch(session, request);
            let mut caps = Fixture::capabilities();
            caps["features"]["permissionPresets"] = json!(true);
            caps["features"]["permissionFullAccess"] = json!(full_access);
            f.call("areal/capabilities").await.reply(caps);
            if options["permissionPreset"] == "fullAccess" && !full_access {
                assert_eq!(configuring.await.unwrap().1.unwrap_err().to_string(), "CORE_INCOMPATIBLE");
                assert!(f.calls.try_recv().is_err());
                continue;
            }
            f.call("areal/thread/observe").await.reply(Fixture::idle_thread(1));
            f.call("areal/thread/inspect").await.reply(json!({"configuration":{"revision":1,"options":{}}}));
            let configure = f.call("areal/thread/configure").await;
            for (key, value) in options.as_object().unwrap() {
                assert_eq!(configure.request["params"]["options"][key], *value);
            }
            configure.reply(json!({"revision":2}));
            assert_eq!(configuring.await.unwrap().1.unwrap()["admissionState"], "accepted");
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn submit_only_browser_cannot_bypass_approval_with_nested_creation_options() {
    use ring::signature::KeyPair;
    tokio::task::LocalSet::new().run_until(async {
        let f = Fixture::new().await;
        let random = ring::rand::SystemRandom::new();
        let algorithm = &ring::signature::ECDSA_P256_SHA256_FIXED_SIGNING;
        let pkcs8 = ring::signature::EcdsaKeyPair::generate_pkcs8(algorithm, &random).unwrap();
        let key = ring::signature::EcdsaKeyPair::from_pkcs8(algorithm, pkcs8.as_ref(), &random).unwrap();
        let device = uuid::Uuid::new_v4().to_string();
        storage::write(&f.host.home.join("host/browser-grants.json"), &json!({"version":1,"devices":[{
            "deviceId":device,"publicKey":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key.public_key().as_ref()),"scopes":["observe","submit"]
        }]})).unwrap();
        let _listener = crate::server::loopback::bind(f.host.clone(), true).await.unwrap();
        for options in [
            json!({"permissionPreset":"autoReview"}),
            json!({"preapprovedTools":["exec_command"]}),
            json!({"permissionPreset":"fullAccess"}),
        ] {
            for method in ["session.create", "session.control"] {
                let params = if method == "session.create" { json!({"options":options}) }
                    else { json!({"threadId":"thread","operation":"configure","expectedRevision":1,"values":{"options":options}}) };
                let mut request = f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()));
                request["context"] = json!({"projectId":"project","gatewayGeneration":f.host.identity.generation,"grantRevision":0,"serviceGeneration":"core-generation"});
                let session = Session::browser(f.host.clone(), "browser-options".into(), device.clone()).unwrap();
                assert!(session.authorize(Some("project"), "submit").is_ok());
                let (_, result) = Fixture::dispatch(session, request).await.unwrap();
                assert_eq!(result.unwrap_err().to_string(), "FORBIDDEN", "{method}: {options}");
            }
        }
        assert!(f.calls.is_empty());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn remote_authorization_uses_committed_grants_during_credential_io_and_revokes_at_commit() {
    tokio::task::LocalSet::new().run_until(async {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let gate = std::sync::Mutex::new(Some((entered_tx, release_rx)));
        let f = Fixture::with_write_hook(Some(std::sync::Arc::new(move || {
            if let Some((entered, release)) = gate.lock().unwrap().take() {
                let _ = entered.send(());
                release.recv().unwrap();
            }
        }))).await;
        let session = f.session("a");
        let snapshot = f.host.remote.snapshot(&f.host.registry).unwrap();
        let mut config = snapshot["config"].clone();
        config["deviceGrants"][0]["status"] = json!("revoked");
        config["deviceGrants"][0]["revision"] = json!(2);
        // 附带一条凭据变更（如撤销/轮换 Relay capability），触发真正的加密 vault 写入屏障。
        config["capability"] = json!("rotated-relay-capability-during-revoke");
        let projects = [f.alias.clone()];
        let mut writing = Box::pin(f.host.remote.dispatch_async("remote.gateway.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":f.host.identity.generation,"sourceId":f.source,"expectedRevision":snapshot["revision"],"config":config}), "fixture", &f.host.identity.generation, &f.host.registry, &projects));
        tokio::select! {
            result = entered_rx => result.unwrap(),
            result = &mut writing => panic!("replacement ended before barrier: {result:?}"),
        }
        let during = session.authorize(Some(&f.alias), "observe");
        release_tx.send(()).unwrap();
        let completed = writing.await.unwrap();
        let after = session.authorize(Some(&f.alias), "observe");
        assert!(during.is_ok(), "in-flight credentials rejected a committed grant: {during:?}");
        assert_eq!(completed["state"], "completed");
        assert!(after.is_err(), "revoked grant remained usable after durable commit");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn loopback_attention_read_and_interaction_respond_share_connection_token_key() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let mut listener = crate::server::loopback::bind(f.host.clone(), true)
                .await
                .unwrap();
            let ticket = f
                .host
                .loopback
                .ticket(areal_protocol::host::LocalWebTicketParams {
                    client_instance_id: None,
                    window_epoch: None,
                    expected_generation: f.host.identity.generation.clone(),
                    origin: "areal-ui://app".into(),
                })
                .unwrap();
            let _server = tokio::task::spawn_local(async move {
                let _ = listener.run().await;
            });
            use tokio_tungstenite::tungstenite::client::IntoClientRequest;
            let mut request = ticket.websocket_url.clone().into_client_request().unwrap();
            request
                .headers_mut()
                .insert("origin", "areal-ui://app".parse().unwrap());
            let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
            socket
                .send(Message::Text(
                    json!({
                        "version": 1,
                        "id": "hello",
                        "method": "hello",
                        "params": {
                            "protocolVersions": [1],
                            "capabilities": ["gui-read-v1", "gui-write-v1"],
                            "ticket": ticket.ticket,
                            "expectedGeneration": ticket.generation
                        }
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            let hello: Value = serde_json::from_str(
                tokio::time::timeout(Duration::from_secs(5), socket.next())
                    .await
                    .expect("loopback response")
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            let gateway_generation = hello["result"]["gatewayGeneration"]
                .as_str()
                .unwrap()
                .to_owned();
            let context = json!({
                "projectId": "project",
                "gatewayGeneration": gateway_generation,
                "grantRevision": 0,
                "serviceGeneration": "core-generation"
            });
            socket
                .send(Message::Text(
                    json!({
                        "version": 1,
                        "id": "read",
                        "method": "attention.read",
                        "context": context,
                        "params": Fixture::target()
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("pending")]}));
            let reviewed: Value = serde_json::from_str(
                tokio::time::timeout(Duration::from_secs(5), socket.next())
                    .await
                    .expect("loopback response")
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(reviewed["id"], "read");
            let token = reviewed["result"]["reviewToken"].clone();
            assert!(token.is_string(), "{reviewed}");

            let mut params = Fixture::target();
            params["argumentsDigest"] = json!(ORIGINAL_DIGEST);
            params["decision"] = json!("allowOnce");
            params["reviewToken"] = token;
            socket
                .send(Message::Text(
                    json!({
                        "version": 1,
                        "id": "respond",
                        "method": "interaction.respond",
                        "commandId": uuid::Uuid::new_v4().to_string(),
                        "context": context,
                        "params": params
                    })
                    .to_string()
                    .into(),
                ))
                .await
                .unwrap();
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("pending")]}));
            f.call("areal/interaction/respond")
                .await
                .reply(json!({"answered":true,"requestId":"interaction"}));
            f.call("areal/interaction/list")
                .await
                .reply(json!({"data":[Fixture::item("answered")]}));
            let responded: Value = serde_json::from_str(
                tokio::time::timeout(Duration::from_secs(5), socket.next())
                    .await
                    .expect("loopback response")
                    .unwrap()
                    .unwrap()
                    .to_text()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(responded["id"], "respond");
            assert_eq!(
                responded["result"]["admissionState"], "accepted",
                "{responded}"
            );
        })
        .await;
}

#[tokio::test]
async fn cloud_navigation_inherits_only_the_original_source_and_project_grant() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let record = uuid::Uuid::new_v4().to_string();
            let id = format!("cloud-session:{}:{record}", f.source);
            let home = crate::server::library_store::source_home(&f.host, &f.source).unwrap();
            storage::write(
                &home.join("cloud-sessions.json"),
                &json!([
                    {"id":record,"projectId":f.alias,"binding":{"threadId":"remote-thread"}}
                ]),
            )
            .unwrap();
            let mut remote = f.session("a");
            assert!(remote.authorize(Some(&id), "observe").is_ok());
            assert_eq!(remote.project_id(&id).unwrap(), id);
            remote.source_id = "another-source".into();
            assert!(remote.authorize(Some(&id), "observe").is_err());
            remote.source_id = f.source.clone();
            f.grant("a", |grant| grant["projectIds"] = json!([]));
            assert!(remote.authorize(Some(&id), "observe").is_err());
            let local = Session::local(f.host.clone(), "local-cloud".into()).unwrap();
            assert!(local.authorize(Some(&id), "observe").is_ok());
            let removed = f.host.slots.borrow_mut().remove("project").unwrap();
            assert!(local.authorize(Some(&id), "observe").is_err());
            f.host.slots.borrow_mut().insert("project".into(), removed);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn remote_observer_recovers_from_broadcast_lag_without_invalidating_subscription() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            let opening = Fixture::dispatch(
                f.session("a"),
                f.request("session.open", json!({"threadId": "thread"}), None),
            );
            let observe = f.call("areal/thread/observe").await;
            let notifications = observe.responses.clone();
            observe.reply(json!({
                "thread": {
                    "id": "thread",
                    "preview": "测试一下",
                    "status": {"type": "active"},
                    "desktop": {"configuration": {"revision": 1}, "queue": {"items": []}},
                    "turns": [{
                        "id": "turn-1",
                        "status": "inProgress",
                        "items": [
                            {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "测试一下"}]},
                            {"id": "a1", "type": "agentMessage", "text": ""}
                        ]
                    }]
                },
                "ownership": {"kind": "ordinary"}
            }));
            let (mut session, result) = opening.await.unwrap();
            let opened = result.unwrap();
            assert_eq!(opened["sequence"], 0);
            assert_eq!(opened["snapshot"]["activeTurnId"], "turn-1");

            // Flood more than the broadcast channel capacity (512) to force RecvError::Lagged.
            for index in 0..600 {
                notifications
                    .send(CoreResponse::Message(json!({
                        "method": "item/agentMessage/delta",
                        "params": {"threadId": "thread", "turnId": "turn-1", "itemId": "a1", "delta": format!("t{index}")}
                    })))
                    .unwrap();
            }
            notifications
                .send(CoreResponse::Message(json!({
                    "method": "turn/completed",
                    "params": {"threadId": "thread", "turn": {"id": "turn-1", "status": "completed"}}
                })))
                .unwrap();

            let incoming = session.next_event().await.unwrap();
            let updating = tokio::task::spawn_local(async move {
                let res = session.event(incoming).await;
                (session, res)
            });
            loop {
                let call = f.calls.recv().await.expect("expected Core RPC");
                match call.request["method"].as_str() {
                    Some("areal/model/list") => call.reply(json!({"data": []})),
                    Some("areal/capabilities") => call.reply(Fixture::capabilities()),
                    Some("areal/thread/observe") => {
                        call.reply(json!({
                            "thread": {
                                "id": "thread",
                                "preview": "测试一下",
                                "status": {"type": "idle"},
                                "desktop": {"configuration": {"revision": 1}, "queue": {"items": []}},
                                "turns": [{
                                    "id": "turn-1",
                                    "status": "completed",
                                    "items": [
                                        {"id": "u1", "type": "userMessage", "content": [{"type": "text", "text": "测试一下"}]},
                                        {"id": "a1", "type": "agentMessage", "text": "最终回复"}
                                    ]
                                }]
                            },
                            "ownership": {"kind": "ordinary"}
                        }));
                        break;
                    }
                    other => panic!("unexpected Core RPC during lag recovery: {other:?}"),
                }
            }
            let (session, updated) = updating.await.unwrap();
            let updated = updated.unwrap().expect("lagged remote observer must emit fresh snapshot");
            assert_eq!(updated["event"], "session.updated");
            assert_eq!(updated["sequence"], 1);
            assert!(updated["snapshot"]["activeTurnId"].is_null());
            assert_eq!(updated["snapshot"]["turns"][0]["items"][1]["preview"], "最终回复");
            assert!(session.viewer.is_some(), "subscription must stay alive after lag");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn operator_without_manage_can_configure_full_access_and_wildcard_grant_lists_all_projects() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            // Default Operator capabilities (submit + answer, no manage) + wildcard "*" project scope.
            f.grant("a", |grant| {
                grant["capabilities"] = json!([
                    "observe",
                    "review",
                    "submit",
                    "interrupt",
                    "answer",
                    "pauseTask"
                ]);
                grant["projectIds"] = json!(["*"]);
            });
            // Wildcard "*" exposes registered projects.
            let (_, listed) = Fixture::dispatch(
                f.session("a"),
                json!({"id": "projects", "method": "project.list", "params": {}}),
            )
            .await
            .unwrap();
            assert_eq!(listed.unwrap()["projects"][0]["projectId"], f.alias);

            // Operator can configure fullAccess when Core supports permissionFullAccess.
            let request = f.request(
                "session.control",
                json!({
                    "threadId": "thread",
                    "operation": "configure",
                    "expectedRevision": 1,
                    "values": {"options": {"permissionPreset": "fullAccess"}}
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let configuring = Fixture::dispatch(f.session("a"), request);
            let mut caps = Fixture::capabilities();
            caps["features"]["permissionPresets"] = json!(true);
            caps["features"]["permissionFullAccess"] = json!(true);
            f.call("areal/capabilities").await.reply(caps);
            f.call("areal/thread/observe")
                .await
                .reply(Fixture::idle_thread(1));
            f.call("areal/thread/inspect")
                .await
                .reply(json!({"configuration": {"revision": 1, "options": {}}}));
            let configure = f.call("areal/thread/configure").await;
            assert_eq!(
                configure.request["params"]["options"]["permissionPreset"],
                "fullAccess"
            );
            configure.reply(json!({"revision": 2}));
            assert_eq!(
                configuring.await.unwrap().1.unwrap()["admissionState"],
                "accepted"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn remote_device_cannot_collect_full_diagnostics_and_health_summary_stays_project_scoped() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            // 在 Host 上制造宿主级 panic、损坏 update.json，以及未授权的第二个降级项目。
            let _ = crate::diagnostics::write_panic_record(
                &f.host.home,
                "host",
                Some(("/var/tmp/private-host/core/host/src/server.rs", 88, 1)),
                "   0: areal_host::server::run\n             at /var/tmp/private-host/core/host/src/server.rs:88:1\n",
            );
            std::fs::write(f.host.home.join("host/update.json"), b"{corrupt-update}").unwrap();
            let ws2 = f.root.path().join("ws-other");
            std::fs::create_dir(&ws2).unwrap();
            let mut other_slot = crate::server::Slot::imported(crate::ProjectRegistration {
                project_id: "other-project".into(),
                workspace: ws2.canonicalize().unwrap(),
                data_dir: f.host.home.join("other-data"),
                source: crate::ProjectSource::Cli,
                default_binding: false,
            });
            other_slot.uncertain_start = true;
            f.host
                .slots
                .borrow_mut()
                .insert("other-project".into(), other_slot);

            // 1. 远程已配对设备调用 diagnostics.collect 必须一律返回 FORBIDDEN（即使持有全部远程能力）。
            let mut remote_session = f.session("a");
            remote_session.gui_read = true;
            remote_session.gui_write = true;
            let collect_err = remote_session
                .request(&json!({"id": "rc1", "method": "diagnostics.collect", "params": {}}))
                .await
                .unwrap_err();
            assert!(collect_err.to_string().contains("FORBIDDEN"));

            // 2. 远程设备调用 diagnostics.healthSummary 只可见自己授权项目（"project"），
            // 绝不可看到宿主 panic、updateUnknown 或未授权的 other-project 降级。
            let summary_clean = remote_session
                .request(&json!({"id": "rh1", "method": "diagnostics.healthSummary", "params": {}}))
                .await
                .unwrap();
            assert_eq!(summary_clean["scope"], "project-scoped");
            assert_eq!(summary_clean["degraded"], false);
            assert_eq!(summary_clean["shouldPromptRecall"], false);
            assert_eq!(summary_clean["recentPanicCount"], 0);
            assert_eq!(summary_clean["quarantinedCount"], 0);
            assert_eq!(summary_clean["updateUnknown"], false);
            assert_eq!(summary_clean["affectedProjectCount"], 0);

            // 3. 当且仅当其已获授权的 "project" 降级时，才在 authorizedDegradedProjects 中看到该别名。
            f.host
                .slots
                .borrow_mut()
                .get_mut("project")
                .unwrap()
                .uncertain_start = true;
            let summary_degraded = remote_session
                .request(&json!({"id": "rh2", "method": "diagnostics.healthSummary", "params": {}}))
                .await
                .unwrap();
            assert_eq!(summary_degraded["scope"], "project-scoped");
            assert_eq!(summary_degraded["degraded"], true);
            assert_eq!(summary_degraded["affectedProjectCount"], 1);
            assert_eq!(
                summary_degraded["authorizedDegradedProjects"],
                json!([f.alias])
            );
            assert_eq!(summary_degraded["recentPanicCount"], 0);
            assert_eq!(summary_degraded["updateUnknown"], false);
        })
        .await;
}

#[tokio::test]
async fn attention_read_and_respond_use_core_point_read_when_advertised() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            // 显式模拟支持 interactionRead 能力的 Core，验证点查分页、零负载 preflight 与版本漂移拦截。
            f.host
                .schedules
                .connections
                .enable_interaction_read_for_test("project");
            let session = f.session("a");
            let full_body = serde_json::to_string(&json!({
                "tool": "edit_files",
                "generation": 1,
                "effectiveArguments": {"files": [{"path": "book.json", "text": "a".repeat(20_000)}]},
                "effectivePermissions": {"rememberAllowed": true},
                "questions": [],
            }))
            .unwrap();
            let body_version = areal_local_service::storage::digest(full_body.as_bytes());
            let total_bytes = full_body.len();
            let meta = json!({
                "requestId": "interaction",
                "threadId": "thread",
                "turnId": "turn",
                "callId": "call",
                "kind": "approval",
                "status": "pending",
                "expiresAt": 4_000_000_000u64,
                "questions": [],
                "tool": "edit_files",
                "generation": 1,
                "effectivePermissions": {"rememberAllowed": true},
                "effectiveArguments": null,
                "argumentsDigest": ORIGINAL_DIGEST,
                "response": null,
            });

            // 1. 第一页 attention.read 应走 areal/interaction/read(offset=0, maxBytes=16384)。
            let req1 = f.request(
                "attention.read",
                json!({"threadId": "thread", "turnId": "turn", "interactionId": "interaction"}),
                None,
            );
            let p1 = Fixture::dispatch(session, req1);
            let call1 = f.call("areal/interaction/read").await;
            assert_eq!(call1.request["params"]["offset"], 0);
            assert_eq!(call1.request["params"]["maxBytes"], 16384);
            call1.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 16384,
                "totalBytes": total_bytes,
                "chunk": &full_body[..16384],
                "complete": false,
            }));
            let (session, res1) = p1.await.unwrap();
            let page1 = res1.unwrap();
            assert_eq!(page1["complete"], false);
            assert!(page1["reviewToken"].is_null());
            let cursor = page1["nextCursor"].as_str().unwrap().to_owned();

            // 2. 第二页带 cursor 续读至末尾并签发 reviewToken。
            let req2 = f.request(
                "attention.read",
                json!({"threadId": "thread", "turnId": "turn", "interactionId": "interaction", "cursor": cursor}),
                None,
            );
            let p2 = Fixture::dispatch(session, req2);
            let call2 = f.call("areal/interaction/read").await;
            assert_eq!(call2.request["params"]["offset"], 16384);
            call2.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 16384,
                "nextOffsetUtf8": total_bytes,
                "totalBytes": total_bytes,
                "chunk": &full_body[16384..],
                "complete": true,
            }));
            let (session, res2) = p2.await.unwrap();
            let page2 = res2.unwrap();
            assert_eq!(page2["complete"], true);
            let token = page2["reviewToken"].as_str().unwrap().to_owned();
            assert_eq!(
                format!(
                    "{}{}",
                    page1["review"]["chunk"].as_str().unwrap(),
                    page2["review"]["chunk"].as_str().unwrap()
                ),
                full_body
            );

            // 3. 若翻页途中 bodyVersion 变化，必须拒绝并报 TARGET_CHANGED。
            let req_drift = f.request(
                "attention.read",
                json!({"threadId": "thread", "turnId": "turn", "interactionId": "interaction", "cursor": page1["nextCursor"]}),
                None,
            );
            let p_drift = Fixture::dispatch(session, req_drift);
            let call_drift = f.call("areal/interaction/read").await;
            call_drift.reply(json!({
                "revision": 2,
                "interaction": meta,
                "bodyVersion": "f".repeat(64),
                "offsetUtf8": 16384,
                "nextOffsetUtf8": total_bytes,
                "totalBytes": total_bytes,
                "chunk": &full_body[16384..],
                "complete": true,
            }));
            let (session, res_drift) = p_drift.await.unwrap();
            assert!(res_drift.unwrap_err().to_string().contains("TARGET_CHANGED"));

            // 4. interaction.respond(allowOnce) 预检应调用零负载 areal/interaction/read(maxBytes=0)。
            let command_id = uuid::Uuid::new_v4().to_string();
            let req_allow = f.request(
                "interaction.respond",
                json!({
                    "threadId": "thread",
                    "turnId": "turn",
                    "interactionId": "interaction",
                    "decision": "allowOnce",
                    "argumentsDigest": ORIGINAL_DIGEST,
                    "reviewToken": token,
                }),
                Some(&command_id),
            );
            let p_allow = Fixture::dispatch(session, req_allow);
            let preflight = f.call("areal/interaction/read").await;
            assert_eq!(preflight.request["params"]["offset"], 0);
            assert_eq!(preflight.request["params"]["maxBytes"], 0);
            preflight.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 0,
                "totalBytes": total_bytes,
                "chunk": "",
                "complete": false,
            }));
            let respond = f.call("areal/interaction/respond").await;
            respond.reply(json!({"decision": "allowOnce", "argumentsDigest": ORIGINAL_DIGEST}));
            // 回执观测阶段也走零负载 areal/interaction/read(maxBytes=0)，不会触发整表读取。
            let observed = f.call("areal/interaction/read").await;
            assert_eq!(observed.request["params"]["offset"], 0);
            assert_eq!(observed.request["params"]["maxBytes"], 0);
            let mut answered_meta = meta.clone();
            answered_meta["status"] = json!("answered");
            observed.reply(json!({
                "revision": 2,
                "interaction": answered_meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 0,
                "totalBytes": total_bytes,
                "chunk": "",
                "complete": false,
            }));
            let (_session, res_allow) = p_allow.await.unwrap();
            let allowed = res_allow.unwrap();
            assert_eq!(allowed["admissionState"], "accepted");
            assert_eq!(allowed["observedState"]["status"], "answered");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn oversized_question_via_interaction_read_validates_answers_before_journal_admission() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host
                .schedules
                .connections
                .enable_interaction_read_for_test("project");
            let session = f.session("a");
            let questions = json!([
                {
                    "id": "choice",
                    "title": format!("请确认 {}", "题".repeat(6_000)),
                    "options": ["opt-a", "opt-b"],
                    "allowFreeText": false,
                }
            ]);
            let review_body = json!({
                "tool": "ask_user_question",
                "generation": null,
                "effectiveArguments": null,
                "effectivePermissions": null,
                "questions": questions,
            });
            let full_body = serde_json::to_string(&review_body).unwrap();
            assert!(full_body.len() > 16384);
            let total_bytes = full_body.len();
            let body_version = areal_local_service::storage::digest(full_body.as_bytes());
            // 新版 Core 的 areal/interaction/read 元数据不包含 questions，正文只经分片返回。
            let meta = json!({
                "requestId": "q-req",
                "threadId": "thread",
                "turnId": "turn",
                "callId": "call",
                "kind": "question",
                "status": "pending",
                "expiresAt": 4_000_000_000u64,
                "questions": [],
                "tool": "ask_user_question",
                "generation": null,
                "effectivePermissions": {"questionsDeferred": true},
                "effectiveArguments": null,
                "argumentsDigest": null,
                "response": null,
            });
            let slice = |offset: usize, max_bytes: usize| {
                let mut end = offset.saturating_add(max_bytes).min(total_bytes);
                while end > offset && !full_body.is_char_boundary(end) {
                    end -= 1;
                }
                (end, &full_body[offset..end])
            };

            // 1. 通过 attention.read 翻页读取完整题目并签发 reviewToken。
            let mut cursor: Option<String> = None;
            let mut session = session;
            let review_token = loop {
                let mut params =
                    json!({"threadId": "thread", "turnId": "turn", "interactionId": "q-req"});
                if let Some(c) = &cursor {
                    params["cursor"] = json!(c);
                }
                let req = f.request("attention.read", params, None);
                let pending = Fixture::dispatch(session, req);
                let call = f.call("areal/interaction/read").await;
                let offset = call.request["params"]["offset"].as_u64().unwrap() as usize;
                let max_bytes = call.request["params"]["maxBytes"].as_u64().unwrap() as usize;
                let (end, chunk) = slice(offset, max_bytes);
                call.reply(json!({
                    "revision": 1,
                    "interaction": meta,
                    "bodyVersion": body_version,
                    "offsetUtf8": offset,
                    "nextOffsetUtf8": end,
                    "totalBytes": total_bytes,
                    "chunk": chunk,
                    "complete": end >= total_bytes,
                }));
                let (next_session, res) = pending.await.unwrap();
                session = next_session;
                let page = res.unwrap();
                if let Some(token) = page["reviewToken"].as_str() {
                    break token.to_owned();
                }
                cursor = page["nextCursor"].as_str().map(str::to_owned);
            };

            // 2. 无效答案必须在 journal 写入前被 Host 拒绝为 INVALID_PARAMS。
            let before = f.host.journal.native_snapshot("project").await.unwrap();
            let bad_req = f.request(
                "interaction.respond",
                json!({
                    "threadId": "thread",
                    "turnId": "turn",
                    "interactionId": "q-req",
                    "answers": {"choice": "invalid-option"},
                    "reviewToken": review_token,
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let bad_pending = Fixture::dispatch(session, bad_req);
            // 零负载预检 + 读完整题目正文分片。
            for _ in 0..2 {
                let call = f.call("areal/interaction/read").await;
                let offset = call.request["params"]["offset"].as_u64().unwrap() as usize;
                let max_bytes = call.request["params"]["maxBytes"].as_u64().unwrap() as usize;
                let (end, chunk) = slice(offset, max_bytes);
                call.reply(json!({
                    "revision": 1,
                    "interaction": meta,
                    "bodyVersion": body_version,
                    "offsetUtf8": offset,
                    "nextOffsetUtf8": end,
                    "totalBytes": total_bytes,
                    "chunk": chunk,
                    "complete": end >= total_bytes,
                }));
            }
            let (session, bad_res) = bad_pending.await.unwrap();
            assert_eq!(bad_res.unwrap_err().to_string(), "INVALID_PARAMS");
            assert_eq!(
                f.host.journal.native_snapshot("project").await.unwrap(),
                before
            );

            // 3. 合法答案应通过预检并成功提交。
            let ok_req = f.request(
                "interaction.respond",
                json!({
                    "threadId": "thread",
                    "turnId": "turn",
                    "interactionId": "q-req",
                    "answers": {"choice": "opt-a"},
                    "reviewToken": review_token,
                }),
                Some(&uuid::Uuid::new_v4().to_string()),
            );
            let ok_pending = Fixture::dispatch(session, ok_req);
            for _ in 0..2 {
                let call = f.call("areal/interaction/read").await;
                let offset = call.request["params"]["offset"].as_u64().unwrap() as usize;
                let max_bytes = call.request["params"]["maxBytes"].as_u64().unwrap() as usize;
                let (end, chunk) = slice(offset, max_bytes);
                call.reply(json!({
                    "revision": 1,
                    "interaction": meta,
                    "bodyVersion": body_version,
                    "offsetUtf8": offset,
                    "nextOffsetUtf8": end,
                    "totalBytes": total_bytes,
                    "chunk": chunk,
                    "complete": end >= total_bytes,
                }));
            }
            let respond = f.call("areal/interaction/respond").await;
            assert_eq!(
                respond.request["params"]["answers"],
                json!({"choice": "opt-a"})
            );
            respond.reply(json!({"answers": {"choice": "opt-a"}}));
            let observed = f.call("areal/interaction/read").await;
            let mut answered_meta = meta.clone();
            answered_meta["status"] = json!("answered");
            observed.reply(json!({
                "revision": 2,
                "interaction": answered_meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 0,
                "totalBytes": total_bytes,
                "chunk": "",
                "complete": false,
            }));
            let (_session, ok_res) = ok_pending.await.unwrap();
            assert_eq!(ok_res.unwrap()["admissionState"], "accepted");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn concurrent_duplicate_question_respond_during_body_read_dispatches_once_with_same_operation()
 {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host
                .schedules
                .connections
                .enable_interaction_read_for_test("project");
            let questions = json!([
                {"id": "choice", "title": "Pick", "options": ["a", "b"], "allowFreeText": false}
            ]);
            let review_body = json!({
                "tool": "ask_user_question",
                "generation": null,
                "effectiveArguments": null,
                "effectivePermissions": null,
                "questions": questions,
            });
            let full_body = serde_json::to_string(&review_body).unwrap();
            let total_bytes = full_body.len();
            let body_version = areal_local_service::storage::digest(full_body.as_bytes());
            let meta = json!({
                "requestId": "q-dup",
                "threadId": "thread",
                "turnId": "turn",
                "callId": "call",
                "kind": "question",
                "status": "pending",
                "expiresAt": 4_000_000_000u64,
                "questions": [],
                "tool": "ask_user_question",
                "generation": null,
                "effectivePermissions": null,
                "effectiveArguments": null,
                "argumentsDigest": null,
                "response": null,
            });

            // 先在旧连接上读取审阅正文拿到重连前的 stale_token，再让请求 1 在新连接 s1 上携带它：
            // 当同 commandId 的请求 2 在请求 1 等待正文期间完成准入后，请求 1 必须返回已落盘的 accepted 回执而非矛盾的 TARGET_CHANGED。
            let read_req = f.request(
                "attention.read",
                json!({"threadId": "thread", "turnId": "turn", "interactionId": "q-dup"}),
                None,
            );
            let reading = Fixture::dispatch(f.session("a"), read_req);
            let call = f.call("areal/interaction/read").await;
            call.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": total_bytes,
                "totalBytes": total_bytes,
                "chunk": full_body,
                "complete": true,
            }));
            let (_stale_session, read_res) = reading.await.unwrap();
            let stale_token = read_res.unwrap()["reviewToken"]
                .as_str()
                .unwrap()
                .to_owned();
            let s1 = f.session("a");

            // 同一主体 "a" 的第二个连接拿当前有效的 reviewToken。
            let read_req2 = f.request(
                "attention.read",
                json!({"threadId": "thread", "turnId": "turn", "interactionId": "q-dup"}),
                None,
            );
            let reading2 = Fixture::dispatch(f.session("a"), read_req2);
            let call2 = f.call("areal/interaction/read").await;
            call2.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": total_bytes,
                "totalBytes": total_bytes,
                "chunk": full_body,
                "complete": true,
            }));
            let (s2, read_res2) = reading2.await.unwrap();
            let token2 = read_res2.unwrap()["reviewToken"]
                .as_str()
                .unwrap()
                .to_owned();

            let shared_cmd = uuid::Uuid::new_v4().to_string();
            let req1 = f.request(
                "interaction.respond",
                json!({
                    "threadId": "thread",
                    "turnId": "turn",
                    "interactionId": "q-dup",
                    "answers": {"choice": "a"},
                    "reviewToken": stale_token,
                }),
                Some(&shared_cmd),
            );
            let req2 = f.request(
                "interaction.respond",
                json!({
                    "threadId": "thread",
                    "turnId": "turn",
                    "interactionId": "q-dup",
                    "answers": {"choice": "a"},
                    "reviewToken": token2,
                }),
                Some(&shared_cmd),
            );

            // 请求 1 先走完 0 字节预检，暂停在正文分片读取。
            let p1 = Fixture::dispatch(s1, req1);
            let p1_meta = f.call("areal/interaction/read").await;
            assert_eq!(p1_meta.request["params"]["maxBytes"], 0);
            p1_meta.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 0,
                "totalBytes": total_bytes,
                "chunk": "",
                "complete": false,
            }));
            let p1_body = f.call("areal/interaction/read").await;
            assert!(p1_body.request["params"]["maxBytes"].as_u64().unwrap() > 0);

            // 在请求 1 等待正文期间，同 commandId 的请求 2 完整完成准入与派发。
            let p2 = Fixture::dispatch(s2, req2);
            let p2_meta = f.call("areal/interaction/read").await;
            p2_meta.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 0,
                "totalBytes": total_bytes,
                "chunk": "",
                "complete": false,
            }));
            let p2_body = f.call("areal/interaction/read").await;
            p2_body.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": total_bytes,
                "totalBytes": total_bytes,
                "chunk": full_body,
                "complete": true,
            }));
            let respond = f.call("areal/interaction/respond").await;
            respond.reply(json!({"answers": {"choice": "a"}}));
            let mut answered_meta = meta.clone();
            answered_meta["status"] = json!("answered");
            let p2_obs = f.call("areal/interaction/read").await;
            p2_obs.reply(json!({
                "revision": 2,
                "interaction": answered_meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 0,
                "totalBytes": total_bytes,
                "chunk": "",
                "complete": false,
            }));
            let (_s2, res2) = p2.await.unwrap();
            let res2 = res2.unwrap();
            assert_eq!(res2["admissionState"], "accepted");

            // 放行请求 1 的正文读取；它必须在 journal 写入前命中最终去重，不二次调用 areal/interaction/respond。
            p1_body.reply(json!({
                "revision": 1,
                "interaction": meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": total_bytes,
                "totalBytes": total_bytes,
                "chunk": full_body,
                "complete": true,
            }));
            let p1_obs = f.call("areal/interaction/read").await;
            p1_obs.reply(json!({
                "revision": 2,
                "interaction": answered_meta,
                "bodyVersion": body_version,
                "offsetUtf8": 0,
                "nextOffsetUtf8": 0,
                "totalBytes": total_bytes,
                "chunk": "",
                "complete": false,
            }));
            let (_s1, res1) = p1.await.unwrap();
            let res1 = res1.unwrap();
            assert_eq!(res1["admissionState"], "accepted");
            assert_eq!(res1["operationId"], res2["operationId"]);
            assert!(f.calls.try_recv().is_err());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn interaction_page_validates_target_bounds_single_page_keys_and_remote_attention_core_error()
{
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host
                .schedules
                .connections
                .enable_interaction_read_for_test("project");
            let mut session = f.session("a");
            session.gui_read = true;

            // 1. 回包身份不匹配或偏移/chunk/complete 不一致时必须拒为 CORE_INCOMPATIBLE。
            let bad_cases = vec![
                // 错 threadId
                json!({
                    "revision": 1,
                    "interaction": {"threadId": "wrong-thread", "turnId": "turn", "requestId": "interaction", "kind": "approval", "status": "pending", "expiresAt": 4_000_000_000u64, "argumentsDigest": ORIGINAL_DIGEST},
                    "bodyVersion": "v1",
                    "offsetUtf8": 0,
                    "nextOffsetUtf8": 2,
                    "totalBytes": 2,
                    "chunk": "{}",
                    "complete": true,
                }),
                // nextOffsetUtf8 与 chunk.len() 不一致
                json!({
                    "revision": 1,
                    "interaction": {"threadId": "thread", "turnId": "turn", "requestId": "interaction", "kind": "approval", "status": "pending", "expiresAt": 4_000_000_000u64, "argumentsDigest": ORIGINAL_DIGEST},
                    "bodyVersion": "v1",
                    "offsetUtf8": 0,
                    "nextOffsetUtf8": 5,
                    "totalBytes": 5,
                    "chunk": "{}",
                    "complete": true,
                }),
                // complete 声明为 true 但未到 totalBytes
                json!({
                    "revision": 1,
                    "interaction": {"threadId": "thread", "turnId": "turn", "requestId": "interaction", "kind": "approval", "status": "pending", "expiresAt": 4_000_000_000u64, "argumentsDigest": ORIGINAL_DIGEST},
                    "bodyVersion": "v1",
                    "offsetUtf8": 0,
                    "nextOffsetUtf8": 2,
                    "totalBytes": 10,
                    "chunk": "{}",
                    "complete": true,
                }),
            ];
            for bad in bad_cases {
                let req = f.request("attention.read", Fixture::target(), None);
                let pending = Fixture::dispatch(session, req);
                f.call("areal/interaction/read").await.reply(bad);
                let (next_session, err) = pending.await.unwrap();
                session = next_session;
                assert_eq!(err.unwrap_err().to_string(), "CORE_INCOMPATIBLE");
            }

            // 2. 单页展开只复制约定的 5 个审阅字段，绝不允许正文内恶意字段覆盖顶层 status 或 reviewToken。
            let spoof_body = serde_json::to_string(&json!({
                "tool": "edit_files",
                "generation": null,
                "effectiveArguments": {"path": "a.txt"},
                "effectivePermissions": {"rememberAllowed": true},
                "questions": [],
                "status": "spoofed",
                "reviewToken": "spoofed-token",
            }))
            .unwrap();
            let req = f.request("attention.read", Fixture::target(), None);
            let pending = Fixture::dispatch(session, req);
            f.call("areal/interaction/read").await.reply(json!({
                "revision": 1,
                "interaction": {
                    "threadId": "thread",
                    "turnId": "turn",
                    "requestId": "interaction",
                    "kind": "approval",
                    "status": "pending",
                    "expiresAt": 4_000_000_000u64,
                    "argumentsDigest": ORIGINAL_DIGEST,
                },
                "bodyVersion": areal_local_service::storage::digest(spoof_body.as_bytes()),
                "offsetUtf8": 0,
                "nextOffsetUtf8": spoof_body.len(),
                "totalBytes": spoof_body.len(),
                "chunk": spoof_body,
                "complete": true,
            }));
            let (session, ok) = pending.await.unwrap();
            let page = ok.unwrap();
            assert_eq!(page["status"], "pending");
            assert_ne!(page["reviewToken"], "spoofed-token");
            assert_eq!(page["tool"], "edit_files");
            assert_eq!(page["effectiveArguments"], json!({"path": "a.txt"}));

            // 3. 远程 GUI 的 attention.read 遇到 RESPONSE_TOO_LARGE 时必须与本机一致附带 coreError。
            let too_large: anyhow::Error = crate::server::schedule_connection::RpcFailure(json!({
                "code": -32001,
                "message": "Core response exceeds the supported loading size",
                "data": { "reason": "RESPONSE_TOO_LARGE", "limitBytes": 16_777_216 }
            }))
            .into();
            let formatted = session.format_error_response(
                &json!({"id": "att-err", "method": "attention.read", "context": {"projectId": f.alias}, "params": {}}),
                &too_large,
            );
            assert_eq!(formatted["error"]["code"], "RESPONSE_TOO_LARGE");
            assert_eq!(formatted["error"]["retryable"], false);
            assert_eq!(
                formatted["error"]["coreError"]["data"]["reason"],
                "RESPONSE_TOO_LARGE"
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn stable_account_skips_provider_list_until_reconnect_or_account_write() {
    tokio::task::LocalSet::new().run_until(async {
        let mut f = Fixture::new().await;
        let source = crate::subscription::SourceSubscription::load_async(f.host.registry.clone(), f.source.clone(), crate::subscription::network::Network::new(Default::default()).unwrap()).await.unwrap();
        f.host.subscriptions.sources.borrow_mut().insert(f.source.clone(),source.clone());
        let host = f.host.clone();
        let id = f.source.clone();
        for round in 0..6 {
            if round == 4 { f.reconnect().await; }
            if round == 5 {
                let (revision, _) = host.registry.vault.subscription_account(&id, &host.registry).unwrap();
                host.registry.vault.replace_subscription_account(&id, &uuid::Uuid::new_v4().to_string(),revision,Value::Null,&host.registry).unwrap();
            }
            let mut reconcile = Box::pin(host.ensure_subscription_for_project(&id,"project"));
            if matches!(round,0|4|5) {
                let call = tokio::select! { value = &mut reconcile => panic!("absent provider verification: {value:?}"), call = f.call("areal/provider/list") => call };
                call.reply(json!({"data":[]}));
            }
            tokio::select! { value = reconcile => value.unwrap(), call = f.calls.recv() => panic!("unexpected RPC: {:?}",call.map(|c|c.request["method"].clone())) }
        }
        assert_eq!(source.snapshot_reads.get(),3);
    }).await;
}

fn insert_cold_dispatch(host: &Host, project: &str) -> String {
    let id = uuid::Uuid::new_v4().to_string();
    let path = crate::wire::operation_path(&host.home, &id);
    crate::records::write(&path,&json!({"digest":"fixture","receipt":{"version":1,"hostId":host.identity.host_id,
        "generation":uuid::Uuid::new_v4().to_string(),"requestId":id,"method":"project.ensure","projectId":project,
        "state":"admissionUnknown"},"evidence":{"stage":"dispatchStarted"}})).unwrap();
    crate::records::fixture::seed(&path, &crate::records::fixture::read(&path), 90000);
    id
}

#[tokio::test]
async fn remote_peer_cannot_access_internal_global_schedules() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let f = Fixture::new().await;
            let mut peer = f.session("a");
            peer.gui_write = true;
            assert!(!peer.local);
            peer.authorize(None, "observe").unwrap();
            for method in ["schedules.list", "schedules.subscribe", "schedules.create"] {
                let frame = f.request(method, json!({}), None);
                assert_eq!(
                    peer.request(&frame).await.unwrap_err().to_string(),
                    "FORBIDDEN"
                );
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_remote_advertises_only_reads_and_rejects_writes_before_core() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut fixture = Fixture::new().await;
            fixture.grant("a", |grant| {
                grant["capabilities"] = json!(["observe", "answer", "submit", "manage"]);
            });
            let mut session = fixture.session("a");
            session.authorize(None, "manage").unwrap();
            session.gui_read = true;
            session.gui_write = true;
            for (enabled, offered) in [(false, true), (true, false), (true, true)] {
                let negotiated = enabled && offered;
                fixture.host.gateway.enable_swarm.set(enabled);
                session.swarm_v1 = fixture.host.gateway.negotiate_swarm(offered);
                let ready = session.describe(true);
                assert_eq!(ready["methods"].as_array().unwrap().len(), 26);
                assert_eq!(
                    ready["negotiatedCapabilities"]
                        .as_array()
                        .unwrap()
                        .contains(&json!("swarmV1")),
                    negotiated
                );
                let advertised: Vec<_> = ready["readMethods"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|name| name.starts_with("swarm."))
                    .collect();
                assert_eq!(advertised.len(), if negotiated { 5 } else { 0 });
                for method in swarm::WRITES.iter().copied().chain(swarm::reads()) {
                    let write = swarm::WRITES.contains(&method);
                    assert_eq!(advertised.contains(&method), negotiated && !write);
                    let request = json!({"id":"r", "method":method, "params":{}});
                    let error = session.request(&request).await.unwrap_err();
                    let reply = session.format_error_response(&request, &error);
                    assert_eq!(
                        reply["error"]["code"],
                        if write {
                            "FORBIDDEN"
                        } else if negotiated {
                            "INVALID_PARAMS"
                        } else {
                            "CAPABILITY_UNAVAILABLE"
                        },
                        "{method} {reply}"
                    );
                    if !write && !negotiated {
                        assert_eq!(reply["error"]["message"], "Swarm capability not negotiated");
                    }
                }
                assert!(matches!(
                    fixture.calls.try_recv(),
                    Err(mpsc::error::TryRecvError::Empty)
                ));
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_remote_validates_params_and_live_authority_before_routing() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut f = Fixture::new().await;
            f.host.gateway.enable_swarm.set(true);
            let mut session = f.session("a");
            session.gui_read = true;
            session.swarm_v1 = f.host.gateway.negotiate_swarm(true);
            let mut failures = Vec::new();
            for (case, expected) in [
                ("params", "INVALID_PARAMS"),
                ("generation", "RESYNC_REQUIRED"),
                ("revision", "GRANT_CHANGED"),
                ("revoked", "GRANT_CHANGED"),
            ] {
                match case {
                    "generation" => *f.host.gateway.generation.borrow_mut() = "next".into(),
                    "revision" => {
                        *f.host.gateway.generation.borrow_mut() = session.generation.clone();
                        f.grant("a", |grant| grant["revision"] = json!(2));
                    }
                    "revoked" => f.grant("a", |grant| {
                        grant["revision"] = json!(1);
                        grant["status"] = json!("revoked");
                    }),
                    _ => {}
                }
                for method in swarm::reads() {
                    let params = if case == "params" {
                        Value::Null
                    } else {
                        json!({})
                    };
                    let request = json!({"id":"r", "method":method, "params":params});
                    let error = session.request(&request).await.unwrap_err();
                    let response = session.format_error_response(&request, &error);
                    let code = &response["error"]["code"];
                    if code != expected {
                        failures.push(format!("{case} {method}: {code} != {expected}"));
                    }
                }
            }
            assert!(matches!(
                f.calls.try_recv(),
                Err(mpsc::error::TryRecvError::Empty)
            ));
            assert!(failures.is_empty(), "{failures:?}");
        })
        .await;
}

#[path = "swarm_tests.rs"]
mod swarm_tests;

#[tokio::test]
async fn swarm_remote_subscribe_writes_flat_schema_valid_events() {
    tokio::task::LocalSet::new()
        .run_until(check_swarm_frames())
        .await;
}
async fn check_swarm_frames() {
    let mut f = Fixture::new().await;
    let (id, peer) = f.open_swarm(true).await;
    let mut session = f.session("a");
    session.gui_read = true;
    session.swarm_v1 = true;
    let unknown = json!({"id":"bad","method":"swarm.subscribe","params":{"swarmId":"absent"}});
    let error = session.request(&unknown).await.unwrap_err();
    assert_eq!(
        session.format_error_response(&unknown, &error)["error"]["code"],
        "FORBIDDEN"
    );
    let sub = session
        .request(&json!({"id":"sub","method":"swarm.subscribe","params":{"swarmId":id}}))
        .await
        .unwrap();
    let feed = swarm::Feed::default();
    f.host
        .swarm_request(
            &feed,
            "swarm.update",
            &json!({"swarmId":id,"plan":"Read / write"}),
        )
        .await
        .unwrap();
    f.host.swarm_request(&feed,"swarm.board.post",&json!({"swarmId":id,"text":"Review","ask":{"targetMemberId":"coordinator","kind":"clarification","summary":"Ready?"}})).await.unwrap();
    peer.send(CoreResponse::Message(
        json!({"method":"areal/process/updated","params":{"threadId":"thread","liveChanged":true}}),
    ))
    .unwrap();
    f.swarm_refresh(None, false).await;
    let mut schema: Value = serde_json::from_str(include_str!(
        "../../../../schemas/areal-host-protocol-v1.json"
    ))
    .unwrap();
    // Swarm 事件仅引用同族定义。排除其他接口额外依赖的 Core 外部引用。
    schema["$defs"]
        .as_object_mut()
        .unwrap()
        .retain(|key, _| key.starts_with("Swarm"));
    let limits = wire::WireLimits::authenticated();
    for (index, kind) in [
        "SwarmUpdated",
        "SwarmBoardPosted",
        "SwarmMemberStateChanged",
    ]
    .into_iter()
    .enumerate()
    {
        let event = tokio::time::timeout(Duration::from_secs(5), session.swarm_feed.next())
            .await
            .unwrap();
        let mut stream = futures_util::io::Cursor::new(Vec::new());
        session
            .write_swarm(&mut stream, &event, limits)
            .await
            .unwrap();
        stream.set_position(0);
        let bytes = wire::read_json(&mut stream, limits).await.unwrap().unwrap();
        let frame: Value = serde_json::from_slice(&bytes).unwrap();
        let validator = jsonschema::validator_for(
            &json!({"$defs":schema["$defs"],"$ref":format!("#/$defs/{kind}")}),
        )
        .unwrap();
        validator.validate(&frame).unwrap();
        assert_eq!(frame["subscriptionId"], sub["subscriptionId"]);
        assert_eq!(
            frame["eventSeq"],
            sub["baselineEventSeq"].as_u64().unwrap() + index as u64 + 1
        );
        if index == 2 {
            assert_eq!(sub["snapshot"]["members"][0]["state"], "working");
            assert_eq!(frame["state"], "waiting");
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn shell_swarm_members_are_hidden_from_navigation_but_open_directly() -> Result<()> {
    Box::pin(tokio::task::LocalSet::new().run_until(check_swarm_navigation())).await
}

async fn check_swarm_navigation() -> Result<()> {
    use crate::server::shell_subscription;
    let mut f = Fixture::new().await;
    let host = f.host.clone();
    let gate = host.slots.borrow()["project"].gate.clone();
    let _guard = gate.write().await;
    let binding = Host::service_id(&host.slots.borrow()["project"].registration);
    let db = crate::host_db::domain(&host.home.join("host"), "swarm")?;
    db.execute("INSERT INTO swarms(swarm_id,logical_project_id,store_binding,parent_thread_id,title,status,host_generation,created_at_ms,updated_at_ms) VALUES('group','project',?,'parent','Group','open','generation',1,1)",[&binding])?;
    let insert = |thread: &str, role: &str, project: &str, key: &str| {
        db.execute(
            "INSERT INTO swarm_members(swarm_id,member_id,role,logical_project_id,execution_project_id,store_binding,thread_id,workspace_mode,context_mode,read_only,state,created_at_ms,updated_at_ms) VALUES('group',?1,?2,'project',?3,?4,?1,'inherit','fresh',1,'working',1,1)",
            [thread,role,project,key])
    };
    insert("parent", "coordinator", "project", &binding)?;
    // A coordinator must stay visible even if it previously served as a worker.
    insert("retired", "analyst", "project", &binding)?;
    db.execute(
        "UPDATE swarm_members SET state='retired', thread_id='parent' WHERE member_id='retired'",
        [],
    )?;
    insert("other-store", "analyst", "project", "stale")?;
    insert("other-project", "analyst", "elsewhere", &binding)?;
    let mut changes = host.changes.subscribe();
    let worker = tokio::task::spawn_local(shell_subscription::run(host.clone()));
    shell_subscription::Subscription::open(&host, "first").await?;
    let items = [
        "parent",
        "thread",
        "other-store",
        "other-project",
        "ordinary",
    ]
    .map(|id| json!({"id":id,"preview":"You are src-analyst (Analyst)"}));
    f.call("areal/conversation/list")
        .await
        .reply(json!({"data":items}));
    let overview = f.call("areal/work/overview").await;
    changes.borrow_and_update();
    overview.reply(json!({"data":[]}));
    tokio::time::timeout(Duration::from_secs(3), changes.changed()).await??;
    worker.abort();
    let view = serde_json::to_value(host.read_models.shell(&host).await?)?;
    assert_eq!(
        view["projects"][0]["summaries"]["items"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    // The creation notification can precede persistence of the member's thread ID.
    insert("thread", "analyst", "project", &binding)?;
    let fresh = serde_json::to_value(host.read_models.shell(&host).await?)?;
    let (_, cached) = shell_subscription::Subscription::open(&host, "next").await?;
    for (state, view) in [("fresh", &fresh), ("cached", &cached["snapshot"])] {
        let summaries = &view["projects"][0]["summaries"];
        assert_eq!(summaries["state"], state);
        let ids = summaries["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|i| i["id"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            ids,
            ["parent", "other-store", "other-project", "ordinary"],
            "{state}"
        );
    }
    let mut session = f.session("a");
    session.gui_read = true;
    let opening = Fixture::dispatch(
        session,
        f.native_read_request(
            "session.open",
            json!({"threadId":"thread","view":"conversation"}),
        ),
    );
    f.call("areal/capabilities")
        .await
        .reply(json!({"features":{"conversationObservation":true}}));
    let observe = f.call("areal/thread/observe").await;
    assert_eq!(observe.request["params"]["threadId"], "thread");
    observe.reply(json!({"thread":{"id":"thread","turns":[]},"ownership":{"kind":"main"},"history":{"complete":true}}));
    let (session, opened) = opening.await?;
    let opened = opened?;
    assert_eq!(opened["snapshot"]["thread"]["id"], "thread");
    let reading=Fixture::dispatch(session,f.native_read_request("session.history",json!({"threadId":"thread","subscriptionId":opened["subscriptionId"],"view":"own","maxBytes":4096})));
    let history = f.call("areal/conversation/history").await;
    assert_eq!(history.request["params"]["threadId"], "thread");
    history.reply(json!({"data":[],"complete":true}));
    assert_eq!(reading.await?.1?["page"]["complete"], true);
    Ok(())
}

#[tokio::test]
async fn server_control_and_task_hold_execution_while_core_is_pending() {
    tokio::task::LocalSet::new().run_until(async {
        for (method, params) in [
            ("task.pause", json!({"taskId":"task","expectedRunId":"run","expectedRevision":1})),
            ("session.control", json!({"threadId":"thread","operation":"configure","expectedRevision":1,"values":{"model":{"providerId":"fixture","modelId":"fixture"}}})),
        ] {
            let mut f = Fixture::new().await;
            f.grant("a", |grant| grant["capabilities"] = json!(["observe","submit","pauseTask"]));
            let request = f.request(method, params, Some(&uuid::Uuid::new_v4().to_string()));
            assert!(!f.host.stop_admission.busy());
            let client = Fixture::dispatch(f.session("a"), request);
            let held = f.call("areal/capabilities").await;
            assert!(f.host.stop_admission.busy(), "{method}");
            client.abort();
            assert!(client.await.is_err());
            assert!(!f.host.stop_admission.busy(), "{method}");
            held.disconnect();
        }
    }).await
}
