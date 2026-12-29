use crate::{MAX_LINE, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use serde_json::Value;
use std::time::Duration;
use tokio::{io::AsyncWriteExt, net::TcpStream, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async_with_config,
    tungstenite::{
        Error, Message,
        client::IntoClientRequest,
        http::{HeaderValue, header},
        protocol::WebSocketConfig,
    },
};
use url::Url;

pub mod unique;

pub type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
pub const MAX_WS: usize = 1 << 20;
pub const IO_LIMIT: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Turn,
    Live,
}

#[derive(Deserialize)]
pub enum StartTag {
    #[serde(rename = "start")]
    Start,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Managed {
    pub ping_interval_ms: u64,
    pub ping_timeout_ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    #[serde(rename = "type")]
    pub _tag: StartTag,
    pub version: u8,
    pub mode: Mode,
    pub url: String,
    #[serde(default, deserialize_with = "unique::settings")]
    pub settings: Option<Value>,
    pub onset_profile: Option<String>,
    pub max_inflight: Option<usize>,
    pub subprotocol: Option<String>,
    pub receipt_timeout_ms: Option<u64>,
    pub managed: Option<Managed>,
}

#[derive(Deserialize)]
pub enum CancelScope {
    #[serde(rename = "server_current")]
    Current,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    Append {
        seq: u64,
        audio: String,
        playing: Option<bool>,
    },
    End,
    Cancel {
        scope: CancelScope,
        response_id: String,
    },
    Truncate {
        item_id: String,
        audio_end_ms: u64,
    },
    Close,
}

fn endpoint(raw: &str, local: bool) -> Result<Url> {
    let url = Url::parse(raw).map_err(|_| "BAD_ENDPOINT")?;
    if url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || url.query_pairs().any(|(k, _)| {
            matches!(
                k.to_ascii_lowercase().as_str(),
                "access_token" | "api_key" | "token" | "key" | "authorization"
            )
        })
        || if local {
            url.scheme() != "ws" || url.host_str() != Some("127.0.0.1")
        } else {
            url.scheme() != "wss"
        }
    {
        return Err("BAD_ENDPOINT");
    }
    Ok(url)
}

// Optional gateway authentication for Live only. Never take this from IPC.
fn live_cookie(url: &Url, target: &str, cookie: &str) -> Result<HeaderValue> {
    if url.scheme() != "wss"
        || url.query().is_some()
        || target != url.as_str()
        || cookie.len() > 8192
    {
        return Err("BAD_AUTH");
    }
    let (name, value) = cookie.split_once('=').ok_or("BAD_AUTH")?;
    if name.is_empty()
        || !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        || value.is_empty()
        || !value
            .bytes()
            .all(|b| matches!(b, 0x21 | 0x23..=0x2b | 0x2d..=0x3a | 0x3c..=0x5b | 0x5d..=0x7e))
    {
        return Err("BAD_AUTH");
    }
    let mut header = HeaderValue::from_str(cookie).map_err(|_| "BAD_AUTH")?;
    header.set_sensitive(true);
    Ok(header)
}

pub async fn open(start: &Start, local: bool) -> Result<Socket> {
    let url = endpoint(&start.url, local)?;
    let mut request = url
        .as_str()
        .into_client_request()
        .map_err(|_| "BAD_ENDPOINT")?;
    if !local {
        let token = std::env::var("AREAL_REALTIME_TOKEN").map_err(|_| "MISSING_AUTH")?;
        if token.trim().is_empty() || token.chars().any(char::is_whitespace) {
            return Err("BAD_AUTH");
        }
        let mut value =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| "BAD_AUTH")?;
        value.set_sensitive(true);
        request.headers_mut().insert(header::AUTHORIZATION, value);
        if matches!(start.mode, Mode::Live) {
            match (
                std::env::var_os("AREAL_LIVE_AUTH_URL"),
                std::env::var_os("AREAL_LIVE_AUTH_COOKIE"),
            ) {
                (None, None) => {}
                (Some(target), Some(cookie)) => {
                    let auth = live_cookie(
                        &url,
                        target.to_str().ok_or("BAD_AUTH")?,
                        cookie.to_str().ok_or("BAD_AUTH")?,
                    )?;
                    request.headers_mut().insert(header::COOKIE, auth);
                }
                _ => return Err("BAD_AUTH"),
            }
        }
    }
    if let Some(protocol) = start.subprotocol.as_ref() {
        if protocol.is_empty()
            || protocol.len() > 128
            || !protocol
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._+".contains(&b))
        {
            return Err("BAD_SUBPROTOCOL");
        }
        request.headers_mut().insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            HeaderValue::from_str(protocol).map_err(|_| "BAD_SUBPROTOCOL")?,
        );
    }
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_WS))
        .max_frame_size(Some(MAX_WS))
        .write_buffer_size(0)
        .max_write_buffer_size(MAX_WS * 2);
    let (socket, response) = connect_async_with_config(request, Some(config), true)
        .await
        .map_err(|e| open_error(e, start.managed.is_some()))?;
    if response
        .headers()
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|s| s.to_str().ok())
        != start.subprotocol.as_deref()
    {
        return Err("BAD_SUBPROTOCOL");
    }
    Ok(socket)
}

fn open_error(error: Error, managed: bool) -> &'static str {
    match error {
        Error::Http(response) if matches!(response.status().as_u16(), 401 | 403) => {
            if managed {
                "HTTP_AUTH_REJECTED"
            } else {
                "AUTH_REJECTED"
            }
        }
        Error::Http(_) => "UPGRADE_REJECTED",
        Error::Tls(_) => "TLS_FAILED",
        // tokio-rustls 会把证书验证等 TLS 错误包装成 I/O 错误。按错误类型区分，
        // 不解析或回传可能带上游地址及细节的错误文本。
        Error::Io(io)
            if io
                .get_ref()
                .is_some_and(|cause| cause.is::<rustls::Error>()) =>
        {
            "TLS_FAILED"
        }
        Error::Io(io)
            if managed
                && matches!(
                    io.kind(),
                    std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe
                ) =>
        {
            "TRANSPORT_RESET"
        }
        _ => "CONNECT_FAILED",
    }
}

pub fn decode(data: &str) -> Result<Vec<u8>> {
    let bytes = STANDARD.decode(data).map_err(|_| "BAD_BASE64")?;
    if bytes.len() > MAX_WS {
        return Err("FRAME_TOO_LARGE");
    }
    Ok(bytes)
}

pub async fn send(socket: &mut Socket, msg: Message) -> Result<()> {
    if msg.len() > MAX_WS {
        return Err("FRAME_TOO_LARGE");
    }
    timeout(IO_LIMIT, socket.send(msg))
        .await
        .map_err(|_| "WRITE_TIMEOUT")?
        .map_err(|_| "WRITE_FAILED")
}

pub async fn receive(socket: &mut Socket) -> Result<Message> {
    loop {
        match socket.next().await {
            Some(Ok(msg @ (Message::Text(_) | Message::Binary(_)))) => return Ok(msg),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) | None => return Err("REMOTE_CLOSED"),
            _ => return Err("READ_FAILED"),
        }
    }
}

pub fn as_event(msg: Message) -> Result<Value> {
    let Message::Text(bytes) = msg else {
        return Err("BAD_MESSAGE");
    };
    let value: Value = serde_json::from_str(&bytes).map_err(|_| "BAD_MESSAGE")?;
    if value["type"] == "error"
        && matches!(
            value["error"]["code"].as_str(),
            Some("unauthorized" | "forbidden")
        )
    {
        return Err("AUTH_REJECTED");
    }
    Ok(value)
}

pub async fn emit(event: &Value) -> Result<()> {
    let mut bytes = serde_json::to_vec(event).map_err(|_| "BAD_OUTPUT")?;
    if bytes.len() >= MAX_LINE {
        return Err("OUTPUT_TOO_LARGE");
    }
    bytes.push(b'\n');
    timeout(IO_LIMIT, async {
        let mut writer = tokio::io::stdout();
        writer.write_all(&bytes).await?;
        writer.flush().await
    })
    .await
    .map_err(|_| "OUTPUT_TIMEOUT")?
    .map_err(|_| "OUTPUT_FAILED")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn live_gateway_auth_is_sensitive_single_and_bound_to_one_wss_endpoint() {
        let address = "wss://voice.example.org/a";
        let url = endpoint(address, false).unwrap();
        let auth = live_cookie(&url, address, "Gateway=test==").unwrap();
        assert!(auth.is_sensitive());
        assert!(!format!("{auth:?}").contains("test"));
        for other in ["wss://voice.example.org/b", "wss://other.example.org/a", ""] {
            assert!(live_cookie(&url, other, "Gateway=test").is_err());
        }
        for bad in [
            "a=",
            "=x",
            "x",
            "a=v;",
            "a=v,b=b",
            "a=v b",
            "a=v\r\nb: y",
            "a=\"v\"",
            "a=v\\",
        ] {
            assert!(live_cookie(&url, address, bad).is_err());
        }
        for raw in ["ws://127.0.0.1/a", "wss://voice.example.org/a?other=1"] {
            assert!(live_cookie(&Url::parse(raw).unwrap(), raw, "Gateway=x").is_err());
        }
        assert!(live_cookie(&url, address, &format!("a={}", "x".repeat(8191))).is_err());
    }

    #[test]
    fn wrapped_tls_failures_do_not_masquerade_as_transport_loss() {
        use std::io::{Error as IoError, ErrorKind};
        let tls = IoError::new(
            ErrorKind::InvalidData,
            rustls::Error::General("private".to_owned()),
        );
        assert_eq!(open_error(Error::Io(tls), true), "TLS_FAILED");
        assert_eq!(
            open_error(Error::Io(ErrorKind::InvalidData.into()), true),
            "CONNECT_FAILED"
        );
        assert_eq!(
            open_error(Error::Io(ErrorKind::ConnectionReset.into()), true),
            "TRANSPORT_RESET"
        );
    }

    #[test]
    fn loopback_and_authenticated_endpoints_do_not_mix() {
        for url in [
            "ws://example.org",
            "ws://127.0.0.1",
            "wss://x@host",
            "wss://host/#x",
            "wss://host/?token=redacted",
        ] {
            assert!(endpoint(url, false).is_err());
        }
        assert!(endpoint("ws://127.0.0.1", true).is_ok());
        assert!(endpoint("ws://example.org", true).is_err());
        assert!(endpoint("wss://example.org", true).is_err());
        assert!(endpoint("wss://example.org/?model=example", false).is_ok());
    }
}
