pub mod command;
pub mod find;
pub mod patch;
pub mod recovery;
pub mod remote;
pub mod shell;
pub mod sidebar;

pub use patch::{
    ChangedItem, PatchError, PatchOutcome, apply_conversation_patch,
    apply_conversation_patch_in_place, prepend_history_turns,
};
pub use recovery::{
    DomainCommandLedger, DomainCommandLocator, DomainCommandScope, DomainReceiptContext,
    DomainReceiptErrorWire, DomainReceiptOutcome, DomainReceiptParams, DomainReceiptRequest,
    DomainReceiptWire, DomainRecoveryEffect, ReceiptOutcome, RecoveryEffect, SubmissionLedger,
    SubmissionRecord, SubmissionState, domain_receipt_outcome,
};
pub use shell::{
    KeyedDelta, ShellDelta, ShellError, ShellState, ShellSubscriptionIdentity, ShellView,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

/// 与 Host 协议 `conversation.open` / `session.updated` 对齐的订阅身份与代际标识。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionIdentity {
    pub connection_id: String,
    pub gateway_generation: String,
    pub subscription_id: String,
    pub project_id: String,
    pub service_generation: String,
    pub thread_id: String,
    pub sequence: u64,
}

impl SubscriptionIdentity {
    pub fn matches_stream(&self, other: &SubscriptionIdentity) -> bool {
        self.connection_id == other.connection_id
            && self.gateway_generation == other.gateway_generation
            && self.subscription_id == other.subscription_id
            && self.project_id == other.project_id
            && self.service_generation == other.service_generation
            && self.thread_id == other.thread_id
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SessionAccess {
    Live,
    #[serde(rename_all = "camelCase")]
    Persisted {
        snapshot_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionError {
    pub code: Option<String>,
    pub message: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum SessionFreshness {
    #[default]
    Idle,
    Fresh,
    Stale {
        error: Option<SessionError>,
    },
}

/// Host 推送的会话更新/失效事件（对应 `session.updated` 与 `session.invalidated`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "event", rename_all = "camelCase")]
pub enum SessionEvent {
    #[serde(rename = "session.updated")]
    Updated {
        identity: SubscriptionIdentity,
        view: String,
        patch: Value,
    },
    SnapshotUpdated {
        identity: SubscriptionIdentity,
        snapshot: Value,
    },
    #[serde(rename = "session.invalidated")]
    Invalidated {
        identity: SubscriptionIdentity,
        view: String,
        error: Option<SessionError>,
    },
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
    pub turns: Vec<Value>,
}

/// 状态机向平台传输层/UI 发布的声明式副作用，禁止状态机直接做任何 I/O。
#[must_use = "declarative client effects must be dispatched by the caller"]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ClientEffect {
    #[serde(rename_all = "camelCase")]
    SnapshotReplaced {
        thread_id: String,
        sequence: u64,
    },
    #[serde(rename_all = "camelCase")]
    ItemsChanged {
        thread_id: String,
        sequence: u64,
        items: Vec<ChangedItem>,
    },
    #[serde(rename_all = "camelCase")]
    ResubscribeSession {
        project_id: String,
        thread_id: String,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    HistoryPrepended {
        thread_id: String,
        prepended_turns: usize,
        next_cursor: Option<String>,
        complete: bool,
    },
    Recovery {
        effect: RecoveryEffect,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct ActiveSession {
    pub identity: SubscriptionIdentity,
    pub access: SessionAccess,
    pub snapshot: Value,
    pub next_cursor: Option<String>,
    pub history_complete: bool,
    whole_snapshot: bool,
    seen_cursors: HashSet<Option<String>>,
}

/// 无 I/O、可编译到 native 与 wasm32 的纯 Rust 会话观察与提交恢复状态机。
#[derive(Debug, Default, Clone)]
pub struct SessionClientCore {
    pub freshness: SessionFreshness,
    pub session: Option<ActiveSession>,
    pub submissions: SubmissionLedger,
    pub shell: ShellState,
}

impl SessionClientCore {
    pub fn new() -> Self {
        Self::default()
    }

    /// 重启恢复入口：从平台持久化存储还原未决提交账本。
    pub fn restore_with_ledger(ledger: SubmissionLedger) -> Self {
        Self {
            freshness: SessionFreshness::Idle,
            session: None,
            submissions: ledger.restore_after_restart(),
            shell: ShellState::new(),
        }
    }

    /// 安装 `conversation.open` 返回的权威初始快照，建立新订阅代际基线。
    pub fn install_session(
        &mut self,
        identity: SubscriptionIdentity,
        access: SessionAccess,
        snapshot: Value,
    ) {
        self.install_session_view(identity, access, snapshot, false);
    }

    fn install_session_view(
        &mut self,
        identity: SubscriptionIdentity,
        access: SessionAccess,
        snapshot: Value,
        whole_snapshot: bool,
    ) {
        let next_cursor = snapshot
            .get("history")
            .and_then(|h| h.get("nextCursor"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let history_complete = snapshot
            .get("history")
            .and_then(|h| h.get("complete"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.session = Some(ActiveSession {
            identity,
            access,
            snapshot,
            next_cursor,
            history_complete,
            whole_snapshot,
            seen_cursors: HashSet::new(),
        });
        self.freshness = SessionFreshness::Fresh;
    }

    /// 处理 Host 推送事件，严格校验连接/代际/订阅/项目/序号连续性。
    #[must_use = "client effects (including ResubscribeSession) must be dispatched"]
    pub fn apply_event(&mut self, event: SessionEvent) -> Vec<ClientEffect> {
        let SessionFreshness::Fresh = self.freshness else {
            return Vec::new();
        };
        let Some(active) = self.session.as_mut() else {
            return Vec::new();
        };

        let (incoming_id, view, maybe_error) = match &event {
            SessionEvent::Updated { identity, view, .. } => (identity, view.as_str(), None),
            SessionEvent::SnapshotUpdated { identity, .. } => (identity, "snapshot", None),
            SessionEvent::Invalidated {
                identity,
                view,
                error,
            } => (identity, view.as_str(), error.clone()),
        };
        let is_invalidation = matches!(event, SessionEvent::Invalidated { .. });
        // 1. 归属与代际校验：旧连接、旧代际、旧订阅或跨项目迟到事件一律丢弃。
        if !active.identity.matches_stream(incoming_id) {
            return Vec::new();
        }
        // 2. 幂等与乱序保护：重复或已过去的旧序号直接忽略。
        if incoming_id.sequence <= active.identity.sequence {
            return Vec::new();
        }
        // 3. 缺号、视图不匹配或显式失效：立刻转 Stale；确定性预算错误不自动死循环重订阅。
        let expected_view = if active.whole_snapshot {
            "snapshot"
        } else {
            "conversation"
        };
        if is_invalidation
            || view != expected_view
            || incoming_id.sequence != active.identity.sequence + 1
        {
            let deterministic = maybe_error
                .as_ref()
                .and_then(|e| e.code.as_deref())
                .is_some_and(|c| c == "HISTORY_BUDGET_TOO_SMALL" || c == "RESPONSE_TOO_LARGE");
            let project_id = active.identity.project_id.clone();
            let thread_id = active.identity.thread_id.clone();
            let reason = if is_invalidation {
                "session_invalidated".to_owned()
            } else {
                format!(
                    "sequence_gap:{}_to_{}",
                    active.identity.sequence, incoming_id.sequence
                )
            };
            self.freshness = SessionFreshness::Stale { error: maybe_error };
            if deterministic {
                return Vec::new();
            }
            return vec![ClientEffect::ResubscribeSession {
                project_id,
                thread_id,
                reason,
            }];
        }

        // 4. 连续补丁合并：只对外发出实际变化的 Item 坐标，纯 textAppend 走零克隆原地快路径。
        let sequence = incoming_id.sequence;
        let patch = match event {
            SessionEvent::SnapshotUpdated { identity, snapshot } => {
                let thread_id = identity.thread_id.clone();
                self.install_session_view(identity, SessionAccess::Live, snapshot, true);
                return vec![ClientEffect::SnapshotReplaced {
                    thread_id,
                    sequence,
                }];
            }
            SessionEvent::Updated { patch, .. } => patch,
            SessionEvent::Invalidated { .. } => unreachable!("invalidation handled above"),
        };
        match apply_conversation_patch_in_place(&mut active.snapshot, &patch) {
            Ok(changed_items) => {
                active.identity.sequence = sequence;
                vec![ClientEffect::ItemsChanged {
                    thread_id: active.identity.thread_id.clone(),
                    sequence: active.identity.sequence,
                    items: changed_items,
                }]
            }
            Err(err) => {
                let project_id = active.identity.project_id.clone();
                let thread_id = active.identity.thread_id.clone();
                self.freshness = SessionFreshness::Stale {
                    error: Some(SessionError {
                        code: Some("INVALID_PATCH".to_owned()),
                        message: err.to_string(),
                    }),
                };
                vec![ClientEffect::ResubscribeSession {
                    project_id,
                    thread_id,
                    reason: "patch_apply_failed".to_owned(),
                }]
            }
        }
    }

    /// 校验并合入历史分页响应：要求订阅/线程/`snapshotId` 一致且游标单调前进。
    #[must_use = "history prepend effects must be handled by the caller"]
    pub fn apply_history_page(
        &mut self,
        page: HistoryPageResponse,
    ) -> Result<Vec<ClientEffect>, &'static str> {
        let Some(active) = self.session.as_mut() else {
            return Err("no_active_session");
        };
        if !matches!(self.freshness, SessionFreshness::Fresh) {
            return Err("session_not_fresh");
        }
        if page.subscription_id != active.identity.subscription_id
            || page.thread_id != active.identity.thread_id
        {
            return Err("stale_subscription_or_thread");
        }
        if let SessionAccess::Persisted { snapshot_id } = &active.access
            && page.snapshot_id.as_deref() != Some(snapshot_id.as_str())
        {
            return Err("snapshot_id_mismatch");
        }
        if active.seen_cursors.contains(&page.request_cursor) {
            return Err("cursor_already_consumed");
        }
        if page.request_cursor.is_some() && page.next_cursor == page.request_cursor {
            return Err("cursor_did_not_advance");
        }
        if page.next_cursor.is_some() && active.seen_cursors.contains(&page.next_cursor) {
            return Err("cursor_cycle_detected");
        }

        if page.request_cursor != active.next_cursor {
            return Err("unexpected_request_cursor");
        }
        let before_count = active
            .snapshot
            .get("thread")
            .and_then(|t| t.get("turns"))
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or(0);
        let merged = prepend_history_turns(&active.snapshot, &page.turns)
            .map_err(|_| "invalid_history_turns")?;
        let after_count = merged
            .get("thread")
            .and_then(|t| t.get("turns"))
            .and_then(Value::as_array)
            .map(Vec::len)
            .unwrap_or(0);

        active.seen_cursors.insert(page.request_cursor);
        active.snapshot = merged;
        active.next_cursor = page.next_cursor.clone();
        active.history_complete = page.complete;

        Ok(vec![ClientEffect::HistoryPrepended {
            thread_id: active.identity.thread_id.clone(),
            prepended_turns: after_count.saturating_sub(before_count),
            next_cursor: page.next_cursor,
            complete: page.complete,
        }])
    }

    pub fn begin_submission(
        &mut self,
        request_id: impl Into<String>,
        project_id: impl Into<String>,
        thread_id: impl Into<String>,
        draft_revision: u64,
    ) -> bool {
        self.submissions
            .begin(request_id, project_id, thread_id, draft_revision)
    }

    #[must_use = "transport loss effects must be observed by the caller"]
    pub fn on_transport_lost(&mut self, reason: impl Into<String>) -> Vec<ClientEffect> {
        let reason = reason.into();
        let _ = self.submissions.mark_transport_lost(reason.clone());
        if self.session.is_some() {
            self.freshness = SessionFreshness::Stale {
                error: Some(SessionError {
                    code: Some("TRANSPORT_LOST".to_owned()),
                    message: reason,
                }),
            };
        }
        // 断连期间只等待重连，绝不自动重发未决提交。
        Vec::new()
    }

    #[must_use = "reconcile effects must be dispatched to check UNKNOWN receipts"]
    pub fn on_connected(&self) -> Vec<ClientEffect> {
        self.submissions
            .reconcile_effects()
            .into_iter()
            .map(|effect| ClientEffect::Recovery { effect })
            .collect()
    }

    #[must_use = "receipt settlement effects must be dispatched by the caller"]
    pub fn settle_submission_receipt(
        &mut self,
        request_id: &str,
        outcome: ReceiptOutcome,
        current_draft_revision: u64,
    ) -> Vec<ClientEffect> {
        self.submissions
            .settle(request_id, outcome, current_draft_revision)
            .into_iter()
            .map(|effect| ClientEffect::Recovery { effect })
            .collect()
    }
}

pub fn session_read_key(host: &Value, session: &Value) -> String {
    let access = &session["access"];
    let snapshot = if access["kind"] == "persisted" {
        &access["snapshotId"]
    } else {
        &Value::Null
    };
    serde_json::json!([
        host["hostId"],
        host["hostGeneration"],
        session["projectId"],
        session["serviceGeneration"],
        session["threadId"],
        snapshot
    ])
    .to_string()
}
pub fn session_display_key(host_id: &str, session: &Value) -> String {
    serde_json::json!([host_id, session["projectId"], session["threadId"]]).to_string()
}
pub fn sanitize_session_display(session: &Value) -> Value {
    let mut display = session.clone();
    display["cachedDisplay"] = Value::Bool(true);
    if let Some(desktop) = display
        .pointer_mut("/snapshot/thread/desktop")
        .and_then(Value::as_object_mut)
    {
        for key in [
            "queue",
            "interactions",
            "interactionRevision",
            "promptPrediction",
            "receipts",
        ] {
            desktop.remove(key);
        }
    }
    display
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn base_identity(seq: u64) -> SubscriptionIdentity {
        SubscriptionIdentity {
            connection_id: "conn-1".into(),
            gateway_generation: "gw-1".into(),
            subscription_id: "sub-1".into(),
            project_id: "proj-1".into(),
            service_generation: "svc-1".into(),
            thread_id: "thread-1".into(),
            sequence: seq,
        }
    }

    fn base_snapshot() -> Value {
        json!({
            "thread": {
                "id": "thread-1",
                "updatedAt": 1,
                "turns": [
                    {
                        "id": "turn-0",
                        "status": "completed",
                        "items": [{"id": "item-old", "type": "agentMessage", "text": "unchanged history"}]
                    },
                    {
                        "id": "turn-1",
                        "status": "inProgress",
                        "items": [{"id": "item-ans", "type": "agentMessage", "text": "hello"}]
                    }
                ]
            },
            "history": {"view": "own", "complete": false, "nextCursor": "cursor-1"}
        })
    }

    fn text_patch(updated_at: u64, text: &str) -> Value {
        json!({
            "head": {
                "thread": {"id": "thread-1", "updatedAt": updated_at},
                "history": {"view": "own", "complete": false, "nextCursor": "cursor-1"}
            },
            "turns": [
                {
                    "id": "turn-1",
                    "items": [
                        {"id": "item-ans", "value": {"id": "item-ans", "type": "agentMessage", "text": text}}
                    ]
                }
            ]
        })
    }

    #[test]
    fn scenario_1_normal_stream_and_incremental_changed_items() {
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(1), SessionAccess::Live, base_snapshot());

        let effects = core.apply_event(SessionEvent::Updated {
            identity: base_identity(2),
            view: "conversation".into(),
            patch: text_patch(2, "hello world"),
        });

        assert_eq!(
            effects,
            vec![ClientEffect::ItemsChanged {
                thread_id: "thread-1".into(),
                sequence: 2,
                items: vec![ChangedItem {
                    turn_id: "turn-1".into(),
                    item_id: "item-ans".into(),
                }],
            }]
        );
        let active = core.session.as_ref().unwrap();
        assert_eq!(active.identity.sequence, 2);
        assert_eq!(
            active.snapshot["thread"]["turns"][1]["items"][0]["text"],
            "hello world"
        );
        // 未变更历史保持原样且未出现在 changed_items 中。
        assert_eq!(
            active.snapshot["thread"]["turns"][0]["items"][0]["text"],
            "unchanged history"
        );
    }

    #[test]
    fn scenario_2_duplicate_sequence_is_ignored_idempotently() {
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(2), SessionAccess::Live, base_snapshot());

        let effects = core.apply_event(SessionEvent::Updated {
            identity: base_identity(2),
            view: "conversation".into(),
            patch: text_patch(99, "duplicate overwrite"),
        });
        assert!(effects.is_empty());
        assert_eq!(
            core.session.as_ref().unwrap().snapshot["thread"]["turns"][1]["items"][0]["text"],
            "hello"
        );
    }

    #[test]
    fn scenario_3_out_of_order_past_sequence_is_ignored() {
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(5), SessionAccess::Live, base_snapshot());

        let effects = core.apply_event(SessionEvent::Updated {
            identity: base_identity(3),
            view: "conversation".into(),
            patch: text_patch(3, "stale older seq"),
        });
        assert!(effects.is_empty());
        assert_eq!(core.freshness, SessionFreshness::Fresh);
        assert_eq!(core.session.as_ref().unwrap().identity.sequence, 5);
    }

    #[test]
    fn scenario_4_sequence_gap_marks_stale_and_requests_resubscribe() {
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(2), SessionAccess::Live, base_snapshot());

        let effects = core.apply_event(SessionEvent::Updated {
            identity: base_identity(4),
            view: "conversation".into(),
            patch: text_patch(4, "jumped seq"),
        });
        assert_eq!(
            effects,
            vec![ClientEffect::ResubscribeSession {
                project_id: "proj-1".into(),
                thread_id: "thread-1".into(),
                reason: "sequence_gap:2_to_4".into(),
            }]
        );
        assert!(matches!(core.freshness, SessionFreshness::Stale { .. }));
    }

    #[test]
    fn scenario_5_stale_generation_or_subscription_cannot_overwrite_state() {
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(1), SessionAccess::Live, base_snapshot());

        for mut foreign in [base_identity(2), base_identity(2), base_identity(2)] {
            foreign.gateway_generation = "gw-old".into();
            assert!(
                core.apply_event(SessionEvent::Updated {
                    identity: foreign,
                    view: "conversation".into(),
                    patch: text_patch(2, "hijacked"),
                })
                .is_empty()
            );
        }
        let mut old_sub = base_identity(2);
        old_sub.subscription_id = "sub-old".into();
        assert!(
            core.apply_event(SessionEvent::Invalidated {
                identity: old_sub,
                view: "conversation".into(),
                error: None,
            })
            .is_empty()
        );
        assert_eq!(core.freshness, SessionFreshness::Fresh);
        assert_eq!(
            core.session.as_ref().unwrap().snapshot["thread"]["turns"][1]["items"][0]["text"],
            "hello"
        );
    }

    #[test]
    fn scenario_6_dropped_response_marks_unknown_without_auto_resend_and_protects_later_draft_edits()
     {
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(1), SessionAccess::Live, base_snapshot());

        assert!(core.begin_submission("req-1", "proj-1", "thread-1", 10));
        // 幂等防重复登记同一逻辑发送。
        assert!(!core.begin_submission("req-1", "proj-1", "thread-1", 10));

        // 响应丢失 -> 只进入 UNKNOWN，零自动重发。
        let lost_effects = core.on_transport_lost("socket_eof");
        assert!(lost_effects.is_empty());
        assert_eq!(core.submissions.pending_unknown_ids(), vec!["req-1"]);

        // 重连后只发只读回执核查。
        let connected = core.on_connected();
        assert_eq!(
            connected,
            vec![ClientEffect::Recovery {
                effect: RecoveryEffect::CheckCommandReceipt {
                    request_id: "req-1".into(),
                    project_id: "proj-1".into(),
                    thread_id: "thread-1".into(),
                }
            }]
        );
        // 确认嵌套副作用可无损序列化为 camelCase JSON（供 nshm/WASM 跨边界消费）。
        let encoded = serde_json::to_string(&connected).unwrap();
        assert!(encoded.contains("\"requestId\":\"req-1\""));
        let decoded: Vec<ClientEffect> = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, connected);

        // 用户在等待恢复期间又编辑了草稿（draft_revision 从 10 涨到 11）：原提交结算成功时不得误清空新草稿。
        let settle_effects = core.settle_submission_receipt(
            "req-1",
            ReceiptOutcome::Accepted {
                turn_id: Some("turn-2".into()),
            },
            11,
        );
        assert!(settle_effects.is_empty());
        assert_eq!(
            core.submissions.get("req-1").unwrap().state,
            SubmissionState::Accepted {
                turn_id: Some("turn-2".into())
            }
        );
    }

    #[test]
    fn scenario_7_restart_restores_pending_unknown_checks_receipt_and_guards_pagination() {
        // 模拟客户端在提交在途时崩溃重启。
        let mut before_crash = SessionClientCore::new();
        assert!(before_crash.begin_submission("req-restart", "proj-1", "thread-1", 7));
        let persisted = serde_json::to_string(&before_crash.submissions).unwrap();

        // 重启后还原账本：残留 InFlight 自动收敛为 Unknown，连接后只发回执核查。
        let restored_ledger: SubmissionLedger = serde_json::from_str(&persisted).unwrap();
        let mut restarted = SessionClientCore::restore_with_ledger(restored_ledger);
        assert_eq!(
            restarted.on_connected(),
            vec![ClientEffect::Recovery {
                effect: RecoveryEffect::CheckCommandReceipt {
                    request_id: "req-restart".into(),
                    project_id: "proj-1".into(),
                    thread_id: "thread-1".into(),
                }
            }]
        );
        // 草稿修订号未变（仍为 7），回执 Accepted 后允许清理原草稿。
        assert_eq!(
            restarted.settle_submission_receipt(
                "req-restart",
                ReceiptOutcome::Accepted {
                    turn_id: Some("turn-9".into()),
                },
                7,
            ),
            vec![ClientEffect::Recovery {
                effect: RecoveryEffect::ClearDraftIfRevisionMatches {
                    project_id: "proj-1".into(),
                    thread_id: "thread-1".into(),
                    expected_draft_revision: 7,
                }
            }]
        );

        // 校验持久快照分页的 snapshotId、去重与游标前进守卫。
        restarted.install_session(
            base_identity(1),
            SessionAccess::Persisted {
                snapshot_id: "snap-A".into(),
            },
            base_snapshot(),
        );
        assert_eq!(
            restarted.apply_history_page(HistoryPageResponse {
                subscription_id: "sub-1".into(),
                thread_id: "thread-1".into(),
                snapshot_id: Some("snap-OLD".into()),
                request_cursor: Some("cursor-1".into()),
                next_cursor: Some("cursor-2".into()),
                complete: false,
                turns: vec![json!({"id": "turn-older", "status": "completed", "items": []})],
            }),
            Err("snapshot_id_mismatch")
        );
        assert_eq!(
            restarted.apply_history_page(HistoryPageResponse {
                subscription_id: "sub-1".into(),
                thread_id: "thread-1".into(),
                snapshot_id: Some("snap-A".into()),
                request_cursor: Some("cursor-1".into()),
                next_cursor: Some("cursor-1".into()),
                complete: false,
                turns: vec![],
            }),
            Err("cursor_did_not_advance")
        );
        let page_effects = restarted
            .apply_history_page(HistoryPageResponse {
                subscription_id: "sub-1".into(),
                thread_id: "thread-1".into(),
                snapshot_id: Some("snap-A".into()),
                request_cursor: Some("cursor-1".into()),
                next_cursor: Some("cursor-2".into()),
                complete: false,
                turns: vec![
                    json!({"id": "turn-older", "status": "completed", "items": []}),
                    // 故意包含与现有窗口重叠的 turn-0，验证零重复。
                    json!({"id": "turn-0", "status": "completed", "items": []}),
                ],
            })
            .unwrap();
        assert_eq!(
            page_effects,
            vec![ClientEffect::HistoryPrepended {
                thread_id: "thread-1".into(),
                prepended_turns: 1,
                next_cursor: Some("cursor-2".into()),
                complete: false,
            }]
        );
        let ids: Vec<&str> = restarted.session.as_ref().unwrap().snapshot["thread"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["turn-older", "turn-0", "turn-1"]);
    }

    #[test]
    fn scenario_8_text_append_delta_merges_and_rejects_malformed_patch() {
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(1), SessionAccess::Live, base_snapshot());

        let effects = core.apply_event(SessionEvent::Updated {
            identity: base_identity(2),
            view: "conversation".into(),
            patch: json!({
                "turns": [
                    {
                        "id": "turn-1",
                        "items": [{"id": "item-ans", "textAppend": " incremental delta"}]
                    }
                ]
            }),
        });
        assert_eq!(
            effects,
            vec![ClientEffect::ItemsChanged {
                thread_id: "thread-1".into(),
                sequence: 2,
                items: vec![ChangedItem {
                    turn_id: "turn-1".into(),
                    item_id: "item-ans".into(),
                }],
            }]
        );
        assert_eq!(
            core.session.as_ref().unwrap().snapshot["thread"]["turns"][1]["items"][0]["text"],
            "hello incremental delta"
        );

        // 同时给 value 和 textAppend 属于非法补丁 -> 转 Stale 并请求重新订阅。
        let invalid = core.apply_event(SessionEvent::Updated {
            identity: base_identity(3),
            view: "conversation".into(),
            patch: json!({
                "turns": [
                    {
                        "id": "turn-1",
                        "items": [{
                            "id": "item-ans",
                            "value": {"id": "item-ans", "text": "x"},
                            "textAppend": "y"
                        }]
                    }
                ]
            }),
        });
        assert_eq!(
            invalid,
            vec![ClientEffect::ResubscribeSession {
                project_id: "proj-1".into(),
                thread_id: "thread-1".into(),
                reason: "patch_apply_failed".into(),
            }]
        );
        assert!(matches!(core.freshness, SessionFreshness::Stale { .. }));
    }

    #[test]
    fn scenario_9_shell_snapshot_delta_and_stale_generation_guard() {
        let mut core = SessionClientCore::new();
        let id = |seq: u64, gw: &str| ShellSubscriptionIdentity {
            connection_id: "conn-shell".into(),
            gateway_generation: gw.into(),
            subscription_id: "sub-shell".into(),
            sequence: seq,
        };

        core.shell
            .install_snapshot(
                id(1, "gw-1"),
                ShellView {
                    projects: vec![
                        json!({"projectId": "proj-a", "name": "Alpha", "summaries": {"items": [{"id": "t-1"}]}}),
                        json!({"projectId": "proj-b", "name": "Beta", "summaries": {"items": []}}),
                    ],
                    navigation: vec![json!({"sourceId": "src-1", "sidebarRevision": 1})],
                },
            )
            .unwrap();

        // 合法 seq=2 增量：更新 proj-a、删除 proj-b、新增 proj-c。
        let applied = core
            .shell
            .apply_delta(
                id(2, "gw-1"),
                ShellDelta {
                    projects: KeyedDelta {
                        upsert: vec![
                            json!({"projectId": "proj-a", "name": "Alpha Updated", "summaries": {"items": [{"id": "t-1"}, {"id": "t-2"}]}}),
                            json!({"projectId": "proj-c", "name": "Gamma", "summaries": {"items": []}}),
                        ],
                        remove: vec!["proj-b".into()],
                    },
                    navigation: KeyedDelta {
                        upsert: vec![json!({"sourceId": "src-1", "sidebarRevision": 2})],
                        remove: vec![],
                    },
                },
            )
            .unwrap();
        assert!(applied);
        let view = core.shell.view.as_ref().unwrap();
        let project_ids: Vec<&str> = view
            .projects
            .iter()
            .map(|p| p["projectId"].as_str().unwrap())
            .collect();
        assert_eq!(project_ids, vec!["proj-a", "proj-c"]);
        assert_eq!(view.projects[0]["name"], "Alpha Updated");

        // 重复 seq=2 幂等忽略。
        let dup = core
            .shell
            .apply_delta(
                id(2, "gw-1"),
                ShellDelta {
                    projects: KeyedDelta {
                        upsert: vec![],
                        remove: vec!["proj-a".into()],
                    },
                    navigation: KeyedDelta {
                        upsert: vec![],
                        remove: vec![],
                    },
                },
            )
            .unwrap();
        assert!(!dup);
        assert_eq!(core.shell.view.as_ref().unwrap().projects.len(), 2);

        // 旧代际 gatewayGeneration 迟到增量必须被拒，不能覆盖当前状态。
        let stale = core.shell.apply_delta(
            id(3, "gw-old"),
            ShellDelta {
                projects: KeyedDelta {
                    upsert: vec![],
                    remove: vec!["proj-a".into()],
                },
                navigation: KeyedDelta {
                    upsert: vec![],
                    remove: vec![],
                },
            },
        );
        assert_eq!(stale, Err(ShellError::StaleStream));

        // 跳号 seq=5 显式返回 SequenceGap。
        let gap = core.shell.apply_delta(
            id(5, "gw-1"),
            ShellDelta {
                projects: KeyedDelta {
                    upsert: vec![],
                    remove: vec![],
                },
                navigation: KeyedDelta {
                    upsert: vec![],
                    remove: vec![],
                },
            },
        );
        assert_eq!(
            gap,
            Err(ShellError::SequenceGap {
                expected: 3,
                actual: 5
            })
        );
    }

    #[test]
    fn scenario_10_large_1500_turn_history_and_text_append_budget() {
        let mut turns = Vec::with_capacity(1500);
        for i in 0..1500usize {
            turns.push(json!({
                "id": format!("turn-{i}"),
                "status": if i == 1499 { "inProgress" } else { "completed" },
                "items": [{
                    "id": format!("item-{i}"),
                    "type": "agentMessage",
                    "text": format!("Historical turn {i} summary content.")
                }]
            }));
        }
        let snapshot = json!({
            "thread": { "id": "thread-1500", "updatedAt": 1, "turns": turns },
            "history": { "view": "own", "complete": true }
        });

        let mut core = SessionClientCore::new();
        let install_start = std::time::Instant::now();
        core.install_session(
            SubscriptionIdentity {
                connection_id: "conn-bench".into(),
                gateway_generation: "gw-1".into(),
                subscription_id: "sub-bench".into(),
                project_id: "proj-bench".into(),
                service_generation: "svc-1".into(),
                thread_id: "thread-1500".into(),
                sequence: 1,
            },
            SessionAccess::Live,
            snapshot,
        );
        let install_us = install_start.elapsed().as_micros();

        let mut step_us = Vec::with_capacity(200);
        let chunk = "x".repeat(320);
        for step in 1..=200u64 {
            let t0 = std::time::Instant::now();
            let effects = core.apply_event(SessionEvent::Updated {
                identity: SubscriptionIdentity {
                    connection_id: "conn-bench".into(),
                    gateway_generation: "gw-1".into(),
                    subscription_id: "sub-bench".into(),
                    project_id: "proj-bench".into(),
                    service_generation: "svc-1".into(),
                    thread_id: "thread-1500".into(),
                    sequence: step + 1,
                },
                view: "conversation".into(),
                patch: json!({
                    "turns": [{
                        "id": "turn-1499",
                        "items": [{ "id": "item-1499", "textAppend": chunk }]
                    }]
                }),
            });
            step_us.push(t0.elapsed().as_micros());
            assert_eq!(effects.len(), 1);
        }

        step_us.sort_unstable();
        let p95_us = step_us[(step_us.len() * 95) / 100];
        let final_text = core.session.as_ref().unwrap().snapshot["thread"]["turns"][1499]["items"]
            [0]["text"]
            .as_str()
            .unwrap();
        assert_eq!(
            final_text.len(),
            "Historical turn 1499 summary content.".len() + 320 * 200
        );
        eprintln!(
            "stage2_client_core_1500_turns install_us={install_us} steps=200 p95_apply_us={p95_us}"
        );
    }

    #[test]
    fn scenario_11_in_place_patch_matches_full_validation_and_updates_head_in_place() {
        // 1. 携带 head.thread.updatedAt 的纯 textAppend 走原地更新且同步更新 updatedAt。
        let mut core = SessionClientCore::new();
        core.install_session(base_identity(1), SessionAccess::Live, base_snapshot());
        let effects = core.apply_event(SessionEvent::Updated {
            identity: base_identity(2),
            view: "conversation".into(),
            patch: json!({
                "head": { "thread": { "id": "thread-1", "updatedAt": 99 } },
                "turns": [{
                    "id": "turn-1",
                    "items": [{ "id": "item-ans", "textAppend": " +head" }]
                }]
            }),
        });
        assert_eq!(effects.len(), 1);
        let snap = &core.session.as_ref().unwrap().snapshot;
        assert_eq!(snap["thread"]["updatedAt"], 99);
        assert_eq!(
            snap["thread"]["turns"][1]["items"][0]["text"],
            "hello +head"
        );

        // 2. 若基线快照含重复 Turn ID，原地合并与完整合并必须一致返回 DuplicateId，不能静默修改末尾项。
        let mut dup_snapshot = json!({
            "thread": {
                "id": "thread-dup",
                "turns": [
                    { "id": "turn-1", "items": [{ "id": "item-1", "text": "first" }] },
                    { "id": "turn-1", "items": [{ "id": "item-1", "text": "second" }] }
                ]
            }
        });
        let err = apply_conversation_patch_in_place(
            &mut dup_snapshot,
            &json!({
                "turns": [{ "id": "turn-1", "items": [{ "id": "item-1", "textAppend": "x" }] }]
            }),
        );
        assert_eq!(err, Err(PatchError::DuplicateId("turn-1".into())));
    }
}
