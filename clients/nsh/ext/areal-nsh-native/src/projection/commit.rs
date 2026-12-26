//! 平台在安装基线后登记行键，随后每个已受理的 Host 序号提交一帧。
//! 返回的一批帧须在同一次 UI 事务内按序应用，定时器只持有代次，不持有待写帧。
use super::{Projection, SessionFreshness};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextSuffix {
    pub row_key: String,
    pub suffix: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitRow {
    pub row_key: String,
    pub value: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CommitDelta {
    pub subscription_generation: u64,
    pub sequence: u64,
    pub structural_change: bool,
    /// 结构帧为完整的新顺序，非结构帧传空数组。
    pub row_order: Vec<String>,
    pub deleted_row_keys: Vec<String>,
    pub replaced_rows: Vec<CommitRow>,
    pub text_suffixes: Vec<TextSuffix>,
    /// 缺省表示无变更，空数组表示撤销全部审批。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approvals: Option<Vec<Value>>,
}

impl CommitDelta {
    fn validate(&self, keys: &HashSet<String>) -> Result<(), &'static str> {
        let mut replaced = HashSet::new();
        if self
            .replaced_rows
            .iter()
            .any(|r| r.row_key.is_empty() || !replaced.insert(&r.row_key))
            || self
                .text_suffixes
                .iter()
                .any(|s| !keys.contains(&s.row_key) || replaced.contains(&s.row_key))
        {
            return Err("invalid_row_change");
        }
        if !self.structural_change {
            if !self.row_order.is_empty()
                || !self.deleted_row_keys.is_empty()
                || !replaced.iter().all(|k| keys.contains(*k))
            {
                return Err("missing_structural_change");
            }
            return Ok(());
        }
        let deleted: HashSet<_> = self.deleted_row_keys.iter().collect();
        let order: HashSet<_> = self.row_order.iter().collect();
        if deleted.len() != self.deleted_row_keys.len()
            || order.len() != self.row_order.len()
            || deleted
                .iter()
                .any(|k| !keys.contains(*k) || order.contains(k))
            || keys
                .iter()
                .any(|k| !order.contains(k) && !deleted.contains(k))
            || replaced.iter().any(|k| !order.contains(k))
            || order
                .iter()
                .any(|k| !keys.contains(*k) && !replaced.contains(k))
            || self
                .text_suffixes
                .iter()
                .any(|s| deleted.contains(&s.row_key))
        {
            return Err("invalid_row_order");
        }
        Ok(())
    }
}

#[derive(Debug, Default, Clone)]
pub(crate) struct CommitQueue {
    generation: u64,
    sequence: u64,
    keys: Option<HashSet<String>>,
    pending: Vec<CommitDelta>,
}

impl CommitQueue {
    pub(crate) fn reset(&mut self, sequence: u64) {
        *self = Self {
            generation: self.generation + 1,
            sequence,
            ..Self::default()
        };
    }
}

impl Projection {
    pub fn subscription_generation(&self) -> u64 {
        self.commits.generation
    }

    fn check_generation(&self, generation: u64) -> Result<(), &'static str> {
        if self.freshness != SessionFreshness::Fresh || self.commits.generation != generation {
            return Err("stale_commit_generation");
        }
        Ok(())
    }

    pub fn install_commit_rows(
        &mut self,
        generation: u64,
        rows: Vec<String>,
    ) -> Result<(), &'static str> {
        self.check_generation(generation)?;
        let count = rows.len();
        let keys: HashSet<_> = rows.into_iter().collect();
        if self.commits.keys.is_some() || keys.len() != count || keys.contains("") {
            return Err("invalid_commit_baseline");
        }
        self.commits.keys = Some(keys);
        Ok(())
    }

    /// 翻页或加载正文后，以已同步发布的投影更新行基线，不消费 Host 事件序号。
    pub fn reconcile_commit_rows(
        &mut self,
        generation: u64,
        rows: Vec<String>,
    ) -> Result<(), &'static str> {
        self.check_generation(generation)?;
        if self.commits.keys.is_none()
            || !self.commits.pending.is_empty()
            || self
                .session
                .as_ref()
                .is_none_or(|s| s.identity.sequence != self.commits.sequence)
        {
            return Err("unflushed_commits");
        }
        let count = rows.len();
        let keys: HashSet<_> = rows.into_iter().collect();
        if keys.len() != count || keys.contains("") {
            return Err("invalid_commit_baseline");
        }
        self.commits.keys = Some(keys);
        Ok(())
    }
    pub fn has_commit_row(&self, key: &str) -> bool {
        self.commits
            .keys
            .as_ref()
            .is_some_and(|keys| keys.contains(key))
    }
    pub fn removed_commit_rows(&self, order: &[String]) -> Vec<String> {
        let order: HashSet<_> = order.iter().collect();
        let mut removed: Vec<_> = self
            .commits
            .keys
            .iter()
            .flatten()
            .filter(|k| !order.contains(k))
            .cloned()
            .collect();
        removed.sort();
        removed
    }

    pub fn enqueue_commit(&mut self, delta: CommitDelta) -> Result<Vec<CommitDelta>, &'static str> {
        self.check_generation(delta.subscription_generation)?;
        let queue = &mut self.commits;
        if queue.sequence.checked_add(1) != Some(delta.sequence)
            || self
                .inner
                .session
                .as_ref()
                .is_none_or(|s| delta.sequence > s.identity.sequence)
        {
            return Err("unexpected_commit_sequence");
        }
        delta.validate(queue.keys.as_ref().ok_or("missing_commit_baseline")?)?;
        if delta.structural_change {
            queue.keys = Some(delta.row_order.iter().cloned().collect());
        }
        let immediate =
            delta.structural_change || delta.approvals.is_some() || !delta.replaced_rows.is_empty();
        queue.sequence = delta.sequence;
        queue.pending.push(delta);
        Ok(if immediate {
            std::mem::take(&mut queue.pending)
        } else {
            Vec::new()
        })
    }

    /// 由平台的批处理时钟调用，旧回调不能冲刷新订阅。
    pub fn flush_commits(&mut self, generation: u64) -> Result<Vec<CommitDelta>, &'static str> {
        self.check_generation(generation)?;
        Ok(std::mem::take(&mut self.commits.pending))
    }
}
