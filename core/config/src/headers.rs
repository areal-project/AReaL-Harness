//! 模型推理请求的会话亲和标识与上游自定义 HTTP 头部校验及环境变量安全降级解析。
//! 环境变量输入面向外部编排器：空值、非法字符或受保护头部均安全降级并记录脱敏告警，不阻断服务启动。
use std::{collections::BTreeMap, ffi::OsString};

pub const MAX_CUSTOM_HEADERS: usize = 32;
pub const MAX_HEADER_NAME_BYTES: usize = 64;
pub const MAX_HEADER_VALUE_BYTES: usize = 1024;
pub const MAX_ENV_HEADERS_BYTES: usize = 16384;
pub const MAX_SESSION_ID_BYTES: usize = 128;

pub const SESSION_ID_ENV_NAMES: &[&str] = &["AREAL_HARNESS_SESSION_ID", "AREAL_SESSION_ID"];
pub const SESSION_ID_HEADER_ENV_NAMES: &[&str] =
    &["AREAL_HARNESS_SESSION_ID_HEADER", "AREAL_SESSION_ID_HEADER"];
pub const MODEL_HEADERS_ENV_NAMES: &[&str] =
    &["AREAL_HARNESS_MODEL_HEADERS", "AREAL_MODEL_HEADERS"];

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResolvedTransportHeaders {
    pub session_id: Option<String>,
    pub session_id_header: Option<String>,
    pub headers: Vec<(String, String)>,
    pub warnings: Vec<String>,
}

pub fn is_runtime_header_environment_name(name: &str) -> bool {
    SESSION_ID_ENV_NAMES.contains(&name)
        || SESSION_ID_HEADER_ENV_NAMES.contains(&name)
        || MODEL_HEADERS_ENV_NAMES.contains(&name)
}

pub fn is_valid_env_var_name(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.bytes().enumerate().all(|(index, byte)| {
            byte.is_ascii_alphabetic() || byte == b'_' || (index > 0 && byte.is_ascii_digit())
        })
}

/// 允许常见任务级路由前缀字符 `[A-Za-z0-9_.:-]`，禁止空白与控制字符以确保可直接拼入 HTTP 头部。
pub fn is_valid_session_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_SESSION_ID_BYTES
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
}

pub fn is_valid_http_header_token(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= MAX_HEADER_NAME_BYTES
        && name.bytes().all(|byte| {
            byte.is_ascii_alphanumeric()
                || matches!(
                    byte,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

/// 鉴权凭据、传输帧控制、WebSocket 握手及 Core 内部线程状态头部均属于受保护集合，禁止外部覆盖。
pub fn is_protected_model_header(name: &str) -> bool {
    let lower = name.trim().to_ascii_lowercase();
    lower.starts_with("sec-websocket-")
        || lower.starts_with("x-areal-")
        || matches!(
            lower.as_str(),
            "authorization"
                | "proxy-authorization"
                | "proxy-authenticate"
                | "www-authenticate"
                | "cookie"
                | "set-cookie"
                | "x-api-key"
                | "api-key"
                | "x-goog-api-key"
                | "host"
                | "content-type"
                | "content-length"
                | "content-encoding"
                | "transfer-encoding"
                | "connection"
                | "keep-alive"
                | "proxy-connection"
                | "te"
                | "trailer"
                | "upgrade"
                | "accept"
                | "accept-encoding"
                | "cache-control"
                | "expect"
                | "range"
                | "openai-beta"
                | "thread-id"
                | "x-codex-turn-state"
        )
}

pub fn normalize_custom_header_name(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if !is_valid_http_header_token(trimmed) {
        return Err("invalid HTTP header name");
    }
    if is_protected_model_header(trimmed) {
        return Err("protected HTTP header cannot be overridden");
    }
    Ok(trimmed.to_ascii_lowercase())
}

pub fn is_valid_header_value(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= MAX_HEADER_VALUE_BYTES
        && !value.chars().any(char::is_control)
        && !value
            .bytes()
            .any(|byte| (byte < 0x20 && byte != b'\t') || byte == 0x7f)
}

fn decode_percent_value(value: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(value.len());
    let input = value.as_bytes();
    let mut index = 0;
    while index < input.len() {
        if input[index] == b'%' {
            if index + 2 >= input.len() {
                return None;
            }
            let high = (input[index + 1] as char).to_digit(16)?;
            let low = (input[index + 2] as char).to_digit(16)?;
            bytes.push((high * 16 + low) as u8);
            index += 3;
        } else {
            bytes.push(input[index]);
            index += 1;
        }
    }
    String::from_utf8(bytes).ok()
}

fn insert_custom_header(
    out: &mut BTreeMap<String, String>,
    raw_name: &str,
    raw_value: &str,
    source_var: &str,
    warnings: &mut Vec<String>,
) {
    let Ok(name) = normalize_custom_header_name(raw_name) else {
        warnings.push(format!(
            "ignored invalid or protected model header name from environment variable {source_var}"
        ));
        return;
    };
    let value = raw_value.trim();
    if !is_valid_header_value(value) {
        warnings.push(format!(
            "ignored invalid value for model header '{name}' from environment variable {source_var}"
        ));
        return;
    }
    if !out.contains_key(&name) && out.len() >= MAX_CUSTOM_HEADERS {
        warnings.push(format!(
            "ignored model header '{name}' from environment variable {source_var}: maximum {MAX_CUSTOM_HEADERS} custom headers exceeded"
        ));
        return;
    }
    out.insert(name, value.to_owned());
}

fn apply_env_headers(
    raw: &str,
    source_var: &str,
    out: &mut BTreeMap<String, String>,
    warnings: &mut Vec<String>,
) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return;
    }
    if raw.len() > MAX_ENV_HEADERS_BYTES {
        warnings.push(format!(
            "ignored oversized model headers from environment variable {source_var}"
        ));
        return;
    }
    if trimmed.starts_with('{') {
        let Ok(serde_json::Value::Object(map)) = serde_json::from_str(trimmed) else {
            warnings.push(format!(
                "ignored malformed JSON model headers from environment variable {source_var}"
            ));
            return;
        };
        for (name, value) in map {
            let Some(text) = value.as_str() else {
                warnings.push(format!(
                    "ignored non-string model header value from environment variable {source_var}"
                ));
                continue;
            };
            insert_custom_header(out, &name, text, source_var, warnings);
        }
        return;
    }
    for pair in trimmed
        .split(',')
        .filter(|segment| !segment.trim().is_empty())
    {
        let Some((name, encoded_value)) = pair.split_once('=') else {
            warnings.push(format!(
                "ignored malformed key=value model header entry from environment variable {source_var}"
            ));
            continue;
        };
        let Some(decoded) = decode_percent_value(encoded_value.trim()) else {
            warnings.push(format!(
                "ignored invalid percent-encoded model header value from environment variable {source_var}"
            ));
            continue;
        };
        insert_custom_header(out, name, &decoded, source_var, warnings);
    }
}

fn read_env_lossy<'a>(
    env: &'a BTreeMap<OsString, OsString>,
    name: &str,
    warnings: &mut Vec<String>,
    label: &str,
) -> Option<&'a str> {
    let value = env.get(std::ffi::OsStr::new(name))?;
    match value.to_str() {
        Some(text) => Some(text),
        None => {
            warnings.push(format!(
                "ignored non-UTF-8 {label} from environment variable {name}"
            ));
            None
        }
    }
}

pub(crate) fn resolve_transport_headers(
    model: &crate::SelectedModelConfig,
    env: &BTreeMap<OsString, OsString>,
) -> ResolvedTransportHeaders {
    let mut warnings = Vec::new();

    let mut session_id = model
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|value| is_valid_session_id(value))
        .map(str::to_owned);
    let mut session_candidates: Vec<&str> = Vec::new();
    if let Some(custom_env) = model
        .session_id_env
        .as_deref()
        .filter(|v| is_valid_env_var_name(v))
        && !SESSION_ID_ENV_NAMES.contains(&custom_env)
    {
        session_candidates.push(custom_env);
    }
    // 从低优先级到高优先级依次尝试覆盖；非法非空值只告警并保留低层有效回退。
    session_candidates.extend(SESSION_ID_ENV_NAMES.iter().rev().copied());
    for var_name in session_candidates {
        let Some(raw) = read_env_lossy(env, var_name, &mut warnings, "model session ID") else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if is_valid_session_id(trimmed) {
            session_id = Some(trimmed.to_owned());
        } else {
            warnings.push(format!(
                "ignored invalid model session ID from environment variable {var_name}"
            ));
        }
    }

    let mut session_id_header = model
        .session_id_header
        .as_deref()
        .and_then(|name| normalize_custom_header_name(name).ok());
    for var_name in SESSION_ID_HEADER_ENV_NAMES.iter().rev().copied() {
        let Some(raw) = read_env_lossy(env, var_name, &mut warnings, "model session header name")
        else {
            continue;
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(normalized) = normalize_custom_header_name(trimmed) {
            session_id_header = Some(normalized);
        } else {
            warnings.push(format!(
                "ignored invalid or protected model session header name from environment variable {var_name}"
            ));
        }
    }

    let mut merged = BTreeMap::new();
    for (name, value) in &model.headers {
        if let Ok(normalized) = normalize_custom_header_name(name)
            && is_valid_header_value(value.trim())
            && (merged.contains_key(&normalized) || merged.len() < MAX_CUSTOM_HEADERS)
        {
            merged.insert(normalized, value.trim().to_owned());
        }
    }
    let mut header_envs: Vec<&str> = Vec::new();
    if let Some(custom_env) = model
        .headers_env
        .as_deref()
        .filter(|v| is_valid_env_var_name(v))
        && !MODEL_HEADERS_ENV_NAMES.contains(&custom_env)
    {
        header_envs.push(custom_env);
    }
    header_envs.extend(MODEL_HEADERS_ENV_NAMES.iter().rev().copied());
    for var_name in header_envs {
        let Some(raw) = read_env_lossy(env, var_name, &mut warnings, "model headers") else {
            continue;
        };
        apply_env_headers(raw, var_name, &mut merged, &mut warnings);
    }

    ResolvedTransportHeaders {
        session_id,
        session_id_header,
        headers: merged.into_iter().collect(),
        warnings,
    }
}
