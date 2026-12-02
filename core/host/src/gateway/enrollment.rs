use super::*;

pub(super) fn normalize_relay_path(raw_url: &str, parsed_path: &str) -> Result<String> {
    let after_scheme = raw_url
        .split_once("://")
        .map(|(_, rest)| rest)
        .ok_or_else(|| error("invalid-origin", "Remote network: invalid-origin"))?;
    let raw_path = match after_scheme.find('/') {
        Some(idx) => &after_scheme[idx..],
        None => "/",
    };
    ensure!(
        !raw_path.contains('\\') && !raw_path.contains('%') && !raw_path.contains("//"),
        error("invalid-origin", "Remote network: invalid-origin")
    );
    let trimmed = parsed_path.trim_end_matches('/');
    ensure!(
        raw_path.trim_end_matches('/') == trimmed,
        error("invalid-origin", "Remote network: invalid-origin")
    );
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    ensure!(
        trimmed.starts_with('/') && trimmed.len() <= 256,
        error("invalid-origin", "Remote network: invalid-origin")
    );
    for seg in trimmed[1..].split('/') {
        ensure!(
            !seg.is_empty()
                && seg != "."
                && seg != ".."
                && seg
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
            error("invalid-origin", "Remote network: invalid-origin")
        );
    }
    Ok(trimmed.to_owned())
}

/// Validates a strict pure HTTPS origin (`https://relay.example.org`, no path, no trailing slash)
/// for standalone `authMode: "code"` relay enrollment.
pub(super) fn origin(value: &Value) -> Result<String> {
    let value = value
        .as_str()
        .map(str::trim)
        .ok_or_else(|| error("invalid-origin", "Remote network: invalid-origin"))?;
    let parsed = url::Url::parse(value)
        .map_err(|_| error("invalid-origin", "Remote network: invalid-origin"))?;
    let origin = parsed.origin().ascii_serialization();
    ensure!(
        parsed.scheme() == "https"
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.path() == "/"
            && parsed.query().is_none()
            && parsed.fragment().is_none()
            && value == origin,
        error("invalid-origin", "Remote network: invalid-origin")
    );
    Ok(origin)
}

/// Validates and normalizes an HTTPS Relay Base URL, accepting either a pure HTTPS origin
/// (`https://relay.example.org`) or a clean path-prefixed HTTPS Base URL
/// (`https://gateway.example.org/app/bot/relay`), with no trailing slash.
pub(super) fn https_base_url(value: &Value) -> Result<String> {
    let value = value
        .as_str()
        .map(str::trim)
        .ok_or_else(|| error("invalid-origin", "Remote network: invalid-origin"))?;
    let parsed = url::Url::parse(value)
        .map_err(|_| error("invalid-origin", "Remote network: invalid-origin"))?;
    ensure!(
        parsed.scheme() == "https"
            && parsed.username().is_empty()
            && parsed.password().is_none()
            && parsed.query().is_none()
            && parsed.fragment().is_none()
            && parsed.host_str().is_some(),
        error("invalid-origin", "Remote network: invalid-origin")
    );
    let clean_path = normalize_relay_path(value, parsed.path())?;
    let base = format!("{}{}", parsed.origin().ascii_serialization(), clean_path);
    ensure!(
        value.trim_end_matches('/') == base,
        error("invalid-origin", "Remote network: invalid-origin")
    );
    Ok(base)
}

/// Derives `{gateway_url}/relay` from a signed-in Bot gateway URL and verifies
/// any caller-provided override stays strictly under the same HTTPS gateway origin & prefix
/// so the Bot Bearer token is never transmitted to an untrusted host.
pub(super) fn bot_relay_base(gateway_url: &str, requested: Option<&Value>) -> Result<String> {
    let gw = https_base_url(&json!(gateway_url))?;
    let expected = format!("{gw}/relay");
    if let Some(req_val) = requested {
        if !req_val.is_null() && req_val.as_str().map(str::trim).unwrap_or_default() != "" {
            let normalized = https_base_url(req_val)?;
            ensure!(
                normalized == expected,
                error(
                    "invalid-origin",
                    "账号中继地址必须与当前已登录的 Bot 网关一致"
                )
            );
        }
    }
    Ok(expected)
}
pub(super) fn code(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|value| {
            value.len() == 43
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        })
        .ok_or_else(|| error("invalid-code", "请输入管理员生成的一次性登记码"))
}
pub(super) enum Outcome {
    Registered(Value),
    Rejected,
    QuotaExceeded,
    CertificateRejected(&'static str),
    ConnectFailed,
}
fn certificate_code(error: &rustls::Error) -> Option<&'static str> {
    use rustls::CertificateError;
    match error {
        rustls::Error::InvalidCertificate(CertificateError::UnknownIssuer) => {
            Some("UNABLE_TO_GET_ISSUER_CERT_LOCALLY")
        }
        rustls::Error::InvalidCertificate(
            CertificateError::Expired | CertificateError::ExpiredContext { .. },
        ) => Some("CERT_HAS_EXPIRED"),
        rustls::Error::InvalidCertificate(
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
        ) => Some("ERR_TLS_CERT_ALTNAME_INVALID"),
        _ => None,
    }
}
fn certificate_cause(error: &(dyn std::error::Error + 'static)) -> Option<&'static str> {
    let mut source = Some(error);
    while let Some(current) = source {
        if let Some(tls) = current.downcast_ref::<rustls::Error>() {
            return certificate_code(tls);
        }
        source = if let Some(io) = current.downcast_ref::<std::io::Error>() {
            io.get_ref().map(|inner| inner as &dyn std::error::Error)
        } else {
            current.source()
        };
    }
    None
}
fn rejected_certificate(error: &reqwest::Error) -> Option<&'static str> {
    if !error.is_connect() {
        return None;
    }
    certificate_cause(error)
}
fn build_tls_http_client() -> Result<reqwest::Client> {
    let mut roots = rustls::RootCertStore::empty();
    roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
    ensure!(!roots.is_empty(), "no TLS trust roots");
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(reqwest::Client::builder()
        .use_preconfigured_tls(tls)
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(15))
        .build()?)
}

pub(super) async fn register(origin: &str, code: &str) -> Result<Outcome> {
    let client = build_tls_http_client()?;
    let mut response = match client
        .post(format!("{origin}/enroll"))
        .json(&json!({"code":code}))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            if let Some(code) = rejected_certificate(&error) {
                return Ok(Outcome::CertificateRejected(code));
            }
            if error.is_connect() {
                return Ok(Outcome::ConnectFailed);
            }
            return Err(error.into());
        }
    };
    if matches!(response.status().as_u16(), 403 | 429) {
        return Ok(Outcome::Rejected);
    }
    ensure!(
        response.status() == reqwest::StatusCode::CREATED,
        "Relay enrollment response is unresolved"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 4096,
            "Relay enrollment response exceeds its limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes)?;
    let capability = self::code(&value["capability"])?;
    ensure!(
        value["room"].as_str() == Some(storage::digest(capability.as_bytes()).as_str()),
        "invalid Relay enrollment receipt"
    );
    Ok(Outcome::Registered(
        json!({"room":value["room"],"capability":capability}),
    ))
}

/// Self-service desktop room registration against a Bot-hosted Remote Relay (`POST {base}/api/v1/rooms`)
/// using the logged-in Bot Bearer session held by the Rust Host.
pub(super) async fn register_with_bot_bearer(
    relay_base: &str,
    bearer_token: &str,
    label: &str,
) -> Result<Outcome> {
    let client = build_tls_http_client()?;
    let mut response = match client
        .post(format!("{relay_base}/api/v1/rooms"))
        .bearer_auth(bearer_token)
        .json(&json!({"label": label}))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            if let Some(code) = rejected_certificate(&error) {
                return Ok(Outcome::CertificateRejected(code));
            }
            if error.is_connect() {
                return Ok(Outcome::ConnectFailed);
            }
            return Err(error.into());
        }
    };
    if response.status().as_u16() == 429 {
        return Ok(Outcome::QuotaExceeded);
    }
    if matches!(response.status().as_u16(), 401 | 403) {
        return Ok(Outcome::Rejected);
    }
    ensure!(
        response.status() == reqwest::StatusCode::CREATED,
        "Bot Relay registration response is unresolved"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 4096,
            "Bot Relay registration response exceeds its limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&bytes)?;
    let capability = self::code(&value["capability"])?;
    ensure!(
        value["room"].as_str() == Some(storage::digest(capability.as_bytes()).as_str()),
        "invalid Bot Relay registration receipt"
    );
    Ok(Outcome::Registered(
        json!({"room":value["room"],"capability":capability}),
    ))
}

pub(super) fn has_active_room(list: &Value, room: &str) -> bool {
    list["rooms"].as_array().is_some_and(|rooms| {
        rooms.iter().any(|item| {
            item["room"].as_str() == Some(room) && item["status"].as_str() == Some("active")
        })
    })
}

pub(super) async fn list_bot_rooms(relay_base: &str, bearer_token: &str) -> Result<Value> {
    let client = build_tls_http_client()
        .map_err(|_| error("relay-rooms-failed", "初始化中继 HTTP 客户端失败"))?;
    let mut response = client
        .get(format!("{relay_base}/api/v1/rooms"))
        .bearer_auth(bearer_token)
        .send()
        .await
        .map_err(|_| {
            error(
                "relay-rooms-failed",
                "读取账号中继房间列表失败，请检查网络连接",
            )
        })?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        error("relay-rooms-failed", "读取账号中继房间列表失败")
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| error("relay-rooms-failed", "读取账号中继房间列表响应中断"))?
    {
        ensure!(
            bytes.len() + chunk.len() <= 65536,
            error("relay-rooms-failed", "账号中继房间列表响应过大")
        );
        bytes.extend_from_slice(&chunk);
    }
    let parsed: Value = serde_json::from_slice(&bytes)
        .map_err(|_| error("relay-rooms-failed", "账号中继房间列表响应格式无效"))?;
    Ok(parsed)
}

pub(super) async fn revoke_bot_room(
    relay_base: &str,
    bearer_token: &str,
    room: &str,
) -> Result<Value> {
    ensure!(
        room.len() == 64 && room.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        error("invalidRequest", "无效的 Relay Room ID")
    );
    let client = build_tls_http_client()
        .map_err(|_| error("relay-revoke-failed", "初始化中继 HTTP 客户端失败"))?;
    let mut response = client
        .delete(format!("{relay_base}/api/v1/rooms/{room}"))
        .bearer_auth(bearer_token)
        .send()
        .await
        .map_err(|_| {
            error(
                "relay-revoke-failed",
                "撤销账号中继房间请求未送达或连接中断，请刷新房间列表确认",
            )
        })?;
    ensure!(
        response.status() == reqwest::StatusCode::OK,
        error("relay-revoke-failed", "撤销账号中继房间失败")
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| {
        error(
            "relay-revoke-failed",
            "撤销账号中继房间响应中断，请刷新房间列表确认",
        )
    })? {
        ensure!(
            bytes.len() + chunk.len() <= 4096,
            error("relay-revoke-failed", "撤销账号中继房间响应过大")
        );
        bytes.extend_from_slice(&chunk);
    }
    let parsed: Value = serde_json::from_slice(&bytes)
        .map_err(|_| error("relay-revoke-failed", "撤销账号中继房间响应格式无效"))?;
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_supported_certificate_failures_are_definite_rejections() {
        for (failure, expected) in [
            (
                rustls::CertificateError::UnknownIssuer,
                "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
            ),
            (rustls::CertificateError::Expired, "CERT_HAS_EXPIRED"),
            (
                rustls::CertificateError::NotValidForName,
                "ERR_TLS_CERT_ALTNAME_INVALID",
            ),
        ] {
            assert_eq!(
                certificate_code(&rustls::Error::InvalidCertificate(failure)),
                Some(expected)
            );
        }
        assert_eq!(
            certificate_code(&rustls::Error::InvalidCertificate(
                rustls::CertificateError::BadSignature
            )),
            None
        );
        assert_eq!(
            certificate_code(&rustls::Error::General("unresolved transport".into())),
            None
        );
    }

    #[test]
    fn connector_io_wrappers_preserve_typed_certificate_causes() {
        let certificate = std::io::Error::other(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            rustls::Error::InvalidCertificate(rustls::CertificateError::UnknownIssuer),
        ));
        assert_eq!(
            certificate_cause(&certificate),
            Some("UNABLE_TO_GET_ISSUER_CERT_LOCALLY")
        );
        let transport = std::io::Error::other(std::io::Error::other("disconnected"));
        assert_eq!(certificate_cause(&transport), None);
    }

    #[test]
    fn origin_accepts_root_and_path_prefixed_base_and_rejects_traversal() {
        assert_eq!(
            origin(&json!("https://relay.example.org")).unwrap(),
            "https://relay.example.org"
        );
        assert!(origin(&json!("https://relay.example.org/")).is_err());
        assert!(origin(&json!("https://relay.example.org/path")).is_err());

        assert_eq!(
            https_base_url(&json!("https://relay.example.org")).unwrap(),
            "https://relay.example.org"
        );
        assert_eq!(
            https_base_url(&json!("https://gateway.example.org/app/bot/relay/")).unwrap(),
            "https://gateway.example.org/app/bot/relay"
        );
        assert!(https_base_url(&json!("https://gateway.example.org/app/../secret")).is_err());
        assert!(https_base_url(&json!("https://gateway.example.org/app/../")).is_err());
        assert!(https_base_url(&json!("https://gateway.example.org/./")).is_err());
        assert!(https_base_url(&json!("https://gateway.example.org/app//relay")).is_err());
        assert!(https_base_url(&json!("https://gateway.example.org/app/bot/relay?x=1")).is_err());
        assert!(https_base_url(&json!("http://gateway.example.org/app/bot/relay")).is_err());

        assert_eq!(
            bot_relay_base("https://gateway.example.org/app/bot", None).unwrap(),
            "https://gateway.example.org/app/bot/relay"
        );
        assert!(
            bot_relay_base(
                "https://gateway.example.org/app/bot",
                Some(&json!("https://attacker.example/relay"))
            )
            .is_err()
        );
    }
}
