//! Responses 解码的临时结构、原生项顺序和保留字节。数据结构占用与模型输出计量分开。
use super::*;
use areal_protocol::{MAX_REASONING_PARTS, REASONING_PART_SLOT_BYTES, RESPONSE_STRUCTURE_BYTES};
use std::{collections::BTreeMap, mem::size_of};

#[derive(Default)]
pub(crate) struct ResponseStructure(usize);

impl ResponseStructure {
    fn take(&mut self, bytes: usize) -> Result<()> {
        let total = self
            .0
            .checked_add(bytes)
            .context("response structure size overflow")?;
        anyhow::ensure!(
            total <= RESPONSE_STRUCTURE_BYTES,
            "model response structure exceeds budget"
        );
        self.0 = total;
        Ok(())
    }

    pub(crate) fn entry(&mut self, id: &str) -> Result<()> {
        // 预留原始标识、索引、树节点及 Vec/Value 容器；空文本也会占用这些结构。
        self.take(256usize.saturating_add(id.len().saturating_mul(2)))
    }

    pub(crate) fn part_len(index: usize) -> Result<usize> {
        let len = index
            .checked_add(1)
            .context("invalid reasoning part index")?;
        anyhow::ensure!(
            len <= MAX_REASONING_PARTS,
            "reasoning part index exceeds structure budget"
        );
        Ok(len)
    }

    pub(crate) fn grow_parts(&mut self, old: usize, new: usize) -> Result<()> {
        self.take(
            new.saturating_sub(old)
                .saturating_mul(size_of::<String>().max(REASONING_PART_SLOT_BYTES)),
        )
    }
}

pub(super) type Key<'a> = (&'static str, &'a str);
fn key(item: &Value) -> Option<Key<'_>> {
    match item["type"].as_str()? {
        "message" => Some(("message", item["id"].as_str()?)),
        "reasoning" => Some(("reasoning", item["id"].as_str()?)),
        "function_call" => Some(("function_call", item["call_id"].as_str()?)),
        _ => None,
    }
}

pub(super) fn json_bytes(value: &impl serde::Serialize) -> Result<usize> {
    struct Count(usize);
    impl std::io::Write for Count {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0 += buf.len();
            Ok(buf.len())
        }
        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }
    let mut count = Count(0);
    serde_json::to_writer(&mut count, value)?;
    Ok(count.0)
}

struct Stored {
    raw: Value,
    output_index: Option<u64>,
    bytes: usize,
}

#[derive(Default)]
pub(super) struct ResponseOutputs {
    slots: Vec<Option<Stored>>,
    positions: BTreeMap<&'static str, BTreeMap<String, usize>>,
    native_positions: BTreeMap<u64, usize>,
    bytes: usize,
}

impl ResponseOutputs {
    pub(super) fn position(&self, key: Key<'_>) -> Option<usize> {
        self.positions.get(key.0)?.get(key.1).copied()
    }
    pub(super) fn raw(&self, position: usize) -> &Value {
        &self.slots[position].as_ref().unwrap().raw
    }
    pub(super) fn insert(
        &mut self,
        key: Key<'_>,
        item: &Value,
        output_index: Option<u64>,
        bytes: usize,
        limit: usize,
        shape: &mut ResponseStructure,
    ) -> Result<()> {
        let new = self
            .bytes
            .checked_add(bytes)
            .context("response output byte overflow")?;
        anyhow::ensure!(new <= limit, "model response byte limit exceeded");
        shape.entry(key.1)?;
        if let Some(i) = output_index {
            anyhow::ensure!(
                !self.native_positions.contains_key(&i),
                "conflicting completed output index"
            );
            self.native_positions.insert(i, self.slots.len());
        }
        self.positions
            .entry(key.0)
            .or_default()
            .insert(key.1.to_owned(), self.slots.len());
        self.slots.push(Some(Stored {
            raw: item.clone(),
            output_index,
            bytes,
        }));
        self.bytes = new;
        Ok(())
    }
    // 缺省字段不擦掉 done 事件的原始数据；仅对变化的字段计算保留量，重复快照不再占预算。
    pub(super) fn merge(
        &mut self,
        position: usize,
        item: &Value,
        output_index: Option<u64>,
        limit: usize,
        item_limit: usize,
    ) -> Result<()> {
        let entry = self.slots[position].as_mut().unwrap();
        if let Some(i) = output_index {
            anyhow::ensure!(
                entry.output_index.is_none_or(|old| old == i)
                    && self
                        .native_positions
                        .get(&i)
                        .is_none_or(|old| *old == position),
                "conflicting completed output index"
            );
            self.native_positions.insert(i, position);
            entry.output_index = Some(i);
        }
        if &entry.raw == item {
            return Ok(());
        }
        let old = entry.raw.as_object_mut().unwrap();
        let fields = item.as_object().unwrap();
        let keep = |key: &str, value: &Value| {
            // 空串密文占位不得覆盖已确认的推理密文。
            if key == "encrypted_content" && value.as_str() == Some("") {
                return false;
            }
            !(value.is_null()
                && matches!(
                    key,
                    "phase" | "status" | "id" | "encrypted_content" | "summary" | "content"
                ))
        };
        let mut bytes = entry.bytes;
        for (k, v) in fields {
            if !keep(k, v) || old.get(k) == Some(v) {
                continue;
            }
            if let Some(prior) = old.get(k) {
                bytes -= json_bytes(prior)?;
            } else {
                bytes += json_bytes(&Value::String(k.clone()))? + 2;
            } // 冒号、非空对象中的逗号。
            bytes = bytes
                .checked_add(json_bytes(v)?)
                .context("response output byte overflow")?;
        }
        let total = (self.bytes - entry.bytes)
            .checked_add(bytes)
            .context("response output byte overflow")?;
        anyhow::ensure!(
            bytes <= item_limit && total <= limit,
            "model response byte limit exceeded"
        );
        for (k, v) in fields {
            if keep(k, v) && old.get(k) != Some(v) {
                old.insert(k.clone(), v.clone());
            }
        }
        entry.bytes = bytes;
        self.bytes = total;
        Ok(())
    }
    pub(super) fn finish(&mut self, ordered: Option<&Vec<Value>>) -> Vec<Value> {
        let mut entries = std::mem::take(self);
        let mut output = Vec::with_capacity(entries.slots.len());
        if let Some(ordered) = ordered {
            for item in ordered {
                if let Some(i) = key(item).and_then(|key| entries.position(key))
                    && let Some(entry) = entries.slots[i].take()
                {
                    output.push(entry.raw);
                }
            }
        }
        if output.len() != entries.slots.len() {
            // 有的网关只提供 item.done；按已知原生位置回放，缺省位置时保留首次观察顺序。
            let mut rest: Vec<_> = entries
                .slots
                .into_iter()
                .enumerate()
                .filter_map(|(i, slot)| slot.map(|v| (v.output_index.unwrap_or(i as u64), v.raw)))
                .collect();
            rest.sort_by_key(|(i, _)| *i);
            output.extend(rest.into_iter().map(|(_, raw)| raw));
        }
        // 在完整合并之后再把始终缺失的 reasoning.summary: null 归一化为 []，避免覆盖已到达的摘要证据。
        for raw in &mut output {
            if raw["type"] == "reasoning"
                && raw.get("summary") == Some(&Value::Null)
                && let Some(obj) = raw.as_object_mut()
            {
                obj.insert("summary".into(), json!([]));
            }
        }
        output
    }
}

#[derive(Default)]
struct VisiblePart {
    text: String,
    output_index: Option<usize>,
    arrival: usize,
    refusal: bool,
    published: usize,
}

#[derive(Default)]
pub(super) struct VisibleOutput {
    parts: BTreeMap<(String, usize), VisiblePart>,
    written: String,
    received: usize,
    // 只提前展示顺序已确定的部分；后项先来时等前项完成或终态给出权威顺序。
    front: usize,
    front_id: Option<String>,
    front_written: String,
    anonymous: bool,
}

impl VisibleOutput {
    fn publish(&mut self, delta: &str, output: &mut Vec<ModelEvent>) -> Result<()> {
        anyhow::ensure!(
            delta.len() <= MAX_SSE_BYTES.saturating_sub(self.written.len()),
            "output text exceeds SSE size limit"
        );
        if !delta.is_empty() {
            self.written.push_str(delta);
            output.push(ModelEvent::text(delta));
        }
        Ok(())
    }
    pub(super) fn delta(
        &mut self,
        event: &Value,
        refusal: bool,
        response_limit: usize,
        shape: &mut ResponseStructure,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        let Some(text) = event["delta"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        anyhow::ensure!(
            text.len() <= MAX_SSE_BYTES.saturating_sub(self.received),
            "output text exceeds SSE size limit"
        );
        anyhow::ensure!(
            text.len() <= response_limit.saturating_sub(self.received),
            "model response byte limit exceeded"
        );
        self.received += text.len();
        let Some(id) = event["item_id"].as_str() else {
            // 部分兼容端点只提供无标识 delta，不猜测它对应的消息或段。
            self.anonymous = true;
            return self.publish(text, output);
        };
        anyhow::ensure!(!id.is_empty() && id.len() <= 256, "invalid message item ID");
        let part_index = event
            .get("content_index")
            .filter(|v| !v.is_null())
            .map(|v| {
                v.as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .context("invalid message content index")
            })
            .transpose()?
            .unwrap_or(0);
        let out_idx = event
            .get("output_index")
            .filter(|v| !v.is_null())
            .map(|v| {
                v.as_u64()
                    .and_then(|n| usize::try_from(n).ok())
                    .context("invalid message output index")
            })
            .transpose()?;
        let key = (id.to_owned(), part_index);
        let arrival = self.parts.len();
        let part = match self.parts.entry(key) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                shape.entry(id)?;
                entry.insert(VisiblePart {
                    output_index: out_idx,
                    arrival,
                    refusal,
                    ..Default::default()
                })
            }
        };
        anyhow::ensure!(
            part.refusal == refusal
                && (part.output_index.is_none()
                    || out_idx.is_none()
                    || part.output_index == out_idx),
            "conflicting streamed message part"
        );
        if part.output_index.is_none() {
            part.output_index = out_idx;
        }
        part.text.push_str(text);
        if !self.anonymous
            && (part.output_index == Some(self.front)
                || (part.output_index.is_none() && self.front_id.as_deref() == Some(id)))
            && part_index == 0
            && self.front_id.as_deref().is_none_or(|v| v == id)
        {
            let suffix = part.text[part.published..].to_owned();
            part.published = part.text.len();
            if self.front_id.is_none() {
                self.front_id = Some(id.to_owned());
            }
            self.front_written.push_str(&suffix);
            self.publish(&suffix, output)?;
        }
        Ok(())
    }
    pub(super) fn output_item(
        &mut self,
        item: &Value,
        index: Option<u64>,
        done: bool,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        if self.anonymous || index.and_then(|i| usize::try_from(i).ok()) != Some(self.front) {
            return Ok(());
        }
        if item["type"] == "message" {
            if !done {
                if let Some(id) = item["id"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= 256)
                {
                    anyhow::ensure!(
                        self.front_id.as_deref().is_none_or(|v| v == id),
                        "conflicting message output index"
                    );
                    self.front_id = Some(id.to_owned());
                }
                return Ok(());
            }
            let id = item["id"].as_str().context("message item missing ID")?;
            self.validate_snapshot(item)?;
            anyhow::ensure!(
                self.front_id.as_deref().is_none_or(|v| v == id),
                "conflicting message output index"
            );
            let text = super::response_message_text(std::slice::from_ref(item));
            let suffix = text
                .strip_prefix(&self.front_written)
                .context("conflicting completed message text")?;
            self.publish(suffix, output)?;
            self.front_written.clear();
            self.front_id = None;
        } else if self.front_id.is_some() {
            bail!("conflicting message output index");
        }
        self.front += 1;
        Ok(())
    }
    fn validate_snapshot(&self, item: &Value) -> Result<usize> {
        let id = item["id"].as_str().unwrap();
        let parts = item["content"].as_array().unwrap();
        let mut count = 0;
        for ((_, index), stream) in self
            .parts
            .range((id.to_owned(), 0)..=(id.to_owned(), usize::MAX))
        {
            let part = parts
                .get(*index)
                .context("streamed message part absent from completion")?;
            let (kind, field) = if stream.refusal {
                ("refusal", "refusal")
            } else {
                ("output_text", "text")
            };
            anyhow::ensure!(
                part["type"] == kind
                    && part[field]
                        .as_str()
                        .is_some_and(|v| v.starts_with(&stream.text)),
                "conflicting completed message text"
            );
            count += 1;
        }
        Ok(count)
    }
    pub(super) fn finish(
        &mut self,
        contexts: &[Value],
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        if contexts.iter().any(|v| v["type"] == "message") {
            let mut verified = 0;
            for item in contexts.iter().filter(|v| v["type"] == "message") {
                verified += self.validate_snapshot(item)?;
            }
            anyhow::ensure!(
                verified == self.parts.len(),
                "streamed message part absent from completion"
            );
            let text = super::response_message_text(contexts);
            let suffix = text
                .strip_prefix(&self.written)
                .context("conflicting completed message text")?;
            self.publish(suffix, output)?;
        } else {
            // 仅提供 delta 的兼容端点没有 item 快照；未展示部分按原生位置或首次到达顺序补全。
            let mut parts: Vec<_> = std::mem::take(&mut self.parts).into_iter().collect();
            parts.sort_by_key(|((_, i), p)| (p.output_index.unwrap_or(p.arrival), *i, p.arrival));
            for (_, part) in parts {
                self.publish(&part.text[part.published..], output)?;
            }
        }
        Ok(())
    }
}
