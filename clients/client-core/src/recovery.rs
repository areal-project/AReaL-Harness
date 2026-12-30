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

/// 非线程领域写命令的权威作用域（对齐 `domainsV1` 与 `Host.journal` 的 `HostScope` / `ProjectScope`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DomainCommandScope {
    Host,
    #[serde(rename_all = "camelCase")]
    Project {
        project_id: String,
    },
}

impl DomainCommandScope {
    pub fn project_id(&self) -> Option<&str> {
        match self {
            Self::Host => None,
            Self::Project { project_id } => Some(project_id.as_str()),
        }
    }
}

/// 重连或重启后向控制通道 `domain.receipt` 发出的只读核查参数（对齐 `domainsV1` `deny_unknown_fields` 闭集包络：`params: { commandId }` + 可选 `context: { projectId }`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainReceiptParams {
    pub command_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainReceiptContext {
    pub project_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainReceiptRequest {
    pub params: DomainReceiptParams,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<DomainReceiptContext>,
}

/// `domain.receipt` 返回的结构化错误字段。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainReceiptErrorWire {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submission_unknown: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_mutation: Option<bool>,
}

/// `domain.receipt` 响应线协议模型（对齐 `domainsV1` `{ commandId, admissionState, submissionUnknown, domain?, method?, target?, result?, error? }`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainReceiptWire {
    #[serde(default, alias = "requestId")]
    pub command_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<DomainCommandScope>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(
        default,
        alias = "canonicalPayloadSha256",
        skip_serializing_if = "Option::is_none"
    )]
    pub payload_sha256: Option<String>,
    pub admission_state: String,
    #[serde(default)]
    pub submission_unknown: bool,
    #[serde(default, alias = "receipt", skip_serializing_if = "Option::is_none")]
    pub result: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<DomainReceiptErrorWire>,
}

/// 非线程领域命令回执结算结果。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum DomainReceiptOutcome {
    #[serde(rename_all = "camelCase")]
    Accepted {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    Rejected {
        code: String,
        message: String,
        no_mutation: bool,
    },
    /// 核查回执本身因设备撤权或授权收窄被拒：无法否定撤权前原命令可能已执行，必须保持 `Unknown` 并停止自动轮询。
    #[serde(rename_all = "camelCase")]
    PeerRevoked {
        code: String,
        message: String,
    },
    StillUnknown,
}

/// 非线程领域账本发出的纯声明式恢复副作用（由桌面 `DomainTransport` 或 iOS `HarnessCoordinator` 执行）。
#[must_use = "domain recovery effects must be executed by the caller"]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DomainRecoveryEffect {
    #[serde(rename_all = "camelCase")]
    CheckDomainReceipt { request: DomainReceiptRequest },
    #[serde(rename_all = "camelCase")]
    ClearPendingIfRevisionMatches {
        command_id: String,
        domain: String,
        method: String,
        scope: DomainCommandScope,
        expected_revision: u64,
    },
    #[serde(rename_all = "camelCase")]
    HaltRecoveryForRevokedPeer { command_id: String, code: String },
}

fn split_domain_method(domain: &str, method: &str) -> (String, String) {
    if let Some(rest) = method.strip_prefix("domain.")
        && let Some((feat, op)) = rest.split_once('.')
        && !feat.is_empty()
        && !op.is_empty()
    {
        return (feat.to_owned(), op.to_owned());
    }
    (domain.to_owned(), method.to_owned())
}

fn is_peer_revocation_or_auth_denial(code: &str) -> bool {
    matches!(
        code,
        "UNAUTHORIZED"
            | "FORBIDDEN"
            | "PERMISSION_DENIED"
            | "DEVICE_REVOKED"
            | "PEER_REVOKED"
            | "PAIRING_REVOKED"
    )
}

/// 非线程领域写命令的持久定位键（供 iOS NSH `HarnessCoordinator` 与桌面 `DomainTransport` 共用单一未决表语义）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainCommandLocator {
    pub host_id: String,
    pub domain: String,
    pub method: String,
    #[serde(alias = "requestId")]
    pub command_id: String,
    pub scope: DomainCommandScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u64>,
    #[serde(default = "restored_unknown")]
    pub state: SubmissionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_halted_reason: Option<String>,
}

impl DomainCommandLocator {
    pub fn new(
        host_id: impl Into<String>,
        domain: impl Into<String>,
        method: impl Into<String>,
        command_id: impl Into<String>,
        scope: DomainCommandScope,
    ) -> Self {
        let raw_domain = domain.into();
        let raw_method = method.into();
        let (norm_domain, norm_method) = split_domain_method(&raw_domain, &raw_method);
        Self {
            host_id: host_id.into(),
            domain: norm_domain,
            method: norm_method,
            command_id: command_id.into(),
            scope,
            target: None,
            payload_sha256: None,
            created_at: None,
            revision: None,
            state: SubmissionState::InFlight,
            recovery_halted_reason: None,
        }
    }

    #[must_use]
    pub fn with_target(mut self, target: impl Into<String>) -> Self {
        self.target = Some(target.into());
        self
    }

    #[must_use]
    pub fn with_payload_sha256(mut self, payload_sha256: impl Into<String>) -> Self {
        self.payload_sha256 = Some(payload_sha256.into());
        self
    }

    #[must_use]
    pub fn with_revision(mut self, revision: u64) -> Self {
        self.revision = Some(revision);
        self
    }

    pub fn qualified_method(&self) -> String {
        format!("domain.{}.{}", self.domain, self.method)
    }

    pub fn mark_transport_lost(&mut self, reason: impl Into<String>) {
        self.state.mark_dispatch_uncertain(reason.into());
    }

    pub fn local_not_sent(&mut self, message: String) {
        self.state.local_not_sent(message);
    }

    #[must_use]
    pub fn restore_after_restart(mut self) -> Self {
        self.state
            .mark_dispatch_uncertain("client_restarted".into());
        self
    }

    /// 仅当连接至原 `host_id`、处于 `Unknown` 且未被对端撤权挂起时，生成只读 `domain.receipt` 闭集核查包络。
    pub fn domain_receipt_request(&self, host_id: &str) -> Option<DomainReceiptRequest> {
        (host_id == self.host_id
            && self.recovery_halted_reason.is_none()
            && matches!(self.state, SubmissionState::Unknown { .. }))
        .then(|| DomainReceiptRequest {
            params: DomainReceiptParams {
                command_id: self.command_id.clone(),
            },
            context: self
                .scope
                .project_id()
                .map(|project_id| DomainReceiptContext {
                    project_id: project_id.to_owned(),
                }),
        })
    }

    /// 处理 `domain.receipt` 查询本身的 RPC/传输错误：撤权或权限收窄时保持诚实 `Unknown` 并停止自动重查，绝不误判为 `no_mutation: true`。
    #[must_use]
    pub fn on_receipt_lookup_error(
        &mut self,
        host_id: &str,
        code: &str,
        reason: impl Into<String>,
    ) -> Vec<DomainRecoveryEffect> {
        if host_id != self.host_id
            || matches!(
                self.state,
                SubmissionState::Accepted { .. } | SubmissionState::Rejected { .. }
            )
        {
            return Vec::new();
        }
        self.state.mark_dispatch_uncertain(reason.into());
        if is_peer_revocation_or_auth_denial(code) {
            self.recovery_halted_reason = Some(code.to_owned());
            return vec![DomainRecoveryEffect::HaltRecoveryForRevokedPeer {
                command_id: self.command_id.clone(),
                code: code.to_owned(),
            }];
        }
        Vec::new()
    }

    /// 使用 Host `domain.receipt` 权威回执结算非线程领域写操作。
    #[must_use]
    pub fn settle_receipt(
        &mut self,
        host_id: &str,
        authenticated_scope: &DomainCommandScope,
        result: &DomainReceiptWire,
        current_revision: Option<u64>,
    ) -> Vec<DomainRecoveryEffect> {
        if matches!(
            self.state,
            SubmissionState::Accepted { .. } | SubmissionState::Rejected { .. }
        ) {
            return Vec::new();
        }
        match domain_receipt_outcome(self, host_id, authenticated_scope, result) {
            DomainReceiptOutcome::Accepted { .. } => {
                self.recovery_halted_reason = None;
                self.state = SubmissionState::Accepted { turn_id: None };
                if let (Some(expected), Some(current)) = (self.revision, current_revision)
                    && expected == current
                {
                    return vec![DomainRecoveryEffect::ClearPendingIfRevisionMatches {
                        command_id: self.command_id.clone(),
                        domain: self.domain.clone(),
                        method: self.method.clone(),
                        scope: self.scope.clone(),
                        expected_revision: expected,
                    }];
                }
            }
            DomainReceiptOutcome::Rejected {
                code,
                message,
                no_mutation,
            } => {
                self.recovery_halted_reason = None;
                self.state = SubmissionState::Rejected {
                    code,
                    message,
                    no_mutation,
                };
            }
            DomainReceiptOutcome::PeerRevoked { code, message } => {
                self.state.mark_dispatch_uncertain(message);
                self.recovery_halted_reason = Some(code.clone());
                return vec![DomainRecoveryEffect::HaltRecoveryForRevokedPeer {
                    command_id: self.command_id.clone(),
                    code,
                }];
            }
            DomainReceiptOutcome::StillUnknown => {
                self.state.mark_dispatch_uncertain("receipt_unknown".into());
            }
        }
        Vec::new()
    }
}

/// 核对非线程领域命令回执的 Host、作用域、请求号、领域方法、目标与摘要一致性。
pub fn domain_receipt_outcome(
    locator: &DomainCommandLocator,
    host_id: &str,
    authenticated_scope: &DomainCommandScope,
    result: &DomainReceiptWire,
) -> DomainReceiptOutcome {
    if host_id != locator.host_id
        || authenticated_scope != &locator.scope
        || result.command_id != locator.command_id
        || result
            .error
            .as_ref()
            .and_then(|err| err.command_id.as_ref().or(err.request_id.as_ref()))
            .is_some_and(|id| id != &locator.command_id)
    {
        return DomainReceiptOutcome::StillUnknown;
    }
    if let Some(wire_scope) = &result.scope
        && wire_scope != &locator.scope
    {
        return DomainReceiptOutcome::StillUnknown;
    }
    match (&locator.scope, result.project_id.as_deref()) {
        (DomainCommandScope::Host, Some(pid)) if !pid.is_empty() => {
            return DomainReceiptOutcome::StillUnknown;
        }
        (DomainCommandScope::Project { project_id }, Some(pid)) if pid != project_id => {
            return DomainReceiptOutcome::StillUnknown;
        }
        _ => {}
    }

    let qualified = locator.qualified_method();
    let method_matches = match (result.domain.as_deref(), result.method.as_deref()) {
        (Some(d), Some(m)) => d == locator.domain && (m == locator.method || m == qualified),
        (None, Some(m)) => m == qualified,
        _ => false,
    };
    if !method_matches {
        return DomainReceiptOutcome::StillUnknown;
    }

    if let Some(expected_target) = locator.target.as_deref() {
        if result.target.as_deref() != Some(expected_target) {
            return DomainReceiptOutcome::StillUnknown;
        }
    } else if result.target.as_deref().is_some_and(|t| !t.is_empty()) {
        return DomainReceiptOutcome::StillUnknown;
    }

    let digest_unverified = match (
        locator.payload_sha256.as_deref(),
        result.payload_sha256.as_deref().filter(|d| !d.is_empty()),
    ) {
        (Some(expected), Some(actual)) => expected != actual,
        (Some(_), None) => true,
        (None, _) => false,
    };

    if result.submission_unknown {
        if let Some(err) = &result.error
            && is_peer_revocation_or_auth_denial(&err.code)
        {
            return DomainReceiptOutcome::PeerRevoked {
                code: err.code.clone(),
                message: err.message.clone(),
            };
        }
        return DomainReceiptOutcome::StillUnknown;
    }

    match result.admission_state.as_str() {
        "accepted" => {
            if digest_unverified {
                // 当定位键绑定了 payload_sha256 时，回执缺失、为空或摘要不一致都必须 fail-closed 保持 StillUnknown，绝不结算为 Accepted。
                return DomainReceiptOutcome::StillUnknown;
            }
            DomainReceiptOutcome::Accepted {
                result: result.result.clone(),
            }
        }
        "rejected" => match &result.error {
            Some(err)
                if !err.code.is_empty()
                    && !err.message.is_empty()
                    && err.submission_unknown != Some(true) =>
            {
                if digest_unverified && err.code != "CONFLICT" {
                    return DomainReceiptOutcome::StillUnknown;
                }
                let no_mutation = err
                    .no_mutation
                    .unwrap_or(matches!(err.code.as_str(), "CONFLICT" | "READ_ONLY"));
                DomainReceiptOutcome::Rejected {
                    code: err.code.clone(),
                    message: err.message.clone(),
                    no_mutation,
                }
            }
            _ => DomainReceiptOutcome::StillUnknown,
        },
        _ => DomainReceiptOutcome::StillUnknown,
    }
}

/// 可序列化持久化的非线程领域未决写命令账本（保持单表恢复语义）。
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainCommandLedger {
    records: BTreeMap<String, DomainCommandLocator>,
}

impl DomainCommandLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin(&mut self, locator: DomainCommandLocator) -> bool {
        if self.records.contains_key(&locator.command_id) {
            return false;
        }
        self.records.insert(locator.command_id.clone(), locator);
        true
    }

    pub fn get(&self, command_id: &str) -> Option<&DomainCommandLocator> {
        self.records.get(command_id)
    }

    pub fn pending_unknown_ids(&self) -> Vec<&str> {
        self.records
            .values()
            .filter(|r| matches!(r.state, SubmissionState::Unknown { .. }))
            .map(|r| r.command_id.as_str())
            .collect()
    }

    pub fn local_not_sent(&mut self, command_id: &str, message: String) {
        if let Some(record) = self.records.get_mut(command_id) {
            record.local_not_sent(message);
        }
    }

    pub fn mark_transport_lost(&mut self, reason: impl Into<String>) -> Vec<String> {
        let reason = reason.into();
        let mut transitioned = Vec::new();
        for (id, record) in &mut self.records {
            if matches!(record.state, SubmissionState::InFlight) {
                record.mark_transport_lost(reason.clone());
                transitioned.push(id.clone());
            }
        }
        transitioned
    }

    #[must_use = "restored domain command ledger must be retained"]
    pub fn restore_after_restart(mut self) -> Self {
        self.mark_transport_lost("client_restarted");
        self
    }

    #[must_use = "domain receipt check effects must be dispatched by the caller"]
    pub fn reconcile_effects(&self, host_id: &str) -> Vec<DomainRecoveryEffect> {
        self.records
            .values()
            .filter_map(|r| r.domain_receipt_request(host_id))
            .map(|request| DomainRecoveryEffect::CheckDomainReceipt { request })
            .collect()
    }

    #[must_use]
    pub fn on_receipt_lookup_error(
        &mut self,
        command_id: &str,
        host_id: &str,
        code: &str,
        reason: impl Into<String>,
    ) -> Vec<DomainRecoveryEffect> {
        self.records
            .get_mut(command_id)
            .map(|r| r.on_receipt_lookup_error(host_id, code, reason))
            .unwrap_or_default()
    }

    #[must_use]
    pub fn settle_receipt(
        &mut self,
        command_id: &str,
        host_id: &str,
        authenticated_scope: &DomainCommandScope,
        result: &DomainReceiptWire,
        current_revision: Option<u64>,
    ) -> Vec<DomainRecoveryEffect> {
        self.records
            .get_mut(command_id)
            .map(|r| r.settle_receipt(host_id, authenticated_scope, result, current_revision))
            .unwrap_or_default()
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
