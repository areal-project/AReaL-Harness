//! 只投递已协商的回复音频和对应的助手转写。任何工具或插件事件均不授权执行。

use super::{Result, identifier, time_ms};
use std::collections::HashSet;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

const BAD_RESPONSE: &str = "BAD_LIVE_RESPONSE";
const BAD_ITEM: &str = "BAD_LIVE_ITEM";
const BAD_AUDIO: &str = "BAD_LIVE_AUDIO";
const MAX_PAYLOAD: usize = 1 << 20;

#[derive(Default)]
struct Reply {
    ordinal: usize,
    id: String,
    item_id: String,
    delivered_samples: u64,
    transcript_done: bool,
    audio_done: bool,
    cancel_requested: bool,
    truncate_requested: bool,
    completed: bool,
}

#[derive(Default)]
pub(super) struct Replies {
    response_ids: HashSet<String>,
    item_ids: HashSet<String>,
    active: Option<Reply>,
    previous: Option<Reply>,
}

fn content_position(event: &Value) -> Result<()> {
    if event["output_index"].as_u64() != Some(0) || event["content_index"].as_u64() != Some(0) {
        return Err(BAD_ITEM);
    }
    Ok(())
}

fn transcript(value: &Value) -> Result<&str> {
    value
        .as_str()
        .filter(|s| s.len() <= MAX_PAYLOAD)
        .ok_or(BAD_ITEM)
}

impl Replies {
    pub(super) fn active(&self) -> bool {
        self.active.is_some()
    }

    pub(super) fn cancel(&mut self, response_id: &str) -> Result<Value> {
        let reply = self
            .active
            .as_mut()
            .filter(|r| r.id == response_id && !r.cancel_requested)
            .ok_or("LIVE_CANCEL_TARGET")?;
        reply.cancel_requested = true;
        // 线上命令只允许 type 和 event_id，不能附带本地选择的 response_id。
        Ok(json!({"type":"response.cancel", "event_id":format!("cancel_{}",reply.ordinal)}))
    }

    pub(super) fn truncate(
        &mut self,
        item_id: &str,
        audio_end_ms: u64,
        rate: u32,
    ) -> Result<Value> {
        // 仅当前回复或刚结束的回复可以回填。已结束回复的播放可能落后于新回复的生成。
        let reply = self
            .active
            .iter_mut()
            .chain(&mut self.previous)
            .find(|r| !item_id.is_empty() && r.item_id == item_id && !r.truncate_requested)
            .ok_or("LIVE_TRUNCATE_TARGET")?;
        if reply.delivered_samples == 0
            || audio_end_ms > reply.delivered_samples * 1000 / u64::from(rate)
        {
            return Err("BAD_LIVE_PLAYED_RANGE");
        }
        reply.truncate_requested = true;
        Ok(json!({"type":"conversation.item.truncate",
            "event_id":format!("truncate_{}",reply.ordinal),
            "item_id":item_id,"content_index":0,"audio_end_ms":audio_end_ms}))
    }

    pub(super) fn consume(
        &mut self,
        kind: &str,
        event: &Value,
        rate: u32,
    ) -> Result<Option<Value>> {
        match kind {
            "response.created" => self.create(&event["response"]).map(Some),
            "response.done" => self.finish(&event["response"]).map(Some),
            "response.output_audio.delta"
            | "response.output_audio.done"
            | "response.output_audio_transcript.delta"
            | "response.output_audio_transcript.done"
            | "sglang.response.progress"
            | "sglang.response.heard" => self.part(kind, event, rate),
            _ => Err("UNSUPPORTED_LIVE_EVENT"),
        }
    }

    fn create(&mut self, response: &Value) -> Result<Value> {
        let id = identifier(&response["id"])?;
        if self.active.is_some()
            || response["object"] != "realtime.response"
            || response["status"] != "in_progress"
            || response["output"] != json!([])
            || !self.response_ids.insert(id.to_owned())
        {
            return Err(BAD_RESPONSE);
        }
        self.active = Some(Reply {
            ordinal: self.response_ids.len(),
            id: id.to_owned(),
            ..Reply::default()
        });
        Ok(json!({"type":"response.created", "response":{
            "id":id,"object":"realtime.response","status":"in_progress","output":[]}}))
    }

    fn part(&mut self, kind: &str, event: &Value, rate: u32) -> Result<Option<Value>> {
        content_position(event)?;
        let id = identifier(&event["response_id"])?;
        let item_id = identifier(&event["item_id"])?;
        let mut out = json!({"type":kind,"response_id":id,"item_id":item_id,
            "content_index":0,"output_index":0});

        // heard 只针对已结束的回复。对齐后的 progress 可能在已完成回复之后抵达。
        let reply = if let Some(r) = self.active.as_mut().filter(|r| r.id == id) {
            r.bind_item(item_id, &mut self.item_ids)?;
            if kind == "sglang.response.heard" {
                return Err(BAD_RESPONSE);
            }
            r
        } else {
            self.previous
                .as_mut()
                .filter(|r| {
                    r.id == id
                        && r.item_id == item_id
                        && ((kind == "sglang.response.heard" && r.truncate_requested)
                            || (kind == "sglang.response.progress"
                                && event["aligned"] == true
                                && r.completed))
                })
                .ok_or(BAD_RESPONSE)?
        };
        match kind {
            "response.output_audio.delta" if !reply.audio_done => {
                let delta = event["delta"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= MAX_PAYLOAD)
                    .ok_or(BAD_AUDIO)?;
                let pcm = STANDARD.decode(delta).map_err(|_| BAD_AUDIO)?;
                if !pcm.len().is_multiple_of(2) {
                    return Err(BAD_AUDIO);
                }
                if !reply.cancel_requested {
                    reply.delivered_samples += pcm.len() as u64 / 2;
                    out["delta"] = json!(delta);
                }
            }
            "response.output_audio.done" if !reply.audio_done => reply.audio_done = true,
            "response.output_audio_transcript.delta" if !reply.transcript_done => {
                out["delta"] = json!(transcript(&event["delta"])?);
            }
            "response.output_audio_transcript.done" if !reply.transcript_done => {
                reply.transcript_done = true;
                out["transcript"] = json!(transcript(&event["transcript"])?);
            }
            "sglang.response.progress" => {
                let audio_ms = time_ms(&event["audio_ms"])?;
                if !reply.cancel_requested
                    && audio_ms > reply.delivered_samples as f64 * 1000.0 / f64::from(rate) + 1e-6
                {
                    return Err(BAD_AUDIO);
                }
                out["audio_ms"] = json!(audio_ms);
                out["text_end"] = json!(event["text_end"].as_u64().ok_or(BAD_ITEM)?);
                if let Some(aligned) = event.get("aligned") {
                    out["aligned"] = json!(aligned.as_bool().ok_or(BAD_ITEM)?);
                }
            }
            "sglang.response.heard" => {
                out["text_end"] = json!(event["text_end"].as_u64().ok_or(BAD_ITEM)?);
                return Ok(Some(out));
            }
            _ => return Err(BAD_RESPONSE),
        }
        // 消息仍要校验，但撤销发出后的媒体不得再次投递或计入可回填的播放时长。
        Ok((!reply.cancel_requested).then_some(out))
    }

    fn finish(&mut self, response: &Value) -> Result<Value> {
        let mut reply = self.active.take().ok_or(BAD_RESPONSE)?;
        let status = response["status"].as_str().ok_or(BAD_RESPONSE)?;
        let reason = identifier(&response["status_details"]["reason"])?;
        if response["id"] != reply.id
            || response["object"] != "realtime.response"
            || !matches!(status, "completed" | "cancelled" | "failed" | "incomplete")
        {
            return Err(BAD_RESPONSE);
        }
        let [item] = response["output"].as_array().ok_or(BAD_ITEM)?.as_slice() else {
            return Err(BAD_ITEM);
        };
        if item["object"] != "realtime.item"
            || item["type"] != "message"
            || item["role"] != "assistant"
        {
            return Err(BAD_ITEM);
        }
        reply.bind_item(identifier(&item["id"])?, &mut self.item_ids)?;
        let mut content = Vec::new();
        match item["content"].as_array().ok_or(BAD_ITEM)?.as_slice() {
            [] if reply.delivered_samples == 0 => {}
            [part] if part["type"] == "output_audio" => {
                let text = transcript(&part["transcript"])?;
                if !reply.cancel_requested {
                    content.push(json!({"type":"output_audio","transcript":text}));
                }
            }
            _ => return Err(BAD_ITEM),
        }
        let usage = &response["usage"];
        if !usage.is_null()
            && !usage.as_object().is_some_and(|stats| {
                stats
                    .iter()
                    .all(|(k, v)| k.len() <= 256 && (v.is_number() || v.is_null()))
            })
        {
            return Err(BAD_RESPONSE);
        }
        // 服务端完成和客户端撤销有竞态，透传权威终态，绝不把本地请求当作撤销成功。
        reply.completed = status == "completed";
        let result = json!({"type":"response.done","response":{
            "id":reply.id,"object":"realtime.response","status":status,
            "status_details":{"reason":reason},"usage":usage,
            "output":[{"id":reply.item_id,"object":"realtime.item","type":"message",
                "role":"assistant","content":content}]}});
        self.previous = Some(reply);
        Ok(result)
    }
}

impl Reply {
    fn bind_item(&mut self, id: &str, seen: &mut HashSet<String>) -> Result<()> {
        if self.item_id.is_empty() && seen.insert(id.to_owned()) {
            self.item_id = id.to_owned();
        }
        if self.item_id != id {
            return Err(BAD_ITEM);
        }
        Ok(())
    }
}
