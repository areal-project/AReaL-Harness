use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// 单次逻辑提交的持久身份，用于跨断连/重启后按原 ID 核对权威回执。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionRecord {
    pub request_id: String,
    pub project_id: String,
    pub thread_id: String,
    /// 发送瞬间绑定的草稿修订号；回执结算时只有修订号未变化才允许清空草稿。
    pub draft_revision: u64,
    pub state: SubmissionState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SubmissionState {
    InFlight,
    /// 已发出但响应丢失或客户端重启：绝不自动重发，仅允许按原 `request_id` 查询回执。
    Unknown {
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    Accepted {
        turn_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Rejected {
        code: String,
        message: String,
        no_mutation: bool,
    },
}

/// Host/Core 权威命令回执结算结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum ReceiptOutcome {
    #[serde(rename_all = "camelCase")]
    Accepted {
        turn_id: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Rejected {
        code: String,
        message: String,
        no_mutation: bool,
    },
    StillUnknown,
}

/// 账本状态变更后向外发出的纯声明式副作用。
#[must_use = "recovery effects must be executed by the caller"]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RecoveryEffect {
    /// 只读核查原请求回执，严禁触发二次提交。
    #[serde(rename_all = "camelCase")]
    CheckCommandReceipt {
        request_id: String,
        project_id: String,
        thread_id: String,
    },
    /// 仅当当前草稿修订号仍等于 `expected_draft_revision` 时清理草稿。
    #[serde(rename_all = "camelCase")]
    ClearDraftIfRevisionMatches {
        project_id: String,
        thread_id: String,
        expected_draft_revision: u64,
    },
}

/// 无 I/O 的提交与恢复账本，可序列化持久化并在客户端重启后无损恢复。
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubmissionLedger {
    records: BTreeMap<String, SubmissionRecord>,
}

impl SubmissionLedger {
    pub fn new() -> Self {
        Self::default()
    }

    /// 登记一次新的逻辑提交。若同一 `request_id` 已存在则幂等拒绝重复入账。
    pub fn begin(
        &mut self,
        request_id: impl Into<String>,
        project_id: impl Into<String>,
        thread_id: impl Into<String>,
        draft_revision: u64,
    ) -> bool {
        let request_id = request_id.into();
        if self.records.contains_key(&request_id) {
            return false;
        }
        self.records.insert(
            request_id.clone(),
            SubmissionRecord {
                request_id,
                project_id: project_id.into(),
                thread_id: thread_id.into(),
                draft_revision,
                state: SubmissionState::InFlight,
            },
        );
        true
    }

    /// 传输断开或响应丢失：将所有在途提交标为 `Unknown`，不发出任何重发副作用。
    pub fn mark_transport_lost(&mut self, reason: impl Into<String>) -> Vec<String> {
        let reason = reason.into();
        let mut transitioned = Vec::new();
        for (id, record) in &mut self.records {
            if matches!(record.state, SubmissionState::InFlight) {
                record.state = SubmissionState::Unknown {
                    reason: reason.clone(),
                };
                transitioned.push(id.clone());
            }
        }
        transitioned
    }

    /// 重启恢复：将上次进程残留的 `InFlight` 也收敛为 `Unknown`，避免未决操作被重放。
    #[must_use = "restored submission ledger must be retained"]
    pub fn restore_after_restart(mut self) -> Self {
        for record in self.records.values_mut() {
            if matches!(record.state, SubmissionState::InFlight) {
                record.state = SubmissionState::Unknown {
                    reason: "client_restarted".to_owned(),
                };
            }
        }
        self
    }

    /// 连接就绪后为全部未结算的 `Unknown` 记录生成只读回执核查请求。
    #[must_use = "receipt check effects must be dispatched by the caller"]
    pub fn reconcile_effects(&self) -> Vec<RecoveryEffect> {
        self.records
            .values()
            .filter(|r| matches!(r.state, SubmissionState::Unknown { .. }))
            .map(|r| RecoveryEffect::CheckCommandReceipt {
                request_id: r.request_id.clone(),
                project_id: r.project_id.clone(),
                thread_id: r.thread_id.clone(),
            })
            .collect()
    }

    /// 使用 Host/Core 的权威回执结算原请求。
    #[must_use = "settlement effects (including ClearDraftIfRevisionMatches) must be handled"]
    pub fn settle(
        &mut self,
        request_id: &str,
        outcome: ReceiptOutcome,
        current_draft_revision: u64,
    ) -> Vec<RecoveryEffect> {
        let Some(record) = self.records.get_mut(request_id) else {
            return Vec::new();
        };
        if matches!(
            record.state,
            SubmissionState::Accepted { .. } | SubmissionState::Rejected { .. }
        ) {
            return Vec::new();
        }
        match outcome {
            ReceiptOutcome::Accepted { turn_id } => {
                record.state = SubmissionState::Accepted { turn_id };
                if current_draft_revision == record.draft_revision {
                    vec![RecoveryEffect::ClearDraftIfRevisionMatches {
                        project_id: record.project_id.clone(),
                        thread_id: record.thread_id.clone(),
                        expected_draft_revision: record.draft_revision,
                    }]
                } else {
                    Vec::new()
                }
            }
            ReceiptOutcome::Rejected {
                code,
                message,
                no_mutation,
            } => {
                record.state = SubmissionState::Rejected {
                    code,
                    message,
                    no_mutation,
                };
                Vec::new()
            }
            ReceiptOutcome::StillUnknown => {
                if matches!(record.state, SubmissionState::InFlight) {
                    record.state = SubmissionState::Unknown {
                        reason: "receipt_unknown".to_owned(),
                    };
                }
                Vec::new()
            }
        }
    }

    pub fn get(&self, request_id: &str) -> Option<&SubmissionRecord> {
        self.records.get(request_id)
    }

    pub fn pending_unknown_ids(&self) -> Vec<&str> {
        self.records
            .values()
            .filter(|r| matches!(r.state, SubmissionState::Unknown { .. }))
            .map(|r| r.request_id.as_str())
            .collect()
    }
}
