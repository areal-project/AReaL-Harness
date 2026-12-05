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

struct AlignmentBudget(usize);

impl AlignmentBudget {
    fn take(&mut self, amount: usize) -> Result<()> {
        self.0 = self.0.checked_sub(amount).ok_or_else(alignment_limit)?;
        Ok(())
    }
}

fn alignment_limit() -> ProviderProtocolError {
    ProviderProtocolError {
        message: "reasoning alignment exceeds work budget",
        reason: "reasoning_alignment_limit",
    }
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
        let mut work =
            AlignmentBudget(64 * (1 + known.len() + self.deltas.len() + self.anchors.len()));
        let ceiling = limit.min(1024 * 1024);
        let Some(first) = self.witness(
            published.len(),
            known,
            terminal.is_some(),
            ceiling,
            &mut work,
        )?
        else {
            // 单条推定路径超限不证明所有解释都超限；仍在实际保留预算内核对是否有更短的证据。
            return self
                .shorter(published.len(), known, ceiling, &mut work)?
                .context("model reasoning byte limit exceeded");
        };
        // 有全文时供应商决定起点；只有缺失全文才排除所有更短的解释，避免局部去重仍多回放正文。
        if terminal.is_some() || first.len() == known.len() {
            return Ok(first);
        }
        Ok(self
            .shorter(published.len(), known, first.len() - 1, &mut work)?
            .unwrap_or(first))
    }

    fn witness(
        &self,
        published: usize,
        known: &str,
        full: bool,
        limit: usize,
        work: &mut AlignmentBudget,
    ) -> Result<Option<String>> {
        let mut text = known.to_owned();
        let mut positions = vec![0, published];
        let mut anchors = self.anchors.iter().copied().peekable();
        let mut offset = 0;
        let mut fallback = None;
        // 不枚举各个起点的组合。若异常重复文本仍产生过多相同可达位置，比较成本按保留的输入线性封顶。
        while offset < self.deltas.len() {
            while let Some((_, pos)) = anchors.next_if(|(at, _)| *at == offset) {
                positions.push(pos);
                positions.push(0);
            }
            work.take(positions.len())?;
            positions.sort_unstable();
            positions.dedup();
            let end = anchors.peek().map_or(self.deltas.len(), |(at, _)| *at);
            let run = &self.deltas[offset..end];
            let mut extension = None;
            let mut next = Vec::new();
            for pos in positions.drain(..) {
                let rest = &text.as_bytes()[pos..];
                let overlap = rest.len().min(run.len());
                work.take(1 + overlap)?;
                if rest[..overlap] != run.as_bytes()[..overlap] {
                    continue;
                }
                if overlap == run.len() {
                    next.push(pos + run.len());
                } else if !full {
                    // 缺少终态原文时优先采用已有字节，不凭相同前缀额外制造一份正文。
                    extension = Some(extension.map_or(overlap, |prior: usize| prior.max(overlap)));
                }
            }
            if let Some(common) = extension {
                if next.is_empty() {
                    if run.len() - common > limit - text.len() {
                        return Ok(None);
                    }
                    text.push_str(&run[common..]);
                    next.push(text.len());
                } else {
                    // 暂优先短解释，但从此处连续续写也已被证明可行；以后若短解释失败，仍有完整见证。
                    fallback = Some((text.len(), offset + common));
                }
            } else if next.is_empty() {
                let (length, start) = fallback.ok_or_else(conflict)?;
                let tail = &self.deltas[start..];
                if tail.len() > limit - length {
                    return Ok(None);
                }
                text.truncate(length);
                text.push_str(tail);
                return Ok(Some(text));
            }
            positions = next;
            offset = end;
        }
        Ok(Some(text))
    }

    fn shorter(
        &self,
        published: usize,
        base: &str,
        ceiling: usize,
        work: &mut AlignmentBudget,
    ) -> Result<Option<String>> {
        // 各候选共享已知前缀，只保留不同的待证后缀及其可达游标；相同正文合并。没有比上界更短的候选即可停止。
        let mut states = vec![(String::new(), vec![0, published])];
        let mut anchors = self.anchors.iter().copied().peekable();
        let mut offset = 0;
        while offset < self.deltas.len() && !states.is_empty() {
            let mut origins = Vec::new();
            while let Some((_, pos)) = anchors.next_if(|(at, _)| *at == offset) {
                origins.push(pos);
            }
            if !origins.is_empty() {
                origins.push(0);
                work.take(origins.len())?;
                origins.sort_unstable();
                origins.dedup();
            }
            let end = anchors.peek().map_or(self.deltas.len(), |(at, _)| *at);
            let run = &self.deltas[offset..end];
            let multiple = states.len() > 1;
            let mut next: Vec<(String, Vec<usize>)> = Vec::new();
            let mut memory = 0usize;
            let mut put = |s: String, cursors: Vec<usize>| -> Result<()> {
                memory = memory
                    .saturating_add(s.capacity() + cursors.capacity() * size_of::<usize>() + 96);
                anyhow::ensure!(
                    memory <= areal_protocol::RESPONSE_STRUCTURE_BYTES,
                    alignment_limit()
                );
                next.push((s, cursors));
                Ok(())
            };
            for (suffix, mut cursors) in states {
                work.take(cursors.len() + origins.len())?;
                cursors.extend_from_slice(&origins);
                cursors.sort_unstable();
                cursors.dedup();
                let mut unchanged = Vec::new();
                let mut extend = Vec::new();
                for pos in cursors {
                    let length = base.len() + suffix.len();
                    let common = run.len().min(length - pos);
                    work.take(1 + common)?;
                    let n = common.min(base.len().saturating_sub(pos));
                    if n > 0 && base.as_bytes()[pos..pos + n] != run.as_bytes()[..n] {
                        continue;
                    }
                    let at = pos.saturating_sub(base.len());
                    if suffix.as_bytes()[at..at + common - n] != run.as_bytes()[n..common] {
                        continue;
                    }
                    if common == run.len() {
                        unchanged.push(pos + common);
                    } else if length + run.len() - common <= ceiling {
                        extend.push(common);
                    }
                }
                let branches = extend.len();
                let mut owned = Some(suffix);
                for (i, common) in extend.into_iter().enumerate() {
                    let mut s = if unchanged.is_empty() && i + 1 == branches {
                        owned.take().unwrap()
                    } else {
                        let prior = owned.as_ref().unwrap();
                        work.take(prior.len() + 1)?;
                        prior.clone()
                    };
                    work.take(run.len() - common)?;
                    s.push_str(&run[common..]);
                    let pos = base.len() + s.len();
                    put(s, vec![pos])?;
                }
                if !unchanged.is_empty() {
                    put(owned.unwrap(), unchanged)?;
                }
            }
            if multiple && next.len() > 1 {
                let levels = next.len().ilog2() as usize + 1;
                work.take(
                    next.iter()
                        .map(|(s, _)| s.len() + 1)
                        .sum::<usize>()
                        .saturating_mul(levels),
                )?;
                next.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                next.dedup_by(|later, earlier| {
                    if later.0 != earlier.0 {
                        return false;
                    }
                    earlier.1.append(&mut later.1);
                    true
                });
            }
            states = next;
            offset = end;
        }
        Ok(states
            .into_iter()
            .map(|(s, _)| s)
            .min_by(|a, b| a.len().cmp(&b.len()).then_with(|| a.cmp(b)))
            .map(|s| {
                let mut text = base.to_owned();
                text.push_str(&s);
                text
            }))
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
    Full(&'a str),
    Finalize,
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
            // 明确的 part/item 全文是当前时点的权威边界：只有此前的所有增量都能对齐，才能发布。
            Update::Full(_) | Update::Finalize => {
                let terminal = match update {
                    Update::Full(s) => Some(s),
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
                let text = pending.resolve(
                    &part.text,
                    terminal,
                    limit.min(1024 * 1024).saturating_sub(other),
                )?;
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
