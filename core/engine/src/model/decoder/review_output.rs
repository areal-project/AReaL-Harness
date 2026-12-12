use super::{ProviderProtocolError, Result};

#[derive(Default, PartialEq)]
pub(super) enum ReviewOutput {
    #[default]
    Unrestricted,
    TextOnly,
    Rejected,
    Filtered,
}

impl ReviewOutput {
    // 仅权限审查使用：一旦拒绝便丢弃后续正文，不缓存工具参数，保留协议终态和用量。
    pub(super) fn discard(&mut self, non_text: impl FnOnce() -> bool) -> bool {
        if *self == Self::TextOnly && non_text() {
            *self = Self::Rejected;
        }
        matches!(self, Self::Rejected | Self::Filtered)
    }

    pub(super) fn chat_terminal(&self, reason: &str) -> bool {
        matches!(reason, "length" | "stop" | "tool_calls")
            || (*self != Self::Unrestricted && matches!(reason, "function_call" | "content_filter"))
    }

    pub(super) fn require_text(&self) -> Result<()> {
        let (message, reason) = match self {
            Self::Filtered => (
                "permission review was filtered by the provider",
                "filtered_permission_review",
            ),
            Self::Rejected => (
                "permission review returned non-text output",
                "unexpected_permission_review_output",
            ),
            _ => return Ok(()),
        };
        Err(ProviderProtocolError { message, reason }.into())
    }
}
