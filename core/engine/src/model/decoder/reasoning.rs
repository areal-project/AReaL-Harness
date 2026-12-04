use super::*;
use std::collections::{BTreeMap, btree_map::Entry};

pub(super) fn fields(kind: ReasoningKind) -> (&'static str, &'static str) {
    match kind {
        ReasoningKind::Summary => ("summary", "summary_text"),
        ReasoningKind::Text => ("content", "reasoning_text"),
    }
}

pub(super) fn conflict() -> ProviderProtocolError {
    conflict_detail("conflicting reasoning snapshot")
}

pub(super) fn conflict_detail(message: &'static str) -> ProviderProtocolError {
    ProviderProtocolError {
        message,
        reason: "conflicting_reasoning_snapshot",
    }
}

pub(super) fn merge_added_parts(before: &mut Value, after: &Value) -> Result<()> {
    let Some(after) = after.as_array() else {
        return Ok(());
    };
    if before.is_null() {
        *before = Value::Array(Vec::new());
    }
    let before = before.as_array_mut().ok_or_else(conflict)?;
    for (index, part) in after.iter().enumerate() {
        ResponseStructure::part_len(index)?;
        if let Some(prior) = before.get_mut(index) {
            anyhow::ensure!(prior["type"] == part["type"], conflict());
            match (prior["text"].as_str(), part["text"].as_str()) {
                (Some(a), Some(b)) if a.starts_with(b) => {}
                (Some(a), Some(b)) if b.starts_with(a) => *prior = part.clone(),
                _ if prior == part => {}
                _ => return Err(conflict().into()),
            }
        } else {
            before.push(part.clone());
        }
    }
    Ok(())
}

#[derive(Default)]
struct Pending {
    prefix: String,
    deltas: String,
    // (此前连续 delta 的累计字节数，本次原点快照的字节数)。同一位置可有相互一致但长短不同的快照。
    anchors: Vec<(usize, usize)>,
}

impl Pending {
    fn resolve(&self, published: &str, terminal: Option<&str>, limit: usize) -> Result<String> {
        let prefix = if self.prefix.len() > published.len() {
            &self.prefix
        } else {
            published
        };
        let known = terminal.unwrap_or(prefix);
        anyhow::ensure!(known.starts_with(prefix), conflict());
        check_growth(0, known.len(), limit)?;
        let mut text = known.to_owned();
        let mut positions = vec![0, published.len()];
        let mut anchors = self.anchors.iter().copied().peekable();
        let mut offset = 0;
        let mut fallback = None;
        // 不枚举各个起点的组合。若异常重复文本仍产生过多相同可达位置，比较成本按保留的输入线性封顶。
        let mut work = 64 * (1 + known.len() + self.deltas.len() + self.anchors.len());
        while offset < self.deltas.len() {
            while let Some((_, pos)) = anchors.next_if(|(at, _)| *at == offset) {
                positions.push(pos);
                positions.push(0);
            }
            positions.sort_unstable();
            positions.dedup();
            let end = anchors.peek().map_or(self.deltas.len(), |(at, _)| *at);
            let run = &self.deltas[offset..end];
            let mut extension = None;
            let mut next = Vec::new();
            for pos in positions.drain(..) {
                let rest = &text.as_bytes()[pos..];
                let overlap = rest.len().min(run.len());
                work = work.checked_sub(1 + overlap).ok_or(ProviderProtocolError {
                    message: "reasoning alignment exceeds work budget",
                    reason: "reasoning_alignment_limit",
                })?;
                if rest[..overlap] != run.as_bytes()[..overlap] {
                    continue;
                }
                if overlap == run.len() {
                    next.push(pos + run.len());
                } else if terminal.is_none() {
                    // 缺少终态原文时优先采用已有字节，不凭相同前缀额外制造一份正文。
                    extension = Some(extension.map_or(overlap, |prior: usize| prior.max(overlap)));
                }
            }
            if let Some(common) = extension {
                if next.is_empty() {
                    check_growth(text.len(), run.len() - common, limit)?;
                    text.push_str(&run[common..]);
                    next.push(text.len());
                } else {
                    // 暂优先短解释，但从此处连续续写也已被证明可行；以后若短解释失败，仍有完整见证。
                    fallback = Some((text.len(), offset + common));
                }
            } else if next.is_empty() {
                let (length, start) = fallback.ok_or_else(conflict)?;
                let tail = &self.deltas[start..];
                check_growth(length, tail.len(), limit)?;
                text.truncate(length);
                text.push_str(tail);
                return Ok(text);
            }
            positions = next;
            offset = end;
        }
        Ok(text)
    }
}

#[derive(Default)]
pub(super) struct ReasoningPart {
    pub(super) text: String,
    pub(super) confirmed: bool,
    anchored: bool,
    pending: Pending,
}

impl ReasoningPart {
    pub(super) fn has_text(&self) -> bool {
        !self.text.is_empty() || !self.pending.prefix.is_empty() || !self.pending.deltas.is_empty()
    }
}

#[derive(Default)]
pub(super) struct ReasoningParts {
    pub(super) items: BTreeMap<(String, ReasoningKind, usize), ReasoningPart>,
    bytes: usize,
    prefix_bytes: usize,
    delta_bytes: usize,
}

pub(super) enum Update<'a> {
    Added(&'a str),
    Delta(&'a str),
    PartDone(&'a str),
    Snapshot(&'a str),
    Confirm,
}

fn check_growth(used: usize, additional: usize, limit: usize) -> Result<()> {
    anyhow::ensure!(
        additional <= (1024usize * 1024).saturating_sub(used),
        "reasoning exceeds 1 MiB"
    );
    anyhow::ensure!(
        additional <= limit.saturating_sub(used),
        "model response byte limit exceeded"
    );
    Ok(())
}

impl ReasoningParts {
    pub(super) fn accept(
        &mut self,
        (id, kind, index): (&str, ReasoningKind, usize),
        update: Update<'_>,
        shape: &mut ResponseStructure,
        limit: usize,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        anyhow::ensure!(
            !id.is_empty() && id.len() <= 256,
            "invalid reasoning item ID"
        );
        ResponseStructure::part_len(index)?;
        if matches!(update, Update::Added("") | Update::Delta("")) {
            return Ok(());
        }
        let part = match self.items.entry((id.to_owned(), kind, index)) {
            Entry::Vacant(entry) => {
                shape.entry(id)?;
                entry.insert(ReasoningPart::default())
            }
            Entry::Occupied(entry) => entry.into_mut(),
        };
        let update = match update {
            // part.done 可以先于更完整的 item 快照到达。已有起点或待定增量时，它是新的绝对前缀和续写起点。
            Update::PartDone(s)
                if !part.pending.anchors.is_empty()
                    || !part.pending.deltas.is_empty()
                    || part.text.starts_with(s) && part.text != s =>
            {
                Update::Added(s)
            }
            Update::PartDone(s) => Update::Snapshot(s),
            other => other,
        };
        match update {
            Update::Added(s) => {
                // added 是绝对前缀观察，不能结束上一条连续 delta 流，也不能被当作已确认原生项。
                let p = &mut part.pending;
                let longest = if p.prefix.len() > part.text.len() {
                    p.prefix.as_str()
                } else {
                    &part.text
                };
                anyhow::ensure!(s.starts_with(longest) || longest.starts_with(s), conflict());
                if s.len() > longest.len() {
                    let added = s.len() - p.prefix.len();
                    check_growth(self.prefix_bytes, added, limit)?;
                    self.prefix_bytes += added;
                    p.prefix.clear();
                    p.prefix.push_str(s);
                }
                let anchor = (p.deltas.len(), s.len());
                if p.anchors.last() != Some(&anchor) {
                    shape.grow_parts(p.anchors.len(), p.anchors.len() + 1)?;
                    p.anchors.push(anchor);
                }
                part.anchored = true;
            }
            Update::Delta(s) => {
                if part.anchored {
                    check_growth(self.delta_bytes, s.len(), limit)?;
                    self.delta_bytes += s.len();
                    part.pending.deltas.push_str(s);
                } else {
                    check_growth(self.bytes, s.len(), limit)?;
                    self.bytes += s.len();
                    part.text.push_str(s);
                    part.confirmed = true;
                    output.push(ModelEvent::ReasoningDelta {
                        item_id: id.into(),
                        kind,
                        index,
                        delta: s.into(),
                    });
                }
            }
            Update::PartDone(_) => unreachable!(),
            Update::Snapshot(_) | Update::Confirm => {
                let terminal = match update {
                    Update::Snapshot(s) => Some(s),
                    _ => None,
                };
                let pending = std::mem::take(&mut part.pending);
                self.prefix_bytes -= pending.prefix.len();
                self.delta_bytes -= pending.deltas.len();
                if pending.prefix.is_empty()
                    && pending.deltas.is_empty()
                    && terminal.is_none_or(|s| s == part.text)
                {
                    part.confirmed |= terminal.is_some();
                    part.anchored |= !part.text.is_empty();
                    return Ok(());
                }
                let other = self.bytes - part.text.len();
                let text = pending.resolve(&part.text, terminal, limit.saturating_sub(other))?;
                let delta = &text[part.text.len()..];
                check_growth(self.bytes, delta.len(), limit)?;
                if !delta.is_empty() {
                    self.bytes += delta.len();
                    output.push(ModelEvent::ReasoningDelta {
                        item_id: id.into(),
                        kind,
                        index,
                        delta: delta.into(),
                    });
                }
                part.confirmed |= terminal.is_some() || !text.is_empty();
                part.anchored |= !text.is_empty();
                part.text = text;
            }
        }
        Ok(())
    }
}
