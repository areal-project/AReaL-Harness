//! Local desktop only. Never accept a path, probe URL, or credential destination from a client.
use anyhow::{Context, Result};
use futures_util::StreamExt;
use serde_json::{Value, json};
use std::{io::Read, path::Path, time::Duration};

const ENV: &[(&str, &str)] = &[
    ("openai-api", "OPENAI_API_KEY"),
    ("deepseek", "DEEPSEEK_API_KEY"),
    ("openrouter", "OPENROUTER_API_KEY"),
    ("gemini-openai", "GEMINI_API_KEY"),
    ("xai-api", "XAI_API_KEY"),
    ("moonshot", "MOONSHOT_API_KEY"),
    ("alibaba-intl", "DASHSCOPE_API_KEY"),
];
const SERVERS: [(&str, u16, &str, &str); 3] = [
    ("ollama", 11434, "/api/tags", "models"),
    ("lmstudio", 1234, "/v1/models", "data"),
    ("magpie-local", 3425, "/v1/models", "data"),
];
const TIMEOUT: Duration = Duration::from_millis(800);
fn valid(value: &str) -> bool {
    !value.is_empty() && value.len() <= 16384 && value.bytes().all(|b| b.is_ascii_graphic())
}

enum Codex {
    Key(String),
    Subscription,
}
fn codex(home: &Path) -> Option<Codex> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = home.join(".codex");
    if !dir.symlink_metadata().ok()?.is_dir() {
        return None;
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("auth.json"))
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    if file.take(65537).read_to_end(&mut bytes).ok()? > 65536 {
        return None;
    }
    let auth: Value = serde_json::from_slice(&bytes).ok()?;
    if let Some(key) = auth["OPENAI_API_KEY"].as_str().filter(|s| valid(s)) {
        return Some(Codex::Key(key.into()));
    }
    // ChatGPT OAuth tokens are not OpenAI platform keys. Never forward them to an API endpoint.
    ["access_token", "refresh_token"]
        .iter()
        .all(|field| auth["tokens"][field].as_str().is_some_and(valid))
        .then_some(Codex::Subscription)
}

async fn probe(client: &reqwest::Client, port: u16, path: &str, field: &str) -> Option<()> {
    let response = client
        .get(format!("http://127.0.0.1:{port}{path}"))
        .send()
        .await
        .ok()?;
    if response.status() != reqwest::StatusCode::OK {
        return None;
    }
    let mut body = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.ok()?;
        if body.len() + chunk.len() > 4 * 1024 * 1024 {
            return None;
        }
        body.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&body).ok()?;
    (!value[field].as_array()?.is_empty()).then_some(())
}

async fn servers(ports: [u16; 3]) -> Vec<Value> {
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(TIMEOUT)
        .build()
    else {
        return vec![];
    };
    let probes = SERVERS
        .iter()
        .zip(ports)
        .map(|(&(provider, _, path, field), port)| {
            let client = &client;
            async move {
                tokio::time::timeout(TIMEOUT, probe(client, port, path, field))
                    .await
                    .ok()??;
                Some(json!({"providerId":provider,"source":"server"}))
            }
        });
    futures_util::future::join_all(probes)
        .await
        .into_iter()
        .flatten()
        .collect()
}

fn credentials(home: Option<&Path>, env: impl Fn(&str) -> Option<String>) -> Vec<Value> {
    let mut rows: Vec<_> = ENV
        .iter()
        .filter(|(_, name)| env(name).is_some_and(|key| valid(&key)))
        .map(|(id, name)| json!({"providerId":id,"envVar":name}))
        .collect();
    if let Some(auth) = home.and_then(codex) {
        let id = match auth {
            Codex::Key(_) => "openai-api",
            Codex::Subscription => "chatgpt-siwc",
        };
        rows.push(json!({"providerId":id,"source":"codex-cli"}));
    }
    rows
}

pub(super) async fn detect(principal: &str, home: Option<std::path::PathBuf>) -> Vec<Value> {
    if principal != "local-desktop" {
        return vec![];
    }
    let local = tokio::task::spawn_blocking(move || {
        credentials(home.as_deref(), |name| std::env::var(name).ok())
    });
    let (mut rows, local) = tokio::join!(
        servers(SERVERS.map(|(_, port, _, _)| port)),
        tokio::time::timeout(TIMEOUT, local)
    );
    if let Ok(Ok(found)) = local {
        rows.extend(found);
    }
    rows
}

pub(super) fn import(home: Option<&Path>, name: &str) -> Result<Value> {
    let (id, key) = if name == "codex-cli" {
        let Some(Codex::Key(key)) = home.and_then(codex) else {
            anyhow::bail!("PROVIDER_CREDENTIAL_UNAVAILABLE")
        };
        ("openai-api", key)
    } else {
        let (id, _) = ENV
            .iter()
            .find(|(_, var)| *var == name)
            .context("INVALID_PARAMS")?;
        let key = std::env::var(name)
            .ok()
            .filter(|k| valid(k))
            .context("PROVIDER_CREDENTIAL_UNAVAILABLE")?;
        (*id, key)
    };
    let definitions: Vec<Value> = serde_json::from_str(include_str!(
        "../../../schemas/provider-config/definitions.json"
    ))?;
    let preset = definitions
        .iter()
        .find(|p| p["id"] == id)
        .context("INVALID_PARAMS")?;
    Ok(
        json!({"operation":"save","authentication":"apiKey","apiKey":key,"provider":{
            "name":preset["name"],"baseUrl":preset["baseUrl"],"protocol":preset["protocol"],"models":preset["models"]
        }}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    #[tokio::test]
    async fn provider_local_sources_are_metadata_only_and_skip_remote_and_symlinks() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join(".codex");
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("auth.json");
        for text in [
            "{",
            "{}",
            r#"{"OPENAI_API_KEY":"  "}"#,
            r#"{"tokens":{"refresh_token":"fake"}}"#,
        ] {
            std::fs::write(&path, text).unwrap();
            assert!(codex(root.path()).is_none());
        }
        std::fs::write(
            &path,
            r#"{"tokens":{"access_token":"synthetic-access","refresh_token":"synthetic-refresh"}}"#,
        )
        .unwrap();
        let rows = credentials(Some(root.path()), |_| Some("synthetic-env".into()));
        assert_eq!(rows.len(), 8);
        assert!(!json!(rows).to_string().contains("synthetic"));
        for (row, (id, name)) in rows.iter().zip(ENV) {
            assert_eq!(row, &json!({"providerId":id,"envVar":name}));
        }
        assert_eq!(
            rows[7],
            json!({"providerId":"chatgpt-siwc","source":"codex-cli"})
        );
        assert!(import(Some(root.path()), "codex-cli").is_err());
        assert!(import(Some(root.path()), "HOME").is_err());
        assert!(
            detect("browser-fixture", Some(root.path().into()))
                .await
                .is_empty()
        );
        std::fs::rename(&path, dir.join("other")).unwrap();
        std::os::unix::fs::symlink("other", &path).unwrap();
        assert!(codex(root.path()).is_none());
    }
    #[tokio::test]
    async fn provider_servers_check_exact_paths_and_nonempty_arrays() {
        let mut ports = [0; 3];
        let mut tasks = Vec::new();
        for (idx, (path, body)) in [
            ("/api/tags", r#"{"models":[{}]}"#),
            ("/v1/models", r#"{"data":[]}"#),
            ("/v1/models", r#"{"data":[{}]}"#),
        ]
        .into_iter()
        .enumerate()
        {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            ports[idx] = listener.local_addr().unwrap().port();
            tasks.push(tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = [0; 2048];
                let n = socket.read(&mut buf).await.unwrap();
                assert!(buf[..n].starts_with(format!("GET {path} HTTP/1.1").as_bytes()));
                socket
                    .write_all(
                        format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }));
        }
        assert_eq!(
            json!(servers(ports).await),
            json!([{"providerId":"ollama","source":"server"},{"providerId":"magpie-local","source":"server"}])
        );
        for task in tasks {
            task.await.unwrap();
        }
    }
    #[tokio::test]
    async fn provider_servers_share_an_800ms_deadline() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let probes = tokio::spawn(servers([port; 3]));
        let mut sockets = Vec::new();
        for _ in 0..3 {
            sockets.push(
                tokio::time::timeout(TIMEOUT, listener.accept())
                    .await
                    .unwrap()
                    .unwrap(),
            );
        }
        tokio::time::pause();
        tokio::time::advance(Duration::from_millis(800)).await;
        assert!(
            tokio::time::timeout(Duration::from_millis(5), probes)
                .await
                .unwrap()
                .unwrap()
                .is_empty()
        );
    }
}
