//! Bot Gateway 配置与凭据持久化：公开配置与敏感凭据分文件存储，凭据按规范化的 Gateway Origin 严格绑定，测试隔离目录不触碰真实 `~/.areal`。
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

pub(crate) const ENV_GATEWAY_URL: &str = "AREAL_BOT_GATEWAY_URL";
/// 构建期可选注入的默认 Bot Gateway 地址（用于发行版预置默认托管网关与中继，开源源码不硬编码内部域名）。
pub(crate) const BUILD_DEFAULT_GATEWAY_URL: Option<&str> =
    option_env!("AREAL_DEFAULT_BOT_GATEWAY_URL");
const MAX_URL_LEN: usize = 2048;
const MAX_TOKEN_LEN: usize = 16384;
const MAX_PATH_LEN: usize = 4096;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GatewayState {
    #[serde(default = "default_version_two")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<Value>,
}

fn default_version_two() -> u32 {
    2
}

fn default_cred_version() -> u32 {
    1
}

impl Default for GatewayState {
    fn default() -> Self {
        Self {
            version: 2,
            gateway_url: None,
            user: None,
        }
    }
}

/// 独立的 Gateway 凭据文件（`gateway-credentials.json`），与旧 Arena `credentials.json` 完全隔离；
/// 所有凭据显式绑定规范化后的 `gateway_url`，避免跨源泄露或崩溃中断后的错配发送。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct GatewayCredentials {
    #[serde(default = "default_cred_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gateway_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_token: Option<String>,
}

impl Default for GatewayCredentials {
    fn default() -> Self {
        Self {
            version: 1,
            gateway_url: None,
            api_token: None,
            session_token: None,
        }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct ResolvedGateway {
    pub gateway_url: Option<String>,
    pub gateway_url_source: &'static str,
    pub api_token: Option<String>,
    pub session_token: Option<String>,
    pub user: Option<Value>,
}

#[derive(Clone, Debug)]
pub(crate) struct GatewayConfigStore {
    root: PathBuf,
    env_gateway_url: Option<String>,
    default_gateway_url: Option<String>,
}

impl GatewayConfigStore {
    pub(crate) fn new(host_home: &Path) -> Self {
        let env_gateway_url = std::env::var(ENV_GATEWAY_URL)
            .ok()
            .and_then(|raw| validate_gateway_url(&raw).ok());
        let default_gateway_url =
            BUILD_DEFAULT_GATEWAY_URL.and_then(|raw| validate_gateway_url(raw).ok());
        Self {
            root: host_home.join("bots"),
            env_gateway_url,
            default_gateway_url,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_env_gateway_url(host_home: &Path, env_gateway_url: Option<String>) -> Self {
        Self::with_gateway_urls(host_home, env_gateway_url, None)
    }

    #[cfg(test)]
    pub(crate) fn with_gateway_urls(
        host_home: &Path,
        env_gateway_url: Option<String>,
        default_gateway_url: Option<String>,
    ) -> Self {
        Self {
            root: host_home.join("bots"),
            env_gateway_url: env_gateway_url.and_then(|raw| validate_gateway_url(&raw).ok()),
            default_gateway_url: default_gateway_url
                .and_then(|raw| validate_gateway_url(&raw).ok()),
        }
    }

    fn state_path(&self) -> PathBuf {
        self.root.join("gateway.json")
    }

    fn credentials_path(&self) -> PathBuf {
        self.root.join("gateway-credentials.json")
    }

    pub(crate) fn load_state(&self) -> Result<GatewayState> {
        Ok(storage::read_optional::<GatewayState>(&self.state_path())?.unwrap_or_default())
    }

    pub(crate) fn save_state(&self, state: &GatewayState) -> Result<()> {
        storage::private_dir(&self.root)?;
        storage::write(&self.state_path(), state)
    }

    pub(crate) fn load_credentials(&self) -> Result<GatewayCredentials> {
        Ok(
            storage::read_optional::<GatewayCredentials>(&self.credentials_path())?
                .unwrap_or_default(),
        )
    }

    pub(crate) fn save_credentials(&self, creds: &GatewayCredentials) -> Result<()> {
        storage::private_dir(&self.root)?;
        storage::write(&self.credentials_path(), creds)
    }

    /// 显式修复/登出路径专用：若本地 Bot 配置或凭据文件损坏，先原子备份为 `*.corrupt.<ms>.bak` 再重建干净状态。
    pub(crate) fn quarantine_corrupt_files(&self) {
        for (path, kind) in [
            (self.state_path(), "botGatewayState"),
            (self.credentials_path(), "botGatewayCredentials"),
        ] {
            if !path.exists() {
                continue;
            }
            let corrupt = if kind == "botGatewayState" {
                storage::read_optional::<GatewayState>(&path).is_err()
            } else {
                storage::read_optional::<GatewayCredentials>(&path).is_err()
            };
            if corrupt && let Ok(Some(backup)) = storage::quarantine_corrupt_config(&path) {
                let name = backup
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown");
                crate::fault_events::record("botConfigQuarantined", "host.bots", kind, name, true);
            }
        }
    }

    /// 返回与 `target_url` 规范化地址匹配的凭据；若磁盘凭据绑定了不同源（或目标为空），
    /// 返回绑定到 `target_url` 的空白凭据与 `matched = false`，避免升级默认网关或同址保存时复用旧源凭据。
    pub(crate) fn credentials_for_target(
        &self,
        target_url: Option<&str>,
    ) -> Result<(GatewayCredentials, bool)> {
        let Some(target) = target_url.and_then(|raw| validate_gateway_url(raw).ok()) else {
            return Ok((GatewayCredentials::default(), false));
        };
        let raw = self.load_credentials()?;
        let bound = raw
            .gateway_url
            .as_deref()
            .and_then(|u| validate_gateway_url(u).ok());
        if bound.as_deref() == Some(target.as_str()) {
            Ok((
                GatewayCredentials {
                    version: 1,
                    gateway_url: Some(target),
                    api_token: raw.api_token,
                    session_token: raw.session_token,
                },
                true,
            ))
        } else {
            Ok((
                GatewayCredentials {
                    version: 1,
                    gateway_url: Some(target),
                    api_token: None,
                    session_token: None,
                },
                false,
            ))
        }
    }

    /// 原子顺序提交凭据与公开状态：始终先落盘绑定目标 Origin 的凭据，再写公开状态，
    /// 即使进程在两次落盘之间崩溃，重启后的 `resolve` 也会因 Origin 不匹配拒绝发送旧凭据。
    pub(crate) fn commit(&self, state: &GatewayState, creds: &GatewayCredentials) -> Result<()> {
        self.save_credentials(creds)?;
        self.save_state(state)?;
        Ok(())
    }

    pub(crate) fn effective_gateway_url(
        &self,
        state: &GatewayState,
    ) -> (Option<String>, &'static str) {
        match state
            .gateway_url
            .as_deref()
            .and_then(|raw| validate_gateway_url(raw).ok())
        {
            Some(url) => (Some(url), "saved"),
            None => match &self.env_gateway_url {
                Some(url) => (Some(url.clone()), "env"),
                None => match &self.default_gateway_url {
                    Some(url) => (Some(url.clone()), "default"),
                    None => (None, "unconfigured"),
                },
            },
        }
    }

    pub(crate) fn resolve(&self) -> Result<ResolvedGateway> {
        let state = self.load_state()?;
        let creds = self.load_credentials()?;
        let (gateway_url, gateway_url_source) = self.effective_gateway_url(&state);
        let cred_bound_url = creds
            .gateway_url
            .as_deref()
            .and_then(|raw| validate_gateway_url(raw).ok());
        // 仅当凭据文件显式绑定的规范化 Gateway 地址与当前生效地址完全一致时，才解析 apiToken/sessionToken。
        let origin_matches = gateway_url.is_some() && cred_bound_url == gateway_url;
        let api_token = if origin_matches {
            creds.api_token.filter(|v| !v.is_empty())
        } else {
            None
        };
        let session_token = if origin_matches {
            creds.session_token.filter(|v| !v.is_empty())
        } else {
            None
        };
        let user = if session_token.is_some() {
            state.user
        } else {
            None
        };
        Ok(ResolvedGateway {
            gateway_url,
            gateway_url_source,
            api_token,
            session_token,
            user,
        })
    }
}

/// 校验并规范化 Gateway URL（scheme/host 小写、去除默认端口与末尾斜杠），用于同源比对与请求拼接。
pub(crate) fn validate_gateway_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && trimmed.len() <= MAX_URL_LEN,
        "INVALID_PARAMS"
    );
    let parsed = url::Url::parse(trimmed).map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
    ensure!(
        matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some()
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none(),
        "INVALID_PARAMS"
    );
    let origin = parsed.origin().ascii_serialization();
    ensure!(origin != "null", "INVALID_PARAMS");
    let path = parsed.path().trim_end_matches('/');
    if path.is_empty() {
        Ok(origin)
    } else {
        Ok(format!("{origin}{path}"))
    }
}

pub(crate) fn validate_token(token: &str) -> Result<()> {
    ensure!(
        !token.is_empty()
            && token.len() <= MAX_TOKEN_LEN
            && !token.contains(['\r', '\n', '\0'])
            && token.bytes().all(|b| (0x20..=0x7e).contains(&b)),
        "INVALID_PARAMS"
    );
    Ok(())
}

fn decode_path_segment(raw_segment: &str) -> Result<String> {
    let bytes = raw_segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            ensure!(i + 2 < bytes.len(), "INVALID_PARAMS");
            let hi = (bytes[i + 1] as char)
                .to_digit(16)
                .context("INVALID_PARAMS")?;
            let lo = (bytes[i + 2] as char)
                .to_digit(16)
                .context("INVALID_PARAMS")?;
            let decoded = ((hi << 4) | lo) as u8;
            // 禁止在单段路径内编码斜杠、反斜杠或控制字符，防止 Go ServeMux 路径规避与穿越。
            ensure!(
                decoded >= 0x20 && decoded != 0x7f && decoded != b'/' && decoded != b'\\',
                "INVALID_PARAMS"
            );
            out.push(decoded);
            i += 3;
        } else {
            ensure!(bytes[i] >= 0x20 && bytes[i] != 0x7f, "INVALID_PARAMS");
            out.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(out).map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
    ensure!(
        !decoded.is_empty() && decoded != "." && decoded != "..",
        "INVALID_PARAMS"
    );
    Ok(decoded)
}

fn is_valid_provider_segment(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

fn is_allowed_route(method: &str, segs: &[&str]) -> bool {
    match (method, segs) {
        ("GET", ["auth", "check"]) => true,
        ("GET" | "PATCH", ["me"]) => true,
        ("GET" | "POST", ["bots"]) => true,
        ("GET" | "PATCH" | "DELETE", ["bots", _]) => true,
        ("POST", ["bots", _, "prewarm" | "interrupt" | "read" | "attachments"]) => true,
        ("GET" | "POST", ["bots", _, "messages"]) => true,
        ("POST", ["bots", _, "approvals", _]) => true,
        ("POST", ["bots", _, "prompts", _]) => true,
        ("GET", ["bots", _, "routines"]) => true,
        ("POST", ["bots", _, "routines", _, "pause" | "resume" | "run"]) => true,
        ("DELETE", ["bots", _, "routines", _]) => true,
        ("GET", ["bots", _, "tool-ops"]) => true,
        ("POST", ["bots", _, "tool-ops", "watches", _, "check"]) => true,
        ("DELETE", ["bots", _, "tool-ops", "watches", _]) => true,
        ("GET", ["bots", _, "library"]) => true,
        ("DELETE", ["bots", _, "memories", _]) => true,
        ("GET", ["bots", _, "artifacts", _]) => true,
        ("GET", ["bots", _, "computer"]) => true,
        ("POST", ["bots", _, "computer", "wake" | "sleep"]) => true,
        ("GET", ["oauth-connectors"]) => true,
        ("GET" | "DELETE", ["oauth-connectors", provider])
            if is_valid_provider_segment(provider) =>
        {
            true
        }
        ("POST", ["oauth-connectors", provider, "connect"])
            if is_valid_provider_segment(provider) =>
        {
            true
        }
        ("PATCH", ["oauth-connectors", provider, "scopes"])
            if is_valid_provider_segment(provider) =>
        {
            true
        }
        ("GET", ["devices"]) => true,
        ("POST", ["devices", "pair", "app-init" | "confirm"]) => true,
        ("GET", ["devices", "pair", "lookup"]) => true,
        ("PATCH" | "DELETE", ["devices", _]) => true,
        ("GET", ["bots", _, "devices"]) => true,
        ("PUT" | "DELETE", ["bots", _, "devices", _]) => true,
        ("GET", ["bots", _, "device-jobs"]) => true,
        ("POST", ["bots", _, "device-jobs", _, "stop"]) => true,
        _ => false,
    }
}

/// 严格校验转发给 `bot-gateway` 的相对 API 路径与 HTTP 方法：
/// 先对所有段执行严格百分号解码并阻断路径穿越，再按 `(method, canonical decoded path)` 白名单放行，
/// 彻底封堵通过 `%61uth/login` 等编码形式绕过专用登录处理器窃取 bearer token 的通道。
pub(crate) fn validate_api_path(method: &str, raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    ensure!(
        trimmed.starts_with('/')
            && trimmed.len() <= MAX_PATH_LEN
            && !trimmed.contains(['\0', '\r', '\n', '\t', '\\'])
            && !trimmed.contains('#'),
        "INVALID_PARAMS"
    );
    let (path_only, query_opt) = match trimmed.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (trimmed, None),
    };
    ensure!(!path_only.contains("//"), "INVALID_PARAMS");
    let raw_segments: Vec<&str> = path_only.trim_start_matches('/').split('/').collect();
    ensure!(raw_segments.len() >= 3, "INVALID_PARAMS");

    let mut decoded_segments = Vec::with_capacity(raw_segments.len());
    for seg in &raw_segments {
        decoded_segments.push(decode_path_segment(seg)?);
    }

    ensure!(
        decoded_segments[0] == "api" && decoded_segments[1] == "v1",
        "INVALID_PARAMS"
    );
    // 静态前缀 `/api/v1/` 不允许百分号编码变体。
    ensure!(
        raw_segments[0] == "api" && raw_segments[1] == "v1",
        "INVALID_PARAMS"
    );

    let rest_decoded: Vec<&str> = decoded_segments[2..].iter().map(String::as_str).collect();
    if rest_decoded.first().copied() == Some("auth") {
        ensure!(
            method == "GET"
                && rest_decoded.as_slice() == ["auth", "check"]
                && path_only == "/api/v1/auth/check",
            "FORBIDDEN"
        );
    }
    ensure!(is_allowed_route(method, &rest_decoded), "FORBIDDEN");

    if let Some(query) = query_opt {
        ensure!(
            query.bytes().all(|b| (0x21..=0x7e).contains(&b)),
            "INVALID_PARAMS"
        );
    }
    Ok(trimmed.to_owned())
}

pub(crate) fn to_ws_stream_url(base_url: &str) -> Result<String> {
    let normalized = validate_gateway_url(base_url)?;
    let full = format!("{normalized}/api/v1/stream");
    let mut parsed = url::Url::parse(&full).context("INVALID_PARAMS")?;
    let scheme = match parsed.scheme() {
        "https" => "wss",
        "http" => "ws",
        _ => anyhow::bail!("INVALID_PARAMS"),
    };
    parsed
        .set_scheme(scheme)
        .map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
    Ok(parsed.to_string())
}
