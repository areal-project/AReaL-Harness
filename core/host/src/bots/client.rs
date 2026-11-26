//! 面向 `bot-gateway` 的受控 HTTP 薄代理客户端：禁止重定向、限定响应体大小并区分确定性 HTTP 响应与传输中断。
use reqwest::Method;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_API_TIMEOUT: Duration = Duration::from_secs(45);
const UPLOAD_API_TIMEOUT: Duration = Duration::from_secs(90);
const MAX_RESPONSE_BYTES: usize = 20 * 1024 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct GatewayHttpResponse {
    pub ok: bool,
    pub status: u16,
    pub body: Value,
    pub error: Option<String>,
    pub code: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct GatewayTransportError(pub String);

#[derive(Clone)]
pub(crate) struct GatewayHttpClient {
    client: reqwest::Client,
}

impl GatewayHttpClient {
    pub(crate) fn new() -> anyhow::Result<Self> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        Ok(Self { client })
    }

    pub(crate) async fn probe(&self, base_url: &str, api_token: Option<&str>) -> Value {
        let url = format!("{}/healthz", base_url.trim_end_matches('/'));
        let started = Instant::now();
        let mut req = self.client.get(&url).timeout(PROBE_TIMEOUT);
        if let Some(tok) = api_token.filter(|v| !v.is_empty()) {
            req = req.header("X-Gateway-Token", tok);
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let latency_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
                let text = resp.text().await.unwrap_or_default();
                let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                let ok = (200..300).contains(&status) && parsed["ok"].as_bool().unwrap_or(true);
                let message = if ok {
                    format!("已连通（{latency_ms}ms）")
                } else {
                    parsed["error"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("服务返回 HTTP {status}"))
                };
                json!({
                    "ok": ok,
                    "status": status,
                    "latencyMs": latency_ms,
                    "version": parsed["version"].as_str().unwrap_or(""),
                    "arenaEnabled": parsed["arenaEnabled"].as_bool().unwrap_or(false),
                    "modelEnabled": parsed["modelEnabled"].as_bool().unwrap_or(false),
                    "mcpEnabled": parsed["mcpEnabled"].as_bool().unwrap_or(false),
                    "boardEnabled": parsed["boardEnabled"].as_bool().unwrap_or(false),
                    "pushEnabled": parsed["pushEnabled"].as_bool().unwrap_or(false),
                    "keepAliveMode": parsed["keepAliveMode"].as_str().unwrap_or(""),
                    "message": message,
                })
            }
            Err(err) => {
                let latency_ms = started.elapsed().as_millis().min(u32::MAX as u128) as u32;
                json!({
                    "ok": false,
                    "status": 0,
                    "latencyMs": latency_ms,
                    "version": "",
                    "arenaEnabled": false,
                    "modelEnabled": false,
                    "mcpEnabled": false,
                    "boardEnabled": false,
                    "pushEnabled": false,
                    "keepAliveMode": "",
                    "message": format!("无法连接到 Bot 服务：{err}"),
                })
            }
        }
    }

    pub(crate) async fn request(
        &self,
        method: Method,
        base_url: &str,
        path: &str,
        api_token: Option<&str>,
        session_token: Option<&str>,
        body: Option<&Value>,
        timeout_override: Option<Duration>,
    ) -> Result<GatewayHttpResponse, GatewayTransportError> {
        let url = format!("{}{}", base_url.trim_end_matches('/'), path);
        let timeout = timeout_override.unwrap_or_else(|| {
            if path.ends_with("/attachments") {
                UPLOAD_API_TIMEOUT
            } else {
                DEFAULT_API_TIMEOUT
            }
        });
        let mut req = self.client.request(method, &url).timeout(timeout);
        if let Some(tok) = api_token.filter(|v| !v.is_empty()) {
            req = req.header("X-Gateway-Token", tok);
        }
        if let Some(tok) = session_token.filter(|v| !v.is_empty()) {
            req = req.header("Authorization", format!("Bearer {tok}"));
        }
        if let Some(payload) = body {
            req = req.header("Content-Type", "application/json").json(payload);
        }

        let resp = req
            .send()
            .await
            .map_err(|err| GatewayTransportError(format!("请求 Bot 服务失败：{err}")))?;

        let status = resp.status().as_u16();
        let ok = resp.status().is_success();
        let bytes = resp
            .bytes()
            .await
            .map_err(|err| GatewayTransportError(format!("读取 Bot 服务响应中断：{err}")))?;
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err(GatewayTransportError("Bot 服务响应体超过上限".into()));
        }

        let parsed: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or_else(|_| {
                json!({
                    "raw": String::from_utf8_lossy(&bytes).into_owned(),
                })
            })
        };

        let code = parsed
            .get("code")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let error = if ok {
            None
        } else {
            Some(
                parsed
                    .get("error")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("HTTP {status}")),
            )
        };

        Ok(GatewayHttpResponse {
            ok,
            status,
            body: parsed,
            error,
            code,
        })
    }
}
