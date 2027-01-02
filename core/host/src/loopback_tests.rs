use super::*;
#[path = "alias_isolation_tests.rs"]
mod alias_isolation_tests;
#[path = "domain_isolation_tests.rs"]
mod domain_isolation_tests;
#[path = "domains_integration_tests.rs"]
mod domains_integration_tests;
#[path = "scoped_surface_tests.rs"]
mod scoped_surface_tests;
#[path = "stop_relaunch_tests.rs"]
mod stop_relaunch_tests;

#[test]
fn ui_root_finds_the_source_renderer_with_a_symlinked_target() {
    let temp = tempfile::tempdir().unwrap();
    let repo = temp.path().join("repo");
    let cache = temp.path().join("cache/target");
    let bin = cache.join("debug");
    let dist = repo.join("clients/gui/renderer/dist");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(&dist).unwrap();
    std::os::unix::fs::symlink(&cache, repo.join("target")).unwrap();
    let bin = repo.join("target/debug").canonicalize().unwrap();
    assert!(find_ui_root(&bin, None, Some(&repo)).is_none());
    std::fs::write(dist.join("index.html"), "source").unwrap();
    assert_eq!(
        find_ui_root(&bin, None, Some(&repo)),
        Some(dist.canonicalize().unwrap())
    );
    assert!(find_ui_root(&bin, Some(Path::new(".")), None).is_none());
    assert_eq!(
        find_ui_root(&bin, Some(&dist), None),
        Some(dist.canonicalize().unwrap())
    );
    let packaged = bin.join("../share/web");
    std::fs::create_dir_all(&packaged).unwrap();
    std::fs::write(packaged.join("index.html"), "packaged").unwrap();
    assert_eq!(
        find_ui_root(&bin, Some(&dist), Some(&repo)),
        Some(packaged.canonicalize().unwrap())
    );
}

#[tokio::test]
async fn oversized_response_keeps_connection_and_original_command_recoverable() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = WebSocketStream::from_raw_socket(stream, Role::Server, None).await;
        let large = json!({"version":1,"id":"large","result":{
            "commandId":"original","data":"x".repeat(wire::MAX_FRAME)}});
        send(&mut socket, &large).await.unwrap();
        send(
            &mut socket,
            &json!({"version":1,"id":"next","result":{"ok":true}}),
        )
        .await
        .unwrap();
    });
    let stream = tokio::net::TcpStream::connect(address).await.unwrap();
    let mut socket = WebSocketStream::from_raw_socket(stream, Role::Client, None).await;
    let first = socket.next().await.unwrap().unwrap();
    let first: Value = serde_json::from_str(first.to_text().unwrap()).unwrap();
    assert_eq!(first["id"], "large");
    assert_eq!(first["error"]["code"], "LIMIT_EXCEEDED");
    assert_eq!(first["error"]["commandId"], "original");
    assert_eq!(first["error"]["submissionUnknown"], true);
    let next = socket.next().await.unwrap().unwrap();
    let next: Value = serde_json::from_str(next.to_text().unwrap()).unwrap();
    assert_eq!(next["result"]["ok"], true);
    server.await.unwrap();
}

#[test]
fn task_rejection_is_definitive_on_loopback_wire() {
    let error: anyhow::Error = super::super::task_catalog::TaskRejection(
        json!({"code":-32009,"message":"private","data":{"outcome":{"kind":"rejected"}}}),
    )
    .into();
    assert_eq!(
        loopback_error(
            &json!({"method":"manage.command","commandId":"original"}),
            &error
        ),
        json!({"code":"TASK_REJECTED","message":"Core rejected task request","coreCode":-32009,"coreError":{"code":-32009,"message":"Core rejected task request","data":{"outcome":{"kind":"rejected"}}},"submissionUnknown":false,"commandId":"original"})
    );
}
use crate::{Client, HostIdentity};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::{
    rand::SystemRandom,
    signature::{self, KeyPair},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::{
    net::UnixListener,
    sync::{Mutex, Notify, watch},
};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;

struct Fixture {
    _root: Rc<tempfile::TempDir>,
    host: Rc<Host>,
    tasks: JoinSet<()>,
}
// 测试使用与 Main 一致的认证父连接，生命周期由本地异步执行器限定。
impl Client {
    async fn web_ticket(&self, origin: &str) -> Result<LocalWebTicketResult> {
        let identity = self.identity();
        let mut socket = tokio::io::BufReader::new(
            tokio::net::UnixStream::connect(&identity.socket_path).await?,
        );
        let token: String = storage::read(&identity.auth_file)?;
        wire::write(socket.get_mut(),&json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["nativeDesktopV2"],"authToken":token}})).await?;
        let reply = wire::read(&mut socket).await?.context("missing hello")?;
        ensure!(
            reply["result"]["generation"] == identity.generation,
            "wrong generation"
        );
        wire::write(socket.get_mut(),&json!({"version":1,"id":"ticket","method":"web.ticket","params":{"origin":origin,"expectedGeneration":identity.generation,"ownerNonce":reply["result"]["ownerNonce"]}})).await?;
        let reply = wire::read(&mut socket).await?.context("missing ticket")?;
        ensure!(
            reply["result"].is_object(),
            "ticket failed: {:?}",
            reply["error"]
        );
        tokio::task::spawn_local(async move {
            while let Ok(Some(_)) = wire::read(&mut socket).await {}
        });
        Ok(serde_json::from_value(reply["result"].clone())?)
    }
}
impl Fixture {
    fn local_ticket(&self, origin: &str) -> Result<LocalWebTicketResult> {
        self.host.loopback.ticket(LocalWebTicketParams {
            origin: origin.into(),
            expected_generation: self.host.identity.generation.clone(),
            client_instance_id: None,
            window_epoch: None,
        })
    }
    async fn start() -> Self {
        Self::start_in(Rc::new(tempfile::tempdir().unwrap())).await
    }
    async fn start_in(root: Rc<tempfile::TempDir>) -> Self {
        let home = root.path().canonicalize().unwrap().join("home");
        storage::private_dir(&home).unwrap();
        storage::private_dir(&home.join("host")).unwrap();
        storage::private_dir(&home.join("host/operations")).unwrap();
        let socket = storage::control_socket(&home.join("host")).unwrap();
        storage::private_dir(socket.parent().unwrap()).unwrap();
        if socket.exists() {
            std::fs::remove_file(&socket).unwrap();
        }
        let unix = UnixListener::bind(&socket).unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&socket, std::fs::Permissions::from_mode(0o600)).unwrap();
        let (changes, _) = watch::channel(0);
        let mut registry = crate::workbench_owner::WorkbenchOwner::new(&home).unwrap();
        registry.vault = crate::vault::Vault::isolated_files(&home);
        let host = Rc::new(Host {
            identity: HostIdentity {
                version: VERSION,
                host_id: storage::read_optional(&home.join("host/identity.json"))
                    .unwrap()
                    .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
                generation: uuid::Uuid::new_v4().to_string(),
                socket_path: socket,
                auth_file: home.join("host/auth.json"),
                pid: std::process::id(),
                executable_version: "fixture".into(),
                executable_digest: None,
            },
            bin: home.clone(),
            token: "isolated-auth-fixture".into(),
            slots: RefCell::new(BTreeMap::new()),
            stop: RefCell::new(None),
            recovery: Default::default(),
            host_stop_gate: Mutex::new(()),
            stop_admission: Default::default(),
            clients: Default::default(),
            changes,
            exit: Notify::new(),
            registry: registry.into(),
            journal: crate::journal::Journal::new(&home).unwrap(),
            remote: crate::remote_state::RemoteState::new(&home),
            gateway: super::super::gateway_owner::Gateway::default(),
            subscriptions: super::super::subscriptions::Subscriptions::default(),
            schedules: super::super::schedules::Schedules::load(&home).unwrap(),
            bots: super::super::bots::Bots::load(&home).unwrap(),
            power: super::super::power::Power::default(),
            read_models: Default::default(),
            loopback: Loopback::default(),
            home,
        });
        storage::write(
            &host.home.join("host/identity.json"),
            &host.identity.host_id,
        )
        .unwrap();
        storage::write(&host.identity.auth_file, &host.token).unwrap();
        let lock = storage::open_private(&host.home.join("host.lock"), true).unwrap();
        storage::write(
            &host.home.join("host/auth-binding.json"),
            &crate::auth_binding::Binding::new(&host.identity, &lock, &host.token).unwrap(),
        )
        .unwrap();
        let mut listener = bind(host.clone(), true).await.unwrap();
        let mut tasks = JoinSet::new();
        tasks.spawn_local(async move {
            listener.run().await.unwrap();
        });
        let owner = host.clone();
        tasks.spawn_local(async move {
            let mut connections = JoinSet::new();
            loop { tokio::select! {
                accepted = unix.accept() => { let (stream, _) = accepted.unwrap(); let host = owner.clone(); connections.spawn_local(async move { let _ = super::super::connection_loop(host, stream).await; }); }
                _ = connections.join_next(), if !connections.is_empty() => {}
            } }
        });
        Self {
            _root: root,
            host,
            tasks,
        }
    }
    async fn client(&self) -> Client {
        Client::connect_at(self.host.home.clone()).await.unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.tasks.abort_all();
    }
}

type ClientSocket = WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;
async fn connect(ticket: &LocalWebTicketResult, origin: &str) -> ClientSocket {
    let mut request = ticket.websocket_url.clone().into_client_request().unwrap();
    request
        .headers_mut()
        .insert("origin", origin.parse().unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}
fn hello(ticket: &LocalWebTicketResult) -> Value {
    json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":[],"ticket":ticket.ticket,"expectedGeneration":ticket.generation}})
}
async fn write(socket: &mut ClientSocket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}
async fn read(socket: &mut ClientSocket) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(message.to_text().unwrap()).unwrap()
}
async fn closed(socket: &mut ClientSocket) {
    let message = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap();
    assert!(matches!(
        message,
        None | Some(Err(_)) | Some(Ok(Message::Close(_)))
    ));
}
async fn authenticate(ticket: &LocalWebTicketResult) -> ClientSocket {
    let mut socket = connect(ticket, &ticket.origin).await;
    write(&mut socket, hello(ticket)).await;
    assert_eq!(
        read(&mut socket).await["result"]["generation"],
        ticket.generation
    );
    socket
}

fn browser_key() -> signature::EcdsaKeyPair {
    let random = SystemRandom::new();
    let pkcs8 = signature::EcdsaKeyPair::generate_pkcs8(
        &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
        &random,
    )
    .unwrap();
    signature::EcdsaKeyPair::from_pkcs8(
        &signature::ECDSA_P256_SHA256_FIXED_SIGNING,
        pkcs8.as_ref(),
        &random,
    )
    .unwrap()
}
fn browser_params(key: &signature::EcdsaKeyPair) -> Value {
    json!({"publicKey":URL_SAFE_NO_PAD.encode(key.public_key().as_ref())})
}
fn browser_proof(key: &signature::EcdsaKeyPair, challenge: &Value, origin: &str) -> Value {
    let message = format!(
        "{}\n{}\n{}",
        challenge["hostId"].as_str().unwrap(),
        challenge["nonce"].as_str().unwrap(),
        origin
    );
    let signature = key.sign(&SystemRandom::new(), message.as_bytes()).unwrap();
    json!({"publicKey":browser_params(key)["publicKey"],"nonce":challenge["nonce"],"signature":URL_SAFE_NO_PAD.encode(signature.as_ref())})
}
async fn browser_post(
    endpoint: &LoopbackEndpoint,
    origin: &str,
    path: &str,
    params: Value,
) -> (u16, Value) {
    let authority = endpoint.origin.strip_prefix("http://").unwrap();
    let mut stream = TcpStream::connect(authority).await.unwrap();
    let body = params.to_string();
    let request = format!(
        "POST /host/auth/{path} HTTP/1.1\r\nHost: {authority}\r\nOrigin: {origin}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(2), stream.read_to_end(&mut response))
        .await
        .unwrap()
        .unwrap();
    let text = std::str::from_utf8(&response).unwrap();
    let (headers, body) = text.split_once("\r\n\r\n").unwrap();
    let status = headers.split_whitespace().nth(1).unwrap().parse().unwrap();
    (status, serde_json::from_str(body).unwrap_or(Value::Null))
}
async fn approve_browser(fixture: &Fixture, key: &signature::EcdsaKeyPair) -> String {
    let endpoint = fixture.host.loopback.endpoint().unwrap();
    let (status, pending) = browser_post(
        &endpoint,
        &endpoint.origin,
        "challenge",
        browser_params(key),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(pending["state"], "pending");
    fixture
        .client()
        .await
        .approve_browser(pending["requestId"].as_str().unwrap())
        .await
        .unwrap()
        .device_id
}
async fn browser_ticket(fixture: &Fixture, key: &signature::EcdsaKeyPair) -> LocalWebTicketResult {
    let endpoint = fixture.host.loopback.endpoint().unwrap();
    let (status, challenge) = browser_post(
        &endpoint,
        &endpoint.origin,
        "challenge",
        browser_params(key),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(challenge["state"], "challenge");
    let (status, ticket) = browser_post(
        &endpoint,
        &endpoint.origin,
        "ticket",
        browser_proof(key, &challenge, &endpoint.origin),
    )
    .await;
    assert_eq!(status, 200);
    serde_json::from_value(ticket).unwrap()
}

#[tokio::test(flavor = "current_thread")]
async fn browser_revoke_invalidates_unused_tickets_active_connections_and_persisted_grants() {
    tokio::task::LocalSet::new().run_until(async {
        let mut fixture = Fixture::start().await;
        let key = browser_key();
        let device_id = approve_browser(&fixture, &key).await;
        let devices = serde_json::to_value(fixture.client().await.browser_devices().await.unwrap()).unwrap();
        assert_eq!(devices["devices"].as_array().unwrap().len(), 1);
        assert_eq!(devices["devices"][0]["deviceId"], device_id);
        assert_eq!(devices["devices"][0]["scopes"], json!(["observe"]));
        assert_eq!(devices["devices"][0]["fingerprint"], storage::digest(key.public_key().as_ref()));
        let unused = browser_ticket(&fixture, &key).await;
        let active = browser_ticket(&fixture, &key).await;
        let mut socket = authenticate(&active).await;
        write(&mut socket, json!({"version":1,"id":"devices","method":"web.devices","params":{}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "methodNotFound");
        write(&mut socket, json!({"version":1,"id":"revoke","method":"web.revoke","params":{"deviceId":device_id,"expectedGeneration":active.generation}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "methodNotFound");
        let receipt = fixture.client().await.revoke_browser(&device_id).await.unwrap();
        assert_eq!(receipt.device_id, device_id);
        assert!(receipt.revoked);
        closed(&mut socket).await;
        let mut unused_socket = connect(&unused, &unused.origin).await;
        write(&mut unused_socket, hello(&unused)).await;
        closed(&mut unused_socket).await;
        assert!(fixture.client().await.revoke_browser(&device_id).await.unwrap().revoked);
        assert!(fixture.client().await.browser_devices().await.unwrap().devices.is_empty());
        let root = fixture._root.clone();
        fixture.tasks.shutdown().await;
        drop(fixture);
        let restarted = Fixture::start_in(root).await;
        assert!(restarted.client().await.browser_devices().await.unwrap().devices.is_empty());
        let endpoint = restarted.host.loopback.endpoint().unwrap();
        let (status, pending) = browser_post(&endpoint, &endpoint.origin, "challenge", browser_params(&key)).await;
        assert_eq!(status, 200);
        assert_eq!(pending["state"], "pending");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn ticket_is_single_use_and_origin_generation_and_expiry_bound() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let client = fixture.client().await;
            let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let own_origin = fixture
                .host
                .loopback
                .endpoint
                .borrow()
                .as_ref()
                .unwrap()
                .origin
                .clone();
            let mut wrong_origin = connect(&ticket, &own_origin).await;
            write(&mut wrong_origin, hello(&ticket)).await;
            closed(&mut wrong_origin).await;
            let mut wrong_generation = connect(&ticket, ELECTRON_ORIGIN).await;
            let mut input = hello(&ticket);
            input["params"]["expectedGeneration"] = json!("previous-generation");
            write(&mut wrong_generation, input).await;
            closed(&mut wrong_generation).await;
            let _first = authenticate(&ticket).await;
            let mut replay = connect(&ticket, ELECTRON_ORIGIN).await;
            write(&mut replay, hello(&ticket)).await;
            closed(&mut replay).await;
            let expired = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            fixture
                .host
                .loopback
                .tickets
                .borrow_mut()
                .get_mut(&storage::digest(expired.ticket.as_bytes()))
                .unwrap()
                .deadline = Instant::now() - Duration::from_secs(1);
            let mut socket = connect(&expired, ELECTRON_ORIGIN).await;
            write(&mut socket, hello(&expired)).await;
            closed(&mut socket).await;
            let own_ticket = fixture.local_ticket(&own_origin).unwrap();
            let mut local = connect(&own_ticket, &own_origin).await;
            write(
                &mut local,
                json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["gui-read-v1","gui-write-v1"],"ticket":own_ticket.ticket,"expectedGeneration":own_ticket.generation}}),
            )
            .await;
            assert_eq!(
                read(&mut local).await["result"]["scopes"],
                json!(["observe", "submit", "approve", "manage"])
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn upgrade_rejects_untrusted_origin_authority_query_and_large_headers() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let ticket = fixture
                .client()
                .await
                .web_ticket(ELECTRON_ORIGIN)
                .await
                .unwrap();
            for origin in [
                None,
                Some("null"),
                Some("https://untrusted.invalid"),
                Some("areal-ui://app.evil"),
            ] {
                let mut request = ticket.websocket_url.clone().into_client_request().unwrap();
                if let Some(origin) = origin {
                    request
                        .headers_mut()
                        .insert("origin", origin.parse().unwrap());
                }
                assert!(tokio_tungstenite::connect_async(request).await.is_err());
            }
            for field in ["host", "query", "duplicate-origin", "large-header"] {
                let url = if field == "query" {
                    format!("{}?unexpected=1", ticket.websocket_url)
                } else {
                    ticket.websocket_url.clone()
                };
                let mut request = url.into_client_request().unwrap();
                request
                    .headers_mut()
                    .insert("origin", ELECTRON_ORIGIN.parse().unwrap());
                match field {
                    "host" => {
                        request
                            .headers_mut()
                            .insert("host", "attacker.invalid".parse().unwrap());
                    }
                    "duplicate-origin" => {
                        request
                            .headers_mut()
                            .append("origin", ELECTRON_ORIGIN.parse().unwrap());
                    }
                    "large-header" => {
                        request
                            .headers_mut()
                            .insert("x-padding", "x".repeat(9000).parse().unwrap());
                    }
                    _ => {}
                }
                assert!(
                    tokio_tungstenite::connect_async(request).await.is_err(),
                    "{field}"
                );
            }
            let _valid = authenticate(&ticket).await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn unauthenticated_business_and_non_negotiated_methods_are_rejected() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let client = fixture.client().await;
        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
        write(&mut socket, json!({"version":1,"id":"early","method":"host.status","params":{}})).await;
        closed(&mut socket).await;
        let mut before_hello = connect(&ticket, ELECTRON_ORIGIN).await;
        write(&mut before_hello, json!({"version":1,"id":"watch","method":"session.watch","context":{"projectId":"p"},"params":{"threadId":"child","view":"conversation","mode":"persisted"}})).await;
        closed(&mut before_hello).await;
        let mut socket = authenticate(&ticket).await;
        for method in ["web.ticket", "host.stop", "projects.list", "gui.registerSource"] {
            write(&mut socket, json!({"version":1,"id":"forbidden","method":method,"params":{}})).await;
            assert_eq!(read(&mut socket).await["error"]["code"], "methodNotFound");
        }
        write(&mut socket, json!({"version":1,"id":"invalid","method":"host.status","params":{"extra":true}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "invalidRequest");
        write(&mut socket, json!({"version":1,"id":"status","method":"host.status","params":{}})).await;
        assert_eq!(read(&mut socket).await["result"]["hostId"], ticket.host_id);
        for frame in [
            json!({"version":1,"id":"early","method":"web.ticket","params":{"origin":ELECTRON_ORIGIN,"expectedGeneration":ticket.generation}}),
            json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":[],"authToken":"wrong"}}),
            json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":[],"authToken":fixture.host.token,"ticket":"unknown-field"}}),
        ] {
            let stream = tokio::net::UnixStream::connect(&fixture.host.identity.socket_path).await.unwrap();
            let mut stream = tokio::io::BufReader::new(stream);
            wire::write(stream.get_mut(), &frame).await.unwrap();
            assert!(tokio::time::timeout(Duration::from_secs(2), wire::read(&mut stream)).await.unwrap().unwrap().is_none());
        }
        assert_eq!(fixture.client().await.status().await.unwrap().host_id, ticket.host_id);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn persisted_history_reads_stopped_project_without_activation_or_unknown_replay() {
    use fs2::FileExt;
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        storage::private_dir(&fixture.host.home.join("host/projects")).unwrap();
        let client = fixture.client().await;
        let workspace = fixture.host.home.join("workspace");
        let data = fixture.host.home.join("persisted-data");
        for path in [&workspace, &data, &data.join("blobs")] { storage::private_dir(path).unwrap(); }
        let registration = crate::ProjectRegistration { project_id:"persisted".into(), workspace:workspace.clone(), data_dir:data.clone(), source:crate::ProjectSource::Cli, default_binding:false };
        client.register(&uuid::Uuid::new_v4().to_string(), registration.clone()).await.unwrap();
        let directory = storage::registry(&fixture.host.home, &Host::service_id(&registration)).unwrap(); storage::private_dir(&directory).unwrap();
        for path in [directory.join("start.lock"),data.join("service.lock"),data.join("owner.lock")] { storage::open_private(&path, true).unwrap(); }
        storage::write(&data.join("service-workspace"), &workspace).unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        let descriptor = json!({"protocolVersion":1,"serviceId":Host::service_id(&registration),"generation":generation,
            "workspace":workspace,"dataDir":data,"configFingerprint":"old", "owner":{"kind":"host","hostId":fixture.host.identity.host_id,"generation":uuid::Uuid::new_v4().to_string()},
            "endpoint":"http://127.0.0.1:1","webUrl":"http://127.0.0.1:1","authFile":directory.join("auth.json"),"logFile":directory.join("host.log"),"hostPid":500000000,"corePid":500000001,"state":"ready"});
        storage::write(&directory.join("service.json"), &descriptor).unwrap();
        let thread = uuid::Uuid::new_v4().to_string();
        let blob = b"synthetic persisted attachment";
        let digest = storage::digest(blob); let uri = format!("areal://blob/{digest}");
        std::fs::write(data.join("blobs").join(&digest), blob).unwrap();
        let record = json!({"version":17,"thread":{"id":thread,"sessionId":thread,"parentThreadId":null,"preview":"fixture","modelProvider":"fixture","createdAt":1,"updatedAt":2,"status":{"type":"active","activeFlags":[]},"cwd":workspace,"cliVersion":"fixture","source":"cli","ephemeral":false,"turns":[{"id":"turn","status":"inProgress","items":[{"type":"userMessage","id":"user","content":[{"type":"file","url":uri}]},{"type":"agentMessage","id":"answer","text":"synthetic pending text"}]}]}});
        storage::write(&data.join(format!("{thread}.json")), &record).unwrap();
        let request = uuid::Uuid::new_v4().to_string();
        let operation = super::super::Operation {digest:"fixed-original".into(),receipt:json!({"version":1,"requestId":request,"method":"project.ensure","projectId":"persisted","state":"admissionUnknown"}),evidence:Value::Null};
        crate::records::write(&wire::operation_path(&fixture.host.home, &request), &operation).unwrap();
        let original_operation = crate::records::fixture::read(&wire::operation_path(&fixture.host.home, &request));
        let unnegotiated_ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut unnegotiated = authenticate(&unnegotiated_ticket).await;
        write(&mut unnegotiated,json!({"version":1,"id":"denied","method":"session.openPersisted","context":{"projectId":"persisted"},"params":{"threadId":thread,"view":"conversation"}})).await;
        assert_eq!(read(&mut unnegotiated).await["error"]["code"],"methodNotFound");
        let watch = json!({"threadId":thread,"view":"conversation","mode":"persisted"});
        write(&mut unnegotiated,json!({"version":1,"id":"denied-watch","method":"session.watch","context":{"projectId":"persisted"},"params":watch})).await;
        assert_eq!(read(&mut unnegotiated).await["error"]["code"],"methodNotFound");
        drop(unnegotiated);
        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap(); let mut socket = connect(&ticket,ELECTRON_ORIGIN).await;
        write(&mut socket,json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["gui-read-v1","persistedHistoryV1","sessionWatchPersistedV1"],"ticket":ticket.ticket,"expectedGeneration":ticket.generation}})).await;
        let hello = read(&mut socket).await; assert!(hello["result"]["methods"].as_array().unwrap().iter().any(|method|method=="session.openPersisted"));
        assert!(hello["result"]["negotiatedCapabilities"].as_array().unwrap().iter().any(|cap|cap=="sessionWatchPersistedV1"));
        let context = json!({"projectId":"persisted","serviceGeneration":generation});
        for wrong in [json!({"projectId":"another"}),json!({"projectId":"persisted","serviceGeneration":"other"})] {
            write(&mut socket,json!({"version":1,"id":"wrong-watch","method":"session.watch","context":wrong,"params":watch})).await;
            let response=read(&mut socket).await;
            assert!(response.get("error").is_some() && response.get("result").is_none(),"{response}");
        }
        write(&mut socket,json!({"version":1,"id":"live","method":"session.open","context":context,"params":{"threadId":thread,"view":"conversation"}})).await;
        assert!(read(&mut socket).await.get("error").is_some());
        write(&mut socket,json!({"version":1,"id":"wrong-generation","method":"session.openPersisted","context":{"projectId":"persisted","serviceGeneration":"different"},"params":{"threadId":thread,"view":"conversation"}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"],"PERSISTED_HISTORY_UNAVAILABLE");
        let held = storage::open_private(&data.join("owner.lock"), false).unwrap(); held.try_lock_exclusive().unwrap();
        write(&mut socket,json!({"version":1,"id":"held","method":"session.openPersisted","context":context,"params":{"threadId":thread,"view":"conversation"}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"],"RESOURCE_BUSY"); drop(held);
        write(&mut socket,json!({"version":1,"id":"open","method":"session.openPersisted","context":context,"params":{"threadId":thread,"view":"conversation"}})).await;
        let reply = read(&mut socket).await; assert!(reply.get("error").is_none(),"{reply}"); let opened = &reply["result"];
        assert_eq!(opened["access"]["kind"],"persisted"); assert_eq!(opened["access"]["readOnly"],true);
        assert_eq!(opened["serviceGeneration"],generation); assert_eq!(opened["snapshot"]["thread"]["turns"][0]["status"],"inProgress");
        let subscription = opened["subscriptionId"].clone();
        write(&mut socket,json!({"version":1,"id":"watch","method":"session.watch","context":context,"params":watch})).await;
        let watched=read(&mut socket).await;
        let extra=&watched["result"];
        assert_eq!(extra["access"]["kind"],"persisted","{watched}");
        assert_eq!(extra["access"]["readOnly"],true);
        assert_eq!(extra["serviceGeneration"],generation);
        assert_eq!(extra["snapshot"]["thread"],opened["snapshot"]["thread"]);
        assert_ne!(extra["subscriptionId"],subscription);
        write(&mut socket,json!({"version":1,"id":"close-watch","method":"subscription.close","context":context,"params":{"subscriptionId":extra["subscriptionId"]}})).await;
        assert_eq!(read(&mut socket).await["result"]["closed"],true);
        write(&mut socket,json!({"version":1,"id":"media","method":"artifact.read","context":context,"params":{"view":"conversation","threadId":thread,"serviceGeneration":generation,"subscriptionId":subscription,"turnId":"turn","itemId":"user","uri":uri}})).await;
        assert_eq!(read(&mut socket).await["result"]["totalBytes"],blob.len());
        write(&mut socket,json!({"version":1,"id":"forged","method":"artifact.read","context":context,"params":{"view":"conversation","threadId":thread,"serviceGeneration":generation,"subscriptionId":subscription,"turnId":"turn","itemId":"wrong-item","uri":uri}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"],"RESOURCE_UNAVAILABLE");
        write(&mut socket,json!({"version":1,"id":"page","method":"session.history","context":context,"params":{"threadId":thread,"subscriptionId":subscription,"view":"own","maxBytes":4096}})).await;
        assert!(read(&mut socket).await["result"]["page"].is_object());
        assert_eq!(storage::read::<Value>(&data.join(format!("{thread}.json"))).unwrap(),record);
        assert_eq!(crate::records::fixture::read(&wire::operation_path(&fixture.host.home,&request)),original_operation);
        assert_eq!(storage::read::<Value>(&directory.join("service.json")).unwrap(),descriptor);
        assert!(!directory.join("cleanup.json").exists()); assert!(!directory.join("launch.json").exists());
        write(&mut socket,json!({"version":1,"id":"close","method":"subscription.close","context":context,"params":{"subscriptionId":subscription}})).await;
        assert_eq!(read(&mut socket).await["result"]["closed"],true);
        write(&mut socket,json!({"version":1,"id":"after-close","method":"session.history","context":context,"params":{"threadId":thread,"subscriptionId":subscription,"view":"own"}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"],"RESYNC_REQUIRED");
        let mut readers = Vec::new();
        for index in 0..7 {
            let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut peer = connect(&ticket, ELECTRON_ORIGIN).await;
            write(&mut peer,json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["gui-read-v1","persistedHistoryV1"],"ticket":ticket.ticket,"expectedGeneration":ticket.generation}})).await;
            assert!(read(&mut peer).await.get("result").is_some());
            write(&mut peer,json!({"version":1,"id":"open","method":"session.openPersisted","context":context,"params":{"threadId":thread,"view":"conversation"}})).await;
            let response = read(&mut peer).await;
            if index < 6 { assert_eq!(response["result"]["access"]["readOnly"],true); }
            else { assert_eq!(response["error"]["code"],"RESOURCE_BUSY"); }
            readers.push((peer,response["result"]["subscriptionId"].clone()));
        }
        let (first, first_subscription) = &mut readers[0];
        write(first,json!({"version":1,"id":"release","method":"subscription.close","context":context,"params":{"subscriptionId":first_subscription}})).await;
        assert_eq!(read(first).await["result"]["closed"],true);
        let (seventh, _) = &mut readers[6];
        write(seventh,json!({"version":1,"id":"retry","method":"session.openPersisted","context":context,"params":{"threadId":thread,"view":"conversation"}})).await;
        assert_eq!(read(seventh).await["result"]["access"]["readOnly"],true);
        fixture.host.slots.borrow_mut().get_mut("persisted").unwrap().registration.workspace = fixture.host.home.join("rebound-workspace");
        fixture.host.changed();
        assert_eq!(read(seventh).await["method"],"session.invalidated");
    }).await;
}

#[test]
fn loopback_errors_distinguish_reads_and_unknown_writes() {
    for method in [
        "providers.read",
        "analytics.import",
        "providers.command",
        "library.command",
    ] {
        let request = json!({"method":method,"commandId":"command"});
        let unknown = loopback_error(&request, &anyhow::anyhow!("connection lost after dispatch"));
        assert_eq!(
            unknown["submissionUnknown"],
            method != "providers.read",
            "{method}"
        );
        assert_eq!(unknown["commandId"].is_string(), method != "providers.read");
        for code in [
            "FORBIDDEN",
            "INVALID_PARAMS",
            "COMMAND_CONFLICT",
            "CAPABILITY_UNAVAILABLE",
            "LIMIT_EXCEEDED",
        ]
        .into_iter()
        .chain(crate::server::provider_probe::CODES.iter().copied())
        {
            let rejected = loopback_error(&request, &anyhow::anyhow!("{code}"));
            assert_eq!(rejected["submissionUnknown"], false, "{method}: {code}");
            assert_eq!(rejected["code"], code);
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn shell_subscription_keeps_inflight_catalog_query_running() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        fixture.host.gateway.workbench.test_source("host");
        storage::private_dir(&fixture.host.home.join("host/projects")).unwrap();
        let workspace = fixture.host.home.join("workspace");
        let data = fixture.host.home.join("data");
        for path in [&workspace, &data] { storage::private_dir(path).unwrap(); }
        fixture.client().await.register(&uuid::Uuid::new_v4().to_string(), crate::ProjectRegistration {
            project_id: "project".into(), workspace, data_dir: data,
            source: crate::ProjectSource::Cli, default_binding: false,
        }).await.unwrap();
        let ticket = fixture.client().await.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
        write(&mut socket, json!({"version":1,"id":"hello","method":"hello","params":{
            "protocolVersions":[1],"capabilities":["gui-read-v1","gui-write-v1"],
            "ticket":ticket.ticket,"expectedGeneration":ticket.generation
        }})).await;
        read(&mut socket).await;
        let gate = fixture.host.gate("project").unwrap();
        let changing = gate.write().await;
        write(&mut socket, json!({"version":1,"id":"catalog","method":"tasks.read","params":{"sourceId":"host","operation":"list"}})).await;
        // 目录查询已拿到共享读模型锁，正在等待项目状态；此时订阅也需要读模型。
        let entered = tokio::time::timeout(Duration::from_secs(1), fixture.host.read_models.read_started.notified()).await;
        assert!(entered.is_ok(), "catalog did not enter shared read model");
        write(&mut socket, json!({"version":1,"id":"shell","method":"shell.subscribe","params":{}})).await;
        tokio::time::timeout(Duration::from_secs(1), fixture.host.read_models.read_started.notified()).await.unwrap();
        drop(changing);
        let mut responses = BTreeMap::new();
        for _ in 0..2 {
            let response = read(&mut socket).await;
            responses.insert(response["id"].as_str().unwrap().to_owned(), response);
        }
        assert!(responses["catalog"].get("error").is_none(), "{responses:?}");
        assert_eq!(responses["shell"]["result"]["snapshot"]["projects"][0]["projectId"], "project");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn pending_workbench_requests_do_not_block_queries() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for blocked_method in ["manage.read", "desktop.command"] {
                let fixture = Fixture::start().await;
                let entered = Rc::new(Notify::new());
                let released = Rc::new(Notify::new());
                let mock_core_server: Option<tokio::task::JoinHandle<()>>;
                let mock_control_server: Option<tokio::task::JoinHandle<()>>;
                let mock_core_close: Option<Box<dyn Fn()>>;
                let mock_service_lock: Option<std::fs::File>;
                let creation_id = uuid::Uuid::new_v4().to_string();
                let slow_params;
                {
                    let base = fixture.host.home.parent().unwrap().canonicalize().unwrap();
                    let profile = base.join("profile");
                    let core_home = base.join("data");
                    let legacy = base.join("legacy");
                    let workspace = base.join("project");
                    let data_dir = base.join("project-data");
                    for dir in [&profile, &core_home, &workspace, &data_dir] {
                        storage::private_dir(dir).unwrap();
                    }
                    let src = crate::workbench_owner::Source {
                        profile: profile.clone(),
                        core_home: core_home.clone(),
                        legacy_service_home: legacy,
                    };
                    fixture.host.registry.register_fixture(&src);
                    let source_id = fixture
                        .host
                        .registry
                        .navigation_source_id(&profile)
                        .unwrap()
                        .unwrap();
                    let alias = "fedcba9876543210fedcba98";
                    let registration = crate::ProjectRegistration {
                        project_id: "project".into(),
                        workspace: workspace.clone(),
                        data_dir,
                        source: crate::ProjectSource::Gui {
                            profile: profile.clone(),
                            legacy_project_id: alias.into(),
                        },
                        default_binding: false,
                    };
                    storage::write(
                        &core_home.join("projects.json"),
                        &json!([{ "id": alias, "root": workspace }]),
                    )
                    .unwrap();
                    storage::private_dir(&core_home.join("worktree-requests")).unwrap();
                    storage::write(
                        &core_home.join("worktree-requests").join(format!("{creation_id}.json")),
                        &json!({"kind":"checkout","requestId":creation_id,"projectId":alias,
                            "parameters":{},"state":"created","intent":"continue","events":[]}),
                    ).unwrap();
                    std::fs::write(fixture.host.bin.join("areal"), "").unwrap();
                    super::super::workbench_route::fixture_options(&fixture.host, &source_id,
                        json!({"binary":fixture.host.bin.join("areal"),"home":core_home,"guiProfile":profile,"hostHome":fixture.host.home,"userHome":base,"configHome":base.join(".areal")}), None).unwrap();
                    fixture.host.journal.initialize("project", json!({"version":1,"pending":[],"outcomes":{"original":{"method":"areal/turn/start","accepted":true,"threadId":"thread","turnId":"original-turn"}}})).await.unwrap();

                    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let service_id =
                        storage::digest(registration.data_dir.as_os_str().as_encoded_bytes())[..24]
                            .to_owned();
                    let service = areal_protocol::service::Service {
                        identity: areal_protocol::service::Identity {
                            protocol_version: 1,
                            service_id: service_id.clone(),
                            generation: uuid::Uuid::new_v4().to_string(),
                            workspace: registration.workspace.clone(),
                            data_dir: registration.data_dir.clone(),
                            config_fingerprint: "fixture".into(),
                        },
                        owner: Some(fixture.host.owner()),
                        endpoint: format!("ws://{}/", listener.local_addr().unwrap()),
                        web_url: String::new(),
                        auth_file: fixture.host.home.join("core-auth.json"),
                        log_file: fixture.host.home.join("core.log"),
                        host_pid: 1,
                        core_pid: 2,
                        state: areal_protocol::service::State::Ready,
                    };
                    storage::write(
                        &service.auth_file,
                        &json!({"principals":[{"id":"desktop-owner","token":"fixture"}]}),
                    )
                    .unwrap();
                    let service_dir = storage::registry(&fixture.host.home, &service_id).unwrap();
                    storage::private_dir(&service_dir).unwrap();
                    storage::write(&service_dir.join("service.json"), &service).unwrap();
                    let service_lock =
                        storage::open_private(&registration.data_dir.join("service.lock"), true)
                            .unwrap();
                    fs2::FileExt::try_lock_exclusive(&service_lock).unwrap();
                    mock_service_lock = Some(service_lock);

                    let control_path = storage::control_socket(&service_dir).unwrap();
                    storage::private_dir(control_path.parent().unwrap()).unwrap();
                    let control_listener = tokio::net::UnixListener::bind(&control_path).unwrap();
                    let control_service = service.clone();
                    mock_control_server = Some(tokio::task::spawn_local(async move {
                        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
                        while let Ok((stream, _)) = control_listener.accept().await {
                            let (read_half, mut write_half) = stream.into_split();
                            let mut line = String::new();
                            if BufReader::new(read_half).read_line(&mut line).await.unwrap_or(0) > 0 {
                                let mut reply = serde_json::to_vec(
                                    &areal_protocol::service::Response::Ok {
                                        service: Box::new(control_service.clone()),
                                    },
                                )
                                .unwrap();
                                reply.push(b'\n');
                                let _ = write_half.write_all(&reply).await;
                                let _ = write_half.flush().await;
                            }
                        }
                    }));

                    let mut slot = super::super::Slot::imported(registration);
                    slot.service = Some(service.clone());
                    slot.state = "ready".into();
                    let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
                    slot.writer = Some(writer);
                    slot.lifetime = Some(Rc::new(lifetime));
                    fixture.host.slots.borrow_mut().insert("project".into(), slot);

                    let entered_cb = entered.clone();
                    let released_cb = released.clone();
                    let probe_identity = service.identity.clone();
                    let blocked = Rc::new(std::cell::Cell::new(false));
                    let server = tokio::task::spawn_local(async move {
                        use futures_util::{SinkExt, StreamExt};
                        use tokio::io::{AsyncReadExt, AsyncWriteExt};
                        use tokio_tungstenite::tungstenite::Message;
                        while let Ok((mut stream, _)) = listener.accept().await {
                            let mut peek = [0u8; 16];
                            let n = stream.peek(&mut peek).await.unwrap_or(0);
                            if peek[..n].starts_with(b"GET /areal/") {
                                let mut buf = [0u8; 4096];
                                let mut total = 0usize;
                                while total < buf.len() {
                                    let read = stream.read(&mut buf[total..]).await.unwrap_or(0);
                                    if read == 0 {
                                        break;
                                    }
                                    total += read;
                                    if buf[..total].windows(4).any(|w| w == b"\r\n\r\n") {
                                        break;
                                    }
                                }
                                let body = serde_json::to_vec(&probe_identity).unwrap();
                                let header = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    body.len()
                                );
                                let _ = stream.write_all(header.as_bytes()).await;
                                let _ = stream.write_all(&body).await;
                                let _ = stream.flush().await;
                                continue;
                            }
                            let entered_cb = entered_cb.clone();
                            let released_cb = released_cb.clone();
                            let blocked = blocked.clone();
                            tokio::task::spawn_local(async move {
                                let socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                                let (writer, mut reader) = socket.split();
                                let writer = Rc::new(tokio::sync::Mutex::new(writer));
                                while let Some(Ok(Message::Text(text))) = reader.next().await {
                                    let call: Value = serde_json::from_str(&text).unwrap();
                                    if call.get("id").is_none() {
                                        continue;
                                    }
                                    let hold = call["method"] == "areal/server/status" && !blocked.replace(true);
                                    if hold { entered_cb.notify_one(); }
                                    let result = match call["method"].as_str().unwrap() {
                                        "initialize" => json!({}),
                                        "areal/task/list" | "areal/plugin/mcp/list" => json!({ "data": [], "nextCursor": null }),
                                        "areal/capabilities" => json!({"methods":["areal/thread/prediction","areal/thread/inspect","areal/context/read","areal/plugin/mcp/list"]}),
                                        "areal/thread/prediction" => json!({"threadId":"thread","sourceTurnId":"turn","text":"suggestion"}),
                                        "areal/thread/inspect" => json!({"threadId":"thread","configuration":{"revision":1}}),
                                        "areal/context/read" => json!({"threadId":"thread","items":[]}),
                                        "areal/server/status" => {
                                            json!({
                                                "acceptingWork": true,
                                                "activeGoals": [],
                                                "activeTasks": 0,
                                                "activeTurns": [],
                                                "apiVersion": "areal.core.v1",
                                                "capacity": {
                                                    "activeTurns": 0,
                                                    "blobBytes": 0,
                                                    "historyBytesPerThread": 0,
                                                    "maxActiveTurns": 4,
                                                    "maxThreads": 8,
                                                    "threads": 0
                                                },
                                                "closed": false,
                                                "compactions": [],
                                                "configuration": Value::Null,
                                                "draining": false,
                                                "executionReady": true,
                                                "idleForMs": 0,
                                                "lifecycle": {
                                                    "admission": "open",
                                                    "executionOutcomes": { "uninspectedUnknown": 0 },
                                                    "ifIdle": { "allowed": true, "reasons": [] },
                                                    "settled": { "allowed": true, "reasons": [] },
                                                    "version": 1
                                                },
                                                "pendingQueueItems": 0,
                                                "queues": [],
                                                "productVersion": "fixture",
                                                "readReady": true,
                                                "resources": [],
                                                "restartSafe": true,
                                                "runtime": Value::Null,
                                                "stateVersion": 1,
                                                "unresolvedTools": [],
                                                "workgroups": []
                                            })
                                        }
                                        other => panic!("unexpected mock core method: {other}"),
                                    };
                                    let writer = writer.clone();
                                    let released = released_cb.clone();
                                    tokio::task::spawn_local(async move {
                                    if hold { released.notified().await; }
                                    writer.lock().await
                                        .send(Message::Text(
                                            json!({ "jsonrpc": "2.0", "id": call["id"], "result": result })
                                                .to_string()
                                                .into(),
                                        ))
                                        .await
                                        .unwrap();
                                    });
                                }
                            });
                        }
                    });
                    mock_core_server = Some(server);
                    mock_core_close = Some(
                        fixture
                            .host
                            .schedules
                            .connections
                            .connect_test_core(fixture.host.clone(), "project", service)
                            .await
                            .unwrap(),
                    );
                    slow_params = if blocked_method == "manage.read" {
                        json!({"sourceId": source_id, "projectId": alias, "operation": "server"})
                    } else {
                        json!({"sourceId": source_id, "command":"manage", "request":{"projectId":alias,"operation":"server"}})
                    };
                }
                let ticket = fixture
                    .client()
                    .await
                    .web_ticket(ELECTRON_ORIGIN)
                    .await
                    .unwrap();
                let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
                write(
                    &mut socket,
                    json!({"version":1,"id":"hello","method":"hello","params":{
                        "protocolVersions":[1],"capabilities":["gui-read-v1","gui-write-v1"],
                        "ticket":ticket.ticket,"expectedGeneration":ticket.generation
                    }}),
                )
                .await;
                let _hello = read(&mut socket).await;
                write(
                    &mut socket,
                    json!({"version":1,"id":"slow","method":blocked_method,
            "params":slow_params}),
                )
                .await;
                tokio::time::timeout(Duration::from_secs(2), entered.notified())
                    .await
                    .unwrap();
                if blocked_method == "desktop.command" {
                    write(
                        &mut socket,
                        json!({"version":1,"id":"second","method":"desktop.command",
                "params":slow_params}),
                    )
                    .await;
                }
                // 确认目标请求已进入后台且尚未释放，再检查同连接的安全读取不被阻塞。
                write(
                    &mut socket,
                    json!({"version":1,"id":"fast","method":"host.status","params":{}}),
                )
                .await;
                write(
                    &mut socket,
                    json!({"version":1,"id":"catalog","method":"analytics.read","params":{}}),
                )
                .await;
                if blocked_method == "desktop.command" {
                    write(&mut socket, json!({"version":1,"id":"cancel","method":"worktree.command",
                        "commandId":uuid::Uuid::new_v4().to_string(),
                        "params":{"sourceId":slow_params["sourceId"],"projectId":slow_params["request"]["projectId"],
                            "operation":"worktreeCancel","requestId":uuid::Uuid::new_v4().to_string(),"worktreeRequestId":creation_id}
                    })).await;
                }
                let progress = tokio::time::timeout(Duration::from_secs(1), async {
                    let mut status = false;
                    let mut catalog = false;
                    let mut cancelled = blocked_method != "desktop.command";
                    while !status || !catalog || !cancelled {
                        let packet = read(&mut socket).await;
                        assert_ne!(packet["id"], "slow");
                        assert_ne!(
                            packet["id"], "second",
                            "mutations must preserve connection order"
                        );
                        status |=
                            packet["id"] == "fast" && packet["result"]["hostId"] == ticket.host_id;
                        catalog |=
                            packet["id"] == "catalog" && packet["result"]["tokens"] == 0;
                        if packet["id"] == "cancel" {
                            assert_eq!(packet["result"]["receipt"]["requestId"], creation_id, "{packet}");
                            assert_eq!(packet["result"]["receipt"]["state"], "cancelled", "{packet}");
                            cancelled = true;
                        }
                    }
                })
                .await;
                if progress.is_ok() && blocked_method == "desktop.command" {
                    for index in 0..15 {
                        write(&mut socket, json!({"version":1,"id":format!("capacity-{index}"),
                            "method":"desktop.command","params":slow_params})).await;
                    }
                    let rejected = read(&mut socket).await;
                    assert_eq!(rejected["id"], "capacity-14");
                    assert_eq!(rejected["error"]["code"], "CAPACITY_EXCEEDED");
                    // 详情要能定位哪一队满了；上屏文案不读这些字段。
                    assert_eq!(rejected["error"]["method"], "desktop.command");
                    assert_eq!(rejected["error"]["reason"], "commandQueueFull");
                    write(&mut socket, json!({"version":1,"id":"recovery-read","method":"analytics.read","params":{}})).await;
                    let safe = tokio::time::timeout(Duration::from_secs(1), read(&mut socket)).await.unwrap();
                    assert_eq!(safe["id"], "recovery-read");
                    assert_eq!(safe["result"]["tokens"], 0, "full mutation admission must preserve independent reads");
                    write(&mut socket, json!({"version":1,"id":"original-status",
                        "method":"desktop.command","params":{"command":"reconcile",
                        "request":{"projectId":slow_params["request"]["projectId"],"requestId":"original"}}})).await;
                    let receipt = tokio::time::timeout(Duration::from_secs(1), read(&mut socket)).await.unwrap();
                    assert_eq!(receipt["id"], "original-status");
                    assert!(receipt.get("error").is_none(), "full mutation admission must preserve original receipt recovery: {receipt}");
                    assert_eq!(receipt["result"]["outcomes"]["original"]["turnId"], "original-turn");
                    write(&mut socket, json!({"version":1,"id":"prediction-read",
                        "method":"desktop.command","params":{"command":"prediction",
                        "request":{"projectId":slow_params["request"]["projectId"],"threadId":"thread","sourceTurnId":"turn","operation":"request"}}})).await;
                    let prediction = tokio::time::timeout(Duration::from_secs(1), read(&mut socket)).await.unwrap();
                    assert_eq!(prediction["id"], "prediction-read");
                    assert!(prediction.get("error").is_none(), "prediction must use bounded query admission: {prediction}");
                    write(&mut socket, json!({"version":1,"id":"inspect-read",
                        "method":"desktop.command","params":{"command":"manage",
                        "request":{"projectId":slow_params["request"]["projectId"],"threadId":"thread","operation":"inspect"}}})).await;
                    let inspect = tokio::time::timeout(Duration::from_secs(1), read(&mut socket)).await.unwrap();
                    assert_eq!(inspect["id"], "inspect-read");
                    assert!(inspect.get("error").is_none(), "manage inspect must use bounded query admission: {inspect}");
                    for (command, operation) in [("manage", "context"), ("workspace", "info"), ("resources", "skills")] {
                        let mut request = json!({"projectId":slow_params["request"]["projectId"],"operation":operation});
                        if command == "manage" { request["threadId"] = json!("thread"); }
                        if command == "resources" { request["scope"] = json!("project"); }
                        write(&mut socket, json!({"version":1,"id":operation,"method":"desktop.command",
                            "params":{"command":command,"request":request}})).await;
                        let reply = tokio::time::timeout(Duration::from_secs(1), read(&mut socket)).await.unwrap();
                        assert_eq!(reply["id"], operation);
                        assert!(reply.get("error").is_none(), "reopening a chat must not consume mutation slots for {command}/{operation}: {reply}");
                    }
                    write(&mut socket, json!({"version":1,"id":"mcp-read","method":"manage.read",
                        "params":{"sourceId":slow_params["sourceId"],"projectId":slow_params["request"]["projectId"],"operation":"pluginMcp"}})).await;
                    let mcp = tokio::time::timeout(Duration::from_secs(1), read(&mut socket)).await.unwrap();
                    assert_eq!(mcp["id"], "mcp-read");
                    assert_eq!(mcp["result"]["data"], json!([]), "MCP reads retain independent query admission: {mcp}");
                    write(&mut socket, json!({"version":1,"id":"activity-ping",
                        "method":"analytics.activity","params":{"focused":true,"idleSeconds":0}})).await;
                    let activity = tokio::time::timeout(Duration::from_secs(1), read(&mut socket)).await.unwrap();
                    assert_eq!(activity["id"], "activity-ping");
                    assert!(activity.get("error").is_none(), "analytics.activity must use bounded query admission: {activity}");
                }
                released.notify_one();
                if progress.is_ok() {
                    let slow = read(&mut socket).await;
                    assert_eq!(slow["id"], "slow");
                    if blocked_method == "manage.read" {
                        assert!(slow.get("error").is_none(), "{slow}");
                    } else if blocked_method == "desktop.command" {
                        assert_eq!(read(&mut socket).await["id"], "second");
                    }
                }
                if let Some(close) = mock_core_close {
                    close();
                }
                if let Some(control) = mock_control_server {
                    control.abort();
                }
                if let Some(server) = mock_core_server {
                    server.abort();
                }
                drop(mock_service_lock);
                assert!(
                    progress.is_ok(),
                    "a pending workbench request blocked the read/event loop"
                );
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn only_desktop_tickets_negotiate_local_writes() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let client = fixture.client().await;
        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
        write(&mut socket, json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["gui-read-v1","gui-write-v1"],"ticket":ticket.ticket,"expectedGeneration":ticket.generation}})).await;
        let hello = read(&mut socket).await["result"].clone();
        assert_eq!(hello["negotiatedCapabilities"], json!(["gui-read-v1", "gui-write-v1"]));
        assert_eq!(hello["writeMethods"], json!(WRITE_METHODS));
        assert_eq!(hello["writeLimits"], super::super::gateway_owner::write_limits());
        write(&mut socket, json!({"version":1,"id":"read","method":"command.read","params":{"commandId":uuid::Uuid::new_v4().to_string()},"context":{"projectId":"missing"}})).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "FORBIDDEN");
        write(&mut socket, json!({"version":1,"id":"x".repeat(65),"method":"command.read","params":{}})).await;
        closed(&mut socket).await;

        let key = browser_key();
        approve_browser(&fixture, &key).await;
        let browser = browser_ticket(&fixture, &key).await;
        let endpoint = fixture.host.loopback.endpoint().unwrap();
        let mut socket = connect(&browser, &endpoint.origin).await;
        write(&mut socket, json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["gui-read-v1","gui-write-v1"],"ticket":browser.ticket,"expectedGeneration":browser.generation}})).await;
        let hello = read(&mut socket).await["result"].clone();
        assert_eq!(hello["negotiatedCapabilities"], json!(["gui-read-v1"]));
        assert!(hello.get("writeMethods").is_none() && hello.get("writeLimits").is_none());
        write(&mut socket, json!({"version":1,"id":"send","method":"session.send","params":{},"context":{"projectId":"p"},"commandId":uuid::Uuid::new_v4().to_string()})).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "methodNotFound");
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn browser_write_scopes_are_explicit_enforced_and_revocable() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let endpoint = fixture.host.loopback.endpoint().unwrap();
        for scope in ["submit", "approve", "manage"] {
            let key = browser_key();
            let (_, pending) = browser_post(&endpoint, &endpoint.origin, "challenge", browser_params(&key)).await;
            // 授权仍通过本机认证控制通道；网页不能给自己增加范围。
            let grant = fixture.client().await.approve_browser_with_scopes(pending["requestId"].as_str().unwrap(), &["observe", scope]).await.unwrap();
            let ticket = browser_ticket(&fixture, &key).await;
            let mut socket = connect(&ticket, &endpoint.origin).await;
            write(&mut socket, json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["gui-read-v1","gui-write-v1"],"ticket":ticket.ticket,"expectedGeneration":ticket.generation}})).await;
            let hello = read(&mut socket).await["result"].clone();
            assert_eq!(hello["scopes"], json!(["observe", scope]));
            let methods = hello["writeMethods"].as_array().unwrap();
            assert!(!methods.iter().any(|m|m.as_str().is_some_and(|name|name.starts_with("schedules."))));
            assert_eq!(methods.contains(&json!("library.command")), scope == "manage");
            for method in ["worktree.read", "tasks.read", "trajectory.read", "trajectory.command", "feedback.read", "feedback.command", "manage.read", "manage.command", "providers.read", "providers.command", "bots.read", "bots.command"] {
                assert_eq!(methods.contains(&json!(method)), scope == "manage");
            }
            assert_eq!(methods.contains(&json!("session.send")), scope == "submit");
            assert_eq!(methods.contains(&json!("interaction.respond")), scope == "approve");
            write(&mut socket, json!({"version":1,"id":"write","method":"library.command","params":{"sourceId":"fixture","operation":"createSection","title":"fixture"},"commandId":uuid::Uuid::new_v4().to_string()})).await;
            let error = read(&mut socket).await["error"].clone();
            assert_eq!(error["code"], "FORBIDDEN");
            assert_eq!(error["submissionUnknown"], false);
            fixture.client().await.revoke_browser(&grant.device_id).await.unwrap();
            write(&mut socket, json!({"version":1,"id":"revoked","method":"host.status","params":{}})).await;
            closed(&mut socket).await;
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn tickets_frames_and_connections_have_bounded_capacity() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let client = fixture.client().await;
            let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            for _ in 1..MAX_TICKETS {
                client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            }
            assert!(
                client
                    .web_ticket(ELECTRON_ORIGIN)
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("resourceLimit")
            );
            let mut socket = authenticate(&ticket).await;
            let next = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let _ = socket
                .send(Message::Text(" ".repeat(wire::MAX_FRAME + 1).into()))
                .await;
            closed(&mut socket).await;
            let mut connections = Vec::new();
            for _ in 0..MAX_CONNECTIONS {
                connections.push(connect(&next, ELECTRON_ORIGIN).await);
            }
            let mut request = next.websocket_url.clone().into_client_request().unwrap();
            request
                .headers_mut()
                .insert("origin", ELECTRON_ORIGIN.parse().unwrap());
            assert!(
                tokio::time::timeout(
                    Duration::from_secs(2),
                    tokio_tungstenite::connect_async(request)
                )
                .await
                .unwrap()
                .is_err()
            );
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn restart_preserves_browser_origin_and_port_collision_rejects_old_origin_credentials() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut fixture = Fixture::start().await;
            let client = fixture.client().await;
            let key = browser_key();
            let device_id = approve_browser(&fixture, &key).await;
            let original_endpoint = fixture.host.loopback.endpoint().unwrap();
            let unused = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let active = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut socket = authenticate(&active).await;
            let root = fixture._root.clone();
            let path = fixture.host.home.join("host/endpoint.json");
            fixture.tasks.shutdown().await;
            assert!(!path.exists());
            closed(&mut socket).await;
            drop(fixture);
            let mut restarted = Fixture::start_in(root).await;
            let endpoint = restarted.host.loopback.endpoint().unwrap();
            assert_eq!(endpoint.origin, original_endpoint.origin);
            assert_eq!(
                restarted
                    .client()
                    .await
                    .browser_devices()
                    .await
                    .unwrap()
                    .devices[0]
                    .device_id,
                device_id
            );
            let browser = browser_ticket(&restarted, &key).await;
            let mut browser_socket = authenticate(&browser).await;
            let fresh = restarted
                .client()
                .await
                .web_ticket(ELECTRON_ORIGIN)
                .await
                .unwrap();
            assert_eq!(fresh.host_id, unused.host_id);
            assert_ne!(fresh.generation, unused.generation);
            let mut socket = connect(&fresh, ELECTRON_ORIGIN).await;
            let mut old = hello(&unused);
            old["params"]["expectedGeneration"] = json!(fresh.generation);
            write(&mut socket, old).await;
            closed(&mut socket).await;
            let _valid = authenticate(&fresh).await;
            let (status, challenge) = browser_post(
                &endpoint,
                &endpoint.origin,
                "challenge",
                browser_params(&key),
            )
            .await;
            assert_eq!(status, 200);
            let old_proof = browser_proof(&key, &challenge, &endpoint.origin);
            let unused_browser = browser_ticket(&restarted, &key).await;
            let root = restarted._root.clone();
            restarted.tasks.shutdown().await;
            closed(&mut browser_socket).await;
            drop(restarted);
            let blocker = TcpListener::bind(endpoint.origin.strip_prefix("http://").unwrap())
                .await
                .unwrap();
            let moved = Fixture::start_in(root).await;
            let moved_endpoint = moved.host.loopback.endpoint().unwrap();
            assert_ne!(moved_endpoint.origin, endpoint.origin);
            assert_eq!(moved_endpoint.host_id, endpoint.host_id);
            assert_ne!(moved_endpoint.generation, endpoint.generation);
            let mut old_origin_request = moved_endpoint
                .websocket_url
                .clone()
                .into_client_request()
                .unwrap();
            old_origin_request
                .headers_mut()
                .insert("origin", endpoint.origin.parse().unwrap());
            assert!(
                tokio_tungstenite::connect_async(old_origin_request)
                    .await
                    .is_err()
            );
            let (status, error) =
                browser_post(&moved_endpoint, &moved_endpoint.origin, "ticket", old_proof).await;
            assert_eq!(status, 403);
            assert_eq!(error, json!({"error":"authentication failed"}));
            let mut stale = unused_browser.clone();
            stale.origin = moved_endpoint.origin.clone();
            stale.websocket_url = moved_endpoint.websocket_url.clone();
            stale.generation = moved_endpoint.generation.clone();
            let mut stale_socket = connect(&stale, &stale.origin).await;
            write(&mut stale_socket, hello(&stale)).await;
            closed(&mut stale_socket).await;
            let new_ticket = browser_ticket(&moved, &key).await;
            let _new_socket = authenticate(&new_ticket).await;
            assert_eq!(
                moved
                    .client()
                    .await
                    .browser_devices()
                    .await
                    .unwrap()
                    .devices[0]
                    .device_id,
                device_id
            );
            drop(blocker);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn authenticated_unix_ticket_connects_to_real_loopback_status() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let client = fixture.client().await;
        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let endpoint: LoopbackEndpoint = storage::read(&fixture.host.home.join("host/endpoint.json")).unwrap();
        assert_eq!(endpoint.websocket_url, ticket.websocket_url);
        assert_eq!(endpoint.generation, client.identity().generation);
        let mut request = ticket.websocket_url.clone().into_client_request().unwrap();
        request.headers_mut().insert("origin", ELECTRON_ORIGIN.parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        socket.send(Message::Text(json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":[],"ticket":ticket.ticket,"expectedGeneration":ticket.generation}}).to_string().into())).await.unwrap();
        let hello: Value = serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(hello["result"]["hostId"], client.identity().host_id);
        assert_eq!(hello["result"]["methods"], json!(["host.status"]));
        socket.send(Message::Text(json!({"version":1,"id":"status","method":"host.status","params":{}}).to_string().into())).await.unwrap();
        let response: Value = serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(response["result"], serde_json::to_value(client.status().await.unwrap()).unwrap());
        let typed: areal_protocol::host::LocalHostStatusResult = serde_json::from_value(response["result"].clone()).unwrap();
        assert_eq!(serde_json::to_value(typed).unwrap(), response["result"]);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn ready_and_session_open_fail_immediately_when_project_is_stopping() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        storage::private_dir(&fixture.host.home.join("host/projects")).unwrap();
        let client = fixture.client().await;
        let workspace = fixture.host.home.join("stopping-workspace");
        let data = fixture.host.home.join("stopping-data");
        for path in [&workspace, &data] {
            storage::private_dir(path).unwrap();
        }
        let registration = crate::ProjectRegistration {
            project_id: "stopping".into(),
            workspace: workspace.clone(),
            data_dir: data.clone(),
            source: crate::ProjectSource::Cli,
            default_binding: false,
        };
        client
            .register(&uuid::Uuid::new_v4().to_string(), registration.clone())
            .await
            .unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        let service: areal_protocol::service::Service = serde_json::from_value(json!({
            "protocolVersion": 1,
            "serviceId": Host::service_id(&registration),
            "generation": generation,
            "workspace": workspace,
            "dataDir": data,
            "configFingerprint": "fp",
            "owner": {
                "kind": "host",
                "hostId": fixture.host.identity.host_id,
                "generation": fixture.host.identity.generation
            },
            "endpoint": "http://127.0.0.1:1",
            "webUrl": "http://127.0.0.1:1",
            "authFile": data.join("auth.json"),
            "logFile": data.join("host.log"),
            "hostPid": 500000000,
            "corePid": 500000001,
            "state": "ready"
        }))
        .unwrap();
        {
            let mut slots = fixture.host.slots.borrow_mut();
            let slot = slots.get_mut("stopping").unwrap();
            slot.state = "stopping".into();
            slot.service = Some(service.clone());
        }
        // Case A: ready() called when slot is already "stopping" with old service still attached.
        let immediate = tokio::time::timeout(
            Duration::from_secs(1),
            fixture
                .host
                .schedules
                .connections
                .ready(&fixture.host, "stopping", &generation),
        )
        .await
        .expect("ready() must fail immediately on stopping slot instead of hanging 15s");
        assert!(immediate.is_err());

        // Case B: ready() is waiting on a "starting" slot that transitions to "stopping" via host.changed().
        {
            let mut slots = fixture.host.slots.borrow_mut();
            let slot = slots.get_mut("stopping").unwrap();
            slot.state = "starting".into();
            slot.service = Some(service);
        }
        let host = fixture.host.clone();
        let gen_clone = generation.clone();
        let waiter = tokio::task::spawn_local(async move {
            host.schedules
                .connections
                .ready(&host, "stopping", &gen_clone)
                .await
        });
        tokio::task::yield_now().await;
        {
            let mut slots = fixture.host.slots.borrow_mut();
            let slot = slots.get_mut("stopping").unwrap();
            slot.state = "stopping".into();
        }
        fixture.host.changed();
        let woken = tokio::time::timeout(Duration::from_secs(1), waiter)
            .await
            .expect("ready() must wake immediately when host.changed() transitions slot to stopping")
            .unwrap();
        assert!(woken.is_err());

        // Case C: loopback session.open on a stopping slot must return error immediately, not block 15s.
        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
        write(
            &mut socket,
            json!({
                "version": 1,
                "id": "hello",
                "method": "hello",
                "params": {
                    "protocolVersions": [1],
                    "capabilities": ["gui-read-v1", "persistedHistoryV1"],
                    "ticket": ticket.ticket,
                    "expectedGeneration": ticket.generation
                }
            }),
        )
        .await;
        assert!(read(&mut socket).await.get("result").is_some());
        write(
            &mut socket,
            json!({
                "version": 1,
                "id": "open-stopping",
                "method": "session.open",
                "context": { "projectId": "stopping", "serviceGeneration": generation },
                "params": { "threadId": "thread-1", "view": "conversation" }
            }),
        )
        .await;
        let reply = tokio::time::timeout(Duration::from_secs(1), read(&mut socket))
            .await
            .expect("session.open must fail immediately when project is stopping");
        assert!(reply.get("error").is_some(), "expected error reply, got {reply}");
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn shell_update_is_sent_before_session_invalidated_on_host_change() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        storage::private_dir(&fixture.host.home.join("host/projects")).unwrap();
        let client = fixture.client().await;
        let workspace = fixture.host.home.join("order-workspace");
        let data = fixture.host.home.join("order-data");
        for path in [&workspace, &data, &data.join("blobs")] {
            storage::private_dir(path).unwrap();
        }
        let registration = crate::ProjectRegistration {
            project_id: "ordered".into(),
            workspace: workspace.clone(),
            data_dir: data.clone(),
            source: crate::ProjectSource::Cli,
            default_binding: false,
        };
        client
            .register(&uuid::Uuid::new_v4().to_string(), registration.clone())
            .await
            .unwrap();
        let directory =
            storage::registry(&fixture.host.home, &Host::service_id(&registration)).unwrap();
        storage::private_dir(&directory).unwrap();
        for path in [
            directory.join("start.lock"),
            data.join("service.lock"),
            data.join("owner.lock"),
        ] {
            storage::open_private(&path, true).unwrap();
        }
        storage::write(&data.join("service-workspace"), &workspace).unwrap();
        let generation = uuid::Uuid::new_v4().to_string();
        let descriptor = json!({
            "protocolVersion": 1,
            "serviceId": Host::service_id(&registration),
            "generation": generation,
            "workspace": workspace,
            "dataDir": data,
            "configFingerprint": "old",
            "owner": {
                "kind": "host",
                "hostId": fixture.host.identity.host_id,
                "generation": uuid::Uuid::new_v4().to_string()
            },
            "endpoint": "http://127.0.0.1:1",
            "webUrl": "http://127.0.0.1:1",
            "authFile": directory.join("auth.json"),
            "logFile": directory.join("host.log"),
            "hostPid": 500000000,
            "corePid": 500000001,
            "state": "ready"
        });
        storage::write(&directory.join("service.json"), &descriptor).unwrap();
        let thread = uuid::Uuid::new_v4().to_string();
        let record = json!({
            "version": 17,
            "thread": {
                "id": thread,
                "sessionId": thread,
                "parentThreadId": null,
                "preview": "fixture",
                "modelProvider": "fixture",
                "createdAt": 1,
                "updatedAt": 2,
                "status": { "type": "idle" },
                "cwd": workspace,
                "cliVersion": "fixture",
                "source": "cli",
                "ephemeral": false,
                "turns": []
            }
        });
        storage::write(&data.join(format!("{thread}.json")), &record).unwrap();

        let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
        write(
            &mut socket,
            json!({
                "version": 1,
                "id": "hello",
                "method": "hello",
                "params": {
                    "protocolVersions": [1],
                    "capabilities": ["gui-read-v1", "persistedHistoryV1","sessionWatchPersistedV1"],
                    "ticket": ticket.ticket,
                    "expectedGeneration": ticket.generation
                }
            }),
        )
        .await;
        assert!(read(&mut socket).await.get("result").is_some());

        write(
            &mut socket,
            json!({
                "version": 1,
                "id": "shell",
                "method": "shell.subscribe",
                "params": {}
            }),
        )
        .await;
        assert!(read(&mut socket).await.get("result").is_some());

        write(
            &mut socket,
            json!({
                "version": 1,
                "id": "open",
                "method": "session.openPersisted",
                "context": { "projectId": "ordered", "serviceGeneration": generation },
                "params": { "threadId": thread, "view": "conversation" }
            }),
        )
        .await;
        assert!(read(&mut socket).await.get("result").is_some());

        write(&mut socket, json!({
            "version": 1, "id": "child", "method": "session.watch",
            "context": {"projectId":"ordered","serviceGeneration":generation},
            "params": {"threadId":thread,"view":"conversation","mode":"persisted"}
        })).await;
        let child = read(&mut socket).await;
        assert_eq!(child["result"]["access"]["kind"],"persisted","{child}");

        // Trigger a Host change that both updates shell project state and invalidates the reader.
        {
            let mut slots = fixture.host.slots.borrow_mut();
            let slot = slots.get_mut("ordered").unwrap();
            slot.state = "stopping".into();
            slot.registration.workspace = fixture.host.home.join("rebound-order-workspace");
        }
        fixture.host.changed();

        let first = read(&mut socket).await;
        let second = read(&mut socket).await;
        assert!(
            matches!(
                first["method"].as_str(),
                Some("shell.updated" | "shell.snapshot")
            ),
            "expected shell update before session.invalidated, got first={first} second={second}"
        );
        assert_eq!(second["method"], "session.invalidated");
        let third = read(&mut socket).await;
        assert_eq!(third["method"], "session.invalidated");
        assert_ne!(second["params"]["subscriptionId"],third["params"]["subscriptionId"]);
        assert!([second,third].iter().any(|event|event["params"]["subscriptionId"] == child["result"]["subscriptionId"]));
    })
    .await;
}

#[tokio::test(flavor = "current_thread")]
async fn loopback_bots_command_read_and_event_push() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let ticket = fixture
                .client()
                .await
                .web_ticket(ELECTRON_ORIGIN)
                .await
                .unwrap();
            let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
            write(
                &mut socket,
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
                }),
            )
            .await;
            let hello = read(&mut socket).await["result"].clone();
            let methods = hello["writeMethods"].as_array().unwrap();
            assert!(methods.contains(&json!("bots.read")));
            assert!(methods.contains(&json!("bots.command")));

            // 1. bots.command configureGateway -> 持久化 Gateway 地址并推送 bots.event (configChanged)
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "bot-config",
                    "method": "bots.command",
                    "commandId": uuid::Uuid::new_v4().to_string(),
                    "params": {
                        "operation": "configureGateway",
                        "gatewayUrl": "https://bot-gateway.example.com"
                    }
                }),
            )
            .await;

            let mut saw_config_reply = false;
            let mut saw_event = false;
            for _ in 0..6 {
                let msg = read(&mut socket).await;
                if msg.get("id") == Some(&json!("bot-config")) {
                    assert_eq!(msg["result"]["admissionState"], "accepted");
                    assert_eq!(
                        msg["result"]["receipt"]["status"]["gatewayUrl"],
                        "https://bot-gateway.example.com"
                    );
                    saw_config_reply = true;
                } else if msg.get("method") == Some(&json!("bots.event"))
                    && msg["params"]["notification"]["kind"] == "configChanged"
                {
                    assert_eq!(msg["params"]["event"], "bots.event");
                    saw_event = true;
                }
                if saw_config_reply && saw_event {
                    break;
                }
            }
            assert!(saw_config_reply && saw_event);

            // 2. bots.read status -> 读回刚保存的 Gateway 配置
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "bot-status",
                    "method": "bots.read",
                    "params": { "operation": "status" }
                }),
            )
            .await;
            let status_reply = read(&mut socket).await;
            assert_eq!(status_reply["id"], "bot-status");
            assert_eq!(
                status_reply["result"]["gatewayUrl"],
                "https://bot-gateway.example.com"
            );
            assert_eq!(status_reply["result"]["signedIn"], false);

            // 3. 拦截非法路径代理 -> 返回 INVALID_PARAMS 且 submissionUnknown == false
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "bot-bad-path",
                    "method": "bots.read",
                    "params": { "operation": "request", "path": "/api/v1/bots/../secret" }
                }),
            )
            .await;
            let bad_path = read(&mut socket).await;
            assert_eq!(bad_path["error"]["code"], "INVALID_PARAMS");
            assert_eq!(bad_path["error"]["submissionUnknown"], false);
        })
        .await;
}

#[test]
fn worktree_cancel_uses_control_lane_without_reclassifying_creation() {
    assert_eq!(
        request_lane("worktree.command", &json!({"operation":"worktreeCancel"})),
        Some(RemoteMethodLane::Control)
    );
    assert_eq!(
        request_lane("worktree.command", &json!({"operation":"worktreeCreate"})),
        Some(RemoteMethodLane::Mutation)
    );
}

#[test]
fn context_compact_uses_query_lane_without_reclassifying_other_manage_mutations() {
    assert_eq!(
        request_lane("manage.command", &json!({"operation":"contextCompact"})),
        Some(RemoteMethodLane::Query)
    );
    assert_eq!(
        request_lane(
            "desktop.command",
            &json!({"command":"manage","request":{"operation":"contextCompact"}})
        ),
        Some(RemoteMethodLane::Query)
    );
    assert_eq!(
        request_lane("manage.command", &json!({"operation":"archive"})),
        Some(RemoteMethodLane::Mutation)
    );
    assert_eq!(
        request_lane(
            "desktop.command",
            &json!({"command":"manage","request":{"operation":"archive"}})
        ),
        Some(RemoteMethodLane::Mutation)
    );
}

#[test]
fn desktop_command_terminal_and_review_reads_use_query_lane() {
    for (command, op) in [
        ("manage", "processOutput"),
        ("manage", "process"),
        ("manage", "processes"),
        ("manage", "processWait"),
        ("manage", "processSubmission"),
        ("workspace", "review"),
        ("workspace", "reviewCommits"),
        ("workspace", "reviewBranches"),
        ("workspace", "turnReview"),
        ("workspace", "status"),
        ("workspace", "gitState"),
    ] {
        assert_eq!(
            request_lane(
                "desktop.command",
                &json!({"command": command, "request": {"operation": op}})
            ),
            Some(RemoteMethodLane::Query),
            "{command}/{op} must route to Query lane"
        );
    }
    for (command, op) in [
        ("manage", "processStart"),
        ("manage", "processTerminate"),
        ("workspace", "gitCommit"),
    ] {
        assert_eq!(
            request_lane(
                "desktop.command",
                &json!({"command": command, "request": {"operation": op}})
            ),
            Some(RemoteMethodLane::Mutation),
            "{command}/{op} must stay on Mutation lane"
        );
    }
}

#[test]
fn full_queue_distinguishes_fresh_pending_and_dispatched_upload_ids() {
    let id = "a912a870-5804-4317-af86-f6a63fc79eef";
    let other = "f8b2da57-4c1e-445e-82b9-5a4557f96a11";
    let chunk =
        |id: &str| json!({"method":"attachment.upload","params":{"uploadId":id,"offset":0}});
    let replay = chunk(&id.to_uppercase());
    let unrelated = VecDeque::from([chunk(other)]);
    assert!(!queued_upload_outcome_unknown(
        &replay,
        Some(other),
        &unrelated,
        |seen| seen == id
    ));
    assert!(queued_upload_outcome_unknown(
        &replay,
        None,
        &unrelated,
        |_| false
    ));
    assert!(queued_upload_outcome_unknown(
        &replay,
        Some(id),
        &unrelated,
        |_| true
    ));
    let same_prefix = VecDeque::from([chunk(&id.to_uppercase())]);
    assert!(queued_upload_outcome_unknown(
        &replay,
        None,
        &same_prefix,
        |_| true
    ));
    let ordinary = json!({"method":"session.send","params":{"uploadId":id}});
    assert!(!queued_upload_outcome_unknown(
        &ordinary,
        Some(id),
        &same_prefix,
        |_| unreachable!()
    ));
}

#[tokio::test(flavor = "current_thread")]
async fn loopback_upload_failure_retains_the_original_error_and_reports_no_dispatch() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let ticket = fixture.client().await.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
        let mut greeting = hello(&ticket);
        greeting["params"]["capabilities"] = json!(["gui-read-v1","gui-write-v1"]);
        write(&mut socket, greeting).await;
        assert_eq!(read(&mut socket).await["result"]["negotiatedCapabilities"], json!(["gui-read-v1","gui-write-v1"]));
        let mut raw = json!({"version":2,"id":"upload","method":"attachment.upload","params":{"uploadId":uuid::Uuid::new_v4().to_string()}});
        write(&mut socket, raw.clone()).await;
        let failure = read(&mut socket).await;
        assert_eq!(failure["id"], "upload");
        assert_eq!(failure["error"]["code"], "unsupportedVersion");
        assert_eq!(failure["error"]["message"], "Host requires version 1");
        assert!(failure["error"]["diagnosticId"].is_string());
        assert_eq!(failure["error"]["submissionUnknown"], false, "{failure}");
        raw["id"] = json!("malformed");
        raw["params"]["uploadId"] = json!("invalid");
        write(&mut socket, raw).await;
        let malformed = read(&mut socket).await;
        assert_eq!(malformed["error"]["code"], "unsupportedVersion");
        assert!(malformed["error"].get("submissionUnknown").is_none(), "{malformed}");
    }).await;
}

#[test]
fn structured_read_error_preserves_cloud_stage_diagnostic_id_and_sanitizes_secrets() {
    let err = crate::wire::staged_error(
        "CLOUD_AUTH_REJECTED",
        "cloud_connect",
        "云端凭据验证未通过",
        Some("remote gateway HTTP 401".into()),
        false,
    );
    let formatted = read_error_for(&err, "session.open", Some("cloud-session:src:rec"));
    assert_eq!(formatted["code"], "CLOUD_AUTH_REJECTED");
    assert_eq!(formatted["stage"], "cloud_connect");
    assert_eq!(formatted["detail"], "remote gateway HTTP 401");
    assert_eq!(formatted["retryable"], false);
    assert!(
        formatted["diagnosticId"]
            .as_str()
            .is_some_and(|id| id.len() == 8)
    );
    assert_eq!(
        crate::wire::sanitize_detail("Authorization: Bearer secret-token-123"),
        "redacted transport error"
    );
    // 超过 240 字节之后的凭据同样必须在截断前被脱敏。
    let long_secret = format!("{} Bearer late-secret-value", "a".repeat(260));
    assert_eq!(
        crate::wire::sanitize_detail(&long_secret),
        "redacted transport error"
    );
    assert_eq!(
        crate::wire::sanitize_detail("connect failed password=my-pass"),
        "redacted transport error"
    );
    assert_eq!(
        crate::wire::sanitize_detail("https://alice:hunter2@cloud.example.com/app?k=val123#frag"),
        "https://[redacted]@cloud.example.com/app"
    );
    let bad_enum = serde_json::from_value::<areal_protocol::host::LoopbackSessionOpenParams>(
        json!({"threadId": "t1", "view": "conversation", "mode": "secret-raw-enum"}),
    )
    .unwrap_err();
    let bad_formatted = read_error_for(&bad_enum.into(), "session.open", None);
    assert_eq!(bad_formatted["code"], "INVALID_PARAMS");
    assert!(bad_formatted.get("detail").is_none());
}

#[tokio::test(flavor = "current_thread")]
async fn loopback_auto_open_returns_persisted_history_without_service_generation_and_does_not_block_reads()
 {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            areal_local_service::storage::private_dir(&fixture.host.home.join("host/projects"))
                .unwrap();
            let client = fixture.client().await;
            let workspace = fixture.host.home.join("auto-workspace");
            let data = fixture.host.home.join("auto-data");
            for path in [&workspace, &data, &data.join("blobs")] {
                areal_local_service::storage::private_dir(path).unwrap();
            }
            let registration = crate::ProjectRegistration {
                project_id: "auto-persisted".into(),
                workspace: workspace.clone(),
                data_dir: data.clone(),
                source: crate::ProjectSource::Cli,
                default_binding: false,
            };
            client
                .register(&uuid::Uuid::new_v4().to_string(), registration.clone())
                .await
                .unwrap();
            let directory = areal_local_service::storage::registry(
                &fixture.host.home,
                &Host::service_id(&registration),
            )
            .unwrap();
            areal_local_service::storage::private_dir(&directory).unwrap();
            for path in [
                directory.join("start.lock"),
                data.join("service.lock"),
                data.join("owner.lock"),
            ] {
                areal_local_service::storage::open_private(&path, true).unwrap();
            }
            areal_local_service::storage::write(&data.join("service-workspace"), &workspace)
                .unwrap();
            let generation = uuid::Uuid::new_v4().to_string();
            let descriptor = json!({
                "protocolVersion": 1,
                "serviceId": Host::service_id(&registration),
                "generation": generation,
                "workspace": workspace,
                "dataDir": data,
                "configFingerprint": "auto",
                "owner": {
                    "kind": "host",
                    "hostId": fixture.host.identity.host_id,
                    "generation": uuid::Uuid::new_v4().to_string()
                },
                "endpoint": "http://127.0.0.1:1",
                "webUrl": "http://127.0.0.1:1",
                "authFile": directory.join("auth.json"),
                "logFile": directory.join("host.log"),
                "hostPid": 500000000,
                "corePid": 500000001,
                "state": "stopped"
            });
            areal_local_service::storage::write(&directory.join("service.json"), &descriptor)
                .unwrap();
            let thread = uuid::Uuid::new_v4().to_string();
            let record = json!({
                "version": 17,
                "thread": {
                    "id": thread,
                    "sessionId": thread,
                    "parentThreadId": null,
                    "preview": "fixture",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": []
                }
            });
            areal_local_service::storage::write(&data.join(format!("{thread}.json")), &record)
                .unwrap();

            let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "hello",
                    "method": "hello",
                    "params": {
                        "protocolVersions": [1],
                        "capabilities": ["gui-read-v1", "persistedHistoryV1", "sessionOpenAutoV1", "activationErrorV1"],
                        "ticket": ticket.ticket,
                        "expectedGeneration": ticket.generation
                    }
                }),
            )
            .await;
            let hello_reply = read(&mut socket).await;
            assert!(
                hello_reply["result"]["negotiatedCapabilities"]
                    .as_array()
                    .is_some_and(|caps| ["sessionOpenAutoV1", "activationErrorV1"].iter().all(|name| caps.iter().any(|cap| cap == *name)))
            );

            // 无需客户端传入 serviceGeneration，Host 原子返回已保存历史。
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "auto-open",
                    "method": "session.open",
                    "context": { "projectId": "auto-persisted" },
                    "params": { "threadId": thread, "view": "conversation", "mode": "auto" }
                }),
            )
            .await;
            // 同连接紧跟 host.status，确认非阻塞会话打开不会卡死同连接其他读请求。
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "status-concurrent",
                    "method": "host.status",
                    "params": {}
                }),
            )
            .await;
            let first = read(&mut socket).await;
            let second = read(&mut socket).await;
            let open_reply = if first["id"] == "auto-open" {
                &first
            } else {
                &second
            };
            let status_reply = if first["id"] == "status-concurrent" {
                &first
            } else {
                &second
            };
            assert_eq!(open_reply["result"]["access"]["kind"], "persisted");
            assert_eq!(open_reply["result"]["projectId"], "auto-persisted");
            assert!(status_reply["result"]["hostId"].is_string());
        })
        .await;
}

async fn project_inputs(fixture: &Fixture) -> (PathBuf, PathBuf, String, String) {
    let workspace = fixture.host.home.join("cloud-barrier-ws");
    let profile = fixture.host.home.join("cloud-barrier-profile");
    let core_home = fixture.host.home.join("cloud-barrier-data");
    for path in [
        fixture.host.home.join("host/projects"),
        workspace.clone(),
        profile.clone(),
        core_home.clone(),
    ] {
        areal_local_service::storage::private_dir(&path).unwrap();
    }
    let migration_source = crate::workbench_owner::Source {
        profile: profile.clone(),
        core_home,
        // 过渡：到 v0.2.0 删（沿用既有 workbench_owner::Source 字段）
        legacy_service_home: fixture.host.home.join("cloud-barrier-old"),
    };
    fixture.host.registry.register_fixture(&migration_source);
    let source = fixture
        .host
        .registry
        .navigation_source_id(&profile)
        .unwrap()
        .unwrap();
    std::fs::write(fixture.host.bin.join("areal"), "").unwrap();
    let options = super::super::workbench_route::fixture_options(
        &fixture.host,
        &source,
        json!({
            "binary": fixture.host.bin.join("areal"),
            "home": fixture.host.home.join("cloud-barrier-data"),
            "guiProfile": profile,
            "hostHome": fixture.host.home,
            "userHome": fixture.host.home,
            "configHome": fixture.host.home.join(".areal"),
        }),
        None,
    )
    .unwrap();
    crate::server::workbench_route::fixture_options(&fixture.host, &source, options, None).unwrap();
    let alias = super::super::worktree_catalog::add_project(
        &fixture.host,
        &source,
        json!({"root": workspace}),
    )
    .await
    .unwrap()["projectId"]
        .as_str()
        .unwrap()
        .to_owned();

    (workspace, profile, source, alias)
}

#[tokio::test(flavor = "current_thread")]
async fn workspace_media_http() {
    tokio::task::LocalSet::new()
        .run_until(check_workspace_media())
        .await;
}
async fn check_workspace_media() {
    let fixture = Fixture::start().await;
    let (root, _profile, source, alias) = project_inputs(&fixture).await;
    let endpoint = fixture.host.loopback.endpoint().unwrap();
    let url = format!("{}/host/media", endpoint.origin);
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    fixture.host.gateway.workbench.desktop.connect("media");
    let issue = |origin: &str| {
        fixture
            .host
            .loopback
            .desktop_ticket(
                "media",
                LocalWebTicketParams {
                    client_instance_id: None,
                    window_epoch: None,
                    origin: origin.into(),
                    expected_generation: endpoint.generation.clone(),
                },
            )
            .unwrap()
            .ticket
    };
    let ticket = || issue(ELECTRON_ORIGIN);
    let request = |name: &str| {
        http.post(&url).header("origin",ELECTRON_ORIGIN).json(&json!({"projectId":alias,"operation":if name.ends_with("png"){"readImage"}else{"readPdf"},"path":name}))
    };
    let mut pdf = b"%PDF-1.7".to_vec();
    pdf.resize(2 * 1024 * 1024, 0);
    let mut png = vec![137, 80, 78, 71, 13, 10, 26, 10];
    png.resize(3 * 1024 * 1024, 1);
    std::fs::write(root.join("sample.pdf"), &pdf).unwrap();
    std::fs::write(root.join("sample.png"), &png).unwrap();
    std::fs::write(root.join("fake.pdf"), "html").unwrap();
    std::fs::write(root.join("fake.png"), "svg").unwrap();
    std::fs::File::create(root.join("large.pdf"))
        .unwrap()
        .set_len(20 * 1024 * 1024 + 1)
        .unwrap();
    let outside = fixture.host.home.join("outside.pdf");
    std::fs::write(&outside, &pdf).unwrap();
    std::os::unix::fs::symlink(&outside, root.join("link.pdf")).unwrap();
    std::os::unix::fs::symlink(&fixture.host.home, root.join("link")).unwrap();
    let secure = |response: &reqwest::Response| {
        assert_eq!(response.headers()["connection"], "close");
        assert_eq!(
            response.headers()["content-security-policy"],
            "default-src 'none'; sandbox"
        );
    };
    let denied = request("sample.pdf").send().await.unwrap();
    assert_eq!(denied.status(), 403);
    secure(&denied);
    let preflight = http
        .request(reqwest::Method::OPTIONS, &url)
        .header("origin", ELECTRON_ORIGIN)
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.status(), 204);
    secure(&preflight);
    for (origin, issued_for, status) in [
        ("https://evil.example", NSH_ORIGIN, 403),
        (NSH_ORIGIN, ELECTRON_ORIGIN, 403),
        (ELECTRON_ORIGIN, NSH_ORIGIN, 403),
        (NSH_ORIGIN, NSH_ORIGIN, 200),
    ] {
        let preview = || {
            http.post(&url)
                .header("origin", origin)
                .json(&json!({"projectId":alias, "operation":"readImage", "path":"sample.png"}))
        };
        let secret = issue(issued_for);
        let reply = preview().bearer_auth(&secret).send().await.unwrap();
        assert_eq!(reply.status(), status, "{origin} with {issued_for}");
        secure(&reply);
        if status == 200 {
            assert_eq!(reply.headers()["access-control-allow-origin"], NSH_ORIGIN);
            assert!(reply.bytes().await.unwrap() == png);
            assert_eq!(
                preview().bearer_auth(secret).send().await.unwrap().status(),
                403
            );
        } else if origin == "https://evil.example" {
            assert!(!reply.headers().contains_key("access-control-allow-origin"));
        }
    }
    for (name, expected, mime) in [
        ("sample.pdf", pdf, "application/pdf"),
        ("./sample.png", png, "image/png"),
    ] {
        let secret = ticket();
        let reply = request(name).bearer_auth(&secret).send().await.unwrap();
        assert_eq!(reply.status(), 200);
        secure(&reply);
        assert_eq!(reply.headers()["content-type"], mime);
        assert_eq!(
            reply.headers()["access-control-allow-origin"],
            ELECTRON_ORIGIN
        );
        assert!(reply.bytes().await.unwrap() == expected);
        assert_eq!(
            request(name)
                .bearer_auth(secret)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    for (name, status) in [
        ("link.pdf", 403),
        ("link/outside.pdf", 403),
        ("../outside.pdf", 403),
        (outside.to_str().unwrap(), 403),
        ("fake.pdf", 415),
        ("fake.png", 415),
        ("large.pdf", 413),
        ("sample.svg", 403),
    ] {
        assert_eq!(
            request(name)
                .bearer_auth(ticket())
                .send()
                .await
                .unwrap()
                .status(),
            status,
            "{name}"
        );
    }
    let tree = fixture.host.home.join("checkout");
    storage::private_dir(&tree).unwrap();
    let child =
        super::super::worktree_catalog::add_project(&fixture.host, &source, json!({"root":tree}))
            .await
            .unwrap()["projectId"]
            .clone();
    let home = super::super::library_store::source_home(&fixture.host, &source).unwrap();
    storage::write(
        &home.join("projects.json"),
        &json!([{"id":alias,"root":root},{"id":child,"root":tree,"logicalProjectId":alias}]),
    )
    .unwrap();
    let creation = uuid::Uuid::new_v4().to_string();
    storage::private_dir(&home.join("worktree-requests")).unwrap();
    storage::write(
        &home.join("worktree-requests").join(format!("{creation}.json")),
        &json!({"requestId":creation,"projectId":alias,"executionProjectId":child,"threadId":"t","state":"binding"}),
    )
    .unwrap();
    std::fs::write(tree.join("sample.pdf"), b"%PDF-1.4 checkout").unwrap();
    let selected = || {
        http.post(&url).header("origin",ELECTRON_ORIGIN).bearer_auth(ticket()).json(&json!({"projectId":alias,"threadId":"t","operation":"readPdf","path":"sample.pdf"}))
    };
    assert_eq!(selected().send().await.unwrap().status(), 403);
    let mut operation =
        super::super::worktree_catalog::record(&fixture.host.home, &home, &creation, &alias)
            .unwrap();
    operation["state"] = json!("ready");
    super::super::worktree_catalog::persist(&fixture.host.home, &home, &mut operation).unwrap();
    assert_eq!(
        selected().send().await.unwrap().text().await.unwrap(),
        "%PDF-1.4 checkout"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn loopback_pending_cloud_open_does_not_block_status_and_cancels_upstream_during_initialize()
{
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let client = fixture.client().await;
            let (_,_,source,alias)=project_inputs(&fixture).await;
            // 模拟远端 Cloud WS：收到 initialize 后故意挂起不回复，验证 Host 不阻塞 host.status 且取消时立刻关闭上游连接。
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            fixture
                .host
                .gateway
                .workbench
                .cloud
                .settings(
                    &fixture.host,
                    &source,
                    &json!({"operation":"save","baseURL":format!("ws://{addr}/app-server/"),"token":"barrier-token"}),
                )
                .await
                .unwrap();
            let init_received = Rc::new(tokio::sync::Notify::new());
            let upstream_closed = Rc::new(tokio::sync::Notify::new());
            let init_srv = init_received.clone();
            let closed_srv = upstream_closed.clone();
            let server_task = tokio::task::spawn_local(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(frame) = ws.next().await {
                    match frame {
                        Ok(Message::Text(raw)) => {
                            let req: Value = serde_json::from_str(&raw).unwrap();
                            if req["method"] == "initialize" {
                                init_srv.notify_one();
                            }
                        }
                        Ok(Message::Close(_)) | Err(_) => break,
                        _ => {}
                    }
                }
                closed_srv.notify_one();
            });

            let record_id = uuid::Uuid::new_v4().to_string();
            let virtual_id = format!("cloud-session:{source}:{record_id}");
            let source_home =
                super::super::library_store::source_home(&fixture.host, &source).unwrap();
            areal_local_service::storage::write(
                &source_home.join("cloud-sessions.json"),
                &json!([{
                    "id": record_id,
                    "projectId": alias,
                    "title": "Cloud · Barrier",
                    "createdAt": 1700000000,
                    "updatedAt": 1700000001,
                    "nativeAdmission": true,
                    "binding": {
                        "baseURL": format!("ws://{addr}/app-server/{record_id}/"),
                        "workspace": record_id,
                        "createId": record_id,
                        "threadRequestId": record_id,
                        "threadId": "barrier-thread",
                        "cwd": "/home/workspace"
                    }
                }]),
            )
            .unwrap();

            let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "hello",
                    "method": "hello",
                    "params": {
                        "protocolVersions": [1],
                        "capabilities": ["gui-read-v1", "persistedHistoryV1", "sessionOpenAutoV1"],
                        "ticket": ticket.ticket,
                        "expectedGeneration": ticket.generation
                    }
                }),
            )
            .await;
            assert!(read(&mut socket).await.get("result").is_some());

            // 发起会卡在 initialize 阶段的 Cloud session.open(mode: "auto")。
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "blocked-cloud-open",
                    "method": "session.open",
                    "context": { "projectId": virtual_id },
                    "params": { "threadId": "barrier-thread", "view": "conversation", "mode": "auto" }
                }),
            )
            .await;
            tokio::time::timeout(Duration::from_secs(5), init_received.notified())
                .await
                .expect("upstream Cloud WS must receive initialize");

            // 屏障明确卡住 session.open 时，同连接 host.status 必须立即先返回！
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "status-while-blocked",
                    "method": "host.status",
                    "params": {}
                }),
            )
            .await;
            let status_reply = tokio::time::timeout(Duration::from_secs(3), read(&mut socket))
                .await
                .expect("host.status must not block behind pending Cloud session.open");
            assert_eq!(status_reply["id"], "status-while-blocked");
            assert!(status_reply["result"]["hostId"].is_string());

            // 发起新的会话打开取消挂起中的 blocked-cloud-open：旧请求应立刻返回 RESYNC_REQUIRED，
            // 且 InitGuard 必须立即关闭上游 WS 连接（防止遗留无主驱动与 Ping 循环）。
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "supersede-open",
                    "method": "session.open",
                    "context": { "projectId": "missing-project" },
                    "params": { "threadId": "other", "view": "conversation", "mode": "auto" }
                }),
            )
            .await;
            let cancelled = tokio::time::timeout(Duration::from_secs(3), read(&mut socket))
                .await
                .expect("superseded open must return RESYNC_REQUIRED");
            assert_eq!(cancelled["id"], "blocked-cloud-open");
            assert_eq!(cancelled["error"]["code"], "RESYNC_REQUIRED");
            tokio::time::timeout(Duration::from_secs(3), upstream_closed.notified())
                .await
                .expect("cancelling during initialize must close upstream WS and stop driver");
            server_task.await.unwrap();
        })
        .await;
}

#[test]
fn loopback_log_cause_surfaces_sanitized_rpc_failure_reason() {
    let with_reason: anyhow::Error = super::super::schedule_connection::RpcFailure(json!({
        "code": -32603,
        "message": "history budget too small",
        "data": { "reason": "HISTORY_BUDGET_TOO_SMALL" }
    }))
    .into();
    assert_eq!(
        super::loopback_log_cause(
            &with_reason,
            None,
            "CORE_UNAVAILABLE",
            "Core request failed"
        ),
        "HISTORY_BUDGET_TOO_SMALL"
    );

    let with_code_message: anyhow::Error = super::super::schedule_connection::RpcFailure(json!({
        "code": -32001,
        "message": "subscription limit reached"
    }))
    .into();
    assert_eq!(
        super::loopback_log_cause(
            &with_code_message,
            None,
            "CORE_UNAVAILABLE",
            "Core request failed"
        ),
        "rpc(-32001): subscription limit reached"
    );

    let with_secret: anyhow::Error = super::super::schedule_connection::RpcFailure(json!({
        "code": -32603,
        "message": "Authorization: Bearer super-secret-value"
    }))
    .into();
    let redacted = super::loopback_log_cause(
        &with_secret,
        None,
        "CORE_UNAVAILABLE",
        "Core request failed",
    );
    assert!(!redacted.contains("super-secret-value"));
    assert!(redacted.contains("redacted transport error"));
}

#[test]
fn read_error_preserves_deterministic_core_history_and_response_codes() {
    let budget: anyhow::Error = super::super::schedule_connection::RpcFailure(json!({
        "code": -32012,
        "message": "History view requires a fresh bounded read",
        "data": { "reason": "HISTORY_BUDGET_TOO_SMALL", "retryable": false }
    }))
    .into();
    let formatted = read_error_for(&budget, "session.open", Some("project"));
    assert_eq!(formatted["code"], "HISTORY_BUDGET_TOO_SMALL");
    assert_eq!(formatted["retryable"], false);
    assert_eq!(
        formatted["coreError"]["data"]["reason"],
        "HISTORY_BUDGET_TOO_SMALL"
    );

    let changed: anyhow::Error = super::super::schedule_connection::RpcFailure(json!({
        "code": -32012,
        "message": "History view requires a fresh bounded read",
        "data": { "reason": "HISTORY_ITEM_CHANGED", "restartCursor": "restart-tok" }
    }))
    .into();
    let formatted = read_error_for(&changed, "session.history", Some("project"));
    assert_eq!(formatted["code"], "HISTORY_ITEM_CHANGED");
    assert_eq!(formatted["retryable"], true);
    assert_eq!(
        formatted["coreError"]["data"]["restartCursor"],
        "restart-tok"
    );

    let stale: anyhow::Error = super::super::schedule_connection::RpcFailure(json!({
        "code": -32012,
        "message": "History view requires a fresh bounded read",
        "data": { "reason": "HISTORY_CURSOR_STALE", "reset": true }
    }))
    .into();
    let formatted = read_error_for(&stale, "session.history", Some("project"));
    assert_eq!(formatted["code"], "HISTORY_CURSOR_STALE");
    assert_eq!(formatted["retryable"], false);

    let too_large: anyhow::Error = super::super::schedule_connection::RpcFailure(json!({
        "code": -32001,
        "message": "Core response exceeds the supported loading size",
        "data": { "reason": "RESPONSE_TOO_LARGE", "limitBytes": 16_777_216 }
    }))
    .into();
    let formatted = read_error_for(&too_large, "session.open", Some("project"));
    assert_eq!(formatted["code"], "RESPONSE_TOO_LARGE");
    assert_eq!(formatted["retryable"], false);

    // 非只读方法不归类为读取预算码，避免掩盖写命令状态。
    let write_too_large = read_error_for(&too_large, "session.send", Some("project"));
    assert_eq!(write_too_large["code"], "CORE_UNAVAILABLE");

    // 离线持久化路径返回的 areal_engine::Error::HistoryRead 也必须保留结构化错误码与核心详情。
    let offline: anyhow::Error = areal_engine::Error::HistoryRead {
        reason: "HISTORY_BUDGET_TOO_SMALL",
        thread_id: "thread-offline".into(),
        restart_cursor: None,
    }
    .into();
    let formatted = read_error_for(&offline, "session.openPersisted", Some("project"));
    assert_eq!(formatted["code"], "HISTORY_BUDGET_TOO_SMALL");
    assert_eq!(formatted["retryable"], false);
    assert_eq!(
        formatted["coreError"]["data"]["reason"],
        "HISTORY_BUDGET_TOO_SMALL"
    );

    // 侧边会话的 session.watch 同样必须保留确定性预算错误码。
    let watch_budget = read_error_for(&budget, "session.watch", Some("project"));
    assert_eq!(watch_budget["code"], "HISTORY_BUDGET_TOO_SMALL");
    assert_eq!(watch_budget["retryable"], false);

    // 本地 attention.read 走 loopback_error_with_host，也必须保留 RESPONSE_TOO_LARGE 而非压成 CORE_UNAVAILABLE。
    let attention_err = loopback_error(&json!({"method": "attention.read"}), &too_large);
    assert_eq!(attention_err["code"], "RESPONSE_TOO_LARGE");
    assert_eq!(attention_err["retryable"], false);
    assert_eq!(
        attention_err["coreError"]["data"]["reason"],
        "RESPONSE_TOO_LARGE"
    );
}

#[tokio::test(flavor = "current_thread")]
async fn browser_runtime_unix_desktop_and_paired_device_share_one_provider() {
    tokio::task::LocalSet::new()
        .run_until(runtime_clients())
        .await;
}
async fn runtime_clients() {
    let fixture = Fixture::start().await;
    let host = &fixture.host;
    let cli = fixture.client().await;
    let (_media, params) = host.browsers().isolated_runtime_media();
    let status = "browser.runtime.status";
    let before = cli.browser_runtime(status, json!({})).await.unwrap();
    assert_eq!(before["phase"], "missing");
    let key = browser_key();
    approve_browser(&fixture, &key).await;
    let tickets = [
        cli.web_ticket(ELECTRON_ORIGIN).await.unwrap(),
        browser_ticket(&fixture, &key).await,
    ];
    let mut sockets = vec![];
    for ticket in tickets {
        let mut socket = connect(&ticket, &ticket.origin).await;
        let mut request = hello(&ticket);
        request["params"]["capabilities"] = json!([
            "gui-read-v1",
            "gui-write-v1",
            "browserRuntimeV1",
            "browserServiceV1"
        ]);
        write(&mut socket, request).await;
        let negotiation = read(&mut socket).await;
        assert!(
            negotiation["result"]["methods"]
                .as_array()
                .unwrap()
                .contains(&json!(status))
        );
        sockets.push(socket);
    }
    let progress = cli
        .browser_runtime("browser.runtime.import", params)
        .await
        .unwrap();
    assert_eq!(progress["phase"], "installing");
    let installed = tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            let next = cli.browser_runtime(status, json!({})).await.unwrap();
            if next.get("operationId").is_none() {
                break next;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(installed["phase"], "ready", "{installed}");
    assert_eq!(installed["digest"], before["digest"]);
    let generation = host.browsers().deployment().unwrap().generation;
    register_runtime_project(host);
    let context = json!({"projectId":"project","gatewayGeneration":host.identity.generation,"serviceGeneration":"service","grantRevision":0});
    for (index, socket) in sockets.iter_mut().enumerate() {
        write(
            socket,
            json!({"version":1,"id":"runtime","method":status,"params":{},"context":context}),
        )
        .await;
        let result = read(socket).await;
        assert_eq!(result["result"]["digest"], installed["digest"], "{result}");
        assert_eq!(result["result"]["canManage"], index == 0);
    }
    for method in ["browser.runtime.install", "browser.runtime.prune"] {
        write(&mut sockets[1],json!({"version":1,"id":method,"method":method,"context":context,"commandId":uuid::Uuid::new_v4().to_string(),"params":{"userIntent":true}})).await;
        assert_eq!(read(&mut sockets[1]).await["error"]["code"], "FORBIDDEN");
    }
    assert_eq!(host.browsers().deployment().unwrap().generation, generation);
    host.browsers().stop_provider().unwrap();
}

fn register_runtime_project(host: &Rc<super::super::Host>) {
    let workspace = host.home.join("workspace");
    storage::private_dir(&workspace).unwrap();
    let registration = crate::ProjectRegistration {
        project_id: "project".into(),
        workspace: workspace.clone(),
        data_dir: host.home.join("data"),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    };
    let mut slot = super::super::Slot::imported(registration);
    slot.state = "ready".into();
    slot.service=Some(serde_json::from_value(json!({
        "protocolVersion":1,"serviceId":"fixture","generation":"service","workspace":workspace,
        "dataDir":host.home.join("data"),"configFingerprint":"fixture","owner":host.owner(),
        "endpoint":"fixture","webUrl":"","authFile":host.home.join("auth"),"logFile":host.home.join("log"),
        "hostPid":1,"corePid":2,"state":"ready"
    })).unwrap());
    host.slots.borrow_mut().insert("project".into(), slot);
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_prefetch_requires_ticket_and_shares_cancellable_install() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let host = &fixture.host;
        register_runtime_project(host);
        let cli = fixture.client().await;
        let (_media, _) = host.browsers().isolated_download();
        let context = json!({"projectId":"project","gatewayGeneration":host.identity.generation,"serviceGeneration":"service","grantRevision":0});
        let call = |method: &str, params: Value| json!({"version":1,"id":"runtime","method":method,"commandId":uuid::Uuid::new_v4(),"params":params,"context":context});
        let install = "browser.runtime.install";
        assert!(protocol::remote_method_lane(install).is_none());
        let background = json!({"trigger":"desktopPrefetch"});
        let mut socket = browser_socket(&cli.web_ticket(ELECTRON_ORIGIN).await.unwrap()).await;
        let mut unix = background.clone();
        unix["expectedGeneration"] = json!(host.identity.generation);
        unix["commandId"] = json!(uuid::Uuid::new_v4());
        assert!(host.runtime_control(install,unix,None).is_err());
        let key = browser_key();
        approve_browser(&fixture,&key).await;
        for ticket in [fixture.local_ticket(&host.loopback.endpoint().unwrap().origin).unwrap(),browser_ticket(&fixture,&key).await] {
            let mut other = connect(&ticket,&ticket.origin).await;
            let mut request = hello(&ticket);
            request["params"]["capabilities"]=json!(["gui-read-v1","gui-write-v1","browserRuntimeV1"]);
            write(&mut other,request).await;
            assert!(read(&mut other).await["result"].is_object());
            write(&mut other,call(install,background.clone())).await;
            assert_eq!(read(&mut other).await["error"]["code"],"FORBIDDEN");
        }
        for params in [json!({"trigger":"desktopPrefetch","userIntent":true}),json!({"trigger":"desktopPrefetch","mirror":"https://invalid.example"})] {
            write(&mut socket,call(install,params)).await;
            assert!(read(&mut socket).await["error"].is_object());
        }
        let status = json!({"version":1,"id":"status","method":"browser.runtime.status","params":{},"context":context});
        write(&mut socket,status.clone()).await;
        let before=read(&mut socket).await;
        assert_eq!(before["result"]["canPrefetch"],true);
        let (mut parent,nonce)=v2_parent(host).await;
        let ticket=v2_call(&mut parent,host,"web.ticket",json!({"origin":NSH_ORIGIN,"ownerNonce":nonce})).await;
        let mut native=browser_socket(&serde_json::from_value(ticket["result"].clone()).unwrap()).await;
        write(&mut native,status.clone()).await;
        assert_eq!(read(&mut native).await["result"]["canPrefetch"],true);
        let root=host.home.join("runtime/browser/darwin-arm64");
        for dir in root.ancestors().take(3).collect::<Vec<_>>().into_iter().rev(){storage::private_dir(dir).unwrap();}
        let lock = std::fs::File::create(root.join(format!(".{}.install",before["result"]["digest"].as_str().unwrap()))).unwrap();
        use std::os::unix::fs::PermissionsExt;
        lock.set_permissions(std::fs::Permissions::from_mode(0o600)).unwrap();
        lock.lock().unwrap();
        let first=call(install,background.clone());
        write(&mut socket,first.clone()).await;
        let progress=read(&mut socket).await;
        assert_eq!(progress["result"]["phase"],"installing","{progress}");
        assert_eq!(progress["result"]["operationId"],first["commandId"]);
        assert!(host.browsers().blocks_idle_stop());
        write(&mut native,call(install,background.clone())).await;
        assert_eq!(read(&mut native).await["result"]["operationId"],first["commandId"]);
        let manual=call(install,json!({"userIntent":true}));
        write(&mut socket,manual.clone()).await;
        let attached=read(&mut socket).await;
        assert_eq!(attached["result"]["operationId"],first["commandId"],"{attached}");
        assert_eq!(attached["result"]["received"],progress["result"]["received"]);
        write(&mut socket,call("browser.runtime.cancel",json!({"userIntent":true,"operationId":first["commandId"]}))).await;
        assert!(read(&mut socket).await["result"].is_object());
        drop(lock);
        host.browsers().wait_for_activation().await;
        write(&mut socket,status).await;
        let cancelled=read(&mut socket).await;
        assert_eq!(cancelled["result"]["reason"],"cancelled","{cancelled}");
        assert!(!host.browsers().blocks_idle_stop());
        assert_ne!(cancelled["result"]["canPrefetch"],true);
        for request in [first, manual] {
            let receipt = host.receipt(request["commandId"].as_str().unwrap()).unwrap().unwrap();
            assert_eq!(receipt.receipt["state"], "blocked");
        }
        write(&mut socket,call(install,background)).await;
        assert!(read(&mut socket).await["error"].is_object());
        assert!(!host.browsers().enabled());
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_prefetch_hot_activates_without_a_second_install() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let (_media, _) = fixture.host.browsers().isolated_download();
            desktop_browser_open(fixture, Some(json!({"trigger":"desktopPrefetch"}))).await;
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_browser_opens_after_hot_install_and_cold_start_without_grant_file() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let root = Rc::new(tempfile::tempdir().unwrap());
            let first = Fixture::start_in(root.clone()).await;
            let (_media, restore_trust) = first.host.browsers().isolated_download();
            let original = first.host.identity.generation.clone();
            desktop_browser_open(first, Some(json!({"userIntent":true}))).await;
            let second = Fixture::start_in(root).await;
            assert_ne!(second.host.identity.generation, original);
            restore_trust(second.host.browsers());
            second.host.browsers().init(&second.host);
            desktop_browser_open(second, None).await;
        })
        .await;
}

async fn browser_socket(ticket: &LocalWebTicketResult) -> ClientSocket {
    let mut socket = connect(ticket, &ticket.origin).await;
    let mut request = hello(ticket);
    request["params"]["capabilities"] = json!([
        "gui-read-v1",
        "gui-write-v1",
        "browserRuntimeV1",
        "browserServiceV1",
        "browserFramesV1",
        "browserPageV1",
        "browserAnnotationV1",
        "browserProfileV1",
        "browserInteractiveV1"
    ]);
    write(&mut socket, request).await;
    let negotiated = read(&mut socket).await;
    assert_eq!(
        negotiated["result"]["negotiatedCapabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("browserInteractiveV1")),
        matches!(ticket.origin.as_str(), NSH_ORIGIN | ELECTRON_ORIGIN)
    );
    assert!(
        negotiated["result"]["writeMethods"]
            .as_array()
            .unwrap()
            .contains(&json!("browser.session.open"))
    );
    socket
}

async fn assert_non_desktop_denied(fixture: &Fixture, open: &Value) {
    let cli = fixture.client().await;
    let endpoint = fixture.host.loopback.endpoint().unwrap();
    let key = browser_key();
    let (_, pending) = browser_post(
        &endpoint,
        &endpoint.origin,
        "challenge",
        browser_params(&key),
    )
    .await;
    cli.approve_browser_with_scopes(
        pending["requestId"].as_str().unwrap(),
        &["observe", "submit", "manage"],
    )
    .await
    .unwrap();
    // 非设备 HTTP 票据即使和桌面共享本机主体，也不能获得 Electron 的页面授权。
    for ticket in [
        fixture.local_ticket(&endpoint.origin).unwrap(),
        browser_ticket(fixture, &key).await,
    ] {
        let mut socket = browser_socket(&ticket).await;
        let mut other = open.clone();
        if other.get("commandId").is_some() {
            other["commandId"] = json!(uuid::Uuid::new_v4());
        }
        if other["method"] == "browser.session.open" {
            other["params"]["target"]["threadId"] = json!("other");
        }
        write(&mut socket, other).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "FORBIDDEN");
    }
}

async fn browser_project(fixture: &mut Fixture) -> PathBuf {
    named_browser_project(fixture, "project").await
}

async fn named_browser_project(fixture: &mut Fixture, project: &str) -> PathBuf {
    browser_project_with_tools(fixture, project, false).await
}

async fn browser_project_with_tools(fixture: &mut Fixture, project: &str, tools: bool) -> PathBuf {
    let host = &fixture.host;
    let workspace = host.home.join(project).join("workspace");
    storage::private_dir(&workspace).unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut slot = super::super::Slot::imported(crate::ProjectRegistration {
        project_id: project.into(),
        workspace: workspace.clone(),
        data_dir: host.home.join(project).join("data"),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    });
    let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
    slot.writer = Some(writer);
    slot.lifetime = Some(Rc::new(lifetime));
    slot.state = "ready".into();
    storage::write(
        &host.home.join("auth"),
        &json!({"principals":[{"id":"desktop-owner","token":"fixture-owner-token"}]}),
    )
    .unwrap();
    slot.service=Some(serde_json::from_value(json!({
        "protocolVersion":1,"serviceId":"fixture","generation":"service","workspace":workspace,
        "dataDir":slot.registration.data_dir,"configFingerprint":"fixture","owner":host.owner(),
        "endpoint":format!("ws://{}/",listener.local_addr().unwrap()),"webUrl":"","authFile":host.home.join("auth"),"logFile":host.home.join("log"),
        "hostPid":1,"corePid":2,"state":"ready"
    })).unwrap());
    host.slots.borrow_mut().insert(project.into(), slot);
    let core_workspace = workspace.clone();
    fixture.tasks.spawn_local(async move {
        // 会话观察和浏览器的独立桌面租约分别连接同一个 Core。
        let mut connections = JoinSet::new();
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            connections.spawn_local(serve_browser_core(stream, tools, core_workspace.clone()));
        }
    });
    workspace
}

async fn serve_browser_core(stream: TcpStream, tools: bool, workspace: PathBuf) {
    let mut core = tokio_tungstenite::accept_async(stream).await.unwrap();
    while let Some(Ok(Message::Text(text))) = core.next().await {
        let req: Value = serde_json::from_str(&text).unwrap();
        if req.get("id").is_none() {
            continue;
        }
        let result = match req["method"].as_str().unwrap() {
            "initialize" => json!({}),
            "areal/capabilities" if !tools => json!({"features":{"conversationObservation":true}}),
            "areal/capabilities" => {
                json!({"methods":["areal/turn/start","areal/side/start","areal/side/create","areal/side/close","areal/request/read"],
                    "methodSemantics":{"areal/turn/submit":{"effect":"mutation"},"areal/side/start":{"effect":"mutation","receipt":"request"},"areal/side/create":{"effect":"mutation","receipt":"thread"},"areal/side/close":{"effect":"mutation","receipt":"thread"}},
                    "features":{"conversationObservation":true,"browserToolAttachment":true,"atomicObserveOwnership":true,"turnStartAdmissionGuard":true,"sideExecutableV2":true,
                        "threadCreationJournal":{"binding":{"identity":"store","journalEpoch":"epoch","coreInstanceId":"core"}}},
                    "browserToolBundles":[{"bundleId":"areal.browser.v1"}]})
            }
            "areal/thread/start" if tools => {
                assert_eq!(req["params"]["dynamicTools"][0]["name"], "browser_v1");
                if req["params"]["requestId"] == "reject" {
                    core.send(Message::Text(
                        json!({"id":req["id"],"error":{"code":-32602,"message":"rejected"}})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .unwrap();
                    continue;
                }
                json!({"thread":{"id":"thread"}})
            }
            "areal/thread/observe" if tools => {
                json!({"thread":{"id":req["params"]["threadId"],"turns":[],"status":{"type":"idle"},"desktop":{"configuration":{"revision":4}}},"ownership":{"kind":"ordinary"}})
            }
            "areal/thread/observe" => {
                json!({"thread":{"id":req["params"]["threadId"],"turns":[]}})
            }
            "areal/task/list" if tools => json!({"data":[],"nextCursor":null}),
            "thread/read" if tools => {
                json!({"thread":{"id":req["params"]["threadId"],"sessionId":"session","cwd":workspace}})
            }
            "areal/task/host/ready" if tools => json!({}),
            "areal/subscription/remove" if tools => json!({"subscriptionCount":0}),
            "areal/side/create" if tools => json!({"thread":{"id":"side-exec"}}),
            "areal/side/close" if tools => {
                json!({"requestId":req["params"]["requestId"],"threadId":req["params"]["threadId"],"accepted":true,"cleanupConfirmed":true})
            }
            "areal/side/start" if tools => {
                json!({"thread":{"id":"side"},"turn":{"id":"side-turn"}})
            }
            "areal/turn/start" | "areal/turn/submit" if tools => {
                if req["params"]["requestId"] == "reject" {
                    let error = json!({"code":-32009,"data":{"outcome":{"kind":"rejected"}}});
                    let reply = json!({"id":req["id"],"error":error});
                    core.send(Message::Text(reply.to_string().into()))
                        .await
                        .unwrap();
                    continue;
                }
                json!({"threadId":req["params"]["threadId"],"turn":{"id":"turn"}})
            }
            "thread/read" => json!({"thread":{"id":req["params"]["threadId"]}}),
            "areal/skill/list" => {
                json!({"data":[{"id":"example","revision":"r","available":true,"name":"Example","description":"hidden","resourceRoot":"/hidden","resources":null}],"loaded":null})
            }
            "areal/skill/read" => {
                json!({"id":"example","revision":"r","dataBase64":"hidden","text":"hidden","resource":"hidden","nextOffset":4,"sizeBytes":4,"eof":true})
            }
            "areal/thread/inspect" => {
                json!({"configuration":{"revision":4,"options":{"readOnly":true,"systemPrompt":"hidden"}},"turns":["hidden"]})
            }
            "areal/worktree/read" => json!({"currentBranch":"main","root":"/hidden"}),
            "areal/server/status" => {
                json!({"lifecycle":{"version":1,"admission":"open","ifIdle":{"allowed":true,"reasons":[]},"settled":{"allowed":true,"reasons":[]}},"resources":[],"activeTurns":[],"activeGoals":[],"activeTasks":0,"pendingQueueItems":0,"unresolvedTools":[],"compactions":[],"workgroups":[],"queues":[]})
            }
            "areal/task/list" => json!({"data":[],"nextCursor":null}),
            "areal/execution/trace" => {
                assert_eq!(req["params"]["threadId"], "thread1");
                assert!(req["params"].get("executionId").is_none());
                json!({"threadId":"thread1","parentThreadId":"hidden","title":"root trace","page":{"data":[],"nextCursor":"page2"},"sources":[{"threadId":"hidden"}],"legacySources":[{"threadId":"hidden"}],"executions":{"data":[{"executionId":"hidden"}],"nextOffset":100}})
            }
            "areal/execution/list" => {
                assert_eq!(req["params"]["parentThreadId"], "thread1");
                json!({"data":[{"executionId":"hidden"}],"nextOffset":100})
            }
            method => panic!("unexpected Core method {method}"),
        };
        core.send(Message::Text(
            json!({"id":req["id"],"result":result}).to_string().into(),
        ))
        .await
        .unwrap();
    }
}

#[tokio::test(flavor = "current_thread")]
async fn watched_panels_replace_pending_history_during_wake() {
    tokio::task::LocalSet::new()
        .run_until(exercise_pending_watches())
        .await;
}

async fn exercise_pending_watches() {
    let mut fixture = Fixture::start().await;
    browser_project(&mut fixture).await;
    let host = &fixture.host;
    let ticket = fixture
        .client()
        .await
        .web_ticket(ELECTRON_ORIGIN)
        .await
        .unwrap();
    let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
    write(&mut socket, json!({"version":1,"id":"hello","method":"hello","params":{
            "protocolVersions":[1],"capabilities":["gui-read-v1","persistedHistoryV1","sessionWatchPersistedV1"],
            "ticket":ticket.ticket,"expectedGeneration":ticket.generation
        }})).await;
    assert!(read(&mut socket).await.get("result").is_some());

    // 让两个面板的历史读取都等待项目锁，直到观察已升级到实时订阅。
    let capacity = host.read_models.baseline_capacity();
    let _permits = capacity
        .try_acquire_many(capacity.available_permits() as u32)
        .unwrap();
    let gate = host.gate("project").unwrap();
    let _guard = gate.write().await;
    let mut replies = BTreeMap::new();
    for state in ["stopped", "starting", "ready"] {
        host.slots.borrow_mut().get_mut("project").unwrap().state = state.into();
        let live = state == "ready";
        let mut close = None;
        if live {
            let service = host.slots.borrow()["project"].service.clone().unwrap();
            close = Some(
                host.schedules
                    .connections
                    .connect_test_core(host.clone(), "project", service)
                    .await
                    .unwrap(),
            );
        }
        for thread in ["side", "agent"] {
            let mut params = json!({"threadId":thread,"view":"conversation"});
            let mut context = json!({"projectId":"project"});
            if live {
                context["serviceGeneration"] = json!("service");
            } else {
                params["mode"] = json!("persisted");
            }
            write(&mut socket,json!({"version":1,"id":format!("{state}-{thread}"),"method":"session.watch","params":params,"context":context})).await;
        }
        // 以同连接的同步校验错误为屏障，确保 Host 已接收本轮请求。
        write(
            &mut socket,
            json!({"version":1,"id":"barrier","method":"session.watch","params":{}}),
        )
        .await;
        while !live || replies.len() < 6 {
            let response = read(&mut socket).await;
            let id = response["id"].as_str().unwrap();
            if id == "barrier" {
                if live {
                    continue;
                }
                break;
            }
            assert_ne!(response["error"]["code"], "LIMIT_EXCEEDED", "{response}");
            assert!(replies.insert(id.to_owned(), response).is_none());
        }
        if let Some(close) = close {
            // 两个实时订阅和两个不同目标的在途读取仍应占满原有四席。
            for id in ["third", "fourth", "fifth"] {
                write(
                    &mut socket,
                    json!({
                        "version": 1, "id": id, "method": "session.watch",
                        "context": {"projectId":"project"},
                        "params": {"threadId":id, "view":"conversation", "mode":"persisted"}
                    }),
                )
                .await;
            }
            loop {
                let response = read(&mut socket).await;
                if response["id"] == "barrier" {
                    continue;
                }
                assert_eq!(response["id"], "fifth", "{response}");
                assert_eq!(response["error"]["code"], "LIMIT_EXCEEDED", "{response}");
                break;
            }
            close();
        }
    }
    for thread in ["side", "agent"] {
        for state in ["stopped", "starting"] {
            let reply = &replies[&format!("{state}-{thread}")];
            assert_eq!(reply["error"]["code"], "RESYNC_REQUIRED", "{reply}");
        }
        let live = &replies[&format!("ready-{thread}")];
        assert_eq!(live["result"]["serviceGeneration"], "service", "{live}");
        assert_eq!(live["result"]["snapshot"]["thread"]["id"], thread);
    }
}

#[tokio::test(flavor = "current_thread")]
async fn desktop_browser_standby_does_not_renew_core_idle_or_reserve_control() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut fixture = Fixture::start().await;
            let cli = fixture.client().await;
            let (_media, params) = fixture.host.browsers().isolated_runtime_media();
            cli.browser_runtime("browser.runtime.import", params)
                .await
                .unwrap();
            fixture.host.browsers().wait_for_activation().await;
            browser_project(&mut fixture).await;
            let host = &fixture.host;
            let service = host.slots.borrow()["project"].service.clone().unwrap();
            let close = host
                .schedules
                .connections
                .connect_test_core(host.clone(), "project", service)
                .await
                .unwrap();
            let ticket = cli.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut socket = browser_socket(&ticket).await;
            let leases = host.browsers().leases.borrow().clone();
            let start = std::time::Instant::now();
            let idle = |elapsed| {
                host.slots
                    .borrow_mut()
                    .get_mut("project")
                    .unwrap()
                    .idle
                    .observe_idle(start + Duration::from_secs(elapsed))
            };
            assert!(!idle(0));
            write(
                &mut socket,
                json!({"version":1,"id":"chat","method":"session.open",
            "context":{"projectId":"project","serviceGeneration":"service"},
            "params":{"threadId":"thread","view":"conversation"}}),
            )
            .await;
            let opened = read(&mut socket).await;
            assert_eq!(opened["result"]["serviceGeneration"], "service", "{opened}");
            let events = host.home.join("browser/standby-events");
            let wait = |expected: &'static str| {
                let path = events.clone();
                tokio::time::timeout(Duration::from_secs(3), async move {
                    while std::fs::read_to_string(&path).unwrap_or_default() != expected {
                        tokio::task::yield_now().await;
                    }
                })
            };
            wait("standby.prepare project service 1\n").await.unwrap();
            assert_eq!(*host.browsers().leases.borrow(), leases);
            assert!(
                host.browsers()
                    .profile("project")
                    .exclusive
                    .try_lock()
                    .is_ok()
            );
            assert!(!idle(899));
            assert!(idle(900));
            host.slots.borrow_mut().get_mut("project").unwrap().state = "stopping".into();
            wait("standby.prepare project service 1\nstandby.retire project service 1\n")
                .await
                .unwrap();
            close();
            host.browsers().stop_provider().unwrap();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn browser_standby_serializes_switch_and_retries_unconfirmed_retirement() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut fixture = Fixture::start().await;
            let cli = fixture.client().await;
            let host = fixture.host.clone();
            let service = host.browsers();
            let (_media, params) = service.isolated_runtime_media();
            cli.browser_runtime("browser.runtime.import", params)
                .await
                .unwrap();
            service.wait_for_activation().await;
            for project in ["a", "b", "c"] {
                named_browser_project(&mut fixture, project).await;
            }
            let ticket = cli.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let _connection = service.connect_with_ticket(
                "race",
                false,
                vec!["browser.session.open"],
                Some(DesktopTicket {
                    generation: ticket.generation,
                    connection: "race".into(),
                    kind: DesktopTicketKind::Electron,
                }),
            );
            assert!(service.enable_interactive("race", &host));
            let scratch = host.home.join("browser");
            let events = scratch.join("standby-events");
            let barrier = scratch.join("hold-prepare");
            std::fs::write(&barrier, "").unwrap();
            std::fs::write(scratch.join("fail-retire-once"), "").unwrap();
            host.prepare_browser_standby("race", "a", "service");
            tokio::time::timeout(Duration::from_secs(3), async {
                while !events.exists() {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                // A 已送达但未回执。跳过中间目标，补偿 A 并等待第二次回收确认。
                host.prepare_browser_standby("race", "b", "service");
                host.prepare_browser_standby("race", "c", "service");
                std::fs::remove_file(&barrier).unwrap();
                while !service.prepared_standby("c") {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(
                std::fs::read_to_string(events).unwrap(),
                concat!(
                    "standby.prepare a service 1\n",
                    "standby.retire a service 1\n",
                    "standby.retire a service 1\n",
                    "standby.prepare c service 3\n",
                )
            );
            service.stop_provider().unwrap();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
#[ignore = "由 test:browser-worker 在封装的真实浏览器运行时中执行"]
async fn bundled_browser_standby() {
    tokio::task::LocalSet::new()
        .run_until(bundled_standby_journey())
        .await;
}

async fn bundled_standby_journey() {
    let mut fixture = Fixture::start().await;
    let host = fixture.host.clone();
    host.browsers().init(&host);
    assert!(host.browsers().enabled());
    let client = fixture.client().await;
    let mut connections = Vec::new();
    for project in ["project", "other"] {
        named_browser_project(&mut fixture, project).await;
        let service = host.slots.borrow()[project].service.clone().unwrap();
        connections.push(
            host.schedules
                .connections
                .connect_test_core(host.clone(), project, service)
                .await
                .unwrap(),
        );
    }
    let workers = || {
        std::fs::read_dir(host.home.join("browser"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("browser-")
            })
            .collect::<Vec<_>>()
    };
    let prepared = async |project: &str| {
        tokio::time::timeout(Duration::from_secs(12), async {
            while !host.browsers().prepared_standby(project) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("standby not confirmed");
        let paths = workers();
        assert_eq!(paths.len(), 1);
        paths[0].clone()
    };
    let chat = |project: &str| {
        json!({"version":1,"id":"chat","method":"session.open",
            "context":{"projectId":project,"serviceGeneration":"service"},
            "params":{"threadId":"thread","view":"conversation"}})
    };
    let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
    let mut conversation = browser_socket(&ticket).await;
    write(&mut conversation, chat("project")).await;
    assert_eq!(
        read(&mut conversation).await["result"]["serviceGeneration"],
        "service"
    );
    let first = prepared("project").await;
    let mut socket = browser_socket(&client.web_ticket(ELECTRON_ORIGIN).await.unwrap()).await;
    let request = |method: &str, params: Value| {
        json!({"version":1,"id":method,"method":method,
            "commandId":uuid::Uuid::new_v4(),"context":{"projectId":"project","gatewayGeneration":ticket.generation,
            "serviceGeneration":"service","grantRevision":0},"params":params})
    };
    write(
        &mut socket,
        request(
            "browser.session.open",
            json!({
            "target":{"projectId":"project","threadId":"thread","serviceGeneration":"service"},
            "viewport":{"width":800,"height":600,"scale":1}}),
        ),
    )
    .await;
    let opened = read(&mut socket).await;
    assert_eq!(opened["result"]["state"]["owner"], "agent", "{opened}");
    assert_eq!(workers(), std::slice::from_ref(&first));
    write(
        &mut socket,
        request(
            "browser.control.take",
            json!({
            "fence":opened["result"]["state"]["fence"],"userIntent":true}),
        ),
    )
    .await;
    let taken = read(&mut socket).await;
    assert_eq!(taken["result"]["state"]["owner"], "human", "{taken}");
    let fence = &taken["result"]["state"]["fence"];
    write(
        &mut socket,
        request(
            "browser.page.command",
            json!({
            "fence":fence,"op":"closeTab","pageId":fence["page"]["pageId"]}),
        ),
    )
    .await;
    let closed = read(&mut socket).await;
    assert_eq!(
        closed["result"]["state"]["cleanupConfirmed"], true,
        "{closed}"
    );
    let replenished = prepared("project").await;
    assert_ne!(first, replenished);
    assert!(!first.exists());
    let mut other = browser_socket(&client.web_ticket(ELECTRON_ORIGIN).await.unwrap()).await;
    write(&mut other, chat("other")).await;
    assert_eq!(
        read(&mut other).await["result"]["serviceGeneration"],
        "service"
    );
    assert_ne!(prepared("other").await, replenished);
    assert!(!replenished.exists());
    host.browsers().stop_provider().unwrap();
    assert!(workers().is_empty());
    for close in connections {
        close();
    }
}

async fn desktop_browser_open(mut fixture: Fixture, install: Option<Value>) {
    let workspace = browser_project(&mut fixture).await;
    let host = &fixture.host;
    let cli = fixture.client().await;
    let ticket = cli.web_ticket(ELECTRON_ORIGIN).await.unwrap();
    let mut socket = browser_socket(&ticket).await;
    let context = json!({"projectId":"project","gatewayGeneration":ticket.generation,"serviceGeneration":"service","grantRevision":0});
    let status = json!({"version":1,"id":"status","method":"browser.runtime.status","params":{},"context":context});
    if let Some(params) = &install {
        write(&mut socket, status.clone()).await;
        assert_eq!(read(&mut socket).await["result"]["phase"], "missing");
        write(&mut socket,json!({"version":1,"id":"install","method":"browser.runtime.install","commandId":uuid::Uuid::new_v4(),"params":params,"context":context})).await;
        let installing = read(&mut socket).await;
        assert_eq!(installing["result"]["phase"], "installing", "{installing}");
        host.browsers().wait_for_activation().await;
    }
    write(&mut socket, status).await;
    let ready = read(&mut socket).await["result"].clone();
    assert_eq!(ready["phase"], "ready", "{ready}");
    assert_eq!(ready["restartRequired"], false);
    assert_eq!(ready["version"], "147.0.7727.15");
    assert!(!host.home.join("host/browser-permissions.json").exists());
    let target = json!({"projectId":"project","threadId":"thread","serviceGeneration":"service"});
    let open = json!({"version":1,"id":"open","method":"browser.session.open","commandId":uuid::Uuid::new_v4(),"context":context,
        "params":{"target":target,"initialUrl":"about:blank","viewport":{"width":800,"height":600,"scale":2}}});
    write(&mut socket, open.clone()).await;
    let opened = read(&mut socket).await;
    assert_eq!(opened["result"]["admissionState"], "accepted", "{opened}");
    let state = &opened["result"]["state"];
    assert_eq!(state["phase"], "ready");
    assert!(matches!(
        host.browsers().router.bound("project", "service", "thread"),
        Some(crate::server::browser_service::BrowserProvider::HostChromium)
    ));
    let resize = json!({"version":1,"id":"resize","method":"browser.page.command","commandId":uuid::Uuid::new_v4(),"context":context,
        "params":{"op":"input","event":{"kind":"resize","width":800,"height":600},"fence":state["fence"]}});
    // Unix 会话不持有桌面票据。即使远端声称相同主体、代际和权限也不得使用人工通道。
    use super::super::browser_service::Authority;
    use super::super::gateway_owner::TransportKind;
    let local = "local-desktop";
    let mut authority = Authority::default();
    assert!(!authority.interactive(host, local));
    authority.desktop = Some(DesktopTicket {
        generation: "stale".into(),
        connection: "race".into(),
        kind: DesktopTicketKind::Electron,
    });
    assert!(!authority.interactive(host, local));
    authority.desktop = Some(DesktopTicket {
        generation: ticket.generation.clone(),
        connection: "race".into(),
        kind: DesktopTicketKind::Electron,
    });
    assert!(authority.interactive(host, local));
    assert!(!authority.interactive(host, "other"));
    for kind in [TransportKind::Relay, TransportKind::Direct] {
        authority.remote = Some((ticket.generation.clone(), json!(0), kind, "remote".into()));
        assert!(!authority.interactive(host, local));
    }
    authority.remote = None;
    authority.device = Some("paired".into());
    assert!(!authority.interactive(host, local));
    let hybrid = json!({"version":1,"id":"hybrid","method":"browser.session.subscribe","context":context,
        "params":{"page":state["fence"]["page"],"frames":true,"codec":"hybrid","maxFps":60}});
    let pick = json!({"version":1,"id":"pick","method":"browser.capture","context":context,"commandId":uuid::Uuid::new_v4(),
        "params":{"fence":state["fence"],"mode":"viewport","userIntent":true}});
    let trial = json!({"version":1,"id":"trial","method":"browser.annotation.command","context":context,"commandId":uuid::Uuid::new_v4(),
        "params":{"fence":state["fence"],"op":"captureStyleTrialAfter","trialId":uuid::Uuid::new_v4(),"revision":1,"userIntent":true}});
    {
        let connection = uuid::Uuid::new_v4().to_string();
        let _client = host.browsers().connect(
            &connection,
            false,
            vec![
                "browser.page.command",
                "browser.session.subscribe",
                "browser.capture",
                "browser.annotation.command",
            ],
        );
        let mut unix =
            super::super::gateway_owner::LocalSession::new(host.clone(), connection).unwrap();
        for denied in [&resize, &hybrid, &pick, &trial] {
            let mut body = denied["params"].clone();
            body["context"] = context.clone();
            if let Some(command) = denied.get("commandId") {
                body["commandId"] = command.clone();
            }
            let request = serde_json::from_value(
                json!({"version":1,"id":"unix","method":denied["method"],"params":body}),
            )
            .unwrap();
            let reply = Box::pin(unix.unix_browser(request)).await;
            assert_eq!(reply["error"]["code"], "FORBIDDEN", "{reply}");
        }
    }
    assert_non_desktop_denied(&fixture, &hybrid).await;
    assert_non_desktop_denied(&fixture, &resize).await;
    assert_non_desktop_denied(&fixture, &pick).await;
    assert_non_desktop_denied(&fixture, &trial).await;
    let existing: std::collections::BTreeSet<_> =
        host.loopback.native.borrow().keys().cloned().collect();
    let mut parent = nsh_parent(host).await;
    let issued = nsh_control(
        &mut parent,
        "web.nativeNshTicket",
        json!({"expectedGeneration":host.identity.generation}),
    )
    .await;
    let mut native =
        browser_socket(&serde_json::from_value(issued["result"].clone()).unwrap()).await;
    let mut input = resize.clone();
    input["commandId"] = json!(uuid::Uuid::new_v4());
    write(&mut native, input).await;
    let applied = read(&mut native).await;
    assert_eq!(applied["result"]["admissionState"], "accepted", "{applied}");
    write(&mut native, hybrid).await;
    let stream = read(&mut native).await;
    assert_eq!(stream["result"]["stream"]["codec"], "hybrid", "{stream}");
    assert_eq!(stream["result"]["stream"]["maxFps"], 60);
    let id = host
        .loopback
        .native
        .borrow()
        .keys()
        .find(|id| !existing.contains(*id))
        .unwrap()
        .clone();
    let cancel = host.loopback.native.borrow()[&id].cancel.clone();
    let subscriptions = host.browsers().client(&id).unwrap().subscriptions;
    let first = tokio::time::timeout(Duration::from_secs(2), native.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Binary(bytes) = first else {
        panic!("expected hybrid frame")
    };
    let size = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(&bytes[4..4 + size]).unwrap();
    assert_eq!(header["streamId"], stream["result"]["stream"]["streamId"]);
    assert_eq!(header["viewport"], open["params"]["viewport"]);

    // 等待下一次拉帧到达提供方，让撤权必定中断一个正在等待回包的请求。
    let scratch = host.home.join("browser");
    std::fs::write(scratch.join("hold-hybrid"), []).unwrap();
    let pending = scratch.join("hold-hybrid-pending");
    tokio::time::timeout(Duration::from_secs(2), async {
        while !pending.exists() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    std::fs::remove_file(pending).unwrap();

    // 已入队的变更和后续缓冲消息都不能等到恢复后再执行。热装测显式撤销，冷启动测父连接 EOF。
    let (queued, ready) = oneshot::channel();
    host.loopback.pause_after_enqueue.replace(Some(queued));
    for thread in ["queued", "buffered"] {
        let mut request = open.clone();
        request["id"] = json!(thread);
        request["commandId"] = json!(uuid::Uuid::new_v4());
        request["params"]["target"]["threadId"] = json!(thread);
        write(&mut native, request).await;
    }
    let mut resume = tokio::time::timeout(Duration::from_secs(2), ready)
        .await
        .unwrap()
        .unwrap();
    if install.is_some() {
        let reply = nsh_control(
            &mut parent,
            "web.nativeNshRevoke",
            json!({"expectedGeneration":host.identity.generation}),
        )
        .await;
        assert!(reply["result"].is_object());
    } else {
        drop(parent);
    }
    tokio::time::timeout(Duration::from_secs(2), resume.closed())
        .await
        .unwrap();
    assert!(cancel.is_cancelled());
    assert!(!host.clients.borrow().contains_key(&id));
    assert!(host.browsers().client(&id).is_none());
    for thread in ["queued", "buffered"] {
        assert!(
            host.browsers()
                .router
                .bound("project", "service", thread)
                .is_none()
        );
    }

    // 模拟已排入独立执行器、撤权后才获调度的拉帧任务，直接核对提供方收到的 RPC。
    let pulls = host.home.join("browser/hybrid-pulls");
    let before = std::fs::read(&pulls).unwrap();
    assert!(!before.is_empty());
    let mut late = super::super::browser_service::Streams::default();
    late.poll(host, &subscriptions.borrow(), &cancel);
    assert!(
        tokio::time::timeout(Duration::from_secs(2), late.next())
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(std::fs::read(&pulls).unwrap(), before);
    drop(native);
    write(&mut socket, resize.clone()).await;
    let resized = read(&mut socket).await;
    assert_eq!(resized["result"]["admissionState"], "accepted", "{resized}");
    assert_eq!(resized["result"]["state"], *state);
    write(&mut socket, resize).await;
    assert_eq!(read(&mut socket).await, resized);
    assert_eq!(state["fence"]["page"]["target"], target);
    if install.is_none() {
        assert_non_desktop_denied(&fixture, &open).await;
        // 同一操作的回执也要重查当前策略，拒绝后不能重放。
        let path = host.home.join("host/browser-permissions.json");
        storage::write(
            &path,
            &json!({"hostGeneration":ticket.generation,"projects":{"project":{"local-desktop":{
                "workspace":workspace,"serviceGeneration":"service","view":true,"browse":false
            }}}}),
        )
        .unwrap();
        write(&mut socket, open.clone()).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "FORBIDDEN");
        std::fs::remove_file(path).unwrap();
        write(&mut socket, open).await;
        assert_eq!(read(&mut socket).await, opened);
    }
    write(&mut socket,json!({"version":1,"id":"show","method":"browser.session.subscribe","context":context,"params":{"page":state["fence"]["page"],"frames":true}})).await;
    let shown = read(&mut socket).await;
    assert!(shown["result"]["stream"]["streamId"].is_string(), "{shown}");
    let frame = tokio::time::timeout(Duration::from_secs(2), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        .into_data();
    let size = u32::from_be_bytes(frame[..4].try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(&frame[4..4 + size]).unwrap();
    assert_eq!(header["streamId"], shown["result"]["stream"]["streamId"]);
    assert_eq!(header["fence"], state["fence"]);
    host.browsers().stop_provider().unwrap();
}

#[test]
fn host_log_diagnostics_are_timestamped_and_redacted() {
    // 用子进程读取实际 stderr，避免改写并发测试的全局输出目标。
    if std::env::var_os("AREAL_TEST_LOG_PROBE").is_some() {
        let err = crate::wire::staged_error(
            "CLOUD_AUTH_REJECTED",
            "cloud_connect",
            "failure",
            Some("Authorization: Bearer sensitive".into()),
            false,
        );
        read_error_for(&err, "session.open", None);
        loopback_error(&json!({"method":"browser.close"}), &err);
        return;
    }
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "host_log_diagnostics_are_timestamped_and_redacted",
            "--nocapture",
        ])
        .env("AREAL_TEST_LOG_PROBE", "1")
        .output()
        .unwrap();
    assert!(output.status.success());
    let log = String::from_utf8(output.stderr).unwrap();
    assert!(!log.contains("sensitive"));
    for (label, method) in [("read", "session.open"), ("command", "browser.close")] {
        let line = log
            .lines()
            .find(|line| line.contains(&format!("Host {label} failed: diagnosticId=")))
            .unwrap();
        let stamp = line.split_whitespace().next().unwrap();
        assert_eq!(stamp.len(), 24, "{line}");
        assert!(stamp.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(stamp).is_ok());
        assert!(line.contains(&format!(" method={method} project=- code=CLOUD_AUTH_REJECTED stage=cloud_connect cause=redacted transport error")),"{line}");
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum BrowserHistory {
    Agent,
    Human,
    FrameCrash,
    TakeDisconnect,
    DevtoolsClear,
    ClearDisconnect,
    CloseDisconnect,
}

#[tokio::test(flavor = "current_thread")]
async fn devtools_clear_cache_preserves_connection_and_reopens_after_provider_loss() {
    tokio::task::LocalSet::new()
        .run_until(async {
            for history in [
                BrowserHistory::DevtoolsClear,
                BrowserHistory::ClearDisconnect,
                BrowserHistory::CloseDisconnect,
            ] {
                failed_browser_close(history, 0, false).await;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn failed_browser_close_requires_confirmed_cleanup_before_reopen() {
    tokio::task::LocalSet::new()
        .run_until(async {
            // 枚举控制权与故障入口、未确认次数和两个临时阻塞的顺序。
            for history in [
                BrowserHistory::Agent,
                BrowserHistory::Human,
                BrowserHistory::FrameCrash,
                BrowserHistory::TakeDisconnect,
            ] {
                for unknown in 0..=3 {
                    for lock_first in [false, true] {
                        failed_browser_close(history, unknown, lock_first).await;
                    }
                }
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn external_browser_partitions_open_status_and_clear_by_principal() {
    tokio::task::LocalSet::new()
        .run_until(external_profile_journey())
        .await;
}

async fn external_profile_journey() {
    let mut fixture = Fixture::start().await;
    let workspace = browser_project(&mut fixture).await;
    let host = &fixture.host;
    let cli = fixture.client().await;
    let endpoint = host.loopback.endpoint().unwrap();
    let key = browser_key();
    let (_, pending) = browser_post(
        &endpoint,
        &endpoint.origin,
        "challenge",
        browser_params(&key),
    )
    .await;
    let grant = cli
        .approve_browser_with_scopes(
            pending["requestId"].as_str().unwrap(),
            &["observe", "submit", "manage"],
        )
        .await
        .unwrap();
    let device = format!("browser-{}", grant.device_id);
    let dir = host.home.join("host");
    let generation = uuid::Uuid::new_v4();
    let listener = UnixListener::bind(dir.join("browser-provider.sock")).unwrap();
    storage::write(
        &dir.join("browser-deployment.json"),
        &json!({"generation":generation,"projects":{"project":workspace}}),
    )
    .unwrap();
    let policy = json!({"view":true,"browse":true,"manage":true});
    storage::write(
        &dir.join("browser-permissions.json"),
        &json!({"providerGeneration":generation,
            "projects":{"project":{"local-desktop":policy, (device):policy}}}),
    )
    .unwrap();
    host.browsers().init(host);
    let stop_client = fixture.client().await.with_stop_blockers();
    let provider = tokio::task::spawn_local(async move {
        let mut domains = Vec::new();
        while domains.len() < 4 {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = tokio::io::BufReader::new(stream);
            let Some(req) = crate::wire::read(&mut reader).await.unwrap() else {
                continue;
            };
            let result = match req["method"].as_str().unwrap() {
                "browser.session.open" => json!({"confirmed":true}),
                "browser.profile.query" => json!({"profileGeneration":1,"busy":false}),
                "browser.profile.command" => {
                    // 等真实写命令到达 provider 后才停机，回执前不释放命令。
                    let receipt = stop_client
                        .stop(
                            &uuid::Uuid::new_v4().to_string(),
                            &stop_client.identity().generation,
                            crate::StopStrategy::IfIdle,
                        )
                        .await
                        .unwrap();
                    assert_eq!(receipt["state"], "blocked", "{receipt}");
                    assert_eq!(receipt["hostBlocked"], true);
                    assert_eq!(receipt["projects"], json!([]));
                    json!({"confirmed":true,"profileGeneration":2,"busy":false,"op":"clearAll"})
                }
                method => panic!("unexpected browser method {method}"),
            };
            domains.push(req["params"]["profileDomain"].clone());
            crate::wire::write(
                reader.get_mut(),
                &json!({"id":req["id"],"generation":generation,
                    "fence":req["fence"],"result":result}),
            )
            .await
            .unwrap();
        }
        (listener, domains)
    });
    let ticket = cli.web_ticket(ELECTRON_ORIGIN).await.unwrap();
    let mut desktop = browser_socket(&ticket).await;
    let mut paired = browser_socket(&browser_ticket(&fixture, &key).await).await;
    let context = json!({"projectId":"project","gatewayGeneration":ticket.generation,"serviceGeneration":"service","grantRevision":0});
    write(&mut desktop, json!({"version":1,"id":"open","method":"browser.session.open","commandId":uuid::Uuid::new_v4(),
            "context":context,"params":{"target":{"projectId":"project","threadId":"thread","serviceGeneration":"service"},
            "viewport":{"width":800,"height":600,"scale":1}}})).await;
    let opened = read(&mut desktop).await;
    assert_eq!(opened["result"]["state"]["owner"], "agent", "{opened}");
    let query = json!({"version":1,"id":"status","method":"browser.profile.query","context":context,
            "params":{"op":"status","projectId":"project","serviceGeneration":"service"}});
    write(&mut paired, query.clone()).await;
    let status = read(&mut paired).await;
    assert_eq!(status["result"]["profileGeneration"], 1, "{status}");
    let profile = &status["result"]["target"]["profileId"];
    write(&mut paired, json!({"version":1,"id":"clear","method":"browser.profile.command","commandId":uuid::Uuid::new_v4(),
            "context":context,"params":{"op":"clearAll","projectId":"project","serviceGeneration":"service",
            "profileId":profile,"expectedProfileGeneration":1}})).await;
    let cleared = read(&mut paired).await;
    assert_eq!(cleared["result"]["profileGeneration"], 2, "{cleared}");
    assert!(!host.browsers().blocks_idle_stop());
    write(&mut desktop, query).await;
    let local = read(&mut desktop).await;
    assert_eq!(local["result"]["profileGeneration"], 1, "{local}");
    assert_ne!(&local["result"]["target"]["profileId"], profile);
    let (_listener, domains) = provider.await.unwrap();
    assert!(
        domains
            .iter()
            .all(|domain| domain.as_str().is_some_and(|s| s.len() == 64))
    );
    assert_eq!(domains[0], domains[3]);
    assert_eq!(domains[1], domains[2]);
    assert_ne!(domains[0], domains[1]);
}

async fn failed_browser_close(history: BrowserHistory, unknown: usize, lock_first: bool) {
    let mut fixture = Fixture::start().await;
    let workspace = browser_project(&mut fixture).await;
    let host = &fixture.host;
    let dir = host.home.join("host");
    let generation = uuid::Uuid::new_v4();
    let listener = UnixListener::bind(dir.join("browser-provider.sock")).unwrap();
    storage::write(
        &dir.join("browser-deployment.json"),
        &json!({"generation":generation,"projects":{"project":workspace}}),
    )
    .unwrap();
    storage::write(&dir.join("browser-permissions.json"), &json!({"providerGeneration":generation,"projects":{"project":{"local-desktop":{"view":true,"browse":true,"capture":true,"manage":true}}}})).unwrap();
    host.browsers().init(host);
    let calls = Rc::new(RefCell::new(Vec::new()));
    let observed = calls.clone();
    fixture.tasks.spawn_local(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = tokio::io::BufReader::new(stream);
            let Some(req) = crate::wire::read(&mut reader).await.unwrap() else { continue };
            let result = match req["method"].as_str().unwrap() {
                "browser.session.open" => json!({"confirmed":true}),
                "item/tool/call" => json!({"success":true}),
                "browser.control.take" if history == BrowserHistory::TakeDisconnect => continue,
                "browser.control.take" => json!({"confirmed":true,"drained":true}),
                "frame" => json!({"crashed":true}),
                "browser.profile.command" if req["params"]["op"] == "devtools" => {
                    let mut next = req["fence"].clone();
                    for key in ["pageGeneration","documentGeneration","controlEpoch"] {
                        next[key] = json!(next[key].as_u64().unwrap()+1);
                    }
                    json!({"confirmed":true,"devtools":true,"next":next})
                }
                "browser.profile.command" => {
                    assert_eq!(req["params"]["op"],"clearCache");
                    if history == BrowserHistory::ClearDisconnect { continue; }
                    json!({"op":"clearCache","confirmed":true,"busy":false,"profileGeneration":2})
                }
                "browser.close" => {
                    if history == BrowserHistory::DevtoolsClear {
                        // 让订阅轮询在独占清理期间运行。
                        tokio::time::sleep(Duration::from_millis(150)).await;
                    }
                    observed.borrow_mut().push(req["fence"]["page"].clone());
                    let n = observed.borrow().len();
                    if history == BrowserHistory::CloseDisconnect && n == 1 { continue; }
                    if n <= unknown && n % 2 == 0 { continue; }
                    json!({"confirmed":true,"cleanupConfirmed":n > unknown})
                }
                method => panic!("unexpected browser method {method}"),
            };
            crate::wire::write(reader.get_mut(), &json!({"id":req["id"],"generation":generation,"fence":req["fence"],"result":result})).await.unwrap();
        }
    });
    let ticket = fixture
        .client()
        .await
        .web_ticket(ELECTRON_ORIGIN)
        .await
        .unwrap();
    let mut socket = browser_socket(&ticket).await;
    let request = |method: &str, params: Value| {
        json!({"version":1,"id":method,"method":method,"commandId":uuid::Uuid::new_v4(),
        "context":{"projectId":"project","gatewayGeneration":ticket.generation,"serviceGeneration":"service","grantRevision":0},"params":params})
    };
    let open = || {
        request(
            "browser.session.open",
            json!({"target":{"projectId":"project","threadId":"thread","serviceGeneration":"service"},"viewport":{"width":800,"height":600,"scale":1}}),
        )
    };
    write(&mut socket, open()).await;
    let opened = read(&mut socket).await;
    assert_eq!(opened["result"]["state"]["owner"], "agent", "{opened}");
    let initial = &opened["result"]["state"]["fence"];
    let service = host.browsers();
    let page = service
        .lookup(&initial["page"], "local-desktop", "project")
        .unwrap();
    if history == BrowserHistory::DevtoolsClear {
        let observer = service.connect("state-only", false, vec![]);
        let sub = observer
            .subscriptions
            .borrow_mut()
            .open(page.clone(), &json!({"frames":false}), false)
            .unwrap();
        let mut tick = tokio::time::interval(Duration::from_millis(8));
        let mut wake = Box::pin(observer.wait_for_poll(&mut tick, false));
        assert!(futures_util::poll!(&mut wake).is_pending());
        page.emit(json!({"state":page.snapshot(),"cause":"control","pages":[initial["page"]]}));
        assert!(futures_util::poll!(&mut wake).is_ready());
        let events = observer.subscriptions.borrow_mut().poll(host).unwrap();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["subscriptionId"], sub["subscriptionId"]);
        assert_eq!(events[0]["pages"], sub["pages"]);
    }
    let lease = service.leases.borrow()["project"].clone();
    let action = || async {
        service
            .tool(
                host,
                "project",
                &lease,
                "item/tool/call",
                &json!({"threadId":"thread","arguments":{"operation":"describe"}}),
            )
            .await
    };
    assert_eq!(action().await.unwrap()["success"], true);
    if history != BrowserHistory::Agent {
        write(
            &mut socket,
            request(
                "browser.control.take",
                json!({"fence":initial,"userIntent":true}),
            ),
        )
        .await;
        let taken = read(&mut socket).await;
        if history == BrowserHistory::TakeDisconnect {
            assert_eq!(taken["result"]["admissionState"], "unknown");
            assert_eq!(page.snapshot()["phase"], "failed");
        } else {
            assert_eq!(taken["result"]["state"]["owner"], "human", "{taken}");
        }
        assert_eq!(action().await.unwrap_err().to_string(), "CONTROL_BUSY");
    }
    let fence = &page.snapshot()["fence"];
    if matches!(
        history,
        BrowserHistory::DevtoolsClear
            | BrowserHistory::ClearDisconnect
            | BrowserHistory::CloseDisconnect
    ) {
        write(
            &mut socket,
            request(
                "browser.profile.command",
                json!({"op":"devtools","fence":fence}),
            ),
        )
        .await;
        let inspected = read(&mut socket).await;
        assert_eq!(
            inspected["result"]["admissionState"], "accepted",
            "{inspected}"
        );
        let mut show = request(
            "browser.session.subscribe",
            json!({"page":fence["page"],"frames":false}),
        );
        show.as_object_mut().unwrap().remove("commandId");
        write(&mut socket, show).await;
        let sub = read(&mut socket).await;
        assert!(sub["result"]["subscriptionId"].is_string(), "{sub}");
        assert_eq!(sub["result"]["pages"], json!([fence["page"]]));
        assert!(sub["result"].get("stream").is_none());
        let profile = service.profile("project");
        write(&mut socket,request("browser.profile.command", json!({"op":"clearCache","projectId":"project","serviceGeneration":"service","profileId":profile.id,"expectedProfileGeneration":1}))).await;
        let response = |mut socket: ClientSocket| async move {
            loop {
                let msg = read(&mut socket).await;
                if msg.get("id").is_some() {
                    return (socket, msg);
                }
            }
        };
        let (mut socket, cleared) = response(socket).await;
        assert_eq!(
            cleared["result"]["admissionState"],
            if history == BrowserHistory::ClearDisconnect {
                "unknown"
            } else {
                "accepted"
            },
            "{cleared}"
        );
        assert_eq!(
            *calls.borrow(),
            vec![
                initial["page"].clone();
                if history == BrowserHistory::CloseDisconnect {
                    2
                } else {
                    1
                }
            ]
        );
        assert_eq!(page.snapshot()["cleanupConfirmed"], true);
        assert!(profile.exclusive.try_lock().is_ok());
        write(&mut socket, open()).await;
        let (_, reopened) = response(socket).await;
        assert_eq!(reopened["result"]["state"]["owner"], "agent", "{reopened}");
        assert_ne!(
            reopened["result"]["state"]["fence"]["page"]["sessionId"],
            initial["page"]["sessionId"]
        );
        return;
    }
    if history == BrowserHistory::FrameCrash {
        let mut show = request(
            "browser.session.subscribe",
            json!({"page":fence["page"],"frames":true}),
        );
        show.as_object_mut().unwrap().remove("commandId");
        write(&mut socket, show).await;
        assert!(read(&mut socket).await["result"]["stream"].is_object());
        let event = read(&mut socket).await;
        let failed = &event["params"]["state"];
        assert_eq!(failed["phase"], "failed", "{event}");
        assert_eq!(failed["cleanupConfirmed"], false);
        assert_eq!(failed["fence"], *fence);
    }
    let close = |key: &Value| {
        request(
            "browser.close",
            json!({"fence":key,"scope":"page","userIntent":true}),
        )
    };
    let mut stale_epoch = fence.clone();
    stale_epoch["controlEpoch"] = json!(0);
    write(&mut socket, close(&stale_epoch)).await;
    assert_eq!(read(&mut socket).await["error"]["code"], "STALE_EPOCH");
    if history != BrowserHistory::Agent {
        write(
            &mut socket,
            request(
                "browser.control.take",
                json!({"fence":fence,"userIntent":true}),
            ),
        )
        .await;
        assert_eq!(read(&mut socket).await["error"]["code"], "CONTROL_BUSY");
    }
    let mut stale_service = close(fence);
    stale_service["context"]["serviceGeneration"] = json!("retired");
    stale_service["params"]["fence"]["page"]["target"]["serviceGeneration"] = json!("retired");
    write(&mut socket, stale_service).await;
    assert_eq!(read(&mut socket).await["error"]["code"], "STALE_GENERATION");
    let profile = service.profile("project");
    let mut receipts = Vec::new();
    for attempt in 0..=unknown {
        let state = page.snapshot();
        let current = &state["fence"];
        assert_eq!(current["page"], fence["page"]);
        for lock in [lock_first, !lock_first] {
            let _guard = lock.then(|| profile.exclusive.try_lock().unwrap());
            page.input_pending.set(!lock);
            write(&mut socket, close(current)).await;
            assert_eq!(read(&mut socket).await["error"]["code"], "CONTROL_BUSY");
            page.input_pending.set(false);
            assert_eq!(page.snapshot(), state);
        }
        assert!(
            service
                .lookup(&current["page"], "another-owner", "project")
                .is_err()
        );
        let command = close(current);
        write(&mut socket, command.clone()).await;
        let answer = read(&mut socket).await;
        let result = &answer["result"];
        assert_eq!(
            result["commandId"], command["commandId"],
            "{history:?} {answer}"
        );
        write(&mut socket, command.clone()).await;
        assert_eq!(read(&mut socket).await, answer);
        receipts.push((command, answer.clone()));
        write(&mut socket, open()).await;
        let reopened = read(&mut socket).await;
        if attempt < unknown {
            assert_eq!(result["admissionState"], "unknown");
            assert_eq!(result["submissionUnknown"], true);
            assert_eq!(reopened["error"]["code"], "CONTROL_BUSY");
            assert_eq!(page.snapshot()["phase"], "failed");
            assert_eq!(page.snapshot()["cleanupConfirmed"], false);
            write(&mut socket, close(current)).await;
            assert_eq!(read(&mut socket).await["error"]["code"], "STALE_EPOCH");
            continue;
        }
        assert_eq!(result["state"]["cleanupConfirmed"], true);
        assert_eq!(result["admissionState"], "accepted");
        let next = &reopened["result"]["state"];
        assert_eq!(next["phase"], "ready", "{reopened}");
        assert_ne!(next["fence"]["page"], fence["page"]);
        write(&mut socket, close(fence)).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "FORBIDDEN");
        let mut stale = close(&next["fence"]);
        stale["params"]["fence"]["pageGeneration"] = json!(99);
        write(&mut socket, stale).await;
        assert_eq!(read(&mut socket).await["error"]["code"], "STALE_GENERATION");
        for (request, receipt) in &receipts {
            write(&mut socket, request.clone()).await;
            assert_eq!(read(&mut socket).await, *receipt);
        }
        assert_eq!(
            service
                .lookup(&next["fence"]["page"], "local-desktop", "project")
                .unwrap()
                .snapshot(),
            *next
        );
        assert_eq!(action().await.unwrap()["success"], true);
    }
    assert_eq!(*calls.borrow(), vec![fence["page"].clone(); unknown + 1]);
}

#[tokio::test(flavor = "current_thread")]
async fn clear_cache_keeps_concurrent_frame_subscribers_alive_under_profile_lock() {
    tokio::task::LocalSet::new()
        .run_until(async {
            use base64::{Engine, engine::general_purpose::STANDARD};
            use super::super::browser_service::{Streams, Subscriptions};

            let mut fixture = Fixture::start().await;
            let workspace = browser_project(&mut fixture).await;
            let host = &fixture.host;
            let dir = host.home.join("host");
            let generation = uuid::Uuid::new_v4();
            let listener = UnixListener::bind(dir.join("browser-provider.sock")).unwrap();
            storage::write(
                &dir.join("browser-deployment.json"),
                &json!({"generation":generation,"projects":{"project":workspace}}),
            )
            .unwrap();
            storage::write(
                &dir.join("browser-permissions.json"),
                &json!({"providerGeneration":generation,"projects":{"project":{"local-desktop":{"view":true,"browse":true,"capture":true,"manage":true}}}}),
            )
            .unwrap();
            host.browsers().init(host);

            let jpeg = STANDARD.encode([255, 216, 255, 192, 0, 7, 8, 2, 88, 3, 32, 255, 217]);
            fixture.tasks.spawn_local(async move {
                loop {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut reader = tokio::io::BufReader::new(stream);
                    let Some(req) = crate::wire::read(&mut reader).await.unwrap() else {
                        continue;
                    };
                    let result = match req["method"].as_str().unwrap() {
                        "browser.session.open" => json!({"confirmed":true}),
                        "frame" => json!({"bytes":jpeg,"width":800,"height":600}),
                        "browser.close" => {
                            // 保持独占锁跨越多次帧轮询，验证并发帧订阅不会被 CONTROL_BUSY 断开。
                            tokio::time::sleep(Duration::from_millis(120)).await;
                            json!({"confirmed":true,"cleanupConfirmed":true})
                        }
                        "browser.profile.command" => {
                            assert_eq!(req["params"]["op"], "clearCache");
                            json!({"op":"clearCache","confirmed":true,"busy":false,"profileGeneration":2})
                        }
                        method => panic!("unexpected browser method {method}"),
                    };
                    crate::wire::write(
                        reader.get_mut(),
                        &json!({"id":req["id"],"generation":generation,"fence":req["fence"],"result":result}),
                    )
                    .await
                    .unwrap();
                }
            });

            let client = fixture.client().await;
            let ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let viewer_ticket = client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut controller = browser_socket(&ticket).await;
            let mut viewer = browser_socket(&viewer_ticket).await;
            let request = |method: &str, params: Value| {
                json!({"version":1,"id":method,"method":method,"commandId":uuid::Uuid::new_v4(),
                "context":{"projectId":"project","gatewayGeneration":ticket.generation,"serviceGeneration":"service","grantRevision":0},"params":params})
            };
            let open = || {
                request(
                    "browser.session.open",
                    json!({"target":{"projectId":"project","threadId":"thread","serviceGeneration":"service"},"viewport":{"width":800,"height":600,"scale":1}}),
                )
            };
            write(&mut controller, open()).await;
            let opened = read(&mut controller).await;
            let fence = opened["result"]["state"]["fence"].clone();
            let service = host.browsers();
            let page = service
                .lookup(&fence["page"], "local-desktop", "project")
                .unwrap();
            let profile = service.profile("project");

            // 1. 复现 spawn_local 让出窗口：profile.exclusive 已上锁但 page.begin("browser.close") 尚未执行，
            //    Frame::current 必须返回 Ok(false) 丢弃帧，不能返回 Err("CONTROL_BUSY") 杀死连接。
            let mut subs = Subscriptions::default();
            let mut streams = Streams::default();
            subs.open(page.clone(), &json!({"frames":true,"maxFps":10}), true)
                .unwrap();
            streams.poll(host, &subs, &CancellationToken::new());
            let frame = tokio::time::timeout(Duration::from_secs(2), streams.next())
                .await
                .unwrap()
                .unwrap();
            {
                let _lock = profile.exclusive.try_lock().unwrap();
                assert!(page.validate(&fence).is_ok());
                assert!(!frame.current(host, &subs).unwrap());
            }
            assert!(frame.current(host, &subs).unwrap());

            // 2. 并发双连接场景：viewer 订阅 frames=true，controller 执行 clearCache，viewer 保持存活并收到 closed 事件。
            let mut show = request(
                "browser.session.subscribe",
                json!({"page":fence["page"],"frames":true,"maxFps":10}),
            );
            show.as_object_mut().unwrap().remove("commandId");
            write(&mut viewer, show).await;
            let sub = read(&mut viewer).await;
            assert!(sub["result"]["stream"]["streamId"].is_string(), "{sub}");

            // 确认 viewer 已经正常收帧。
            let first_frame = tokio::time::timeout(Duration::from_secs(2), viewer.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert!(first_frame.is_binary(), "{first_frame:?}");

            write(
                &mut controller,
                request(
                    "browser.profile.command",
                    json!({"op":"clearCache","projectId":"project","serviceGeneration":"service","profileId":profile.id,"expectedProfileGeneration":1}),
                ),
            )
            .await;

            let cleared = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let msg = read(&mut controller).await;
                    if msg.get("id").is_some() {
                        return msg;
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(cleared["result"]["admissionState"], "accepted", "{cleared}");

            // viewer 在 clearCache 期间不得被断开，并能继续收到 browser.updated(closed) 及发送新请求。
            let closed_event = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let raw = viewer.next().await.unwrap().unwrap();
                    if raw.is_binary() {
                        continue;
                    }
                    let msg: Value = serde_json::from_str(raw.to_text().unwrap()).unwrap();
                    if msg["method"] == "browser.updated"
                        && msg["params"]["state"]["owner"] == "closed"
                    {
                        return msg;
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(closed_event["params"]["state"]["cleanupConfirmed"], true);

            write(&mut viewer, open()).await;
            let reopened = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let raw = viewer.next().await.unwrap().unwrap();
                    if raw.is_binary() {
                        continue;
                    }
                    let msg: Value = serde_json::from_str(raw.to_text().unwrap()).unwrap();
                    if msg.get("id").is_some() {
                        return msg;
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(reopened["result"]["state"]["owner"], "agent", "{reopened}");
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn failed_browser_session_open_cleans_up_and_allows_immediate_retry() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut fixture = Fixture::start().await;
            let workspace = browser_project(&mut fixture).await;
            let host = &fixture.host;
            let dir = host.home.join("host");
            let generation = uuid::Uuid::new_v4();
            let listener = UnixListener::bind(dir.join("browser-provider.sock")).unwrap();
            storage::write(
                &dir.join("browser-deployment.json"),
                &json!({"generation":generation,"projects":{"project":workspace}}),
            )
            .unwrap();
            storage::write(
                &dir.join("browser-permissions.json"),
                &json!({"providerGeneration":generation,"projects":{"project":{"local-desktop":{"view":true,"browse":true,"capture":true,"manage":true}}}}),
            )
            .unwrap();
            host.browsers().init(host);

            let attempts = Rc::new(std::cell::Cell::new(0usize));
            let attempts_task = attempts.clone();
            fixture.tasks.spawn_local(async move {
                loop {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut reader = tokio::io::BufReader::new(stream);
                    let Some(req) = crate::wire::read(&mut reader).await.unwrap() else {
                        continue;
                    };
                    let result = match req["method"].as_str().unwrap() {
                        "browser.session.open" => {
                            let n = attempts_task.get() + 1;
                            attempts_task.set(n);
                            match n {
                                // 第 1 次：worker 启动失败并确认清理。
                                1 => json!({"crashed":true,"cleanupConfirmed":true}),
                                // 第 2 次：provider 明确拒绝并确认无存活目标。
                                2 => json!({"rejected":true,"reason":"CONTROL_BUSY","cleanupConfirmed":true}),
                                // 第 3 次：重试立刻成功，不应被死页永久卡在 CONTROL_BUSY。
                                _ => json!({"confirmed":true}),
                            }
                        }
                        "browser.close" => json!({"confirmed":true,"cleanupConfirmed":true}),
                        method => panic!("unexpected browser method {method}"),
                    };
                    crate::wire::write(
                        reader.get_mut(),
                        &json!({"id":req["id"],"generation":generation,"fence":req["fence"],"result":result}),
                    )
                    .await
                    .unwrap();
                }
            });

            let ticket = fixture
                .client()
                .await
                .web_ticket(ELECTRON_ORIGIN)
                .await
                .unwrap();
            let mut socket = browser_socket(&ticket).await;
            let open = || {
                json!({
                    "version": 1,
                    "id": uuid::Uuid::new_v4().to_string(),
                    "method": "browser.session.open",
                    "commandId": uuid::Uuid::new_v4(),
                    "context": {
                        "projectId": "project",
                        "gatewayGeneration": ticket.generation,
                        "serviceGeneration": "service",
                        "grantRevision": 0
                    },
                    "params": {
                        "target": {
                            "projectId": "project",
                            "threadId": "thread",
                            "serviceGeneration": "service"
                        },
                        "viewport": { "width": 800, "height": 600, "scale": 1 }
                    }
                })
            };

            let first_cmd = uuid::Uuid::new_v4();
            let mut first_req = open();
            first_req["commandId"] = json!(first_cmd);
            write(&mut socket, first_req).await;
            let first = read(&mut socket).await;
            assert_eq!(first["result"]["admissionState"], "unknown", "{first}");
            assert_eq!(first["result"]["error"]["code"], "PROVIDER_LOST", "{first}");
            assert_eq!(first["result"]["state"]["cleanupConfirmed"], true, "{first}");
            assert_eq!(first["result"]["state"]["phase"], "failed", "{first}");
            let first_ack: areal_protocol::host::BrowserAck =
                serde_json::from_value(first["result"].clone())
                    .expect("cleaned unknown open must conform to BrowserAck schema");
            assert_eq!(first_ack.state.as_ref().map(|s| s.cleanup_confirmed), Some(true));

            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "read-first-cleaned",
                    "method": "command.read",
                    "context": {
                        "projectId": "project",
                        "gatewayGeneration": ticket.generation,
                        "serviceGeneration": "service",
                        "grantRevision": 0
                    },
                    "params": { "commandId": first_cmd }
                }),
            )
            .await;
            let first_read = read(&mut socket).await;
            assert_eq!(
                first_read["result"]["browserResult"], first["result"],
                "command.read must preserve cleaned unknown BrowserAck"
            );

            write(&mut socket, open()).await;
            let second = read(&mut socket).await;
            assert_eq!(second["result"]["admissionState"], "rejected", "{second}");

            write(&mut socket, open()).await;
            let third = read(&mut socket).await;
            assert_eq!(third["result"]["admissionState"], "accepted", "{third}");
            assert_eq!(third["result"]["state"]["owner"], "agent", "{third}");
            assert_eq!(third["result"]["state"]["phase"], "ready", "{third}");
            assert_eq!(attempts.get(), 3);
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn rejected_persistent_workspace_open_releases_only_rejected_thread_and_preserves_unknown_lock()
 {
    tokio::task::LocalSet::new()
        .run_until(async {
            let mut fixture = Fixture::start().await;
            let workspace = browser_project(&mut fixture).await;
            let host = &fixture.host;
            let dir = host.home.join("host");
            let generation = uuid::Uuid::new_v4();
            let listener = UnixListener::bind(dir.join("browser-provider.sock")).unwrap();
            storage::write(
                &dir.join("browser-deployment.json"),
                &json!({"generation":generation,"projects":{"project":workspace}}),
            )
            .unwrap();
            storage::write(
                &dir.join("browser-permissions.json"),
                &json!({"providerGeneration":generation,"projects":{"project":{"local-desktop":{"view":true,"browse":true,"capture":true,"manage":true}}}}),
            )
            .unwrap();
            host.browsers().init(host);

            // 模拟 modeBBroker 持久工作区单占用：A 持有期间 B 被拒绝且 cleanupConfirmed=true；
            // A 关闭后 B 重试立刻成功；D 模拟真正未知（无清理证明）必须继续保留占位锁。
            let holder = Rc::new(RefCell::new(Option::<String>::None));
            let holder_task = holder.clone();
            fixture.tasks.spawn_local(async move {
                loop {
                    let (stream, _) = listener.accept().await.unwrap();
                    let mut reader = tokio::io::BufReader::new(stream);
                    let Some(req) = crate::wire::read(&mut reader).await.unwrap() else {
                        continue;
                    };
                    let thread_id = req["fence"]["page"]["target"]["threadId"]
                        .as_str()
                        .unwrap_or("")
                        .to_owned();
                    let result = match req["method"].as_str().unwrap() {
                        "browser.session.open" if thread_id == "thread-d" => {
                            // 断开连接不返回任何清理证据，验证真正未知分支不会误释放预留。
                            continue;
                        }
                        "browser.session.open" => {
                            let mut active = holder_task.borrow_mut();
                            if active.is_some() {
                                json!({"rejected":true,"reason":"CONTROL_BUSY","cleanupConfirmed":true})
                            } else {
                                *active = Some(req["fence"]["page"]["sessionId"].as_str().unwrap().to_owned());
                                json!({"confirmed":true})
                            }
                        }
                        "browser.close" if thread_id == "thread-d" => {
                            json!({"confirmed":false,"cleanupConfirmed":false})
                        }
                        "browser.close" => {
                            let mut active = holder_task.borrow_mut();
                            if active.as_deref() == req["fence"]["page"]["sessionId"].as_str() {
                                *active = None;
                            }
                            json!({"confirmed":true,"cleanupConfirmed":true})
                        }
                        method => panic!("unexpected browser method {method}"),
                    };
                    crate::wire::write(
                        reader.get_mut(),
                        &json!({"id":req["id"],"generation":generation,"fence":req["fence"],"result":result}),
                    )
                    .await
                    .unwrap();
                }
            });

            let ticket = fixture
                .client()
                .await
                .web_ticket(ELECTRON_ORIGIN)
                .await
                .unwrap();
            let mut socket = browser_socket(&ticket).await;
            let ctx = || {
                json!({
                    "projectId": "project",
                    "gatewayGeneration": ticket.generation,
                    "serviceGeneration": "service",
                    "grantRevision": 0
                })
            };
            let open_thread = |thread_id: &str, cmd_id: uuid::Uuid| {
                json!({
                    "version": 1,
                    "id": uuid::Uuid::new_v4().to_string(),
                    "method": "browser.session.open",
                    "commandId": cmd_id,
                    "context": ctx(),
                    "params": {
                        "target": {
                            "projectId": "project",
                            "threadId": thread_id,
                            "serviceGeneration": "service"
                        },
                        "viewport": { "width": 800, "height": 600, "scale": 1 }
                    }
                })
            };

            // 1. Thread A 正常打开并持有工作区。
            write(&mut socket, open_thread("thread-a", uuid::Uuid::new_v4())).await;
            let a_open = read(&mut socket).await;
            assert_eq!(a_open["result"]["admissionState"], "accepted", "{a_open}");
            let a_fence = a_open["result"]["state"]["fence"].clone();

            // 2. Thread B 在 A 占用时打开，收到明确的 rejected + CONTROL_BUSY 并释放 B 的预留。
            let b_cmd = uuid::Uuid::new_v4();
            write(&mut socket, open_thread("thread-b", b_cmd)).await;
            let b_rejected = read(&mut socket).await;
            assert_eq!(b_rejected["result"]["admissionState"], "rejected", "{b_rejected}");
            assert_eq!(b_rejected["result"]["error"]["code"], "CONTROL_BUSY", "{b_rejected}");
            assert_eq!(b_rejected["result"]["state"]["cleanupConfirmed"], true, "{b_rejected}");

            // 3. 同一 commandId 读回原拒绝结算（去重保留），且 A 未受影响。
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "read-b-cmd",
                    "method": "command.read",
                    "context": ctx(),
                    "params": { "commandId": b_cmd }
                }),
            )
            .await;
            let b_receipt = read(&mut socket).await;
            assert_eq!(
                b_receipt["result"]["browserResult"]["admissionState"],
                "rejected",
                "{b_receipt}"
            );
            assert_eq!(
                b_receipt["result"]["browserResult"]["error"]["code"],
                "CONTROL_BUSY",
                "{b_receipt}"
            );
            assert!(
                host.browsers()
                    .lookup(&a_fence["page"], "local-desktop", "project")
                    .is_ok(),
                "Thread A reservation must stay intact when Thread B is rejected"
            );

            // 4. 关闭 A。
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "close-a",
                    "method": "browser.close",
                    "commandId": uuid::Uuid::new_v4(),
                    "context": ctx(),
                    "params": { "fence": a_fence, "userIntent": true, "scope": "session" }
                }),
            )
            .await;
            let a_closed = read(&mut socket).await;
            assert_eq!(a_closed["result"]["admissionState"], "accepted", "{a_closed}");
            assert_eq!(a_closed["result"]["state"]["cleanupConfirmed"], true, "{a_closed}");

            // 5. A 关闭后，B 使用新 commandId 立即打开成功（不再被死页卡住）。
            write(&mut socket, open_thread("thread-b", uuid::Uuid::new_v4())).await;
            let b_reopened = read(&mut socket).await;
            assert_eq!(b_reopened["result"]["admissionState"], "accepted", "{b_reopened}");
            assert_eq!(b_reopened["result"]["state"]["phase"], "ready", "{b_reopened}");

            // 6. 真正未知分支（Thread D 无任何清理确认）：必须保留占位锁、不携带 cleanupConfirmed=true，重试仍报 CONTROL_BUSY。
            let d_cmd = uuid::Uuid::new_v4();
            write(&mut socket, open_thread("thread-d", d_cmd)).await;
            let d_unknown = read(&mut socket).await;
            assert_eq!(d_unknown["result"]["admissionState"], "unknown", "{d_unknown}");
            assert!(
                d_unknown["result"].get("state").is_none(),
                "unconfirmed unknown open must not claim cleanupConfirmed: {d_unknown}"
            );
            write(
                &mut socket,
                json!({
                    "version": 1,
                    "id": "read-d-unknown",
                    "method": "command.read",
                    "context": ctx(),
                    "params": { "commandId": d_cmd }
                }),
            )
            .await;
            let d_read = read(&mut socket).await;
            assert!(
                d_read["result"]["browserResult"].get("state").is_none(),
                "command.read for unconfirmed unknown must not claim cleanupConfirmed: {d_read}"
            );

            write(&mut socket, open_thread("thread-d", uuid::Uuid::new_v4())).await;
            let d_retry = read(&mut socket).await;
            assert_eq!(d_retry["error"]["code"], "CONTROL_BUSY", "{d_retry}");
        })
        .await;
}

#[test]
fn browser_retire_removes_disconnected_sessions_but_keeps_shutdown_failures() {
    use std::io::ErrorKind;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (socket, _) = listener.accept().unwrap();
    let loopback = Loopback::default();
    loopback
        .sessions
        .borrow_mut()
        .insert("other".into(), ("active".into(), client));
    for kind in [
        ErrorKind::NotConnected,
        ErrorKind::ConnectionReset,
        ErrorKind::BrokenPipe,
        ErrorKind::PermissionDenied,
    ] {
        loopback.sessions.borrow_mut().insert(
            "old".into(),
            ("retired".into(), socket.try_clone().unwrap()),
        );
        let result = loopback.retire_sessions("retired", |_| Err(kind.into()));
        let failed = kind == ErrorKind::PermissionDenied;
        assert_eq!(result.is_err(), failed, "{kind:?}");
        let sessions = loopback.sessions.borrow();
        assert_eq!(sessions.contains_key("old"), failed);
        assert!(sessions.contains_key("other"));
    }
}

#[tokio::test(flavor = "current_thread")]
async fn browser_native_control_socket_binds_only_the_authenticated_parent() {
    tokio::task::LocalSet::new()
        .run_until(exercise_native_control())
        .await;
}

async fn exercise_native_control() {
    let mut f = Fixture::start().await;
    browser_project_with_tools(&mut f, "project", true).await;
    let host = &f.host;
    let ticket = f.client().await.web_ticket(ELECTRON_ORIGIN).await.unwrap();
    let mut parent = connect(&ticket, ELECTRON_ORIGIN).await;
    let mut msg = hello(&ticket);
    msg["params"]["capabilities"] = json!(["gui-read-v1", "gui-write-v1", "browserNativeParentV1"]);
    write(&mut parent, msg).await;
    let parent_id = read(&mut parent).await["result"]["connectionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut socket = tokio::io::BufReader::new(
        tokio::net::UnixStream::connect(&host.identity.socket_path)
            .await
            .unwrap(),
    );
    let mut reg = json!({"expectedGeneration":host.identity.generation,"parentConnectionId":"not-the-parent","projectId":"project","viewGen":1,"captureGranted":true,"origin":"https://example.org"});
    for (method, params, ok) in [
        (
            "hello",
            json!({"protocolVersions":[1],"capabilities":["browserNativeV1"],"authToken":host.token}),
            true,
        ),
        ("browser.native.register", reg.clone(), false),
        (
            "browser.native.register",
            {
                reg["parentConnectionId"] = json!(parent_id);
                reg.clone()
            },
            true,
        ),
        ("browser.native.register", reg.clone(), false),
        (
            "browser.native.focusChanged",
            json!({"expectedGeneration":host.identity.generation,"parentConnectionId":parent_id,"viewGen":2,"focused":true}),
            false,
        ),
        (
            "browser.native.focusChanged",
            json!({"expectedGeneration":host.identity.generation,"parentConnectionId":parent_id,"viewGen":1,"focused":true}),
            true,
        ),
        (
            "browser.native.register",
            {
                reg["viewGen"] = json!(2);
                reg
            },
            true,
        ),
        (
            "browser.native.focusChanged",
            json!({"expectedGeneration":host.identity.generation,"parentConnectionId":parent_id,"viewGen":1,"focused":false}),
            false,
        ),
        (
            "browser.native.focusChanged",
            json!({"expectedGeneration":host.identity.generation,"parentConnectionId":parent_id,"viewGen":2,"focused":true}),
            true,
        ),
    ] {
        wire::write(
            socket.get_mut(),
            &json!({"version":1,"id":"request","method":method,"params":params}),
        )
        .await
        .unwrap();
        let reply = wire::read(&mut socket).await.unwrap().unwrap();
        assert_eq!(reply["result"].is_object(), ok, "{method}: {reply}");
        if ok && method != "hello" {
            assert_eq!(reply["result"]["nativeWebViewWriteReady"], false);
        }
    }
    let router = &host.browsers().router;
    router.test_write_ready.set(true);
    let service = host.slots.borrow()["project"].service.clone().unwrap();
    let close = host
        .schedules
        .connections
        .connect_test_core(host.clone(), "project", service)
        .await
        .unwrap();
    host.gateway.workbench.test_source("host");
    for request in ["cancel", "reject", "reject", "cancel", "ok"] {
        let mut params = json!({"requestId":request});
        let mut prepared = crate::server::execution_preparation::prepare_core(
            host,
            &parent_id,
            "host",
            "project",
            "areal/thread/start",
            &mut params,
            None,
        )
        .await
        .unwrap();
        assert!(router.bound("project", "service", "thread").is_none());
        if request == "cancel" {
            drop(prepared);
            continue;
        }
        assert_eq!(
            prepared.dispatch("host", &params).await.is_ok(),
            request == "ok"
        );
    }
    assert!(matches!(
        router.bound("project", "service", "thread"),
        Some(crate::server::browser_service::BrowserProvider::NativeWebView(_))
    ));
    let lease = host.browsers().leases.borrow()["project"].clone();
    let rpc = |method, params: Value| {
        let lease = &lease;
        async move {
            crate::server::schedule_connection::browser_callback(
                host,
                "project",
                "service",
                Some(lease),
                method,
                &params,
                || true,
            )
            .await
            .unwrap()
        }
    };
    let mut params = json!({"threadId":"thread","tool":"browser_v1","callId":"call","turnId":"turn","itemId":"item","hostGeneration":"generation","arguments":{"operation":"describe"}});
    let description = rpc("item/tool/call", params.clone()).await;
    let page: Value =
        serde_json::from_str(description["contentItems"][0]["text"].as_str().unwrap()).unwrap();
    params["arguments"] = json!({"operation":"navigate","parameters":{"pageId":page["pageId"],"url":"https://example.org/new"}});
    let plan = rpc("areal/browser/prepare", params.clone()).await;
    params["browserApproval"] = json!({"plan":plan});
    let peer = async {
        let exec = wire::read(&mut socket).await.unwrap().unwrap();
        assert_eq!(exec["method"], "browser.native.exec");
        assert_eq!(exec["params"]["callId"], "call");
        drop(socket);
    };
    let (result, ()) = tokio::join!(rpc("item/tool/call", params), peer);
    assert_eq!(
        result,
        json!({"success":false,"contentItems":[],"structuredContent":{"code":"outcome_unknown","dispatch":"unknown"}})
    );
    assert_chat_after_revocation(host, &parent_id).await;
    close();
}

async fn assert_chat_after_revocation(host: &Rc<Host>, parent: &str) {
    let mut params = json!({"requestId":"chat","threadId":"thread"});
    let mut chat = crate::server::execution_preparation::prepare_core(
        host,
        parent,
        "host",
        "project",
        "areal/turn/start",
        &mut params,
        None,
    )
    .await
    .unwrap();
    assert!(chat.browser_lease().is_none());
    assert_eq!(
        chat.dispatch("host", &params).await.unwrap()["turn"]["id"],
        "turn"
    );
}

async fn native_core() -> (Fixture, Box<dyn Fn()>, tokio::sync::mpsc::Receiver<Value>) {
    let mut f = Fixture::start().await;
    browser_project_with_tools(&mut f, "project", true).await;
    let host = &f.host;
    let events = host.browsers().router.test_native_view();
    let service = host.slots.borrow()["project"].service.clone().unwrap();
    let close = host
        .schedules
        .connections
        .connect_test_core(host.clone(), "project", service)
        .await
        .unwrap();
    host.gateway.workbench.test_source("host");
    (f, close, events)
}

#[tokio::test(flavor = "current_thread")]
async fn side_watch_fences_execution_owner_across_read() {
    tokio::task::LocalSet::new().run_until(async {
        for case in ["worktree", "replacement", "disconnect", "supersede", "close"] {
            let (mut f, close, _events) = native_core().await;
            let root = named_browser_project(&mut f, "logical").await;
            browser_project_with_tools(&mut f, "main", true).await;
            let h = &f.host;
            let service = h.slots.borrow()["main"].service.clone().unwrap();
            let stop_main = h.schedules.connections.connect_test_core(h.clone(), "main", service).await.unwrap();
            let home = super::super::library_store::source_home(h,"host").unwrap();
            storage::private_dir(&home).unwrap();
            let tree=h.slots.borrow()["project"].registration.workspace.clone();
            storage::write(&home.join("projects.json"),&json!([{"id":"logical","root":root},
                {"id":"project","root":tree,"logicalProjectId":"logical"}])).unwrap();
            super::super::session_commands::record_thread_owner(&home,"project","source");
            let replace=|project:&str| h.slots.borrow_mut().get_mut(project).unwrap().service.as_mut().unwrap().identity.generation="other".into();
            replace("logical");
            let ticket=f.local_ticket(ELECTRON_ORIGIN).unwrap();
            let mut ws=connect(&ticket,ELECTRON_ORIGIN).await;
            let mut msg=hello(&ticket);
            msg["params"]["capabilities"]=json!(["gui-read-v1","gui-write-v1","sideCreateWatchV1"]);
            write(&mut ws,msg).await;
            let conn=read(&mut ws).await["result"]["connectionId"].as_str().unwrap().to_owned();
            let session = |id:&str,method:&str,thread:&str| json!({"version":1,"id":id,"method":method,
                "context":{"projectId":"main","serviceGeneration":"service"},"params":{"threadId":thread,"view":"conversation"}});
            write(&mut ws,session("main","session.open","primary")).await;
            let main=read(&mut ws).await;
            assert_eq!(main["result"]["threadId"],"primary","{main}");
            let (pause,mut paused)=oneshot::channel();
            h.loopback.pause_side_watch.replace(Some(pause));
            let request=uuid::Uuid::new_v4();
            let mut params=json!({"projectId":"logical","sourceThreadId":"source","expectedGeneration":ticket.generation,
                "requestId":request,"watch":true,"serviceGeneration":"service"});
            if case=="worktree" {params["executionProjectId"]=json!("project");}
            write(&mut ws,json!({"version":1,"id":"create","method":"side.create","params":params})).await;
            let mut resume=tokio::select! {
                r=&mut paused=>r.unwrap(),
                early=read(&mut ws)=>panic!("{case}: {early}"),
            };
            assert!(h.gateway.workbench.side_owners.owns(&conn,&json!(request),"side-exec"));
            match case {
                "replacement"=>replace("project"),
                "disconnect"=>{
                    drop(ws);
                    tokio::time::timeout(Duration::from_secs(2),resume.closed()).await.unwrap();
                    tokio::time::timeout(Duration::from_secs(2),async {
                        loop {
                            let (_,journal)=h.journal.native_snapshot("project").await.unwrap();
                            let outcomes=journal["outcomes"].as_object().unwrap();
                            if outcomes.values().any(|row| row["method"]=="areal/side/close" &&
                                row["threadId"]=="side-exec" && row["accepted"]==true) {
                                assert_eq!(outcomes.values().filter(|row| row["method"]=="areal/side/create").count(),1);
                                let receipt=&outcomes[&request.to_string()];
                                assert_eq!(receipt["accepted"],true);
                                assert_eq!(receipt["threadId"],"side-exec");
                                break;
                            }
                            tokio::task::yield_now().await;
                        }
                    }).await.unwrap();
                    assert!(!h.gateway.workbench.side_owners.owns(&conn,&json!(request),"side-exec"));
                    stop_main();
                    close();
                    continue;
                }
                "supersede"=>{
                    write(&mut ws,json!({"version":1,"id":"new","method":"session.watch","context":{"projectId":"project","serviceGeneration":"service"},"params":{"threadId":"side-exec","view":"conversation"}})).await;
                    tokio::time::timeout(Duration::from_secs(2),resume.closed()).await.unwrap();
                }
                "close"=>{
                    write(&mut ws,json!({"version":1,"id":"close","method":"side.close","params":{"expectedGeneration":ticket.generation,"projectId":"project","threadId":"side-exec","requestId":uuid::Uuid::new_v4()}})).await;
                    let closed=read(&mut ws).await;
                    assert_eq!(closed["result"]["cleanupConfirmed"],true,"{closed}");
                }
                _=>{}
            }
            let _=resume.send(());
            let reply=read(&mut ws).await;
            assert_eq!(reply["id"],"create","{reply}");
            let r=&reply["result"];
            assert_eq!(r["requestId"],request.to_string(),"{reply}");
            assert_eq!(r["threadId"],"side-exec");
            match case {
                "worktree"=>assert_eq!(r["watch"]["projectId"],"project","{reply}"),
                "replacement"=>assert_eq!(r["watchError"]["code"],"STALE_GENERATION"),
                _=>assert_eq!(r["watchError"]["code"],"SUPERSEDED"),
            }
            let release = |project:&str,sub:&Value| json!({"version":1,"id":"release","method":"subscription.close",
                "context":{"projectId":project,"serviceGeneration":"service"},"params":{"subscriptionId":sub}});
            if case=="supersede" || case=="worktree" {
                let opened=if case=="supersede" {
                    let new=read(&mut ws).await;
                    assert_eq!(new["id"],"new","{new}");
                    new["result"].clone()
                } else {r["watch"].clone()};
                assert_eq!(opened["threadId"],"side-exec","{opened}");
                write(&mut ws,release("project",&opened["subscriptionId"])).await;
                assert_eq!(read(&mut ws).await["result"]["closed"],true);
            }
            for i in 0..4 {
                let id=format!("slot-{i}");
                write(&mut ws,session(&id,"session.watch",&id)).await;
                let slot=read(&mut ws).await;
                assert_eq!(slot["result"]["threadId"],id,"{case}: {slot}");
            }
            write(&mut ws,release("main",&main["result"]["subscriptionId"])).await;
            assert_eq!(read(&mut ws).await["result"]["closed"],true);
            stop_main();
            close();
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_creation_keeps_core_receipt_when_view_disconnects_during_start() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let (f, close, _events) = native_core().await;
            let host = &f.host;
            let router = &host.browsers().router;
            let mut params =
                json!({"requestId":"create","firstInput":[{"type":"text","text":"hello"}]});
            let mut prepared = crate::server::execution_preparation::prepare_core(
                host,
                "parent",
                "host",
                "project",
                "areal/thread/start",
                &mut params,
                None,
            )
            .await
            .unwrap();
            let mut start = Box::pin(prepared.dispatch("host", &params));
            assert!(futures_util::poll!(start.as_mut()).is_pending());
            router.disconnect("native");
            assert_eq!(start.await.unwrap()["thread"]["id"], "thread");
            assert!(matches!(
                router.bound("project", "service", "thread"),
                Some(crate::server::browser_service::BrowserProvider::NativeWebView(_))
            ));
            assert_chat_after_revocation(host, "reconnected").await;
            close();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_existing_turn_releases_on_drop_and_rejection_then_desktop_binds_parent() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let (f, close, _events) = native_core().await;
            let host = &f.host;
            let router = &host.browsers().router;
            for request in ["cancel", "reject"] {
                let mut params = json!({"requestId":request,"threadId":"existing"});
                let mut prepared = crate::server::execution_preparation::prepare_core(
                    host,
                    "parent",
                    "host",
                    "project",
                    "areal/turn/start",
                    &mut params,
                    None,
                )
                .await
                .unwrap();
                assert!(prepared.browser_lease().is_some());
                assert!(router.bound("project", "service", "existing").is_none());
                if request == "reject" {
                    let error = prepared.dispatch("host", &params).await.unwrap_err();
                    let rpc = error
                        .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                        .unwrap();
                    assert_eq!(rpc.0["data"]["outcome"]["kind"], "rejected");
                }
            }
            assert!(router.bound("project", "service", "existing").is_none());
            let params = json!({
                "requestId":uuid::Uuid::new_v4(),"threadId":"desktop","expectedConfigRevision":1,
                "intent":{"type":"edit","expectedTurnId":"previous","itemId":"i",
                    "input":[{"type":"text","text":"new"}]}
            });
            let result = crate::server::workbench_submissions::submit_desktop_turn(
                host, "parent", "host", "project", params,
            )
            .await
            .unwrap();
            assert_eq!(result["turn"]["id"], "turn");
            assert!(matches!(
                router.bound("project", "service", "desktop"),
                Some(crate::server::browser_service::BrowserProvider::NativeWebView(_))
            ));
            close();
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn create_core_connection_errors_require_proof_of_non_admission() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let host = &fixture.host;
        register_runtime_project(host);
        let local = super::super::gateway_owner::LocalSession::new(host.clone(), "local".into()).unwrap();
        for code in ["CORE_UNAVAILABLE", "CORE_CONNECTION_TIMEOUT"] {
            let command = uuid::Uuid::new_v4().to_string();
            for (project, unknown) in [("project", false), ("project", true), ("missing", true)] {
                let raw = json!({"method":"session.create", "commandId":command, "context":{"projectId":project}});
                let error = anyhow::anyhow!(code);
                let mut reply = loopback_error_with_host(Some(host), &raw, &error);
                local.annotate_submission_rejection(&raw, &error, &mut reply).await;
                assert_eq!(reply["code"], code);
                assert_eq!(reply["submissionUnknown"], unknown, "{reply}");
                assert_eq!(reply["commandId"], command);
                if !unknown {
                    let (revision, mut snapshot) = host.journal.native_snapshot("project").await.unwrap();
                    snapshot["pending"].as_array_mut().unwrap().push(json!({
                        "method":"areal/thread/start", "operationId":command, "params":{"requestId":command},
                        "remote":{"hostId":host.identity.host_id,"devicePeerId":"local-desktop",
                            "projectId":"project","method":"session.create","commandId":command}
                    }));
                    host.journal.native_replace("project", revision, snapshot).await.unwrap();
                }
            }
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_create_rejects_before_admission_with_matching_command() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        register_runtime_project(&fixture.host);
        let host = &fixture.host;
        let mut local = super::super::gateway_owner::LocalSession::new(host.clone(), "local".into()).unwrap();
        for code in ["INVALID_PARAMS", "FORBIDDEN", "CORE_UNAVAILABLE"] {
            let command = uuid::Uuid::new_v4().to_string();
            let mut raw = json!({"version":1,"id":"create","method":"session.create","commandId":command,
                "context":{"projectId":"project","gatewayGeneration":host.identity.generation,"serviceGeneration":"service","grantRevision":0},"params":{}});
            if code == "INVALID_PARAMS" {
                raw["params"] = json!({"firstMessage":{"text":""}});
            }
            if code == "CORE_UNAVAILABLE" {
                host.slots.borrow_mut().get_mut("project").unwrap().state = "starting".into();
            }
            let device = (code == "FORBIDDEN").then_some("revoked");
            let reply = local_request(host, &mut local, device, false, raw.clone()).await;
            assert_eq!(reply["error"]["code"], code, "{reply}");
            assert_eq!(reply["error"]["commandId"], command, "{reply}");
            assert_eq!(reply["error"]["submissionUnknown"], false, "{reply}");
            let (revision, mut snapshot) = host.journal.native_snapshot("project").await.unwrap();
            snapshot["pending"].as_array_mut().unwrap().push(json!({
                "method":"areal/thread/start", "operationId":command, "params":{"requestId":command},
                "remote":{"hostId":host.identity.host_id,"devicePeerId":"local-desktop",
                    "projectId":"project","method":"session.create","commandId":command}
            }));
            host.journal.native_replace("project", revision, snapshot).await.unwrap();
            let repeated = local_request(host, &mut local, device, false, raw).await;
            // 离线时也必须核验已有命令，缺少语义摘要不能证明请求一致。
            let expected = if code == "CORE_UNAVAILABLE" { "COMMAND_CONFLICT" } else { code };
            assert_eq!(repeated["error"]["code"], expected, "{repeated}");
            assert_ne!(repeated["error"]["submissionUnknown"], false, "{repeated}");
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn offline_create_uses_its_own_scope_for_replay_and_fresh_rejection() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let host = &fixture.host;
        register_runtime_project(host);
        host.slots.borrow_mut().get_mut("project").unwrap().state = "starting".into();
        let mut local = super::super::gateway_owner::LocalSession::new(host.clone(), "local".into()).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let mut request = json!({"version":1,"id":"create","method":"session.create","commandId":id,
            "context":{"projectId":"project","gatewayGeneration":host.identity.generation,"serviceGeneration":"service","grantRevision":0},"params":{}});
        let (revision,mut snapshot) = host.journal.native_snapshot("project").await.unwrap();
        snapshot["outcomes"][&id] = json!({
            "method":"areal/thread/start","operationId":id,"params":{"requestId":id},"admissionState":"accepted","threadId":"original",
            "remote":{"hostId":host.identity.host_id,"devicePeerId":"local-desktop","projectId":"project",
                "method":"session.create","commandId":id,"semanticDigest":storage::digest(br#"{"method":"session.create"}"#)}
        });
        host.journal.native_replace("project", revision, snapshot).await.unwrap();
        let pending = uuid::Uuid::new_v4().to_string();
        let path = wire::operation_path(&host.home, &pending);
        crate::records::write(&path, &json!({"digest":"fixture","receipt":{"method":"project.ensure","projectId":"project","requestId":pending,"state":"admissionUnknown"},"evidence":null})).unwrap();
        let original = local_request(host,&mut local,None,false,request.clone()).await;
        assert_eq!(original["result"]["threadId"],"original","{original}");
        assert_eq!(original["result"]["commandId"],id);
        request["params"]=json!({"firstMessage":{"text":"different"}});
        let conflict = local_request(host,&mut local,None,false,request.clone()).await;
        assert_eq!(conflict["error"]["code"],"COMMAND_CONFLICT","{conflict}");
        request["params"]=json!({});
        for corrupt in [false,true] {
            if corrupt { crate::records::fixture::seed(&path,br#"{"invalid":true}"#,0); }
            request["commandId"]=json!(uuid::Uuid::new_v4().to_string());
            let reply=local_request(host,&mut local,None,false,request.clone()).await;
            assert!(reply["error"].is_object(),"{reply}");
            assert_eq!(reply["error"]["code"],"CORE_UNAVAILABLE","{reply}");
            assert_eq!(reply["error"]["submissionUnknown"],false,"{reply}");
            assert_eq!(host.read_operation(&pending).is_err(),corrupt);
        }
        assert!(host.journal.native_snapshot("project").await.unwrap().1["pending"].as_array().unwrap().is_empty());
    }).await;
}

async fn nsh_control(
    socket: &mut tokio::io::BufReader<tokio::net::UnixStream>,
    method: &str,
    params: Value,
) -> Value {
    wire::write(
        socket.get_mut(),
        &json!({"version":1,"id":"nsh","method":method,"params":params}),
    )
    .await
    .unwrap();
    wire::read(socket).await.unwrap().unwrap()
}

async fn nsh_parent(host: &Host) -> tokio::io::BufReader<tokio::net::UnixStream> {
    let mut socket = tokio::io::BufReader::new(
        tokio::net::UnixStream::connect(&host.identity.socket_path)
            .await
            .unwrap(),
    );
    let hello=nsh_control(&mut socket,"hello",json!({"protocolVersions":[1],"capabilities":["nativeNshDesktopV1"],"authToken":host.token})).await;
    assert!(
        hello["result"]["capabilities"]
            .as_array()
            .unwrap()
            .contains(&json!("nativeNshDesktopV1"))
    );
    socket
}

#[tokio::test(flavor = "current_thread")]
async fn native_nsh_parent_revokes_active_and_unused_tickets() {
    tokio::task::LocalSet::new().run_until(async {
        let f=Fixture::start().await;
        let host=&f.host;
        let args=json!({"expectedGeneration":host.identity.generation});
        assert!(f.local_ticket(NSH_ORIGIN).is_err());
        for explicit in [true,false] {
            let mut parent=nsh_parent(host).await;
            let mut unrelated=nsh_parent(host).await;
            assert!(nsh_control(&mut parent,"web.nativeNshTicket",json!({"expectedGeneration":"old"})).await["error"].is_object());
            let mut issue=async || -> LocalWebTicketResult {
                serde_json::from_value(nsh_control(&mut parent,"web.nativeNshTicket",args.clone()).await["result"].clone()).unwrap()
            };
            let active=issue().await;
            let unused=issue().await;
            assert_eq!(active.origin,NSH_ORIGIN);
            let mut http=connect(&active,&host.loopback.endpoint().unwrap().origin).await;
            write(&mut http, hello(&active)).await;
            closed(&mut http).await;
            let mut ws=browser_socket(&active).await;
            let id=host.loopback.native.borrow().keys().next().unwrap().clone();
            let desktop=host.browsers().client(&id).unwrap().desktop.unwrap();
            assert!(desktop.bound(host,&id));
            assert!(!desktop.local_desktop(host));
            assert!(!desktop.bound(host,"wrong"));
            assert!(nsh_control(&mut unrelated,"web.nativeNshRevoke",args.clone()).await["result"].is_object());
            assert!(desktop.current(host));
            if explicit {
                assert!(nsh_control(&mut parent,"web.nativeNshRevoke",args.clone()).await["result"].is_object());
                assert!(!desktop.current(host));
            } else {
                drop(parent);
            }
            closed(&mut ws).await;
            assert!(!desktop.current(host));
            let mut pending=connect(&unused,NSH_ORIGIN).await;
            write(&mut pending,hello(&unused)).await;
            closed(&mut pending).await;
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn model_pages_are_connection_negotiated_and_work_offline() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        storage::private_dir(&fixture.host.home.join("host/projects")).unwrap();
        let client = fixture.client().await;
        let workspace = fixture.host.home.join("workspace");
        let data_dir = fixture.host.home.join("data");
        for path in [&workspace,&data_dir]{storage::private_dir(path).unwrap();}
        client.register(&uuid::Uuid::new_v4().to_string(),crate::ProjectRegistration{
            project_id:"catalog".into(),workspace,data_dir,source:crate::ProjectSource::Cli,default_binding:false
        }).await.unwrap();
        for enabled in [false,true]{
            let ticket=client.web_ticket(ELECTRON_ORIGIN).await.unwrap();
            let mut socket=connect(&ticket,ELECTRON_ORIGIN).await;
            let mut request=hello(&ticket);
            request["params"]["capabilities"]=if enabled{json!(["gui-read-v1","gui-write-v1","sessionCapabilitiesV1","modelsCatalogV1"])}else{json!(["gui-read-v1","gui-write-v1"])};
            write(&mut socket,request).await;
            let ready=read(&mut socket).await;
            let result=&ready["result"];
            assert_eq!(result["writeMethods"].as_array().unwrap().contains(&json!("project.models.page")),enabled);
            for cap in ["sessionCapabilitiesV1","modelsCatalogV1"]{
                assert_eq!(result["negotiatedCapabilities"].as_array().unwrap().contains(&json!(cap)),enabled);
            }
            let query=|method|json!({"version":1,"id":"models","method":method,"params":{},"context":{"projectId":"catalog"}});
            write(&mut socket,query("project.models")).await;
            let legacy=read(&mut socket).await;
            assert!(legacy["result"]["models"].is_array(),"{legacy}");
            assert!(legacy["result"].get("sessionCapabilities").is_none());
            write(&mut socket,query("project.models.page")).await;
            let page=read(&mut socket).await;
            if enabled {
                let result=&page["result"];
                assert_eq!(result["sessionCapabilities"]["backendId"],"areal-core","{page}");
                assert_eq!(result["sessionCapabilities"]["capabilities"]["resume"],false);
                assert!(result.get("profiles").is_none());
                serde_json::from_value::<protocol::RemoteProjectModelsPageResult>(result.clone()).unwrap();
            } else {
                assert_eq!(page["error"]["code"],"CAPABILITY_UNAVAILABLE");
            }
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn local_send_rejects_before_admission_with_matching_command() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let host = &fixture.host;
        register_runtime_project(host);
        let mut local = super::super::gateway_owner::LocalSession::new(host.clone(), "local".into()).unwrap();
        for code in ["TARGET_CHANGED","INVALID_PARAMS","CAPABILITY_UNAVAILABLE","FORBIDDEN","CORE_UNAVAILABLE"] {
            local.set_adapter_features(code!="CAPABILITY_UNAVAILABLE",false);
            let command = uuid::Uuid::new_v4().to_string();
            let mut raw = json!({"version":1,"id":"send","method":"session.send","commandId":command,
                "context":{"projectId":"project","gatewayGeneration":host.identity.generation,"serviceGeneration":"service","grantRevision":0},
                "params":{"threadId":"t","text":"hello","expectedConfigRevision":1,"capabilitiesRevision":"stale"}});
            if code=="INVALID_PARAMS" { raw["params"]["capabilitiesRevision"]=json!(42); }
            if code=="CORE_UNAVAILABLE" { host.slots.borrow_mut().get_mut("project").unwrap().state="starting".into(); }
            let device=(code=="FORBIDDEN").then_some("revoked");
            let reply=local_request(host,&mut local,device,false,raw.clone()).await;
            assert_eq!(reply["error"]["code"],code,"{reply}");
            assert_eq!(reply["error"]["commandId"],command,"{reply}");
            assert_eq!(reply["error"]["submissionUnknown"],false,"{reply}");
            let (revision, mut snapshot) = host.journal.native_snapshot("project").await.unwrap();
            snapshot["pending"].as_array_mut().unwrap().push(json!({
                "method":"areal/turn/start","operationId":command,"params":{"requestId":command},"nativeDigest":"saved",
                "remote":{"hostId":host.identity.host_id,"devicePeerId":"local-desktop","projectId":"project","method":"session.send","commandId":command}
            }));
            host.journal.native_replace("project",revision,snapshot).await.unwrap();
            let retry=local_request(host,&mut local,device,false,raw).await;
            assert!(retry["error"].is_object(),"{retry}");
            assert_ne!(retry["error"]["submissionUnknown"],false,"{retry}");
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn create_capability_rejection_requires_an_absent_original_command() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        let host = &fixture.host;
        register_runtime_project(host);
        let mut local = super::super::gateway_owner::LocalSession::new(host.clone(), "local".into()).unwrap();
        for code in ["TARGET_CHANGED", "CAPABILITY_UNAVAILABLE"] {
            local.set_adapter_features(code == "TARGET_CHANGED", false);
            let command = uuid::Uuid::new_v4().to_string();
            let raw = json!({"version":1,"id":"create","method":"session.create","commandId":command,
                "context":{"projectId":"project","gatewayGeneration":host.identity.generation,"serviceGeneration":"service","grantRevision":0},
                "params":{"capabilitiesRevision":"stale"}});
            let reply = local_request(host, &mut local, None, false, raw.clone()).await;
            assert_eq!(reply["error"]["code"], code, "{reply}");
            assert_eq!(reply["error"]["commandId"], command, "{reply}");
            assert_eq!(reply["error"]["submissionUnknown"], false, "{reply}");
            let (revision, mut snapshot) = host.journal.native_snapshot("project").await.unwrap();
            snapshot["pending"].as_array_mut().unwrap().push(json!({
                "method":"areal/thread/start","operationId":command,"params":{"requestId":command},
                "remote":{"hostId":host.identity.host_id,"devicePeerId":"local-desktop",
                    "projectId":"project","method":"session.create","commandId":command}
            }));
            host.journal.native_replace("project", revision, snapshot).await.unwrap();
            let repeated = local_request(host, &mut local, None, false, raw).await;
            assert!(repeated["error"].is_object(), "{repeated}");
            assert_ne!(repeated["error"]["submissionUnknown"], false, "{repeated}");
        }
    }).await;
}

#[path = "window_terminal_tests.rs"]
mod window_terminal_tests;

type Control = tokio::io::BufReader<tokio::net::UnixStream>;
async fn v2_parent(host: &Host) -> (Control, String) {
    let mut socket = Control::new(
        tokio::net::UnixStream::connect(&host.identity.socket_path)
            .await
            .unwrap(),
    );
    let response = nsh_control(
        &mut socket,
        "hello",
        json!({"protocolVersions":[1],"capabilities":["nativeDesktopV2"],"authToken":host.token}),
    )
    .await;
    for cap in ["nativeDesktopV2", "surfaceV2", "localDesktop"] {
        assert!(
            response["result"]["capabilities"]
                .as_array()
                .unwrap()
                .contains(&json!(cap))
        );
    }
    (
        socket,
        response["result"]["ownerNonce"]
            .as_str()
            .unwrap()
            .to_owned(),
    )
}
async fn v2_call(socket: &mut Control, host: &Host, method: &str, mut params: Value) -> Value {
    params["expectedGeneration"] = json!(host.identity.generation);
    nsh_control(socket, method, params).await
}
async fn v2_event(socket: &mut Control) -> Value {
    tokio::time::timeout(Duration::from_secs(3), wire::read(socket))
        .await
        .unwrap()
        .unwrap()
        .unwrap()
}

#[tokio::test(flavor = "current_thread")]
async fn native_v2_fanout_resync_notices_and_reconnect() {
    tokio::task::LocalSet::new().run_until(async{
        let f=Fixture::start().await;
        let host=&f.host;
        let (mut a,_)=v2_parent(host).await;
        let (mut b,_)=v2_parent(host).await;
        let (mut writer,_)=v2_parent(host).await;
        let read="host.shellSettings.read";
        let initial=v2_call(&mut a,host,read,json!({})).await;
        assert_eq!(initial["result"]["hardwareAcceleration"],true,"{initial}");
        assert_eq!(v2_call(&mut b,host,read,json!({})).await,initial);
        let mut revision=initial["result"]["revision"].as_u64().unwrap();
        for (key,value) in [("hardwareAcceleration",json!(false)),("httpProxy",json!("http://127.0.0.1:8888"))] {
            let result=v2_call(&mut writer,host,"library.command",json!({"operation":"settings","commandId":uuid::Uuid::new_v4(),"key":key,"value":value})).await;
            assert!(result["result"].is_object(),"{result}");
            let event=v2_event(&mut a).await;
            assert_eq!(event,v2_event(&mut b).await);
            revision+=1;
            assert_eq!(event["method"],"host.shellSettings.changed");
            assert_eq!(event["params"]["revision"],revision);
            assert_eq!(event["params"]["hardwareAcceleration"],false);
            if key=="httpProxy" {assert!(event["params"]["networkSettings"]["httpProxy"].as_str().unwrap().contains("8888"));}
        }
        register_runtime_project(host);
        let notify=||host.schedules.connections.frontend_notice(host,"project",&json!({"method":"areal/owner/invalidated","params":{"generation":"g","sequence":1,"changedTasks":[],"changedThreads":[],"facts":[{"kind":"taskCompleted","taskId":"task","runId":"run","objectivePreview":"done"}]}}));
        notify();
        let event=v2_event(&mut a).await;
        assert_eq!(event,v2_event(&mut b).await);
        assert_eq!(event["method"],"host.notice");
        assert_eq!(event["params"]["notice"]["taskId"],"task");
        for _ in 0..70 {notify();}
        let event=v2_event(&mut a).await;
        assert_eq!(event["params"]["resync"],true);
        assert_eq!(event["params"]["revision"],revision);
        drop(b);
        let (mut c,_)=v2_parent(host).await;
        assert_eq!(v2_call(&mut c,host,read,json!({})).await["result"]["revision"],revision);
        let changed=v2_call(&mut writer,host,"library.command",json!({"operation":"settings","commandId":uuid::Uuid::new_v4(),"key":"hardwareAcceleration","value":false})).await;
        assert!(changed["result"].is_object(),"{changed}");
        let saved:Value=storage::read(&host.home.join("workbench/native/library.json")).unwrap();
        assert_eq!(saved["settings"]["hardwareAcceleration"],false);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn native_v2_authorization_overlay_and_disconnect() {
    tokio::task::LocalSet::new().run_until(async{
        let f=Fixture::start().await;
        let host=&f.host;
        let mut bad=Control::new(tokio::net::UnixStream::connect(&host.identity.socket_path).await.unwrap());
        wire::write(bad.get_mut(),&json!({"version":1,"id":"unauthorized","method":"hello","params":{"authToken":"incorrect","capabilities":["nativeDesktopV2"],"protocolVersions":[1]}})).await.unwrap();
        assert!(wire::read(&mut bad).await.unwrap().is_none());
        assert!(super::super::authorize_uid(unsafe{libc::geteuid()}.wrapping_add(1)).is_err());
        let (mut a,nonce)=v2_parent(host).await;
        let (mut b,other)=v2_parent(host).await;
        assert!(nsh_control(&mut a,"host.shellSettings.read",json!({"expectedGeneration":"old"})).await["error"].is_object());
        for method in ["providers.revealKey","web.ticket","lifecycle.read"]{
            assert_eq!(v2_call(&mut a,host,method,json!({"ownerNonce":other})).await["error"]["code"],"FORBIDDEN");
        }
        let snapshot=v2_call(&mut a,host,"lifecycle.read",json!({"ownerNonce":nonce,"operation":"snapshot"})).await;
        assert!(snapshot["result"]["desktopGeneration"].is_string(),"{snapshot}");
        let unrelated=v2_call(&mut b,host,"lifecycle.read",json!({"ownerNonce":other,"operation":"read","desktopGeneration":snapshot["result"]["desktopGeneration"],"requestId":uuid::Uuid::new_v4()})).await;
        assert_eq!(unrelated["error"]["code"],"FORBIDDEN");
        std::fs::write(host.home.join("config.toml"),r#"schema_version=1
[model]
catalog_version=1
provider="ordinary"
name="fixture"
[model.providers.ordinary]
name="ordinary"
endpoint="http://127.0.0.1:1/v1/chat/completions"
protocol="chat-completions"
api_key_env="FIXTURE_MODEL_API_KEY"
models=[{id="fixture",enabled=true}]
[trajectory]
headers_env="FIXTURE_FEEDBACK_HEADERS"
"#).unwrap();
        let names=v2_call(&mut a,host,"host.sessionEnv.names",json!({})).await;
        assert_eq!(names["result"]["names"],json!(["FIXTURE_FEEDBACK_HEADERS","FIXTURE_MODEL_API_KEY"]),"{names}");
        let replace="host.sessionEnv.replace";
        for name in ["AREAL_CREDENTIAL_saved","HOME","UNDECLARED"]{
            assert_eq!(v2_call(&mut a,host,replace,json!({"credentials":{(name):"forbidden"}})).await["error"]["code"],"INVALID_PARAMS");
        }
        let env=json!({"credentials":{"FIXTURE_MODEL_API_KEY":"isolated-session-secret","FIXTURE_FEEDBACK_HEADERS":"session-headers"}});
        assert_eq!(v2_call(&mut a,host,replace,env).await["result"]["accepted"],true);
        let second=json!({"credentials":{"FIXTURE_MODEL_API_KEY":"second-parent-secret"}});
        assert_eq!(v2_call(&mut b,host,replace,second).await["result"]["accepted"],true);
        let wb=&host.gateway.workbench;
        let source=&host.identity.host_id;
        assert_eq!(wb.environment_credentials(source)["FIXTURE_MODEL_API_KEY"],"isolated-session-secret");
        assert_eq!(wb.environment_credentials(source)["FIXTURE_FEEDBACK_HEADERS"],"session-headers");
        assert!(wb.environment_credentials("other").is_empty());
        let stale=v2_call(&mut a,host,"providers.revealKey",json!({"ownerNonce":nonce,"id":"ordinary","expectedRevision":"stale"})).await;
        assert_eq!(stale["error"]["code"],"TARGET_CHANGED","{stale}");
        drop(a);
        tokio::time::timeout(Duration::from_secs(2),async{while wb.desktop.parent(&nonce){tokio::task::yield_now().await;}}).await.unwrap();
        assert_eq!(wb.environment_credentials(source),std::collections::BTreeMap::from([("FIXTURE_MODEL_API_KEY".into(),"second-parent-secret".into())]));
        drop(b);
        tokio::time::timeout(Duration::from_secs(2),async{while wb.desktop.parent(&other){tokio::task::yield_now().await;}}).await.unwrap();
        assert!(wb.environment_credentials(source).is_empty());
        fn check(path:&Path){
            for entry in std::fs::read_dir(path).unwrap(){
                let path=entry.unwrap().path();
                if path.is_dir(){check(&path);}else if path.is_file(){
                    let data=std::fs::read(path).unwrap();
                    for secret in ["isolated-session-secret","session-headers","second-parent-secret"]{
                        assert!(!data.windows(secret.len()).any(|v| v==secret.as_bytes()));
                    }
                }
            }
        }
        check(&host.home);
    }).await;
}

#[test]
fn native_and_loopback_dispatch_tables_cover_declared_methods() {
    use crate::server::{NATIVE_METHODS, workbench_route};
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-host-protocol-v1.json")).unwrap();
    let methods = &schema["x-current"];
    let native = methods["local"]["methods"]
        .as_object()
        .unwrap()
        .iter()
        .filter(|(_, entry)| entry["source"] == "core/host/src/native_desktop.rs")
        .map(|(name, _)| name.as_str())
        .collect::<std::collections::BTreeSet<_>>();
    assert_eq!(native, NATIVE_METHODS.iter().copied().collect());
    for name in native {
        if let Some(op) = name.strip_prefix("side.") {
            assert_eq!(
                crate::server::native_desktop::translated_operation(name),
                Some(op)
            );
        }
        let local = &methods["local"]["methods"][name];
        let loopback = &methods["loopback"]["methods"][name];
        assert_eq!(METHODS.contains(&name), loopback.is_object(), "{name}");
        if loopback.is_object() && !name.starts_with("web.") {
            assert_eq!(loopback["request"], local["request"], "{name}");
        }
        if !workbench_route::METHODS.contains(&name)
            || matches!(name, "analytics.read" | "worktree.project.add")
        {
            continue;
        }
        // 使用原生示例，按网关的实际转发形状校验工作台判别字段。
        let key = local["request"]
            .as_str()
            .unwrap()
            .strip_prefix("#/$defs/")
            .unwrap();
        let mut request = schema["$defs"][key]["examples"][0].clone();
        request.as_object_mut().unwrap().remove("version");
        let params = request["params"].as_object_mut().unwrap();
        params.remove("expectedGeneration");
        params.insert("sourceId".into(), json!("host"));
        if let Some(id) = params.remove("commandId") {
            request["commandId"] = id;
        }
        let params = if name.ends_with(".read") {
            workbench_route::read_params(name, &request)
        } else {
            workbench_route::command_params("local-desktop", name, &request)
                .map(|(params, _)| params)
        }
        .unwrap_or_else(|e| panic!("{name}: {e:#}"));
        assert_eq!(
            params["operation"], request["params"]["operation"],
            "{name}"
        );
    }
    for &name in WRITE_METHODS
        .iter()
        .chain(BROWSER_WRITES)
        .chain(CATALOG_METHODS)
    {
        assert!(request_lane(name, &json!({})).is_some(), "{name}");
    }
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_loopback_requires_negotiation_and_reads_precancel_offline() {
    tokio::task::LocalSet::new()
        .run_until(run_deferred_loopback_requires_negotiation_and_reads_precancel_offline())
        .await;
}
async fn run_deferred_loopback_requires_negotiation_and_reads_precancel_offline() {
    let fixture = Fixture::start().await;
    let host = &fixture.host;
    register_runtime_project(host);
    let cold = host
        .install_live_ensure("project", &uuid::Uuid::new_v4().to_string())
        .unwrap();
    let cli = fixture.client().await;
    let mut unnegotiated = Vec::new();
    for (enabled, offered) in [(false, true), (true, false), (true, true)] {
        host.gateway.disable_deferred.set(!enabled);
        let ticket = cli.web_ticket(ELECTRON_ORIGIN).await.unwrap();
        let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
        let mut request = hello(&ticket);
        request["params"]["capabilities"] = if offered {
            json!(["gui-read-v1", "gui-write-v1", "deferredSendV1"])
        } else {
            json!(["gui-read-v1", "gui-write-v1"])
        };
        write(&mut socket, request).await;
        let ready = read(&mut socket).await;
        let negotiated = enabled && offered;
        assert_eq!(
            ready["result"]["negotiatedCapabilities"]
                .as_array()
                .unwrap()
                .contains(&json!("deferredSendV1")),
            negotiated
        );
        let mut sequence = 0;
        let command = uuid::Uuid::new_v4();
        for method in ["session.sendDeferred", "command.cancel"] {
            assert_eq!(
                ready["result"]["writeMethods"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(method)),
                negotiated
            );
            if negotiated {
                let fresh = uuid::Uuid::new_v4();
                write(&mut socket,json!({"version":1,"id":"invalid","method":method,"commandId":fresh,"context":{"projectId":"project"},"params":{}})).await;
                let invalid = read(&mut socket).await;
                assert_eq!(invalid["error"]["code"], "INVALID_PARAMS", "{invalid}");
                assert_eq!(invalid["error"]["commandId"], json!(fresh));
                assert_eq!(invalid["error"]["submissionUnknown"], false);
            }
            let params = if method == "command.cancel" {
                json!({"executionProjectId":"project","threadId":"thread"})
            } else {
                json!({"executionProjectId":"project","threadId":"thread","text":"local","expectedConfigRevision":0,"draftRevision":1})
            };
            write(&mut socket,json!({"version":1,"id":"mutate","method":method,"commandId":command,"context":{"projectId":"project"},"params":params})).await;
            let mut phases = if !negotiated {
                vec![]
            } else if method == "command.cancel" {
                vec!["cancelled"]
            } else {
                vec!["preparing", "stored"]
            };
            let mut response = None;
            while response.is_none() || !phases.is_empty() {
                let frame = read(&mut socket).await;
                if frame["id"] == "mutate" {
                    assert!(response.replace(frame).is_none());
                    continue;
                }
                let _: areal_protocol::host::LoopbackNotification =
                    serde_json::from_value(frame.clone()).unwrap();
                let receipt = &frame["params"]["receipt"];
                assert_eq!(
                    frame,
                    json!({"version":1,"method":"command.updated","params":{"event":"command.updated","receipt":receipt}})
                );
                assert_eq!(receipt["commandId"], json!(command));
                assert_eq!(receipt["preparationPhase"], phases.pop().unwrap());
                let next = receipt["receiptSequence"].as_u64().unwrap();
                assert!(next > sequence);
                sequence = next;
            }
            let reply = response.unwrap();
            if !negotiated {
                assert_eq!(reply["error"]["code"], "CAPABILITY_UNAVAILABLE", "{reply}");
                assert_eq!(reply["error"]["commandId"], json!(command));
                assert_eq!(reply["error"]["submissionUnknown"], false);
                assert!(!host.journal.deferred_demand(None));
            } else if method == "command.cancel" {
                assert_eq!(reply["result"]["outcome"], "cancelled", "{reply}");
            } else {
                assert_eq!(reply["result"]["preparationPhase"], "stored", "{reply}");
            }
        }
        if negotiated {
            write(&mut socket,json!({"version":1,"id":"duplicate","method":"session.sendDeferred","commandId":command,"context":{"projectId":"project"},"params":{}})).await;
            let duplicate = read(&mut socket).await;
            assert_eq!(duplicate["error"]["code"], "INVALID_PARAMS");
            assert_eq!(duplicate["error"]["commandId"], json!(command));
            assert_eq!(duplicate["error"]["submissionUnknown"], true);
            write(&mut socket,json!({"version":1,"id":"lookup","method":"command.read","context":{"projectId":"project"},"params":{"commandId":command}})).await;
            let reply = read(&mut socket).await;
            assert_eq!(reply["result"]["preparationPhase"], "cancelled", "{reply}");
        } else {
            unnegotiated.push(socket);
        }
    }
    for mut socket in unnegotiated {
        write(&mut socket,json!({"version":1,"id":"barrier","method":"command.read","context":{"projectId":"project"},"params":{"commandId":uuid::Uuid::new_v4()}})).await;
        assert_eq!(read(&mut socket).await["id"], "barrier");
    }
    drop(cold);
}

#[tokio::test(flavor = "current_thread")]
async fn deferred_loopback_stores_and_cancels_during_activation() {
    tokio::task::LocalSet::new()
        .run_until(deferred_during_activation())
        .await;
}

async fn deferred_during_activation() {
    let fixture = Fixture::start().await;
    let host = &fixture.host;
    register_runtime_project(host);
    let cold = host
        .install_live_ensure("project", &uuid::Uuid::new_v4().to_string())
        .unwrap();
    let cli = fixture.client().await;
    let ticket = cli.web_ticket(ELECTRON_ORIGIN).await.unwrap();
    let mut socket = connect(&ticket, ELECTRON_ORIGIN).await;
    let mut request = hello(&ticket);
    request["params"]["capabilities"] = json!(["gui-read-v1", "gui-write-v1", "deferredSendV1"]);
    write(&mut socket, request).await;
    assert_eq!(read(&mut socket).await["id"], "hello");
    let context = json!({"projectId":"project"});
    write(&mut socket, json!({"version":1,"id":"activate","method":"project.activate","context":context,"params":{}})).await;
    // 确认同连接的激活已在等待这次启动，再发送。保持启动未完成直到取消落盘。
    tokio::time::timeout(Duration::from_secs(2), async {
        while cold.entry.done.receiver_count() == 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("activation did not join the in-flight ensure");
    let command = uuid::Uuid::new_v4();
    let target = json!({"executionProjectId":"project","threadId":"thread"});
    let mut params = target.clone();
    params["text"] = json!("cold");
    params["expectedConfigRevision"] = json!(0);
    params["draftRevision"] = json!(1);
    let started = std::time::Instant::now();
    write(&mut socket, json!({"version":1,"id":"send","method":"session.sendDeferred","commandId":command,"context":context,"params":params})).await;
    let stored = tokio::time::timeout(
        Duration::from_millis(100),
        next_mutation_reply(&mut socket, "send"),
    )
    .await
    .expect("deferred storage blocked by project.activate");
    eprintln!("stored during project.activate in {:?}", started.elapsed());
    assert_eq!(stored["preparationPhase"], "stored");
    assert_eq!(stored["commandId"], json!(command));
    write(&mut socket, json!({"version":1,"id":"cancel","method":"command.cancel","commandId":command,"context":context,"params":target})).await;
    let cancelled = next_mutation_reply(&mut socket, "cancel").await;
    assert_eq!(cancelled["outcome"], "cancelled");
    assert!(cold.entry.done.receiver_count() > 0);

    // 普通写入仍等激活，后续待发送不能插队。计入激活后，第一个超额请求必须被拒绝。
    for index in 1..=MAX_PENDING_COMMANDS {
        let method = if index == 1 {
            "session.send"
        } else {
            "session.sendDeferred"
        };
        write(&mut socket, json!({"version":1,"id":index.to_string(),"method":method,"context":context,"params":{}})).await;
    }
    loop {
        let frame = read(&mut socket).await;
        if frame["method"] != "command.updated" {
            assert_eq!(frame["id"], MAX_PENDING_COMMANDS.to_string(), "{frame}");
            assert_eq!(frame["error"]["reason"], "commandQueueFull");
            break;
        }
    }
}

async fn next_mutation_reply(socket: &mut ClientSocket, id: &str) -> Value {
    loop {
        let frame = read(socket).await;
        if frame["method"] != "command.updated" {
            assert_eq!(frame["id"], id, "{frame}");
            assert!(frame.get("error").is_none(), "{frame}");
            return frame["result"].clone();
        }
    }
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_disabled_offer_is_inert_and_does_not_disconnect() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let ticket = fixture.local_ticket("areal-ui://app").unwrap();
            let mut socket = connect(&ticket, &ticket.origin).await;
            let mut offer = hello(&ticket);
            offer["params"]["capabilities"] = json!(["gui-read-v1", "gui-write-v1", "swarmV1"]);
            write(&mut socket, offer).await;
            let ready = read(&mut socket).await;
            assert!(
                !ready["result"]["negotiatedCapabilities"]
                    .as_array()
                    .unwrap()
                    .contains(&json!("swarmV1"))
            );
            for method in ["swarm.open", "swarm.read", "swarm.subscribe"] {
                write(
                    &mut socket,
                    json!({"version":1,"id":method,"method":method,"params":{}}),
                )
                .await;
                let reply = read(&mut socket).await;
                assert_eq!(reply["id"], method);
                assert_eq!(reply["error"]["code"], "CAPABILITY_UNAVAILABLE");
            }
            write(
                &mut socket,
                json!({"version":1,"id":"status","method":"host.status","params":{}}),
            )
            .await;
            assert!(read(&mut socket).await["result"].is_object());
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_loopback_requires_submit_even_with_a_writable_browser_session() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            fixture.host.gateway.enable_swarm.set(true);
            let endpoint = fixture.host.loopback.endpoint().unwrap();
            for (scope, omitted) in [
                ("desktop", None),
                ("observe", None),
                ("approve", None),
                ("manage", None),
                ("submit", None),
                ("desktop", Some("gui-write-v1")),
                ("submit", Some("gui-write-v1")),
                ("desktop", Some("gui-read-v1")),
                ("desktop", Some("swarmV1")),
            ] {
                let ticket = if scope == "desktop" {
                    fixture.local_ticket("areal-ui://app").unwrap()
                } else {
                    let key = browser_key();
                    let (_, pending) = browser_post(
                        &endpoint,
                        &endpoint.origin,
                        "challenge",
                        browser_params(&key),
                    )
                    .await;
                    let mut scopes = vec!["observe"];
                    if scope != "observe" {
                        scopes.push(scope);
                    }
                    fixture
                        .client()
                        .await
                        .approve_browser_with_scopes(
                            pending["requestId"].as_str().unwrap(),
                            &scopes,
                        )
                        .await
                        .unwrap();
                    browser_ticket(&fixture, &key).await
                };
                let mut socket = connect(&ticket, &ticket.origin).await;
                let mut offer = hello(&ticket);
                let capabilities = ["gui-read-v1", "gui-write-v1", "swarmV1"]
                    .into_iter()
                    .filter(|name| Some(*name) != omitted)
                    .collect::<Vec<_>>();
                offer["params"]["capabilities"] = json!(capabilities);
                write(&mut socket, offer).await;
                let reply = read(&mut socket).await;
                let ready = &reply["result"];
                let negotiated = !matches!(omitted, Some("swarmV1" | "gui-read-v1"));
                let writable = matches!(scope, "desktop" | "submit")
                    && !matches!(omitted, Some("gui-read-v1" | "gui-write-v1"));
                assert_eq!(
                    ready["negotiatedCapabilities"]
                        .as_array()
                        .is_some_and(|caps| caps.contains(&json!("swarmV1"))),
                    negotiated
                );
                if omitted == Some("gui-read-v1") {
                    assert_eq!(ready["methods"], json!(["host.status"]));
                }
                if !writable {
                    assert!(
                        ready.get("writeMethods").is_none()
                            || matches!(scope, "approve" | "manage")
                    );
                }
                for method in swarm::WRITES.iter().copied().chain(swarm::reads()) {
                    let mutation = swarm::WRITES.contains(&method);
                    assert_eq!(
                        ready["methods"]
                            .as_array()
                            .unwrap()
                            .contains(&json!(method)),
                        negotiated && !mutation
                    );
                    assert_eq!(
                        ready["writeMethods"]
                            .as_array()
                            .is_some_and(|ms| ms.contains(&json!(method))),
                        negotiated && mutation && writable
                    );
                    write(
                        &mut socket,
                        json!({"version":1,"id":method,"method":method,"params":{}}),
                    )
                    .await;
                    let response = read(&mut socket).await;
                    assert_eq!(response["id"], method);
                    let error = &response["error"];
                    assert!(error.get("reason").is_none());
                    if mutation && !writable {
                        assert_eq!(error["code"], "FORBIDDEN", "{scope} {method}");
                    } else if negotiated {
                        assert_eq!(error["code"], "INVALID_PARAMS", "{method} {error}");
                    } else {
                        assert_eq!(error["code"], "CAPABILITY_UNAVAILABLE");
                        assert_eq!(error["message"], "Swarm capability not negotiated");
                    }
                }
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_unix_requires_an_offer_and_routes_all_twelve_methods() {
    tokio::task::LocalSet::new().run_until(async {
        let fixture = Fixture::start().await;
        for (enabled, offered) in [(false,true),(true,false),(true,true)] {
            fixture.host.gateway.enable_swarm.set(enabled);
            let stream = tokio::net::UnixStream::connect(&fixture.host.identity.socket_path).await.unwrap();
            let mut socket = tokio::io::BufReader::new(stream);
            let capabilities = if offered {vec!["swarmV1"]} else {vec![]};
            wire::write(socket.get_mut(),&json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":capabilities,"authToken":fixture.host.token}})).await.unwrap();
            let ready = wire::read(&mut socket).await.unwrap().unwrap();
            assert_eq!(ready["result"]["capabilities"].as_array().unwrap().contains(&json!("swarmV1")),enabled && offered);
            for method in swarm::WRITES.iter().copied().chain(swarm::reads()) {
                wire::write(socket.get_mut(),&json!({"version":1,"id":method,"method":method,"params":{}})).await.unwrap();
                let reply = wire::read(&mut socket).await.unwrap().unwrap();
                assert_eq!(reply["id"],method);
                assert_eq!(reply["error"]["code"],if enabled && offered {"INVALID_PARAMS"} else {"CAPABILITY_UNAVAILABLE"});
                assert_eq!(reply["error"]["message"].as_str().unwrap().contains("Swarm capability not negotiated"),!(enabled && offered));
            }
        }
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_loopback_rejects_invalid_ids_without_echoing_them() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            for id in [
                None,
                Some(json!("")),
                Some(json!({})),
                Some(json!("界".repeat(22))),
            ] {
                let ticket = fixture.local_ticket("areal-ui://app").unwrap();
                let mut socket = authenticate(&ticket).await;
                let mut request = json!({"version":1,"method":"swarm.read","params":{}});
                if let Some(id) = id {
                    request["id"] = id;
                }
                write(&mut socket, request).await;
                closed(&mut socket).await;
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_loopback_checks_closed_envelope_before_permissions() {
    tokio::task::LocalSet::new()
        .run_until(async {
            let fixture = Fixture::start().await;
            let ticket = fixture.local_ticket("areal-ui://app").unwrap();
            let mut socket = authenticate(&ticket).await;
            let id = "x".repeat(64);
            for (field, value, expected) in [
                ("version", json!(2), "unsupportedVersion"),
                ("context", json!({}), "INVALID_PARAMS"),
                ("commandId", json!("c"), "INVALID_PARAMS"),
                ("extra", json!(true), "INVALID_PARAMS"),
                ("params", Value::Null, "INVALID_PARAMS"),
                ("params", json!([]), "INVALID_PARAMS"),
                ("params", json!({}), "FORBIDDEN"),
            ] {
                let mut request = json!({"version":1,"id":id,"method":"swarm.open","params":{}});
                request[field] = value;
                write(&mut socket, request).await;
                let reply = read(&mut socket).await;
                assert_eq!(reply["id"], id);
                assert_eq!(reply["error"]["code"], expected, "{field}");
            }
        })
        .await;
}

#[tokio::test(flavor = "current_thread")]
async fn swarm_unix_unsubscribe_is_idempotent_after_negotiation() {
    tokio::task::LocalSet::new().run_until(async {
 let fixture=Fixture::start().await;
 fixture.host.gateway.enable_swarm.set(true);
 let stream=tokio::net::UnixStream::connect(&fixture.host.identity.socket_path).await.unwrap();
 let mut socket=tokio::io::BufReader::new(stream);
 wire::write(socket.get_mut(),&json!({"version":1,"id":"hello","method":"hello","params":{"protocolVersions":[1],"capabilities":["swarmV1"],"authToken":fixture.host.token}})).await.unwrap();
 wire::read(&mut socket).await.unwrap().unwrap();
 for id in ["first","second"] {
 wire::write(socket.get_mut(),&json!({"version":1,"id":id,"method":"swarm.unsubscribe","params":{"subscriptionId":"gone"}})).await.unwrap();
 let reply=wire::read(&mut socket).await.unwrap().unwrap();
 assert_eq!(reply["result"]["closed"],true,"{reply}");
 }
 }).await;
}
