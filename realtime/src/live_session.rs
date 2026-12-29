//! 主动发送 session.start 的独立 Live 方言。每条连接只有一个会话，服务端
//! 未承诺逐帧回执、用户转写、回复归属、取消或排空。不得切换到另一种握手重试。
use crate::{
    Receiver, Result,
    session::{parse, transmit},
    wire::{self, Command, Socket, Start},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;

pub const PROFILE: &str = "live-session-pcm16-v1";
const RATE: u32 = 16_000;
const SAMPLES: usize = 640;
const START_LIMIT: Duration = Duration::from_secs(12);
const CLOSE_LIMIT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    profile: String,
    model: String,
}

fn model(start: &mut Start) -> Result<String> {
    let settings: Settings =
        serde_json::from_value(start.settings.take().ok_or("MISSING_PROFILE")?)
            .map_err(|_| "BAD_LIVE_SETTINGS")?;
    if settings.profile != PROFILE
        || settings.model.is_empty()
        || settings.model.len() > 256
        || settings.model.trim() != settings.model
        || settings.model.chars().any(char::is_control)
        || start.onset_profile.is_some()
        || start.max_inflight.is_some()
        || start.receipt_timeout_ms.is_some()
        || start.managed.is_some()
    {
        return Err("BAD_LIVE_SETTINGS");
    }
    Ok(settings.model)
}

async fn receive(socket: &mut Socket) -> Result<Value> {
    let Message::Text(bytes) = wire::receive(socket).await? else {
        return Err("BAD_MESSAGE");
    };
    let event = wire::unique::parse(bytes.as_bytes())?;
    if event["type"] == "error" {
        return Err(match event["error"]["code"].as_str() {
            Some("unauthorized" | "forbidden") => "AUTH_REJECTED",
            _ => "LIVE_UPSTREAM_ERROR",
        });
    }
    Ok(event)
}

async fn start_session(socket: &mut Socket, model: &str) -> Result<bool> {
    transmit(
        socket,
        json!({"type":"session.start","session":{
            "model":model,"audio":{"format":{"type":"audio/pcm","rate":RATE}}
        }}),
    )
    .await?;
    let ack = receive(socket).await?;
    let session = &ack["session"];
    let format = &session["audio"]["format"];
    if ack["type"] != "session.started"
        || format["type"] != "audio/pcm"
        || format["rate"].as_u64() != Some(RATE.into())
        || format
            .get("channels")
            .is_some_and(|n| n.as_u64() != Some(1))
        || session.get("model").is_some_and(|name| name != model)
    {
        return Err("BAD_LIVE_GRANT");
    }
    // 部分部署可能只确认采样格式。请求名和服务端确认是两个事实。
    Ok(session.get("model").is_some())
}

// 只消费已确认的两种通知。能力描述是服务端文本，不参与授权、媒体或业务输入。
fn notice(event: &Value) -> bool {
    let Some(fields) = event.as_object() else {
        return false;
    };
    if !event["event_id"].as_str().is_some_and(|s| !s.is_empty()) {
        return false;
    }
    match event["type"].as_str() {
        Some("info") => {
            fields.len() == 4 && event["code"] == "capabilities" && event["message"].is_string()
        }
        Some("session.usage.updated") => {
            fields.len() == 3
                && event["usage"].as_object().is_some_and(|u| u.len() == 1)
                && event["usage"]["seconds"]
                    .as_f64()
                    .is_some_and(|v| v.is_finite() && v >= 0.0)
        }
        _ => false,
    }
}

fn output(event: &Value) -> Result<Value> {
    let delta = &event["delta"];
    match event["type"].as_str() {
        Some("session.output_audio.delta") => {
            let audio = wire::decode(delta.as_str().ok_or("BAD_LIVE_AUDIO")?)
                .map_err(|_| "BAD_LIVE_AUDIO")?;
            if audio.is_empty() || !audio.len().is_multiple_of(2) {
                return Err("BAD_LIVE_AUDIO");
            }
        }
        Some("session.output_transcript.delta") if !delta.is_string() => {
            return Err("BAD_LIVE_TEXT");
        }
        Some("session.output_transcript.delta") => {}
        _ => return Err("BAD_LIVE_STATE"),
    }
    // 只暴露助手媒体和转写，扩展字段不能注入用户身份或工具事件。
    Ok(json!({"type":event["type"],"delta":delta}))
}

async fn close(socket: &mut Socket) -> Result<()> {
    transmit(socket, json!({"type":"session.close"})).await?;
    loop {
        let event = receive(socket).await?;
        if event["type"] == "session.closed" {
            wire::emit(&json!({"type":"session.closed"})).await?;
            let _ = wire::send(socket, Message::Close(None)).await;
            return Ok(());
        }
        // 挂断与下行可能交错，确认协议仍有效并丢弃所有迟到媒体。
        if !notice(&event) {
            output(&event)?;
        }
    }
}

pub async fn serve(mut start: Start, local: bool, rx: &mut Receiver) -> Result<()> {
    let model = model(&mut start)?;
    let (mut socket, confirmed) = timeout(START_LIMIT, async {
        let mut socket = wire::open(&start, local).await?;
        let confirmed = start_session(&mut socket, &model).await?;
        Result::Ok((socket, confirmed))
    })
    .await
    .map_err(|_| "HANDSHAKE_TIMEOUT")??;
    wire::emit(
        &json!({"type":"ready","version":1,"mode":"live","profile":PROFILE,
        "model":model,"model_confirmed":confirmed,
        "input_rate":RATE,"output_rate":RATE,"frame_samples":SAMPLES,
        "supports_cancel":false,"supports_truncate":false,"supports_receipts":false}),
    )
    .await?;
    let mut next = 0;
    loop {
        tokio::select! {
            command = rx.recv() => match parse(command)? {
                Command::Append {seq, audio, playing:None} => {
                    if seq != next || wire::decode(&audio)?.len() != SAMPLES * 2 {
                        return Err("BAD_LIVE_INPUT");
                    }
                    transmit(&mut socket, json!({"type":"session.input_audio.append","audio":audio})).await?;
                    next = seq.checked_add(1).ok_or("BAD_LIVE_INPUT")?;
                    // 本地写入完成只释放父进程的发送窗口，不代表远端已消费。
                    wire::emit(&json!({"type":"written","seq":seq})).await?;
                }
                Command::Close => return timeout(CLOSE_LIMIT, close(&mut socket))
                    .await.map_err(|_| "LIVE_TIMEOUT")?,
                _ => return Err("BAD_COMMAND"),
            },
            event = receive(&mut socket) => {
                let event = event?;
                if !notice(&event) {
                    wire::emit(&output(&event)?).await?;
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_extra_capabilities_and_invalid_names_before_connecting() {
        let start = json!({"type":"start","version":1,"mode":"live","url":"wss://example.org",
            "settings":{"profile":PROFILE,"model":"example"}});
        let parse = |value| model(&mut serde_json::from_value(value).unwrap());
        for (key, value) in [
            ("max_inflight", json!(1)),
            ("receipt_timeout_ms", json!(5000)),
            ("onset_profile", json!("unexpected")),
            (
                "managed",
                json!({"ping_interval_ms":1000,"ping_timeout_ms":1000}),
            ),
        ] {
            let mut invalid = start.clone();
            invalid[key] = value;
            assert_eq!(parse(invalid), Err("BAD_LIVE_SETTINGS"));
        }
        for name in ["", " model", "bad\nmodel", &"m".repeat(257)] {
            let mut invalid = start.clone();
            invalid["settings"]["model"] = json!(name);
            assert_eq!(parse(invalid), Err("BAD_LIVE_SETTINGS"));
        }
        let mut extra = start.clone();
        extra["settings"]["tools"] = json!([]);
        assert_eq!(parse(extra), Err("BAD_LIVE_SETTINGS"));
        assert_eq!(parse(start).as_deref(), Ok("example"));
    }
}
