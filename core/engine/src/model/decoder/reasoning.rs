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
pub(super) struct ReasoningPart {
    pub(super) text: String,
    pub(super) confirmed: bool,
    pending: String,
}

#[derive(Default)]
pub(super) struct ReasoningParts {
    pub(super) items: BTreeMap<(String, ReasoningKind, usize), ReasoningPart>,
    bytes: usize,
}

pub(super) enum Update<'a> {
    Delta(&'a str),
    Snapshot(&'a str),
    Confirm,
}

impl ReasoningParts {
    pub(super) fn advance_prefix(
        &mut self,
        key: (String, ReasoningKind, usize),
        before: &str,
        after: &str,
    ) -> Result<()> {
        let Some(part) = self.items.get_mut(&key) else {
            return Ok(());
        };
        if before == after || part.pending.is_empty() {
            return Ok(());
        }
        // 新的 added 快照可能已经包含上一个快照之后的待定增量。只保留快照以后的字节，仍等 item 确认才发布。
        let tails = [part.text.as_str(), before].map(|base| after.strip_prefix(base));
        let count = if tails
            .iter()
            .flatten()
            .any(|tail| tail.starts_with(&part.pending))
        {
            part.pending.len()
        } else {
            tails
                .iter()
                .flatten()
                .filter(|tail| part.pending.starts_with(**tail))
                .map(|tail| tail.len())
                .max()
                .ok_or_else(conflict)?
        };
        part.pending.drain(..count);
        self.bytes -= count;
        Ok(())
    }

    pub(super) fn accept(
        &mut self,
        (id, kind, index): (&str, ReasoningKind, usize),
        update: Update<'_>,
        prefix: Option<&str>,
        shape: &mut ResponseStructure,
        limit: usize,
        output: &mut Vec<ModelEvent>,
    ) -> Result<()> {
        anyhow::ensure!(
            !id.is_empty() && id.len() <= 256,
            "invalid reasoning item ID"
        );
        ResponseStructure::part_len(index)?;
        let part = match self.items.entry((id.to_owned(), kind, index)) {
            Entry::Vacant(entry) => {
                shape.entry(id)?;
                entry.insert(ReasoningPart::default())
            }
            Entry::Occupied(entry) => entry.into_mut(),
        };
        let check_growth = |used: usize, additional: usize| -> Result<()> {
            anyhow::ensure!(
                additional <= (1024usize * 1024).saturating_sub(used),
                "reasoning exceeds 1 MiB"
            );
            anyhow::ensure!(
                additional <= limit.saturating_sub(used),
                "model response byte limit exceeded"
            );
            Ok(())
        };
        if let Update::Delta(text) = update
            && prefix.is_some()
        {
            // 初始快照之后的增量可以从头重流，也可以只续写。未及完整快照时，不能把不确定的后缀先发给用户。
            check_growth(self.bytes, text.len())?;
            part.pending.push_str(text);
            self.bytes += text.len();
            return Ok(());
        }
        let observed = part.text.as_str();
        let pending = std::mem::take(&mut part.pending);
        self.bytes -= pending.len();
        let prefix = prefix.unwrap_or_default();
        let extra = if let Some(rest) = prefix.strip_prefix(observed) {
            rest
        } else {
            anyhow::ensure!(observed.starts_with(prefix), conflict());
            ""
        };
        let (left, right) = match update {
            Update::Delta(delta) => ("", delta),
            Update::Snapshot(snapshot) => {
                let suffix = snapshot.strip_prefix(observed).ok_or_else(conflict)?;
                let after_prefix = suffix.strip_prefix(extra).ok_or_else(conflict)?;
                anyhow::ensure!(
                    suffix.starts_with(&pending) || after_prefix.starts_with(&pending),
                    conflict()
                );
                ("", suffix)
            }
            Update::Confirm => {
                // 没有终态正文时，通过 item 身份确认已有证据。相同前缀只保留一次，其余按实际到达顺序追加。
                let tail = pending.strip_prefix(extra).unwrap_or_else(|| {
                    if extra.starts_with(&pending) {
                        ""
                    } else {
                        &pending
                    }
                });
                (extra, tail)
            }
        };
        let added = left.len().saturating_add(right.len());
        check_growth(self.bytes, added)?;
        part.confirmed |= !matches!(update, Update::Delta(""));
        if added > 0 {
            let mut delta = String::with_capacity(added);
            delta.push_str(left);
            delta.push_str(right);
            part.text.push_str(&delta);
            self.bytes += added;
            output.push(ModelEvent::ReasoningDelta {
                item_id: id.into(),
                kind,
                index,
                delta,
            });
        }
        Ok(())
    }
}
