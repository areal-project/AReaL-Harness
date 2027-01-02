use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test(flavor = "current_thread")]
async fn provider_azure_discovery_retries_with_version_and_probes_the_selected_model() {
    tokio::task::LocalSet::new().run_until(async {
        let temp = tempfile::tempdir().unwrap();
        let root=temp.path().canonicalize().unwrap();
        let (host,mut save)=credential_save_fixture(&root,crate::vault::Vault::isolated_files(&root.join("home"))).await;
        let listener=tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base=format!("http://{}/openai/deployments/testing/",listener.local_addr().unwrap());
        let server=tokio::task::spawn_local(async move {
            for (path,status,kind,body) in [
                ("GET /openai/models",404,"application/json",String::new()),
                ("GET /openai/v1/models",200,"application/json",json!({"data":(0..520).map(|i|json!({"id":format!("model-{i}")})).collect::<Vec<_>>(),"padding":"x".repeat(1100000)}).to_string()),
                ("POST /openai/deployments/testing/responses",200,"text/event-stream","data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n".to_owned())
            ] {
                let (mut stream,_)=listener.accept().await.unwrap();
                let mut head=read_provider_http_head(&mut stream).await;
                let header=String::from_utf8(head.clone()).unwrap().to_ascii_lowercase();
                assert!(header.starts_with(&format!("{path}?api-version=2024-08-01-preview HTTP/1.1").to_ascii_lowercase()));
                assert!(header.contains("api-key: synthetic-rejected-provider-key"));
                assert!(!header.contains("authorization:"));
                if path.starts_with("POST") {
                    let start=header.find("\r\n\r\n").unwrap()+4;
                    let len=header.lines().find_map(|line|line.strip_prefix("content-length: ")).unwrap().parse::<usize>().unwrap();
                    let read=head.len();head.resize(start+len,0);stream.read_exact(&mut head[read..]).await.unwrap();
                    assert_eq!(serde_json::from_slice::<Value>(&head[start..]).unwrap()["model"],"chosen");
                }
                stream.write_all(format!("HTTP/1.1 {status} test\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).as_bytes()).await.unwrap();
            }
        });
        save["params"]["provider"]=json!({"name":"Azure","protocol":"responses","baseUrl":base,"apiKeyHeader":"api-key","apiVersion":"2024-08-01-preview","models":[{"id":"first"},{"id":"chosen"}]});
        let saved=backend_command(&host,"local-desktop",&save).await.unwrap();
        let row=&saved["receipt"]["data"][0];
        assert_eq!(row["connection"]["definitionId"],"azure-openai");
        let mut request=json!({"method":"providers.command","commandId":uuid::Uuid::new_v4(),"params":{"sourceId":save["params"]["sourceId"],"operation":"discover","id":row["id"]}});
        let result=backend_command(&host,"local-desktop",&request).await.unwrap();
        assert_eq!(result["receipt"]["models"].as_array().unwrap().len(),512);
        assert_eq!(result["receipt"]["models"][511],"model-511");
        request["commandId"]=json!(uuid::Uuid::new_v4());request["params"]["operation"]=json!("probe");request["params"]["modelId"]=json!("chosen");
        let result=backend_command(&host,"local-desktop",&request).await.unwrap();
        assert!(result["receipt"]["latencyMs"].is_u64());assert_eq!(result["receipt"]["state"],"connected");
        server.await.unwrap();
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn provider_import_checks_local_authority_and_keeps_keys_out_of_receipts() {
    tokio::task::LocalSet::new().run_until(async {
        let temp=tempfile::tempdir().unwrap();let root=temp.path().canonicalize().unwrap();
        let (host,save)=credential_save_fixture(&root,crate::vault::Vault::new(&root.join("home"))).await;
        let dir=root.join(".codex");std::fs::create_dir(&dir).unwrap();
        let key="synthetic-import-key";
        std::fs::write(dir.join("auth.json"),json!({"OPENAI_API_KEY":key}).to_string()).unwrap();
        let source=&save["params"]["sourceId"];
        let read=json!({"method":"providers.read","params":{"operation":"detectLocal","sourceId":source}});
        let remote=backend_read(&host,"browser-fixture",&read).await.unwrap();assert_eq!(remote["localSources"],json!([]));
        let request=json!({"method":"providers.command","commandId":uuid::Uuid::new_v4(),"params":{"operation":"importLocalSource","sourceId":source,"expectedRevision":save["params"]["expectedRevision"],"localSource":"codex-cli"}});
        assert_eq!(backend_command(&host,"browser-fixture",&request).await.unwrap_err().to_string(),"FORBIDDEN");
        let saved=backend_command(&host,"local-desktop",&request).await.unwrap();
        let provider=&saved["receipt"]["data"][0];
        assert_eq!(provider["connection"]["definitionId"],"openai-api");
        assert!(provider["apiKeyEnv"].as_str().unwrap().starts_with("AREAL_CREDENTIAL_"));
        assert!(!saved.to_string().contains(key));
        assert!(!std::fs::read_to_string(root.join(".areal/config.toml")).unwrap().contains(key));
        let journal=host.journal.native_snapshot(&format!("workbench-{}",storage::digest(b"local-desktop"))).await.unwrap().1;
        assert!(!journal.to_string().contains(key));
        let db=crate::host_db::open(&host.home.join("host")).unwrap();
        let bytes: Vec<u8>=db.query_row("SELECT payload FROM credentials WHERE kind='provider_api_key'",[],|r|r.get(0)).unwrap();
        assert!(serde_json::from_slice::<Value>(&bytes).unwrap()==key);
        assert_eq!(host.registry.vault.backend_read_count(),0);
        std::fs::remove_file(dir.join("auth.json")).unwrap();
        assert_eq!(backend_command(&host,"local-desktop",&request).await.unwrap(),saved);
        assert!(super::super::super::provider_probe::saved_key(&host,source.as_str().unwrap(),provider,false).await.unwrap()==key);
    }).await;
}

#[tokio::test(flavor = "current_thread")]
async fn sqlite_provider_save_reveal_authorize_reset_and_remove() {
    tokio::task::LocalSet::new()
        .run_until(Box::pin(async {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path().canonicalize().unwrap();
            let (host, save) =
                credential_save_fixture(&root, crate::vault::Vault::new(&root.join("home"))).await;
            let key = save["params"]["apiKey"].as_str().unwrap();
            let source = &save["params"]["sourceId"];
            let saved = backend_command(&host, "local-desktop", &save)
                .await
                .unwrap();
            let provider = &saved["receipt"]["data"][0];
            let list =
                json!({"method":"providers.read","params":{"sourceId":source,"operation":"list"}});
            let status = backend_read(&host, "web:fixture", &list).await.unwrap();
            assert_eq!(status["data"][0]["id"], provider["id"]);
            assert!(status["data"][0]["apiKeyEnv"].is_string());
            assert!(!status.to_string().contains(key));
            assert!(!saved.to_string().contains(key));
            let db = crate::host_db::open(&host.home.join("host")).unwrap();
            let count = || {
                db.query_row("SELECT COUNT(*) FROM credentials", [], |r| {
                    r.get::<_, i64>(0)
                })
                .unwrap()
            };
            assert_eq!(count(), 1);
            host.gateway.workbench.desktop.connect("reveal");
            let reveal = json!({"ownerNonce":"reveal","expectedGeneration":host.identity.generation,
            "id":provider["id"],"expectedRevision":status["revision"]});
            let revealed = crate::server::native_desktop::request(
                &host,
                "reveal",
                "providers.revealKey",
                reveal.clone(),
                &mut None,
            )
            .await
            .unwrap();
            assert!(revealed["apiKey"] == key);
            assert!(
                backend_read(
                    &host,
                    "web:fixture",
                    &json!({"method":"providers.revealKey","params":reveal})
                )
                .await
                .is_err()
            );
            let command = |op: &str| {
                json!({"method":"providers.command","commandId":uuid::Uuid::new_v4(),
            "params":{"operation":op,"sourceId":source}})
            };
            let auth = backend_command(&host, "local-desktop", &command("authorizeStorage"))
                .await
                .unwrap();
            assert!(!auth.to_string().contains(key));
            let mut reset = command("resetStorage");
            reset["params"]["expectedRevision"] = status["revision"].clone();
            let receipt = backend_command(&host, "local-desktop", &reset)
                .await
                .unwrap();
            assert_eq!(count(), 0);
            assert_eq!(
                backend_command(&host, "local-desktop", &reset)
                    .await
                    .unwrap(),
                receipt
            );
            assert!(
                crate::server::native_desktop::request(
                    &host,
                    "reveal",
                    "providers.revealKey",
                    reveal,
                    &mut None
                )
                .await
                .is_err()
            );
            let mut remove = command("remove");
            remove["params"]["id"] = provider["id"].clone();
            remove["params"]["expectedRevision"] = status["revision"].clone();
            let removed = backend_command(&host, "local-desktop", &remove)
                .await
                .unwrap();
            assert_eq!(removed["receipt"]["data"], json!([]));
            let journal = host
                .journal
                .native_snapshot(&format!("workbench-{}", storage::digest(b"local-desktop")))
                .await
                .unwrap()
                .1;
            assert!(!journal.to_string().contains(key));
            assert!(
                !std::fs::read_to_string(root.join(".areal/config.toml"))
                    .unwrap()
                    .contains(key)
            );
            assert_eq!(host.registry.vault.backend_read_count(), 0);
            assert!(!host.home.join("host/vault-sealed").exists());
        }))
        .await;
}
