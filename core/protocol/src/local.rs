//! 本机连接的值契约。调用方负责从受信的文件、进程和连接取得观测值。
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
pub struct BindingProof<'a> {
    pub uid: u32,
    pub lock: (u64, u64),
    #[serde(rename = "bootUUID")]
    pub boot: &'a str,
    #[serde(rename = "tokenDigest")]
    pub token_digest: &'a str,
}

impl BindingProof<'_> {
    // 清理上一轮开机留下的绑定时，仅核对锁的归属。
    pub fn owner_matches(&self, uid: u32, lock: (u64, u64)) -> bool {
        self.uid == uid && self.lock == lock
    }
    pub fn credentials_match(&self, boot: &str, digest: &str) -> bool {
        self.boot == boot && self.token_digest == digest
    }
}

pub fn paths_match(dir: &Path, expected: &Path, socket: &Path, auth: &Path) -> bool {
    socket.as_os_str() == expected.as_os_str()
        && auth.as_os_str() == dir.join("auth.json").as_os_str()
}

pub fn peer_matches(uid: u32, pid: u32, peer_uid: u32, peer_pid: Option<i32>) -> bool {
    uid == peer_uid && peer_pid.is_some_and(|p| p > 0 && p as u32 == pid)
}

pub fn hello_matches(reply: &Value, host: &str, generation: &str) -> bool {
    !host.is_empty()
        && !generation.is_empty()
        && reply["hostId"] == host
        && reply["generation"] == generation
}

pub fn control_socket_path(dir: &Path, uid: u32, digest: impl FnOnce(&[u8]) -> String) -> PathBuf {
    let inline = dir.join("control.sock");
    if inline.as_os_str().len() < 104 {
        return inline;
    }
    let hash = digest(dir.as_os_str().as_encoded_bytes());
    PathBuf::from(format!("/tmp/areal-{uid}/{hash}.sock"))
}

pub struct StopDiagnostic(Value);

impl StopDiagnostic {
    pub fn into_value(self) -> Value {
        self.0
    }

    pub fn parse(receipt: &Value) -> Option<Self> {
        let d = &receipt["stopDiagnostic"];
        if !matches!(
            d["category"].as_str(),
            Some(
                "activeWork"
                    | "unresolvedStartup"
                    | "missingCleanupProof"
                    | "globalStopPending"
                    // 过渡：到 0.2.0 删。清理旧版停机诊断映射。
                    | "legacyUnknown"
            )
        ) {
            return None;
        }
        let mut result = json!({"stopId":receipt["requestId"], "category":d["category"]});
        for key in ["blockerRequestId", "generation", "method", "phase"] {
            result[key] = d[key].as_str().filter(|s| !s.is_empty())?.into();
        }
        for key in ["projectId", "projectLabel", "missingProofCategory"] {
            if d[key].is_string() {
                result[key] = d[key].clone();
            }
        }
        Some(Self(result))
    }
}

pub enum WsFailure {
    NoHandshake,
    UnexpectedEof,
    Reset,
    Refused,
    Aborted,
    BrokenPipe,
    IoTimeout,
    Io,
    Capacity,
    WriteBufferFull,
    Protocol,
    Utf8,
    Closed,
    HandshakeRejected,
    Other,
    Timeout,
}

pub struct WsCloseClass {
    pub code: &'static str,
    pub detail: &'static str,
}

impl WsCloseClass {
    pub fn failure(operation: &str, failure: WsFailure) -> Self {
        use WsFailure::*;
        let write = match operation {
            "request" | "rpc_reply" => Some("request_send_failed"),
            "pong" => Some("pong_send_failed"),
            _ => None,
        };
        let (family, detail) = match failure {
            NoHandshake => ("stream_eof", "without_close_handshake"),
            UnexpectedEof => ("stream_eof", "unexpected_eof"),
            Reset => ("websocket_io", "connection_reset"),
            Refused => ("websocket_io", "connection_refused"),
            Aborted => ("websocket_io", "connection_aborted"),
            BrokenPipe => ("websocket_io", "broken_pipe"),
            IoTimeout => ("websocket_io", "io_timeout"),
            Io => ("websocket_io", "io_error"),
            Capacity => ("frame_capacity", "capacity_exceeded"),
            WriteBufferFull => ("frame_capacity", "write_buffer_full"),
            Protocol => ("websocket_protocol", "protocol_violation"),
            Utf8 => ("websocket_protocol", "invalid_utf8"),
            Closed => ("stream_eof", "stream_ended"),
            HandshakeRejected => ("websocket_error", "handshake_rejected"),
            Other => ("websocket_error", "websocket_failure"),
            Timeout if write.is_some() => ("websocket_error", "write_timeout"),
            Timeout => ("websocket_error", "connect_timeout"),
        };
        Self {
            code: write.unwrap_or(family),
            detail,
        }
    }

    pub fn peer(code: Option<u16>, reason: Option<&str>) -> Self {
        // 只匹配 Core 明确定义的码与常量对；任意其他 reason 均不进入显示或诊断。
        let detail = match (code, reason) {
            (Some(1013), Some("CORE_SEND_QUEUE_FULL")) => "peer_reported_send_queue_full",
            (Some(1013), Some("SUBSCRIPTION_LAGGED")) => "peer_reported_subscription_lagged",
            (Some(1011), Some("SUBSCRIPTION_CLOSED")) => "peer_reported_subscription_closed",
            (Some(1009), Some("RESPONSE_TOO_LARGE")) => "peer_reported_response_too_large",
            _ => "close_frame",
        };
        Self {
            code: "peer_closed",
            detail,
        }
    }
}
