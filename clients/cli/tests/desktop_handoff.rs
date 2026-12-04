use areal_local_service::storage;
use fs2::FileExt;
use serde_json::{Value, json};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::Path,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixListener,
};
use uuid::Uuid;

async fn advance(home: &Path, input: Value) -> Value {
    let output = tokio::process::Command::new(env!("CARGO_BIN_EXE_areal"))
        .env("AREAL_HARNESS_HOME", home)
        .env("AREAL_HARNESS_SERVICE_HOME", home)
        .args([
            "host",
            "handoff",
            "advance",
            "--input",
            &input.to_string(),
            "--deadline-ms",
            "5000",
            "--json",
        ])
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}
#[derive(Default)]
struct Peer {
    calls: Vec<String>,
    version: String,
    capabilities: Vec<String>,
    receipt: Option<Value>,
    ids: Vec<String>,
}
#[tokio::test]
async fn authenticated_peer_loses_stop_response_and_only_original_id_can_be_queried() {
    let root = tempfile::tempdir_in("/tmp").unwrap();
    let home = root.path().canonicalize().unwrap();
    storage::prepare_host_home(&home).unwrap();
    let dir = home.join("host");
    storage::private_dir(&dir).unwrap();
    let socket = storage::control_socket(&dir).unwrap();
    let listener = UnixListener::bind(&socket).unwrap();
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
    let life = storage::open_private(&home.join("host.lock"), true).unwrap();
    life.try_lock_exclusive().unwrap();
    let host_id = Uuid::new_v4().to_string();
    let generation = Uuid::new_v4().to_string();
    let descriptor = json!({"version":1,"hostId":host_id,"generation":generation,"pid":std::process::id(),"socketPath":socket,"authFile":dir.join("auth.json"),"executableVersion":"0.1.0"});
    storage::write(&dir.join("host.json"), &descriptor).unwrap();
    storage::write(&dir.join("auth.json"), &"private-fixture").unwrap();
    let peer = Arc::new(Mutex::new(Peer {
        version: "9.0.0".into(),
        ..Default::default()
    }));
    let shared = peer.clone();
    let server = tokio::spawn(async move {
        loop {
            let (stream, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            while reader.read_line(&mut line).await.unwrap() > 0 {
                let q: Value = serde_json::from_str(&line).unwrap();
                line.clear();
                let method = q["method"].as_str().unwrap();
                let answer = {
                    let mut p = shared.lock().unwrap();
                    p.calls.push(method.into());
                    match method {
                        "hello" => {
                            assert_eq!(q["params"]["authToken"], "private-fixture");
                            json!({"version":1,"hostId":host_id,"generation":generation,"executableVersion":p.version,"capabilities":p.capabilities})
                        }
                        "host.stopState" => {
                            json!({"hostId":host_id,"generation":generation,"state":"attachable"})
                        }
                        "host.stop" => {
                            let record: Value =
                                storage::read(&dir.join("desktop-upgrade.json")).unwrap();
                            assert_eq!(record["active"]["stopRequestId"], q["params"]["requestId"]);
                            assert_eq!(q["params"]["expectedGeneration"], generation);
                            assert_eq!(q["params"]["strategy"], "cancel");
                            let transaction =
                                storage::open_private(&dir.join("desktop-upgrade.lock"), false)
                                    .unwrap();
                            transaction.try_lock_exclusive().unwrap();
                            p.ids
                                .push(q["params"]["requestId"].as_str().unwrap().into());
                            break;
                        }
                        "host.operation" => {
                            assert_eq!(
                                Some(q["params"]["requestId"].as_str().unwrap()),
                                p.ids.first().map(String::as_str)
                            );
                            json!({"operation":p.receipt})
                        }
                        _ => panic!("unexpected request {method}"),
                    }
                };
                let mut bytes =
                    serde_json::to_vec(&json!({"version":1,"id":q["id"],"result":answer})).unwrap();
                bytes.push(b'\n');
                reader.get_mut().write_all(&bytes).await.unwrap();
            }
        }
    });
    let options = json!({"buildIdentity":"desktop","strategy":"cancel"});
    assert_eq!(
        advance(&home, options.clone()).await["code"],
        "DESKTOP_HANDOFF_DOWNGRADE"
    );
    {
        let mut p = peer.lock().unwrap();
        p.version = "0.1.0".into();
        p.capabilities = vec!["stopStateV1".into()];
    }
    assert_eq!(
        advance(&home, options.clone()).await["code"],
        "DESKTOP_HANDOFF_CAPABILITY"
    );
    peer.lock()
        .unwrap()
        .capabilities
        .push("stopOperations".into());
    let first = advance(&home, options.clone()).await;
    assert_eq!(first["reason"], "admissionUnknown", "{first}");
    let id = first["operation"]["requestId"].clone();
    assert!(id.is_string());
    for state in [
        "admissionUnknown",
        "acceptedPending",
        "partial",
        "settlementIncomplete",
    ] {
        let mut receipt = first["operation"].clone();
        receipt["version"] = json!(1);
        receipt["strategy"] = json!("cancel");
        receipt["state"] = json!(state);
        receipt["projects"] = json!([]);
        peer.lock().unwrap().receipt = Some(receipt);
        let result = advance(&home, options.clone()).await;
        assert_eq!(result["status"], "reconcile");
        assert_eq!(result["reason"], state);
        assert_eq!(result["operation"]["requestId"], id);
    }
    assert_eq!(peer.lock().unwrap().ids.len(), 1);
    server.abort();
    let _ = server.await;
}

#[tokio::test]
async fn live_lock_with_a_missing_socket_and_an_unresponsive_socket_never_authorize_launch() {
    let root = tempfile::tempdir_in("/tmp").unwrap();
    let home = storage::prepare_host_home(root.path()).unwrap();
    let dir = home.join("host");
    storage::private_dir(&dir).unwrap();
    let life = storage::open_private(&home.join("host.lock"), true).unwrap();
    life.try_lock_exclusive().unwrap();
    let options = json!({"buildIdentity":"locked"});
    assert_eq!(
        advance(&home, options.clone()).await["code"],
        "DESKTOP_HANDOFF_HOST_ALIVE"
    );
    let socket = storage::control_socket(&dir).unwrap();
    let _unresponsive = UnixListener::bind(&socket).unwrap();
    fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
    storage::write(&dir.join("auth.json"), &"local-fixture").unwrap();
    storage::write(&dir.join("host.json"),&json!({"version":1,"pid":1,"generation":Uuid::new_v4(),"hostId":Uuid::new_v4(),"executableVersion":"0.1.0","authFile":dir.join("auth.json"),"socketPath":socket})).unwrap();
    let result = tokio::time::timeout(std::time::Duration::from_secs(9), advance(&home, options))
        .await
        .unwrap();
    assert_eq!(result["code"], "DESKTOP_HANDOFF_DEADLINE");
    assert!(!dir.join("desktop-upgrade.json").exists());
}
