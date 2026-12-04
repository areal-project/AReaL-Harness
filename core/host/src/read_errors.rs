//! Host 只读路径共享错误分类：区分 Core 确定性历史/预算错误与连接不可用，避免误包成 `CORE_UNAVAILABLE`。
use serde_json::{Value, json};

/// 供 `ui-honesty-lint.mjs` 校验的公开只读错误码表，对应 `clients/gui/renderer/src/errors/errorCopy.ts`。
pub(crate) const PUBLIC_READ_ERROR_CODES: &[&str] = &[
    "HISTORY_BUDGET_TOO_SMALL",
    "HISTORY_ITEM_CHANGED",
    "HISTORY_CURSOR_STALE",
    "RESPONSE_TOO_LARGE",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ClassifiedReadError {
    pub(crate) code: &'static str,
    pub(crate) message: &'static str,
    pub(crate) retryable: bool,
    pub(crate) synthesized_core_error: Option<Value>,
}

fn is_read_method(method: &str) -> bool {
    matches!(
        method,
        "session.open"
            | "session.openPersisted"
            | "session.watch"
            | "session.history"
            | "artifact.read"
            | "attention.read"
            | "read"
    )
}

fn history_reason_error(reason: &str) -> Option<(&'static str, &'static str, bool)> {
    let code = PUBLIC_READ_ERROR_CODES
        .iter()
        .copied()
        .find(|&c| c == reason)?;
    match code {
        "HISTORY_BUDGET_TOO_SMALL" => Some((
            code,
            "对话内容超过当前加载范围，无法在本次页预算内完整读取。",
            false,
        )),
        "HISTORY_ITEM_CHANGED" => Some((code, "这条记录刚刚更新，请重新读取该条内容。", true)),
        "HISTORY_CURSOR_STALE" => Some((code, "历史位置已失效，请重新加载这段对话。", false)),
        _ => None,
    }
}

/// 将 Core 只读 RPC 错误或离线 `HistoryRead` 错误分类为确定性 Host 只读错误码。
/// 已有 `wire::Error` 保留原语义；写命令或连接断连不走此分类。
pub(crate) fn classify_read_error(
    method: &str,
    error: &anyhow::Error,
) -> Option<ClassifiedReadError> {
    if !is_read_method(method) || error.downcast_ref::<crate::wire::Error>().is_some() {
        return None;
    }
    if let Some(areal_engine::Error::HistoryRead {
        reason,
        thread_id,
        restart_cursor,
    }) = error.downcast_ref::<areal_engine::Error>()
    {
        let (code, message, retryable) = history_reason_error(reason)?;
        return Some(ClassifiedReadError {
            code,
            message,
            retryable,
            synthesized_core_error: Some(json!({
                "code": -32012,
                "message": "History view requires a fresh bounded read",
                "data": {
                    "reason": reason,
                    "threadId": thread_id,
                    "view": "own",
                    "reset": *reason == "HISTORY_CURSOR_STALE",
                    "restartCursor": restart_cursor,
                    "retryable": retryable,
                    "outcome": { "kind": "noMutation" },
                    "recovery": { "kind": "none" },
                },
            })),
        });
    }
    if let Some(native) = error.downcast_ref::<crate::server::schedule_connection::RpcFailure>() {
        let rpc_code = native.0["code"].as_i64();
        let reason = native.0["data"]["reason"].as_str();
        if rpc_code == Some(-32012)
            && let Some(reason) = reason
            && let Some((code, message, retryable)) = history_reason_error(reason)
        {
            return Some(ClassifiedReadError {
                code,
                message,
                retryable,
                synthesized_core_error: None,
            });
        }
        if rpc_code == Some(-32001) && reason == Some("RESPONSE_TOO_LARGE") {
            return Some(ClassifiedReadError {
                code: "RESPONSE_TOO_LARGE",
                message: "返回内容超过单次加载上限，无法完整读取。",
                retryable: false,
                synthesized_core_error: None,
            });
        }
    }
    None
}
