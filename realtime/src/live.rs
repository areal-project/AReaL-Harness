//! SGLang-Omni 原生双工会话。仅实现已核对的公开音频协议，按连接独占状态。
//! 参考 sgl-project/sglang-omni@ea5bad3c6fd2c69ff976b64e15d4e8d107232d9a
//! 的 benchmarks/duplex/client.py 及 sglang_omni/serve/realtime/{schema,projection,protocol}.py。
//! 本模块不推断部署路径、授权方式或工具语义。上行时间戳只取自已提交采样数。

use std::collections::{HashSet, VecDeque};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};

mod response;
#[cfg(test)]
mod tests;

pub const PROFILE: &str = "sglang-omni-native-ea5bad3c";
const MAX_EVENTS: usize = 65_536;
const CONFIG: &str = "config";
const END: &str = "end";
const CLOSE: &str = "close";

type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    profile: String,
    model: String,
    input_rate: u32,
    output_rate: u32,
    #[serde(default = "default_window")]
    max_inflight: usize,
}

fn default_window() -> usize {
    8
}

#[derive(PartialEq, Eq)]
enum Phase {
    Initial,
    Negotiating,
    Streaming,
    Ending,
    Ended,
    Drained,
    Closing,
    Closed,
    Failed,
}

fn identifier(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
        .ok_or("BAD_LIVE_ID")
}

fn pcm_format(format: &Value, rate: u32) -> bool {
    format["type"] == "audio/pcm"
        && format["rate"].as_u64() == Some(u64::from(rate))
        && format.get("channels").is_none_or(|n| n.as_u64() == Some(1))
}

fn tail_policy(value: &Value) -> Result<&'static str> {
    match value.as_str() {
        Some("flush") => Ok("flush"),
        Some("pad") => Ok("pad"),
        Some("reject") => Ok("reject"),
        _ => Err("BAD_LIVE_TAIL_POLICY"),
    }
}

fn time_ms(value: &Value) -> Result<f64> {
    value
        .as_f64()
        .filter(|n| n.is_finite() && *n >= 0.0)
        .ok_or("BAD_LIVE_TIME")
}

fn check_time(value: &Value, expected: f64) -> Result<()> {
    if (time_ms(value)? - expected).abs() > 1e-6 {
        return Err("BAD_LIVE_TIME");
    }
    Ok(())
}

/// 一个实例绑定一个 WebSocket。上游协议错误后只能丢弃本实例，不能复用连接。
pub struct LiveSession {
    settings: Settings,
    phase: Phase,
    session_id: String,
    seen: HashSet<String>,
    pending: VecDeque<(u64, u64)>,
    next_seq: u64,
    samples: u64,
    next_unit: u64,
    tail: Option<&'static str>,
    cancel_enabled: bool,
    truncate_enabled: bool,
    replies: response::Replies,
}

impl LiveSession {
    pub fn new(settings: Value) -> Result<Self> {
        let settings: Settings =
            serde_json::from_value(settings).map_err(|_| "BAD_LIVE_SETTINGS")?;
        if settings.profile != PROFILE {
            return Err("UNSUPPORTED_PROFILE");
        }
        if settings.model.trim().is_empty()
            || settings.model.len() > 256
            || settings.model.chars().any(char::is_control)
            || !matches!(
                (settings.input_rate, settings.output_rate),
                (16_000, 24_000 | 22_050 | 48_000) | (24_000, 24_000)
            )
            || !(1..=64).contains(&settings.max_inflight)
        {
            return Err("BAD_LIVE_SETTINGS");
        }
        Ok(Self {
            settings,
            phase: Phase::Initial,
            session_id: String::new(),
            seen: HashSet::new(),
            pending: VecDeque::new(),
            next_seq: 0,
            samples: 0,
            next_unit: 0,
            tail: None,
            cancel_enabled: false,
            truncate_enabled: false,
            replies: response::Replies::default(),
        })
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn input_rate(&self) -> u32 {
        self.settings.input_rate
    }

    pub fn output_rate(&self) -> u32 {
        self.settings.output_rate
    }

    pub fn supports_cancel(&self) -> bool {
        self.cancel_enabled
    }

    pub fn supports_truncate(&self) -> bool {
        self.truncate_enabled
    }

    pub fn inflight(&self) -> usize {
        self.pending.len()
    }

    pub fn max_inflight(&self) -> usize {
        self.settings.max_inflight
    }

    fn server_event(&mut self, event: &Value) -> Result<()> {
        let id = identifier(&event["event_id"])?;
        if self.seen.len() >= MAX_EVENTS {
            return Err("LIVE_EVENT_LIMIT");
        }
        if !self.seen.insert(id.to_owned()) {
            return Err("DUPLICATE_LIVE_EVENT");
        }
        if event["type"] == "error" {
            return Err("LIVE_UPSTREAM_ERROR");
        }
        Ok(())
    }

    fn session<'a>(&mut self, event: &'a Value, expected: &str) -> Result<&'a Value> {
        self.server_event(event)?;
        let s = &event["session"];
        if event["type"] != expected
            || s["type"] != "realtime"
            || s["object"] != "realtime.session"
            || s["model"].as_str() != Some(&self.settings.model)
            || s.get("tools").is_some_and(|v| v != &json!([]))
        {
            return Err("BAD_LIVE_SESSION");
        }
        Ok(s)
    }

    pub fn created(&mut self, event: &Value) -> Result<Value> {
        if self.phase != Phase::Initial {
            return Err("BAD_LIVE_STATE");
        }
        self.phase = Phase::Failed;
        let s = self.session(event, "session.created")?;
        if s["sglang"].get("granted") != Some(&Value::Null) {
            return Err("BAD_LIVE_SESSION");
        }
        self.session_id = identifier(&s["id"])?.to_owned();
        self.phase = Phase::Negotiating;
        Ok(
            json!({"type":"session.update","event_id":CONFIG,"session":{"output_modalities":["audio"]}}),
        )
    }

    pub fn updated(&mut self, event: &Value) -> Result<()> {
        if self.phase != Phase::Negotiating {
            return Err("BAD_LIVE_STATE");
        }
        self.phase = Phase::Failed;
        let s = self.session(event, "session.updated")?;
        let g = &s["sglang"]["granted"];
        if event["client_event_id"] != CONFIG
            || s["id"] != self.session_id
            || s["output_modalities"] != json!(["audio"])
            || s["sglang"]
                .get("finish_mode")
                .is_some_and(|m| m != "input_end")
            || !s["audio"]["input"]["turn_detection"].is_null()
            || s["sglang"]
                .get("priority_output_control")
                .is_some_and(|v| v != false)
            || g.get("tentative_barge_in").is_some_and(|v| v != false)
            || g.get("plugin_output_ports")
                .is_some_and(|v| v != &json!([]))
            || g["interaction"] != "native"
            || g["native_full_duplex"] != true
            || g["client_commit"] != false
            || g["strict_order"] != true
            || g["rejections"] != json!([])
            || !g["input_modalities"]
                .as_array()
                .is_some_and(|a| a.iter().any(|m| m == "audio"))
            || g["output_modalities"] != json!(["audio"])
            || !pcm_format(&g["input_audio_format"], self.input_rate())
            || !pcm_format(&g["output_audio_format"], self.output_rate())
        {
            return Err("BAD_LIVE_GRANT");
        }
        self.tail = g.get("tail_policy").map(tail_policy).transpose()?;
        self.cancel_enabled = g["supports_cancel"].as_bool().ok_or("BAD_LIVE_GRANT")?;
        self.truncate_enabled = g["supports_truncate"].as_bool().ok_or("BAD_LIVE_GRANT")?;
        self.phase = Phase::Streaming;
        Ok(())
    }

    fn input_ms(&self, samples: u64) -> f64 {
        samples as f64 * 1000.0 / f64::from(self.input_rate())
    }

    pub fn append(&mut self, seq: u64, pcm: &[u8]) -> Result<Value> {
        if self.phase != Phase::Streaming {
            return Err("BAD_LIVE_STATE");
        }
        if seq != self.next_seq
            || seq >= MAX_EVENTS as u64
            || pcm.is_empty()
            || !pcm.len().is_multiple_of(2)
            || pcm.len() > (self.input_rate() as usize * 80 / 1000) * 2
        {
            return Err("BAD_LIVE_INPUT");
        }
        if self.inflight() >= self.max_inflight() {
            return Err("LIVE_WINDOW_FULL");
        }
        let start = self.input_ms(self.samples);
        self.samples += pcm.len() as u64 / 2;
        self.pending.push_back((seq, self.samples));
        self.next_seq += 1;
        Ok(json!({
            "type":"input_audio_buffer.append", "event_id":format!("pcm_{seq}"),
            "audio":STANDARD.encode(pcm), "sglang":{"seq":seq,"t_start_ms":start}
        }))
    }

    pub fn end(&mut self) -> Result<Value> {
        if self.phase != Phase::Streaming {
            return Err("BAD_LIVE_STATE");
        }
        self.phase = Phase::Ending;
        Ok(json!({"type":"sglang.input_audio.end","event_id":END}))
    }

    pub fn close(&mut self) -> Result<Value> {
        if self.phase != Phase::Drained {
            return Err("BAD_LIVE_STATE");
        }
        self.phase = Phase::Closing;
        Ok(json!({"type":"session.close","event_id":CLOSE}))
    }

    pub fn receipt(&mut self, event: Value) -> Result<Option<Value>> {
        let result = self.consume(event);
        if result.is_err() {
            self.phase = Phase::Failed;
        }
        result
    }

    fn consume(&mut self, event: Value) -> Result<Option<Value>> {
        self.server_event(&event)?;
        let kind = event["type"].as_str().ok_or("BAD_LIVE_EVENT")?;
        let result = match kind {
            "sglang.input_audio.accepted"
                if matches!(self.phase, Phase::Streaming | Phase::Ending) =>
            {
                let (seq, samples) = self.pending.pop_front().ok_or("BAD_LIVE_RECEIPT")?;
                if event["seq"].as_u64() != Some(seq)
                    || event["client_event_id"] != format!("pcm_{seq}")
                {
                    return Err("BAD_LIVE_RECEIPT");
                }
                let end = self.input_ms(samples);
                check_time(&event["accepted_end_ms"], end)?;
                json!({"type":kind,"seq":seq,"accepted_end_ms":end})
            }
            "sglang.input_audio.ended" if self.phase == Phase::Ending => {
                let policy = tail_policy(&event["tail_policy"])?;
                if !self.pending.is_empty()
                    || event["client_event_id"] != END
                    || self.tail.is_some_and(|granted| granted != policy)
                {
                    return Err("BAD_LIVE_END");
                }
                let end = self.input_ms(self.samples);
                check_time(&event["accepted_end_ms"], end)?;
                self.tail = Some(policy);
                self.phase = Phase::Ended;
                json!({"type":kind,"accepted_end_ms":end,"tail_policy":policy})
            }
            "sglang.input_audio.drained" if self.phase == Phase::Ended => {
                let end = self.input_ms(self.samples);
                check_time(&event["accepted_end_ms"], end)?;
                let consumed = time_ms(&event["consumed_ms"])?;
                let discarded = time_ms(&event["discarded_ms"])?;
                let padding = time_ms(&event["padding_ms"])?;
                if self.replies.active()
                    || event["client_event_id"] != END
                    || (padding > 0.0 && self.tail != Some("pad"))
                    || (consumed + discarded - end).abs() > 1e-6
                {
                    return Err("BAD_LIVE_DRAIN");
                }
                self.phase = Phase::Drained;
                json!({"type":kind,"accepted_end_ms":end,"consumed_ms":consumed,
                    "discarded_ms":discarded,"padding_ms":padding})
            }
            "session.closed" if self.phase == Phase::Closing => {
                if event["client_event_id"] != CLOSE || event["reason"] != "client_closed" {
                    return Err("BAD_LIVE_CLOSE");
                }
                self.phase = Phase::Closed;
                json!({"type":kind,"reason":"client_closed"})
            }
            "sglang.unit.done" if self.reading() => {
                let unit = format!("unit_{}", self.next_unit);
                if event["unit_id"] != unit {
                    return Err("BAD_LIVE_UNIT");
                }
                self.next_unit += 1;
                json!({"type":kind, "unit_id":unit})
            }
            _ if self.reading() => return self.replies.consume(kind, &event, self.output_rate()),
            _ => return Err("BAD_LIVE_STATE"),
        };
        Ok(Some(result))
    }

    fn reading(&self) -> bool {
        matches!(self.phase, Phase::Streaming | Phase::Ending | Phase::Ended)
    }

    /// 本地检查最近观察到的回复。线上只能取消服务端当前发言，没有目标 ID。
    /// 即使本地 ID 匹配，服务端也可能已经切到下一条。严格定向撤销须停用此命令。
    pub fn cancel(&mut self, response_id: &str) -> Result<Value> {
        if !self.reading() || !self.cancel_enabled {
            return Err("LIVE_CANCEL_UNAVAILABLE");
        }
        self.replies.cancel(response_id)
    }

    /// 只接受调用方已确认播放的毫秒数。截断请求本身不代表服务端已经确认。
    pub fn truncate(&mut self, item_id: &str, audio_end_ms: u64) -> Result<Value> {
        if !self.reading() || !self.truncate_enabled {
            return Err("LIVE_TRUNCATE_UNAVAILABLE");
        }
        self.replies
            .truncate(item_id, audio_end_ms, self.output_rate())
    }
}
