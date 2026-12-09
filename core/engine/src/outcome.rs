//! 保留原始错误类型，只在 Turn 的协议边界生成稳定的终止原因。
use areal_protocol::{TurnError, TurnOutcome};
use serde_json::{Value, json};

pub(crate) fn outcome(code: &str, class: &str, source: &str, details: Value) -> TurnOutcome {
    TurnOutcome {
        code: code.into(),
        class: class.into(),
        source: source.into(),
        details: Some(details),
    }
}

/// 只有 Core 观察到取消 token 或关闭执行准入时才创建；外部错误文本不构成停止回执。
#[derive(Debug, thiserror::Error)]
#[error("cancelled")]
pub(crate) struct TurnCancelled;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum StopRequest {
    Requested,
    Managed,
    GoalPause,
    ServerDrain,
    TaskWorker,
    SideClose,
    ScheduledApprovalExpired,
    PersistenceFailed,
}

pub(super) fn interruption(
    request: Option<StopRequest>,
    core_shutdown_observed: bool,
    parent_cancelled: bool,
) -> TurnError {
    let (reason, message) = match request {
        Some(StopRequest::Requested) => ("stop_requested", "A stop was requested for this turn"),
        Some(StopRequest::Managed) => (
            "managed_stop_requested",
            "An execution controller requested a stop for this turn",
        ),
        Some(StopRequest::GoalPause) => (
            "goal_pause_requested",
            "A pause was requested for this turn's goal",
        ),
        Some(StopRequest::ServerDrain) => (
            "server_drain_requested",
            "Core admitted a drain that cancels active turns",
        ),
        Some(StopRequest::TaskWorker) => (
            "task_worker_stop_requested",
            "The task controller requested a stop for this worker",
        ),
        Some(StopRequest::SideClose) => (
            "side_close_requested",
            "A close was admitted for this side conversation",
        ),
        Some(StopRequest::ScheduledApprovalExpired) => (
            "scheduled_approval_expired",
            "The scheduled turn's pending approval expired",
        ),
        Some(StopRequest::PersistenceFailed) => (
            "stop_persistence_failed",
            "Core stopped execution after it could not persist the stop operation",
        ),
        None if core_shutdown_observed => (
            "core_shutdown_observed",
            "Core was shutting down when this turn was interrupted",
        ),
        None if parent_cancelled => (
            "parent_cancellation_observed",
            "The parent turn's cancellation token was set when this turn was interrupted",
        ),
        None => (
            "cancellation_origin_unknown",
            "Turn interrupted; the initiator was not recorded",
        ),
    };
    TurnError {
        message: message.into(),
        outcome: Some(outcome(
            "HARNESS_INTERRUPTED",
            "interrupted",
            "core",
            json!({
                "reason":reason, "initiator":"unknown", "coreShutdownObserved":core_shutdown_observed
            }),
        )),
    }
}

pub(super) fn recovered_interruption() -> TurnError {
    TurnError {
        message: "Core recovered this turn without a recorded terminal outcome".into(),
        outcome: Some(outcome(
            "HARNESS_INTERRUPTED",
            "interrupted",
            "core_recovery",
            json!({"reason":"unfinished_turn_on_recovery","initiator":"unknown"}),
        )),
    }
}

pub(super) fn observed_failure(error: anyhow::Error) -> Option<anyhow::Error> {
    (error.is::<TerminalFailure>() || crate::model::terminal_outcome(&error).is_some())
        .then_some(error)
}

fn format_activity_outcome(outcome: &TurnOutcome) -> String {
    if outcome.code != "LLM_RESPONSE_FAILED" {
        return outcome.code.clone();
    }
    // 仅拼接已由模型层白名单过滤的结构化字段，绝不读取未过滤的供应商原始文本。
    let Some(details) = outcome.details.as_ref() else {
        return outcome.code.clone();
    };
    let http_status = details.get("httpStatus").and_then(Value::as_u64);
    let label = ["code", "errorType", "reason", "messageSummary"]
        .into_iter()
        .find_map(|field| details.get(field).and_then(Value::as_str))
        .map(str::trim)
        .filter(|value| !(value.is_empty() || http_status.is_some() && *value == "http_error"));
    match (http_status, label) {
        (Some(status), Some(label)) => format!("{}: HTTP {status} ({label})", outcome.code),
        (Some(status), None) => format!("{}: HTTP {status}", outcome.code),
        (None, Some(label)) => format!("{}: {label}", outcome.code),
        (None, None) => outcome.code.clone(),
    }
}

pub(super) fn activity_error(error: &anyhow::Error) -> String {
    if error.is::<TurnCancelled>() {
        return "cancelled".into();
    }
    error
        .downcast_ref::<TerminalFailure>()
        .map(|failure| format_activity_outcome(&failure.outcome))
        .or_else(|| {
            crate::model::terminal_outcome(error).map(|outcome| format_activity_outcome(&outcome))
        })
        .unwrap_or_else(|| "model_request_failed".into())
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SettlementIssue {
    ManagedProcess,
    Workgroup,
    Scope,
    Child,
    GoalLedger,
    GoalDependency,
    ProcessUnknown,
    ToolUnknown,
    HookUnknown,
}

impl SettlementIssue {
    fn fields(self) -> (&'static str, &'static str, &'static str) {
        match self {
            Self::ManagedProcess => (
                "core_cleanup",
                "managed_process_cleanup_unconfirmed",
                "Managed process cleanup was not confirmed",
            ),
            Self::Workgroup => (
                "core_cleanup",
                "workgroup_cleanup_unconfirmed",
                "Workgroup cleanup was not confirmed",
            ),
            Self::Scope => (
                "core_cleanup",
                "runtime_scope_cleanup_unconfirmed",
                "Runtime scope cleanup failed: closure was not confirmed",
            ),
            Self::Child => (
                "core_cleanup",
                "child_cleanup_unconfirmed",
                "Child cleanup or durable state was not confirmed",
            ),
            Self::GoalLedger => (
                "core_goal_ledger",
                "goal_ledger_persist_failed",
                "Goal ledger persistence failed",
            ),
            Self::GoalDependency => (
                "core_goal_dependency",
                "goal_dependency_failed",
                "GOAL_DEPENDENCY_FAILED: completion requires successful child tasks",
            ),
            Self::ProcessUnknown => (
                "core",
                "unknown_process_outcome",
                "Turn stopped with an UNKNOWN process outcome; inspect the process receipts",
            ),
            Self::ToolUnknown => (
                "core",
                "unknown_tool_outcome",
                "Turn stopped with an UNKNOWN tool outcome; inspect the workspace before continuing",
            ),
            Self::HookUnknown => (
                "core",
                "unknown_hook_outcome",
                "Turn stopped with an UNKNOWN hook outcome; inspect the hook invocation before continuing",
            ),
        }
    }

    pub(super) fn failure(self) -> TerminalFailure {
        let (source, reason, message) = self.fields();
        TerminalFailure::new(
            message,
            outcome(
                "HARNESS_INTERNAL_ERROR",
                "infrastructure",
                source,
                json!({"reason":reason}),
            ),
        )
    }
}

#[derive(Default)]
pub(super) struct SettlementIssues(Vec<SettlementIssue>);

impl SettlementIssues {
    pub(super) fn observe(&mut self, issue: SettlementIssue) {
        if !self.0.contains(&issue) {
            self.0.push(issue);
        }
    }
    pub(super) fn apply(&self, result: &mut anyhow::Result<()>) {
        if let Some(first) = self.0.first()
            && (result.is_ok() || result.as_ref().is_err_and(|e| e.is::<TurnCancelled>()))
        {
            *result = Err(first.failure().into());
        }
    }
    pub(super) fn attach(&self, error: Option<&mut TurnError>) {
        if !self.0.is_empty()
            && let Some(details) = error
                .and_then(|e| e.outcome.as_mut())
                .and_then(|o| o.details.as_mut())
            && details.is_object()
        {
            details["settlementIssues"] = self
                .0
                .iter()
                .map(|issue| Value::from(issue.fields().1))
                .collect();
        }
    }
}

pub(super) fn turn_panic() -> anyhow::Error {
    TerminalFailure::new(
        "Turn execution panicked",
        outcome(
            "HARNESS_INTERNAL_ERROR",
            "infrastructure",
            "core",
            json!({"reason":"turn_execution_panicked"}),
        ),
    )
    .into()
}

impl StopRequest {
    pub(super) fn admitted_request(self) -> bool {
        !matches!(
            self,
            Self::PersistenceFailed | Self::ScheduledApprovalExpired
        )
    }
}

pub(super) fn tool_outcome_unknown(execution: &areal_protocol::ToolExecution) -> bool {
    use areal_protocol::ToolOutcome::Unknown;
    execution.outcome == Unknown
        || execution.hooks.iter().any(|hook| hook.outcome == Unknown)
        || execution
            .plugin
            .as_ref()
            .is_some_and(|plugin| plugin.operations.iter().any(|op| op.outcome == Unknown))
}

pub(super) fn persisted_stop_requested(turn: &areal_protocol::Turn) -> Option<bool> {
    if matches!(
        turn.interruption,
        Some(areal_protocol::TurnInterruption::UserPause)
    ) {
        return Some(true);
    }
    let evidence = turn.error.as_ref().and_then(|error| error.outcome.as_ref());
    if let Some(details) = evidence.and_then(|cause| cause.details.as_ref()) {
        if let Some(value) = details.get("stopRequested").and_then(Value::as_bool) {
            return Some(value);
        }
        if evidence
            .is_some_and(|cause| cause.code == "HARNESS_INTERRUPTED" && cause.source == "core")
            && matches!(
                details["reason"].as_str(),
                Some("stop_requested" | "managed_stop_requested")
            )
        {
            return Some(true);
        }
    }
    (turn.status == areal_protocol::TurnStatus::Completed
        && !matches!(
            turn.interruption,
            Some(areal_protocol::TurnInterruption::CoreRecovery)
        ))
    .then_some(false)
}

impl super::Active {
    pub(super) fn request_stop(&mut self, request: StopRequest) {
        // 准入可能已持久化，同时 shutdown/父 token 已取消；这两个事实不能互相覆盖。
        self.admitted_stop |= request.admitted_request() && !self.final_answer_accepted;
        if !self.cancel.is_cancelled() {
            self.stop_request.get_or_insert(request);
            self.cancel.cancel();
        }
    }
}

pub(super) fn attach_admitted_stop(error: Option<&mut TurnError>, admitted: Option<bool>) {
    if let Some(admitted) = admitted
        && let Some(details) = error
            .and_then(|e| e.outcome.as_mut())
            .and_then(|o| o.details.as_mut())
        && details.is_object()
    {
        details["stopRequested"] = admitted.into();
    }
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub(crate) struct TerminalFailure {
    message: String,
    outcome: TurnOutcome,
}
impl TerminalFailure {
    pub(crate) fn new(message: impl Into<String>, outcome: TurnOutcome) -> Self {
        Self {
            message: message.into(),
            outcome,
        }
    }
}

pub(crate) fn model_round_limit(
    rounds: usize,
    limit: usize,
    final_handoff: bool,
) -> TerminalFailure {
    TerminalFailure::new(
        if final_handoff {
            "MAX_MODEL_ROUNDS: final handoff cannot execute tools"
        } else {
            "MAX_MODEL_ROUNDS"
        },
        outcome(
            "AGENT_MAX_TURNS_EXCEEDED",
            "agent",
            "core_model_round_budget",
            json!({
                "modelRounds": rounds, "maxModelRounds": limit,
                "reason": if final_handoff { "final_handoff_requested_tools" } else { "model_round_limit" }
            }),
        ),
    )
}

pub(crate) fn turn_error(error: &anyhow::Error) -> TurnError {
    let classified = error
        .downcast_ref::<TerminalFailure>()
        .map(|e| e.outcome.clone())
        .or_else(|| crate::model::terminal_outcome(error))
        .unwrap_or_else(|| {
            outcome(
                "HARNESS_INTERNAL_ERROR",
                "infrastructure",
                "core",
                json!({"reason":"unclassified"}),
            )
        });
    let message = if error.is::<crate::model::FinalUsageError>() {
        let marker = crate::model::FinalUsageError.to_string();
        error
            .chain()
            .map(ToString::to_string)
            .find(|text| text != &marker)
            .unwrap_or(marker)
    } else {
        error.to_string()
    };
    TurnError {
        message,
        outcome: Some(classified),
    }
}

pub(crate) fn goal_report_missing(rounds: usize, limit: usize, reason: &str) -> TerminalFailure {
    TerminalFailure::new(
        "Goal progress report was not accepted within the configured report phase",
        outcome(
            "GOAL_PROGRESS_UNREPORTED",
            "agent",
            "core_goal_report_phase",
            json!({"reportRounds":rounds,"maxReportRounds":limit,"reason":reason}),
        ),
    )
}

pub(crate) fn infrastructure(message: impl Into<String>, source: &str, reason: &str) -> TurnError {
    TurnError {
        message: message.into(),
        outcome: Some(outcome(
            "HARNESS_INTERNAL_ERROR",
            "infrastructure",
            source,
            json!({"reason":reason}),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wrapped_error_preserves_origin_and_unknown_text_is_not_classified() {
        let original = outcome(
            "AGENT_RUN_TIMEOUT",
            "agent",
            "core_turn_deadline",
            json!({}),
        );
        let error =
            anyhow::Error::new(TerminalFailure::new("deadline", original.clone())).context("outer");
        assert_eq!(turn_error(&error).outcome.unwrap(), original);
        let error = anyhow::anyhow!("context_length_exceeded HTTP 413 length timeout");
        assert_eq!(
            turn_error(&error).outcome.unwrap().code,
            "HARNESS_INTERNAL_ERROR"
        );
        let byte_limit = anyhow::anyhow!("model response byte limit exceeded")
            .context(crate::model::FinalUsageError);
        let converted = turn_error(&byte_limit);
        assert_eq!(converted.message, "model response byte limit exceeded");
        assert_eq!(converted.outcome.unwrap().code, "HARNESS_INTERNAL_ERROR");
        let truncated = anyhow::Error::new(crate::model::ModelFailure::Truncated)
            .context(crate::model::FinalUsageError);
        let converted = turn_error(&truncated);
        assert_eq!(
            converted.message,
            crate::model::ModelFailure::Truncated.to_string()
        );
        assert_eq!(
            converted.outcome.unwrap().code,
            "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED"
        );
    }

    #[test]
    fn activity_error_qualifies_only_generic_model_failure_with_whitelisted_details() {
        assert_eq!(
            activity_error(&anyhow::Error::new(TurnCancelled)),
            "cancelled"
        );
        assert_eq!(
            activity_error(&anyhow::Error::new(
                crate::model::ModelFailure::ResponseTimeout
            )),
            "LLM_RESPONSE_TIMEOUT"
        );
        assert_eq!(
            activity_error(&anyhow::Error::new(crate::model::ModelFailure::Incomplete)),
            "LLM_RESPONSE_FAILED: incomplete_stream"
        );
        assert_eq!(
            activity_error(&anyhow::Error::new(crate::model::ModelFailure::Transport)),
            "LLM_RESPONSE_FAILED: transport"
        );
        let http_404 = TerminalFailure::new(
            "secret-raw-404-body",
            outcome(
                "LLM_RESPONSE_FAILED",
                "infrastructure",
                "provider_http",
                json!({"httpStatus": 404, "reason": "http_error"}),
            ),
        );
        assert_eq!(
            activity_error(&anyhow::Error::new(http_404)),
            "LLM_RESPONSE_FAILED: HTTP 404"
        );
        let untrusted = anyhow::anyhow!("secret-credential-or-url");
        assert_eq!(activity_error(&untrusted), "model_request_failed");
    }
}
