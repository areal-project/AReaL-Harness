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
}

pub(super) fn interruption(
    request: Option<StopRequest>,
    core_shutdown_observed: bool,
) -> TurnError {
    let (reason, message) = match request {
        Some(StopRequest::Requested) => ("stop_requested", "A stop was requested for this turn"),
        Some(StopRequest::Managed) => (
            "managed_stop_requested",
            "An execution controller requested a stop for this turn",
        ),
        None if core_shutdown_observed => (
            "core_shutdown_observed",
            "Core was shutting down when this turn was interrupted",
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
}
