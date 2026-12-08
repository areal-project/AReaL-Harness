use areal_protocol::host::{
    RemoteCommandReadParams, RemoteCommandResult,
    RemoteCommandResultFieldAdmissionState as Admission, RemoteCommandResultFieldMethod as Method,
    RemoteCommandResultFieldTarget as Target,
};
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
        self.mark_transport_lost("client_restarted");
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
        record.state.settle(
            outcome,
            &record.project_id,
            &record.thread_id,
            Some(record.draft_revision),
            current_draft_revision,
        )
    }

    pub fn local_not_sent(&mut self, request_id: &str, message: String) {
        if let Some(record) = self.records.get_mut(request_id) {
            record.state.local_not_sent(message);
        }
    }

    pub fn mark_dispatch_uncertain(&mut self, request_id: &str, reason: String) {
        if let Some(record) = self.records.get_mut(request_id) {
            record.state.mark_dispatch_uncertain(reason);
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

impl SubmissionState {
    /// 只有确定尚未入队才允许调用；已变为 UNKNOWN 的投递不能再由本地失败结算。
    pub fn local_not_sent(&mut self, message: String) {
        if matches!(self, Self::InFlight) {
            *self = Self::Rejected {
                code: "LOCAL_NOT_SENT".into(),
                message,
                no_mutation: true,
            };
        }
    }

    pub fn mark_dispatch_uncertain(&mut self, reason: String) {
        if matches!(self, Self::InFlight) {
            *self = Self::Unknown { reason };
        }
    }

    fn settle(
        &mut self,
        outcome: ReceiptOutcome,
        project: &str,
        thread: &str,
        revision: Option<u64>,
        current: u64,
    ) -> Vec<RecoveryEffect> {
        if matches!(self, Self::Accepted { .. } | Self::Rejected { .. }) {
            return vec![];
        }
        match outcome {
            ReceiptOutcome::Accepted { turn_id } => {
                *self = Self::Accepted { turn_id };
                if revision == Some(current) {
                    return vec![RecoveryEffect::ClearDraftIfRevisionMatches {
                        project_id: project.into(),
                        thread_id: thread.into(),
                        expected_draft_revision: current,
                    }];
                }
            }
            ReceiptOutcome::Rejected {
                code,
                message,
                no_mutation,
            } => {
                *self = Self::Rejected {
                    code,
                    message,
                    no_mutation,
                }
            }
            ReceiptOutcome::StillUnknown => self.mark_dispatch_uncertain("receipt_unknown".into()),
        }
        vec![]
    }
}

/// 持久定位键绑定已配对的 Host 与原项目。旧记录须从所属设备补全 hostId，草稿修订号可缺省。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopedLocator {
    pub host_id: String,
    pub method: String,
    pub command_id: String,
    pub project_id: String,
    pub thread_id: String,
    pub created_at: Option<i64>,
    pub draft_revision: Option<u64>,
    #[serde(default = "restored_unknown")]
    pub state: SubmissionState,
}

fn restored_unknown() -> SubmissionState {
    SubmissionState::Unknown {
        reason: "client_restarted".into(),
    }
}

impl ScopedLocator {
    pub fn restore_after_restart(mut self) -> Self {
        self.state
            .mark_dispatch_uncertain("client_restarted".into());
        self
    }

    pub fn command_read_params(&self, host: &str) -> Option<RemoteCommandReadParams> {
        (host == self.host_id && matches!(self.state, SubmissionState::Unknown { .. })).then(|| {
            RemoteCommandReadParams {
                command_id: self.command_id.clone(),
            }
        })
    }

    #[must_use]
    pub fn settle_receipt(
        &mut self,
        host: &str,
        project: &str,
        result: &RemoteCommandResult,
        current_revision: u64,
    ) -> Vec<RecoveryEffect> {
        let outcome = receipt_outcome(self, host, project, result);
        self.state.settle(
            outcome,
            &self.project_id,
            &self.thread_id,
            self.draft_revision,
            current_revision,
        )
    }
}

/// host 与 project 来自发起 command.read 的认证连接与 RPC 上下文，回包本身不重复这些字段。
pub fn receipt_outcome(
    locator: &ScopedLocator,
    host: &str,
    project: &str,
    result: &RemoteCommandResult,
) -> ReceiptOutcome {
    if host != locator.host_id
        || project != locator.project_id
        || result.command_id != locator.command_id
        || result
            .error
            .as_ref()
            .and_then(|error| error.command_id.as_ref())
            .is_some_and(|id| id != &locator.command_id)
        || result.submission_unknown
        || !matches!(&result.method, Some(Method::Variant1(method)) if method == &locator.method)
    {
        return ReceiptOutcome::StillUnknown;
    }
    let target_thread = match &result.target {
        Some(Target::Variant1(target)) => {
            if target
                .additional_properties
                .get("projectId")
                .is_some_and(|id| id != project)
            {
                return ReceiptOutcome::StillUnknown;
            }
            target.thread_id.as_deref()
        }
        _ => None,
    };
    if target_thread.or(result.thread_id.as_deref()) != Some(&locator.thread_id)
        || result
            .thread_id
            .as_ref()
            .is_some_and(|id| id != &locator.thread_id)
    {
        return ReceiptOutcome::StillUnknown;
    }
    // observedState 描述目标的当前状态，不能证明原命令获准。
    match result.admission_state {
        Admission::Value4 => ReceiptOutcome::Accepted {
            turn_id: result.turn_id.clone(),
        },
        Admission::Value5 => match &result.error {
            Some(error)
                if !error.code.is_empty()
                    && !error.message.is_empty()
                    && error.submission_unknown != Some(true) =>
            {
                let no_mutation = error
                    .core_error
                    .as_ref()
                    .and_then(|core| core.additional_properties.get("data"))
                    .is_some_and(|data| data["outcome"]["kind"] == "noMutation");
                ReceiptOutcome::Rejected {
                    code: error.code.clone(),
                    message: error.message.clone(),
                    no_mutation,
                }
            }
            _ => ReceiptOutcome::StillUnknown,
        },
        _ => ReceiptOutcome::StillUnknown,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn locator() -> ScopedLocator {
        serde_json::from_value(json!({"hostId":"host","commandId":"cmd","method":"session.send","projectId":"p","threadId":"t","state":{"kind":"inFlight"}})).unwrap()
    }

    #[test]
    fn a_flush_failure_keeps_the_original_locator_but_an_enqueue_failure_settles() {
        let mut ledger = SubmissionLedger::new();
        ledger.begin("before", "p", "t", 1);
        ledger.begin("after", "p", "t", 2);
        ledger.local_not_sent("before", "queue closed".into());
        ledger.mark_dispatch_uncertain("after", "flush".into());
        assert_eq!(ledger.pending_unknown_ids(), vec!["after"]);
        assert!(matches!(
            ledger.get("before").unwrap().state,
            SubmissionState::Rejected {
                no_mutation: true,
                ..
            }
        ));
        let mut local = locator();
        local.state.local_not_sent("queue closed".into());
        assert!(matches!(
            local.state,
            SubmissionState::Rejected {
                no_mutation: true,
                ..
            }
        ));
        assert!(local.command_read_params("host").is_none());
        let mut uncertain = locator();
        uncertain.state.mark_dispatch_uncertain("flush".into());
        uncertain.state.local_not_sent("late".into());
        let restored = uncertain.restore_after_restart();
        assert_eq!(
            restored.command_read_params("host").unwrap().command_id,
            "cmd"
        );
        assert!(restored.command_read_params("other").is_none());
    }

    #[test]
    fn receipts_require_command_host_method_and_target_evidence() {
        let locator = locator();
        let accepted = json!({"admissionState":"accepted","submissionUnknown":false,"commandId":"cmd","method":"session.send","target":{"threadId":"t"},"turnId":"turn"});
        for (key, value) in [
            ("commandId", json!("other")),
            ("method", json!("turn.stop")),
            ("target", json!({})),
            ("target", json!({"threadId":"wrong"})),
            ("threadId", json!("conflict")),
            ("submissionUnknown", json!(true)),
            ("admissionState", json!("rejected")),
        ] {
            let mut bad = accepted.clone();
            bad[key] = value;
            assert_eq!(
                receipt_outcome(&locator, "host", "p", &serde_json::from_value(bad).unwrap()),
                ReceiptOutcome::StillUnknown
            );
        }
        let result = serde_json::from_value(accepted.clone()).unwrap();
        for (host, project) in [("old", "p"), ("host", "other")] {
            assert_eq!(
                receipt_outcome(&locator, host, project, &result),
                ReceiptOutcome::StillUnknown
            );
        }
        let mut observed = accepted;
        observed["admissionState"] = json!("pending");
        observed["observedState"] =
            json!({"source":"interaction.read","provesCommandAdmission":true});
        assert_eq!(
            receipt_outcome(
                &locator,
                "host",
                "p",
                &serde_json::from_value(observed).unwrap()
            ),
            ReceiptOutcome::StillUnknown
        );
    }
}
