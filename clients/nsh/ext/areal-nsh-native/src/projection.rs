//! 共享内核持有实时订阅，NSH 只缓存已滑出窗口的历史和等待绘制的行。
mod commit;
mod history;
use areal_client_core::{
    ClientEffect, SessionAccess, SessionClientCore, SessionEvent, SessionFreshness,
    SubscriptionIdentity,
};
pub use commit::{CommitDelta, CommitRow, TextSuffix};
use history::{HistoryCache, HistoryRows};
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[derive(Default)]
pub struct Projection {
    inner: SessionClientCore,
    pub history: HistoryCache,
    commits: commit::CommitQueue,
}
impl std::ops::Deref for Projection {
    type Target = SessionClientCore;
    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}
impl std::ops::DerefMut for Projection {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.inner
    }
}
impl Projection {
    pub fn install_session(
        &mut self,
        id: SubscriptionIdentity,
        access: SessionAccess,
        snapshot: Value,
    ) {
        let generation = if self.inner.session.is_some() {
            self.history.view_generation + 1
        } else {
            0
        };
        self.history = HistoryCache::new(&snapshot, &access, generation);
        self.commits.reset(id.sequence);
        self.inner.install_session(id, access, snapshot);
    }
    pub fn apply_event(&mut self, event: SessionEvent) -> Vec<ClientEffect> {
        let structural = match &event {
            SessionEvent::Updated { patch, .. } => {
                patch.get("order").is_some()
                    || patch.get("head").is_some()
                    || patch["turns"]
                        .as_array()
                        .is_some_and(|rows| rows.iter().any(|row| row.get("order").is_some()))
            }
            _ => true,
        };
        let before = self
            .inner
            .session
            .as_ref()
            .filter(|_| structural)
            .map(|s| s.snapshot.clone());
        let effects = self.inner.apply_event(event);
        if self.inner.freshness != SessionFreshness::Fresh {
            self.commits.reset(0);
        } else if !effects.is_empty()
            && let (Some(old), Some(new)) = (before, self.inner.session.as_ref())
        {
            self.history.advance(&old, &new.snapshot);
        }
        effects
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingHistoryRead {
    view_generation: u64,
    identity: SubscriptionIdentity,
    request_cursor: Option<String>,
    snapshot_id: Option<String>,
}
/// 历史翻页响应（`conversation.history`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPageResponse {
    pub subscription_id: String,
    pub thread_id: String,
    pub snapshot_id: Option<String>,
    pub request_cursor: Option<String>,
    pub next_cursor: Option<String>,
    pub complete: bool,
    // 未带本地代次的整轮输入仅能匹配初始视图。换代后必须回传原请求的代次。
    #[serde(default)]
    pub view_generation: u64,
    #[serde(flatten)]
    pub rows: HistoryRows,
}
