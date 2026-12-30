use super::*;
use std::fs;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

#[tokio::test]
async fn authenticated_service_ready_while_mcp_initialize_is_held() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let workspace = root.join("workspace");
    fs::create_dir(&workspace)?;
    let inputs = ConfigInputs {
        cwd: workspace.clone(),
        homedir: Some(root.clone()),
        env: [("PATH".into(), std::env::var_os("PATH").unwrap_or_default())].into(),
        overrides: ConfigOverrides {
            listen: Some("127.0.0.1:0".into()),
            data_dir: Some(root.join("state")),
            model: Some("fixture".into()),
            model_endpoint: Some("http://127.0.0.1:1/v1/chat/completions".into()),
            ..Default::default()
        },
        ..Default::default()
    };
    let config = Arc::new(load_config(&inputs)?);
    let identity = areal_protocol::service::Identity {
        protocol_version: areal_protocol::service::VERSION,
        service_id: "fixture".into(),
        generation: uuid::Uuid::new_v4().to_string(),
        workspace: workspace.clone(),
        data_dir: config.data_dir.clone(),
        config_fingerprint: "fixture".into(),
    };
    let info = root.join("identity.json");
    fs::write(&info, serde_json::to_vec(&identity)?)?;
    let ready = root.join("ready");
    let log = root.join("calls");
    let gate = root.join("gate");
    let extensions = serde_json::from_value(serde_json::json!({
        "mcpServers":{"fixture":{"transport":{"type":"stdio","command":"python3",
            "args":[concat!(env!("CARGO_MANIFEST_DIR"),"/../../tests/fixtures/mcp-server.py"),log,"gated-startup",gate]},
            "startupTimeoutMs": 20000}}
    }))?;
    let stopping = tokio_util::sync::CancellationToken::new();
    let events = root.join("startup.jsonl");
    let subscriber = tracing_subscriber::fmt()
        .json()
        .with_max_level(tracing::Level::INFO)
        .with_writer(fs::File::create(&events)?)
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    let server = serve(
        Args {
            workspace: Some(workspace),
            service_info: Some(info),
            ready_file: Some(ready.clone()),
            ..Default::default()
        },
        config.clone(),
        ExecutionSetup {
            started: std::time::Instant::now(),
            model: reload::model(&config.model, &inputs, &config.data_dir, true)?,
            model_document: None,
            execution_error: None,
        },
        stopping.clone(),
        extensions,
        inputs,
    );
    tokio::pin!(server);
    let check = async {
        while !ready.exists()
            || !fs::read_to_string(&log)
                .unwrap_or_default()
                .contains("\"initialize\"")
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let endpoint = fs::read_to_string(&ready)?;
        let auth: serde_json::Value =
            serde_json::from_slice(&fs::read(config.data_dir.join("security/auth.json"))?)?;
        let token = auth["principals"][0]["token"].as_str().unwrap();
        let mut stream =
            tokio::net::TcpStream::connect(endpoint.strip_prefix("ws://").unwrap()).await?;
        stream.write_all(format!("GET /areal/service HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n").as_bytes()).await?;
        let mut response = String::new();
        stream.read_to_string(&mut response).await?;
        assert!(response.starts_with("HTTP/1.1 200"));
        let actual: areal_protocol::service::Identity =
            serde_json::from_str(response.split_once("\r\n\r\n").unwrap().1)?;
        assert_eq!(actual, identity);
        assert!(!fs::read_to_string(&log)?.contains("tools/list"));
        fs::write(&gate, "")?;
        while fs::read_to_string(&log)?.matches("tools/list").count() < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        Ok::<_, anyhow::Error>(())
    };
    tokio::select! {
        result = &mut server => {result?; anyhow::bail!("early server exit");}
        result = tokio::time::timeout(Duration::from_secs(10),check) => {
            stopping.cancel();
            server.await?;
            result??;
        }
    }
    assert!(!ready.exists());
    let summaries = fs::read_to_string(events)?
        .lines()
        .map(serde_json::from_str::<serde_json::Value>)
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|event| event["fields"]["message"] == "Core listener ready")
        .collect::<Vec<_>>();
    assert_eq!(summaries.len(), 1);
    assert_eq!(summaries[0]["level"], "INFO");
    let fields = &summaries[0]["fields"];
    let phases = [
        "preflight_ms",
        "engine_open_ms",
        "skills_ms",
        "models_ms",
        "plugins_ms",
        "default_model_recovery_ms",
        "workgroup_ms",
        "total_ms",
    ];
    for key in phases {
        let elapsed = fields[key]
            .as_f64()
            .unwrap_or_else(|| panic!("missing {key}"));
        assert!(elapsed >= 0. && elapsed <= fields["total_ms"].as_f64().unwrap());
    }
    assert_eq!(fields.as_object().unwrap().len(), phases.len() + 1);
    Ok(())
}
