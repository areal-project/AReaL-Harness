//! 连续单声道话权检测。每条连接独占一个协商状态和有限的在途窗口。

use std::collections::VecDeque;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

mod settings;
#[cfg(test)]
mod tests;

const PROFILE: &str = "x2-turn-160-v1";
pub const FRAME_MS: u64 = 160;
pub const FRAME_BYTES: usize = 5_120;

type Outcome<T> = Result<T, &'static str>;

enum Phase {
    Waiting,
    Negotiating(String),
    Ready,
    Failed,
}

#[derive(Default)]
struct Epochs {
    backend: String,
    stream: String,
}

fn epoch(value: &Value) -> Outcome<String> {
    let id = value.as_str().ok_or("BAD_TURN_EPOCH")?;
    if id.len() != 32
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
    {
        return Err("BAD_TURN_EPOCH");
    }
    Ok(id.to_owned())
}

/// 只保留每帧的采集状态。音频缓冲、超时与播放流归属由调用端管理。
pub struct TurnProtocol {
    phase: Phase,
    requested: Option<Value>,
    profile: Option<String>,
    effective: Option<Value>,
    epochs: Epochs,
    window: usize,
    pending: VecDeque<(u64, bool)>,
    next: u64,
    after_cut: bool,
}

impl TurnProtocol {
    /// 省略 settings 沿用服务端默认值，传空对象则仍须核对完整参数回执。
    pub fn new(
        settings: Option<Value>,
        onset_profile: Option<String>,
        max_inflight: usize,
    ) -> Outcome<Self> {
        if !(1..=16).contains(&max_inflight) {
            return Err("BAD_TURN_INFLIGHT");
        }
        let requested = settings.map(settings::requested).transpose()?;
        settings::check_profile(onset_profile.as_deref(), requested.as_ref())?;
        Ok(Self {
            phase: Phase::Waiting,
            requested,
            profile: onset_profile,
            effective: None,
            epochs: Epochs::default(),
            window: max_inflight,
            pending: VecDeque::with_capacity(max_inflight),
            next: 0,
            after_cut: false,
        })
    }

    pub fn inflight(&self) -> usize {
        self.pending.len()
    }

    /// 协商成功后返回服务与流的代次，协商前两个值均为空。
    pub fn epochs(&self) -> (&str, &str) {
        (&self.epochs.backend, &self.epochs.stream)
    }

    pub fn effective_settings(&self) -> Option<&Value> {
        self.effective.as_ref()
    }

    /// 只产生会话更新，话权检测流不提交识别请求。
    pub fn created(&mut self, event: &Value) -> Outcome<Value> {
        if !matches!(self.phase, Phase::Waiting) {
            return Err("BAD_TURN_STATE");
        }
        self.phase = Phase::Failed;
        let session = &event["session"];
        if event["type"] != "session.created" || session["type"] != "transcription" {
            return Err("BAD_TURN_SESSION");
        }
        let id = session["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or("BAD_TURN_SESSION")?;
        let mut transcription = json!({"_x_turn_receipts": PROFILE});
        if let Some(values) = &self.requested {
            transcription["_x_turn_settings"] = settings::to_wire(values);
        }
        if let Some(name) = &self.profile {
            transcription["_x_onset_profile"] = json!(name);
        }
        self.phase = Phase::Negotiating(id.to_owned());
        Ok(json!({
            "type": "session.update",
            "session": {
                "type": "transcription",
                "audio": {"input": {
                    "format": {"type": "audio/pcm", "rate": 16000},
                    "turn_detection": null,
                    "transcription": transcription
                }}
            }
        }))
    }

    pub fn updated(&mut self, event: &Value) -> Outcome<()> {
        let Phase::Negotiating(id) = std::mem::replace(&mut self.phase, Phase::Failed) else {
            return Err("BAD_TURN_STATE");
        };
        if event["type"] == "error"
            && event["error"]
                == json!({"type":"server_error", "message":"RESOURCE_EXHAUSTED: full"})
        {
            return Err("TURN_CAPACITY_BUSY");
        }
        let ack = &event["session"];
        let input = &ack["audio"]["input"];
        let format = &input["format"];
        let transcription = &input["transcription"];
        // 网关可丢弃 null，但必须保留至少一个明确关闭额外检测的证据。
        let disabled = match transcription.get("_x_turn_detection_disabled") {
            Some(flag) => flag.as_bool() == Some(true),
            None => input.get("turn_detection").is_some(),
        };
        if event["type"] != "session.updated"
            || ack["id"].as_str() != Some(id.as_str())
            || ack["type"] != "transcription"
            || ack["_x_test_fixture"].as_bool() != Some(false)
            || format["type"] != "audio/pcm"
            || format["rate"].as_u64() != Some(16_000)
            || format
                .get("channels")
                .is_some_and(|c| c.as_u64() != Some(1))
            || !input["turn_detection"].is_null()
            || !disabled
            || transcription["_x_turn_receipts"] != PROFILE
        {
            return Err("BAD_TURN_CONFIG");
        }
        let effective = settings::confirm(
            transcription,
            self.requested.as_ref(),
            self.profile.as_deref(),
        )?;
        self.epochs = Epochs {
            backend: epoch(&ack["_x_backend_epoch"])?,
            stream: epoch(&ack["_x_stream_epoch"])?,
        };
        self.effective = effective;
        self.phase = Phase::Ready;
        Ok(())
    }

    /// 按采集顺序编码完整帧。窗口耗尽时调用方应先消费回执再重试同一帧。
    pub fn append(&mut self, seq: u64, pcm: &[u8], playing: bool) -> Outcome<Value> {
        if !matches!(self.phase, Phase::Ready) {
            return Err("BAD_TURN_STATE");
        }
        if pcm.len() != FRAME_BYTES || seq != self.next || seq >= u64::MAX / FRAME_MS {
            return Err("BAD_TURN_INPUT");
        }
        if self.inflight() == self.window {
            return Err("TURN_BACKPRESSURE");
        }
        self.pending.push_back((seq, playing));
        self.next += 1;
        // 中间网关可能改写 _x_seq_no，另外携带原始客户端序号。
        Ok(json!({
            "type": "input_audio_buffer.append",
            "event_id": format!("af_{seq}"),
            "_x_seq_no": seq,
            "_x_client_seq_no": seq,
            "_x_is_system_speak": playing,
            "audio": STANDARD.encode(pcm)
        }))
    }

    /// 忽略重复的标准语音通知。无效回执终止本代，留住未消费帧的位置供上层降级。
    pub fn receipt(&mut self, event: Value) -> Outcome<Option<Value>> {
        if !matches!(self.phase, Phase::Ready) {
            return Err("BAD_TURN_STATE");
        }
        if matches!(
            event["type"].as_str(),
            Some("input_audio_buffer.speech_started" | "input_audio_buffer.speech_stopped")
        ) {
            return Ok(None);
        }
        self.phase = Phase::Failed;
        let frame = self.validate_frame(&event)?;
        self.after_cut = frame["segment_end"] == true;
        self.pending.pop_front();
        self.phase = Phase::Ready;
        Ok(Some(frame))
    }

    fn validate_frame(&self, event: &Value) -> Outcome<Value> {
        const BAD: &str = "BAD_TURN_RESULT";
        let &(seq, playing) = self.pending.front().ok_or(BAD)?;
        let fed_ms = (seq + 1) * FRAME_MS;
        if event["type"] != "antduplex.frame"
            || event["seq"].as_u64() != Some(seq)
            || event["fed_ms"].as_u64() != Some(fed_ms)
            || event["_x_is_system_speak"].as_bool() != Some(playing)
            || event["_x_backend_epoch"] != self.epochs.backend
            || event["_x_stream_epoch"] != self.epochs.stream
        {
            return Err(BAD);
        }
        let flag = |key: &str| event[key].as_bool().ok_or(BAD);
        let start = flag("speech_start")?;
        let end = flag("speech_end")?;
        let cut = flag("segment_end")?;
        let continuation = flag("continuation")?;
        let barge = flag("barge_confirmed")?;
        if (cut && !end)
            || (continuation && !(self.after_cut && start))
            || (barge && !(start && playing && !continuation))
        {
            return Err(BAD);
        }
        // 不向下游传播服务端调试信息、转写正文、音频或未协商的指令。
        let mut frame = json!({
            "type":"antduplex.frame", "seq":seq, "fed_ms":fed_ms,
            "_x_is_system_speak":playing, "_x_backend_epoch":self.epochs.backend,
            "_x_stream_epoch":self.epochs.stream, "speech_start":start,
            "speech_end":end, "segment_end":cut, "continuation":continuation,
            "barge_confirmed":barge
        });
        if let Some(candidate) = event["_x_asr_candidate"].as_bool() {
            frame["_x_asr_candidate"] = json!(candidate);
        } else if self
            .effective
            .as_ref()
            .is_some_and(|values| values["preinfer"] == true)
        {
            return Err("BAD_TURN_CANDIDATE");
        }
        Ok(frame)
    }
}
