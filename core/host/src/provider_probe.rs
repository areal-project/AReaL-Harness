//! 供应商发现与连接测试只走 Host 网络与 Vault，不启动执行层。
use super::*;
use anyhow::bail;
use futures_util::StreamExt;

#[derive(Debug)]
struct Failure(&'static str, String);
impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}
impl std::error::Error for Failure {}
pub(super) const CODES: &[&str] = &[
    "PROVIDER_CREDENTIAL_UNAVAILABLE",
    "PROVIDER_TIMEOUT",
    "PROVIDER_CONNECTION_FAILED",
    "PROVIDER_REDIRECT",
    "PROVIDER_AUTH_FAILED",
    "PROVIDER_HTTP_ERROR",
    "PROVIDER_STREAM_INVALID",
    "PROVIDER_DISCOVERY_INVALID",
    "RESOURCE_BUSY",
    "storageAuthorizationRequired",
    "storageLocked",
    "storageMissing",
    "credentialHostRestartRequired",
    "storageTimeout",
    "envelopeCorrupted",
];
pub(super) fn known_code(code: &str) -> Option<&'static str> {
    CODES.iter().copied().find(|known| *known == code)
}
pub(super) fn failure(code: &'static str, message: impl Into<String>) -> anyhow::Error {
    Failure(code, message.into()).into()
}
pub(super) fn rejection(error: &anyhow::Error) -> Option<Value> {
    error
        .downcast_ref::<Failure>()
        .map(|failure| json!({"code":failure.0,"message":failure.1}))
}
pub(super) fn native(request: &Value) -> bool {
    matches!(request["operation"].as_str(), Some("probe" | "discover"))
}
fn credential(value: &str) -> Result<String> {
    ensure!(
        value.len() <= 16384 && value.bytes().all(|b| (0x20..=0x7e).contains(&b)),
        "INVALID_PARAMS"
    );
    Ok(value.trim().to_owned())
}
fn snapshot(host: &Host, source: &str) -> Result<Value> {
    let options = host.gateway.workbench.utility_options(source)?;
    super::provider_config::import_saved_configuration(host, source, &options)?;
    super::workbench_utility::models_catalog(host, source, &options)
}
pub(super) fn storage_failure(cause: anyhow::Error) -> anyhow::Error {
    cause
        .downcast_ref::<crate::wire::Error>()
        .and_then(|wire| storage_reason(wire.code))
        .unwrap_or_else(|| {
            failure(
                "PROVIDER_CREDENTIAL_UNAVAILABLE",
                "无法读取供应商凭据，请检查安全存储后重试。",
            )
        })
}

pub(super) fn storage_reason(code: &str) -> Option<anyhow::Error> {
    let mapped = match code {
        "storageAuthorizationRequired" => Some((
            "storageAuthorizationRequired",
            "凭据访问需要系统授权，请在设置中授权访问钥匙串后重试。",
        )),
        "storageLocked" => Some((
            "storageLocked",
            "系统钥匙串已锁定或暂时不可用，请解锁钥匙串后重试。",
        )),
        "storageMissing" => Some((
            "storageMissing",
            "钥匙串主密钥缺失，请恢复原钥匙串或在模型设置中重置凭据存储后重新输入密钥。",
        )),
        "credentialHostRestartRequired" => Some((
            "credentialHostRestartRequired",
            "后台服务版本已更新，请重启后台服务或应用以恢复凭据访问。",
        )),
        "storageTimeout" => Some(("storageTimeout", "读取系统安全存储超时，请稍后重试。")),
        "envelopeCorrupted" => Some((
            "envelopeCorrupted",
            "已保存的加密凭据无法校验，请重新输入并保存密钥，或重置凭据存储。",
        )),
        _ => None,
    };
    mapped.map(|(code, message)| failure(code, message))
}

async fn key(host: &Host, source: &str, provider: &Value) -> Result<String> {
    match saved_key(host, source, provider, false).await {
        Err(cause)
            if cause.downcast_ref::<Failure>().is_some_and(|failure| {
                matches!(failure.0, "storageAuthorizationRequired" | "storageLocked")
            }) =>
        {
            // 用户主动发起测试连接或模型发现时，允许唤醒一次系统钥匙串授权/解锁弹窗。
            saved_key(host, source, provider, true).await
        }
        other => other,
    }
}
pub(super) async fn saved_key(
    host: &Host,
    source: &str,
    provider: &Value,
    interaction_allowed: bool,
) -> Result<String> {
    let Some(reference) = provider["apiKeyEnv"].as_str() else {
        return Ok(String::new());
    };
    if crate::workbench_owner::setup::setup_id(reference).is_some() {
        let options = host.gateway.workbench.utility_options(source)?;
        let inputs = super::workbench_utility::inputs(&options)?;
        let view = host.registry.provider_bindings(&inputs, Some(source))?;
        if let Some(slot) = view.slots.get(reference) {
            let current = snapshot(host, source)?;
            ensure!(
                current["data"]
                    .as_array()
                    .is_some_and(|rows| rows.contains(provider)),
                "TARGET_CHANGED"
            );
            let value = slot
                .read_with_interaction(&host.registry.vault, interaction_allowed)
                .await
                .map_err(storage_failure)?;
            ensure!(
                view == host.registry.provider_bindings(&inputs, Some(source))?,
                "TARGET_CHANGED"
            );
            return credential(value.as_str().context("PROVIDER_CREDENTIAL_UNAVAILABLE")?);
        }
        ensure!(!view.unavailable.contains_key(reference), "TARGET_CHANGED");
    }
    let references = host.registry.vault.provider_references(source)?;
    if reference.starts_with("AREAL_CREDENTIAL_") && !references.contains(reference) {
        return Err(failure(
            "PROVIDER_CREDENTIAL_UNAVAILABLE",
            "供应商凭据不可用，请检查配置。",
        ));
    }
    if references.contains(reference) {
        let value = host
            .registry
            .vault
            .dispatch_async(
                "vault.read",
                json!({"slot":{"kind":"providerCredential","sourceId":source,"reference":reference},"interactionAllowed":interaction_allowed}),
                &host.identity.generation,
                &host.registry,
            )
            .await
            .map_err(storage_failure)?;
        return credential(
            value["value"]
                .as_str()
                .filter(|key| !key.is_empty())
                .ok_or_else(|| {
                    failure(
                        "PROVIDER_CREDENTIAL_UNAVAILABLE",
                        "供应商凭据不可用，请检查配置。",
                    )
                })?,
        );
    }
    let options = host.gateway.workbench.utility_options(source)?;
    let mut config = super::workbench_utility::inputs(&options)?;
    for (name, value) in host.gateway.workbench.environment_credentials(source) {
        config.env.insert(name.into(), value.into());
    }
    credential(
        config
            .env
            .get(std::ffi::OsStr::new(reference))
            .and_then(|v| v.to_str())
            .filter(|v| !v.trim().is_empty())
            .ok_or_else(|| {
                failure(
                    "PROVIDER_CREDENTIAL_UNAVAILABLE",
                    "供应商环境凭据不可用，请检查配置。",
                )
            })?,
    )
}
fn probe_model(request: &Value) -> &Value {
    request.get("modelId").unwrap_or(&request["model"])
}
struct Connection {
    endpoint: String,
    protocol: String,
    key: String,
    revision: Option<String>,
    api_key_header: bool,
    api_version: Option<String>,
}
async fn connection(host: &Host, source: &str, request: &Value) -> Result<Connection> {
    if request["operation"] == "discover" && request.get("connection").is_some() {
        let input = &request["connection"];
        let protocol = match input["protocol"].as_str() {
            Some("responses") => "responses",
            Some("chatCompletions") => "chat-completions",
            _ => bail!("INVALID_PARAMS"),
        };
        let endpoint = super::provider_config::endpoint(
            input["baseUrl"].as_str().context("INVALID_PARAMS")?,
            protocol,
        )?;
        let mut revision = None;
        let mut header = input["apiKeyHeader"].clone();
        let mut version = input["apiVersion"].clone();
        let secret = match input["credential"]["kind"].as_str() {
            Some("none") => String::new(),
            Some("draft") => credential(
                input["credential"]["value"]
                    .as_str()
                    .context("INVALID_PARAMS")?,
            )?,
            Some("saved") => {
                let saved = snapshot(host, source)?;
                ensure!(
                    saved["revision"] == input["credential"]["expectedRevision"],
                    "TARGET_CHANGED"
                );
                revision = Some(
                    saved["revision"]
                        .as_str()
                        .context("INVALID_RESPONSE")?
                        .to_owned(),
                );
                let provider = saved["data"]
                    .as_array()
                    .context("INVALID_RESPONSE")?
                    .iter()
                    .find(|provider| provider["id"] == input["credential"]["providerId"])
                    .context("TARGET_CHANGED")?;
                // 草稿目标独立于已保存配置的 revision，先核对授权目标再读取密钥。
                ensure!(
                    provider["endpoint"] == endpoint && provider["protocol"] == protocol,
                    "TARGET_CHANGED"
                );
                ensure!(
                    (header.is_null() || provider["apiKeyHeader"] == header)
                        && (version.is_null() || provider["apiVersion"] == version),
                    "TARGET_CHANGED"
                );
                header = provider["apiKeyHeader"].clone();
                version = provider["apiVersion"].clone();
                key(host, source, provider).await?
            }
            _ => bail!("INVALID_PARAMS"),
        };
        ensure!(
            input["credential"]["kind"] == "none" || !secret.is_empty(),
            "PROVIDER_CREDENTIAL_REQUIRED"
        );
        return Ok(Connection {
            endpoint,
            protocol: protocol.into(),
            key: secret,
            revision,
            api_key_header: header == "api-key",
            api_version: version.as_str().map(str::to_owned),
        });
    }
    let saved = snapshot(host, source)?;
    let provider = saved["data"]
        .as_array()
        .context("INVALID_RESPONSE")?
        .iter()
        .find(|provider| provider["id"] == request["id"])
        .context("TARGET_CHANGED")?;
    if request["operation"] == "probe" {
        ensure!(
            provider["models"].as_array().is_some_and(|models| models
                .iter()
                .any(|model| model["id"] == *probe_model(request) && model["enabled"] != false)),
            "INVALID_PARAMS"
        );
    }
    Ok(Connection {
        endpoint: provider["endpoint"]
            .as_str()
            .context("INVALID_RESPONSE")?
            .into(),
        protocol: provider["protocol"]
            .as_str()
            .context("INVALID_RESPONSE")?
            .into(),
        key: key(host, source, provider).await?,
        revision: Some(
            saved["revision"]
                .as_str()
                .context("INVALID_RESPONSE")?
                .into(),
        ),
        api_key_header: provider["apiKeyHeader"] == "api-key",
        api_version: provider["apiVersion"].as_str().map(str::to_owned),
    })
}
pub(super) async fn command(host: &Rc<Host>, source: &str, request: &Value) -> Result<Value> {
    ensure!(native(request), "INVALID_PARAMS");
    tokio::time::timeout(Duration::from_secs(30), execute(host, source, request))
        .await
        .map_err(|_| failure("PROVIDER_TIMEOUT", "模型连接超时，请检查网络后重试。"))?
}
async fn execute(host: &Rc<Host>, source: &str, request: &Value) -> Result<Value> {
    let connection = connection(host, source, request).await?;
    let network = host
        .gateway
        .workbench
        .model_network(host, source)
        .await
        .map_err(|_| {
            failure(
                "PROVIDER_CONNECTION_FAILED",
                "网络代理或补充证书配置不可用，请检查网络设置。",
            )
        })?;
    host.admission()?;
    ensure!(
        host.gateway.workbench.backend_has_source(source),
        "FORBIDDEN"
    );
    if let Some(revision) = &connection.revision {
        ensure!(
            snapshot(host, source)?["revision"] == *revision,
            "TARGET_CHANGED"
        );
    }
    let discover = request["operation"] == "discover";
    let mut url = url::Url::parse(&connection.endpoint).context("INVALID_PARAMS")?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "INVALID_PARAMS"
    );
    if discover {
        let base = super::provider_catalog::base_url(url.path())
            .trim_end_matches('/')
            .to_owned();
        // Azure lists models at resource scope, not below a deployment.
        let base = base
            .split_once("/openai/deployments/")
            .map_or(base.clone(), |(prefix, _)| format!("{prefix}/openai"));
        url.set_path(&format!("{base}/models"));
    }
    if let Some(version) = &connection.api_version {
        ensure!(
            areal_config::models::valid_api_version(version),
            "INVALID_PARAMS"
        );
        url.query_pairs_mut().append_pair("api-version", version);
    }
    let route = if areal_config::proxy::proxy_for_url(&url, &network.proxies).is_some() {
        "proxy"
    } else {
        "direct"
    };
    let route_failure = |code: &'static str, message: String| {
        let label = if route == "proxy" { "代理" } else { "直连" };
        failure(code, format!("请求路径：{label}。{message}"))
    };
    let client = crate::network::client(&network).map_err(|_| {
        route_failure(
            "PROVIDER_CONNECTION_FAILED",
            "模型网络连接不可用，请检查代理和证书。".into(),
        )
    })?;
    let started = std::time::Instant::now();
    let send = |url| {
        let upstream = if discover {
            client.get(url)
        } else {
            let model = probe_model(request);
            let body = if connection.protocol == "responses" {
                json!({"model":model,"input":[{"role":"user","content":"Reply with OK."}],"store":false,"stream":true})
            } else {
                json!({"model":model,"messages":[{"role":"user","content":"Reply with OK."}],"stream":true})
            };
            client.post(url).json(&body)
        };
        let upstream = areal_http::provider_auth(
            upstream.header("content-type", "application/json"),
            (!connection.key.is_empty()).then_some(connection.key.as_str()),
            connection.api_key_header,
        );
        async move {
            upstream?.send().await.map_err(|_| {
                route_failure(
                    "PROVIDER_CONNECTION_FAILED",
                    "连接失败，请检查服务地址、网络代理和证书。".into(),
                )
            })
        }
    };
    let mut response = send(url.clone()).await?;
    if discover
        && response.status() == reqwest::StatusCode::NOT_FOUND
        && !url.path().contains("/v1/")
    {
        let base = url.path().trim_end_matches("/models");
        url.set_path(&format!("{base}/v1/models"));
        response = send(url).await?;
    }
    if !response.status().is_success() {
        let status = response.status();
        let (code, message) = if status.is_redirection() {
            (
                "PROVIDER_REDIRECT",
                format!(
                    "模型服务返回重定向（HTTP {}），请使用最终服务地址。",
                    status.as_u16()
                ),
            )
        } else if matches!(status.as_u16(), 401 | 403) {
            (
                "PROVIDER_AUTH_FAILED",
                format!(
                    "认证失败（HTTP {}），请检查 API Key 与模型权限。",
                    status.as_u16()
                ),
            )
        } else {
            (
                "PROVIDER_HTTP_ERROR",
                format!(
                    "模型服务返回 HTTP {} 错误，请检查服务状态。",
                    status.as_u16()
                ),
            )
        };
        return Err(route_failure(code, message));
    }
    if request["operation"] == "probe" {
        let mut result = probe(response, &connection.protocol)
            .await
            .map_err(|error| {
                if let Some(failure) = error.downcast_ref::<Failure>() {
                    route_failure(failure.0, failure.1.clone())
                } else {
                    error
                }
            })?;
        result["networkRoute"] = json!(route);
        result["latencyMs"] = json!(started.elapsed().as_millis() as u64);
        return Ok(result);
    }
    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| {
            failure(
                "PROVIDER_DISCOVERY_INVALID",
                "模型列表读取失败，请重试或手动添加模型。",
            )
        })?;
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err(failure("PROVIDER_DISCOVERY_INVALID", "模型服务响应过大。"));
        }
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| {
        failure(
            "PROVIDER_DISCOVERY_INVALID",
            "模型服务未返回有效的 JSON 响应。",
        )
    })?;
    let data = value["data"].as_array().ok_or_else(|| {
        failure(
            "PROVIDER_DISCOVERY_INVALID",
            "服务未返回模型列表，请手动添加模型。",
        )
    })?;
    let mut models = Vec::new();
    let mut parameters = serde_json::Map::new();
    for item in data {
        let Some(id) = item["id"].as_str().filter(|id| {
            !id.trim().is_empty()
                && id.encode_utf16().count() <= 256
                && (connection.key.is_empty() || !id.contains(&connection.key))
        }) else {
            continue;
        };
        let id = id.trim().to_owned();
        if !models.contains(&id) {
            if models.len() >= 512 {
                continue;
            }
            models.push(id.clone());
        }
        if let Some(window) = item["context_window"]
            .as_u64()
            .filter(|n| *n > 0 && *n <= 2_000_000)
        {
            parameters.insert(id, json!({"contextWindowTokens":window}));
        } else {
            parameters.remove(&id);
        }
    }
    let mut result = json!({"models":models});
    if !parameters.is_empty() {
        result["modelParameters"] = Value::Object(parameters);
    }
    Ok(result)
}
async fn probe(response: reqwest::Response, protocol: &str) -> Result<Value> {
    let invalid = || {
        failure(
            "PROVIDER_STREAM_INVALID",
            "模型服务未完成有效的流式文本回复，请检查模型和协议。",
        )
    };
    if !response
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .eq_ignore_ascii_case("text/event-stream")
        })
    {
        return Err(invalid());
    }
    let mut stream = response.bytes_stream();
    let mut bytes = Vec::new();
    let mut consumed = 0;
    let mut data = Vec::new();
    let mut text = String::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| invalid())?;
        if bytes.len() + chunk.len() > 1_048_576 {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
        while let Some(end) = bytes[consumed..].iter().position(|b| *b == b'\n') {
            let line = std::str::from_utf8(&bytes[consumed..consumed + end])
                .map_err(|_| invalid())?
                .trim_end_matches('\r');
            consumed += end + 1;
            if let Some(value) = line.strip_prefix("data:") {
                data.push(value.strip_prefix(' ').unwrap_or(value).to_owned());
                continue;
            }
            if !line.is_empty() || data.is_empty() {
                continue;
            }
            let raw = data.join("\n");
            data.clear();
            if raw == "[DONE]" {
                continue;
            }
            let event: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
            if event.get("error").is_some_and(|error| !error.is_null())
                || matches!(
                    event["type"].as_str(),
                    Some("error" | "response.failed" | "response.incomplete")
                )
            {
                return Err(invalid());
            }
            let complete = if protocol == "responses" {
                if event["type"] == "response.output_text.delta"
                    && let Some(delta) = event["delta"].as_str()
                {
                    text.push_str(delta);
                }
                if event["type"] == "response.completed" {
                    if event["response"]["status"] != "completed" {
                        return Err(invalid());
                    }
                    if text.trim().is_empty() {
                        for item in event["response"]["output"].as_array().into_iter().flatten() {
                            for content in item["content"].as_array().into_iter().flatten() {
                                if content["type"] == "output_text" {
                                    text.push_str(content["text"].as_str().unwrap_or(""));
                                }
                            }
                        }
                    }
                    true
                } else {
                    false
                }
            } else if let Some(choice) = event["choices"]
                .as_array()
                .and_then(|choices| choices.iter().find(|choice| choice["index"] == 0))
            {
                if let Some(delta) = choice["delta"]["content"].as_str() {
                    text.push_str(delta);
                }
                if choice
                    .get("finish_reason")
                    .is_some_and(|reason| !reason.is_null())
                {
                    if choice["finish_reason"] != "stop" {
                        return Err(invalid());
                    }
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if complete {
                if text.trim().is_empty() {
                    return Err(invalid());
                }
                return Ok(json!({"state":"connected"}));
            }
        }
    }
    Err(invalid())
}

#[cfg(test)]
#[path = "provider_probe_tests.rs"]
mod tests;
