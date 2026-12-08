//! 将平台已解帧的 areal.remote.v2 数据转换为客户端状态机输入。
use crate::{
    HistoryPageResponse, SessionAccess, SessionClientCore, SessionError, SessionEvent, ShellDelta,
    ShellError, ShellSubscriptionIdentity, ShellView, SubscriptionIdentity,
};
use areal_protocol::host::{RemoteError, RemoteReady, RemoteSessionSnapshot};
use serde::Deserialize;
use serde_json::{Value, json};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum DecodeError {
    #[error("PROTOCOL_UNSUPPORTED")]
    ProtocolUnsupported,
    #[error("HOST_MISMATCH")]
    HostMismatch,
    #[error("invalid remote data: {0}")]
    Invalid(&'static str),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub fn decode_ready(value: Value, expected_host: Option<&str>) -> Result<RemoteReady, DecodeError> {
    if value["apiVersion"] != "areal.remote.v2" {
        return Err(DecodeError::ProtocolUnsupported);
    }
    let ready: RemoteReady = serde_json::from_value(value)?;
    if expected_host.is_some_and(|host| host != ready.host_id) {
        return Err(DecodeError::HostMismatch);
    }
    Ok(ready)
}

/// 使用本 crate 的补丁解码器时，平台可将这些线协议特性追加到 hello。
pub fn supported_client_negotiated_capabilities() -> &'static [&'static str] {
    &["conversationTextAppendV1"]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadView {
    Shell,
    Conversation,
    MobileSnapshot,
}

#[derive(Debug)]
pub enum ReadResult {
    Shell {
        identity: ShellSubscriptionIdentity,
        snapshot: ShellView,
    },
    Session {
        identity: SubscriptionIdentity,
        access: SessionAccess,
        snapshot: Value,
        view: ReadView,
    },
}

impl ReadResult {
    pub fn install(self, core: &mut SessionClientCore) -> Result<(), ShellError> {
        match self {
            Self::Shell { identity, snapshot } => core.shell.install_snapshot(identity, snapshot),
            Self::Session {
                identity,
                access,
                snapshot,
                view,
            } => {
                core.install_session_view(
                    identity,
                    access,
                    snapshot,
                    view == ReadView::MobileSnapshot,
                );
                Ok(())
            }
        }
    }
}

#[derive(Debug)]
pub enum Notification {
    ShellUpdated {
        identity: ShellSubscriptionIdentity,
        delta: ShellDelta,
    },
    ShellInvalidated {
        identity: ShellSubscriptionIdentity,
        error: SessionError,
    },
    Session(SessionEvent),
}

// 整快照仅在 snapshot 内携带 threadId。转为共享快照时保留移动专用的队列、配置与权限字段。
fn mobile_snapshot(snapshot: Value) -> Result<(String, Value), DecodeError> {
    let wire: RemoteSessionSnapshot = serde_json::from_value(snapshot)?;
    let id = wire.thread_id.clone();
    let complete = !wire.history.has_more && !wire.history.unavailable && !wire.history.truncated;
    let mut thread = serde_json::to_value(wire)?;
    let mut history = thread.as_object_mut().unwrap().remove("history").unwrap();
    history["complete"] = json!(complete);
    thread["id"] = json!(id);
    Ok((id, json!({"thread":thread, "history":history})))
}

fn session_view(value: &Value) -> Result<ReadView, DecodeError> {
    match value.get("view") {
        None => Ok(ReadView::MobileSnapshot),
        Some(view) if view == "conversation" => Ok(ReadView::Conversation),
        _ => Err(DecodeError::Invalid("session view")),
    }
}

pub fn decode_read_result(view: ReadView, mut result: Value) -> Result<ReadResult, DecodeError> {
    if !result.is_object() {
        return Err(DecodeError::Invalid("read result"));
    }
    if view == ReadView::Shell {
        return Ok(ReadResult::Shell {
            identity: ShellSubscriptionIdentity::deserialize(&result)?,
            snapshot: serde_json::from_value(result["snapshot"].take())?,
        });
    }
    if session_view(&result)? != view {
        return Err(DecodeError::Invalid("unexpected session view"));
    }
    let snapshot = result["snapshot"].take();
    let snapshot = if view == ReadView::MobileSnapshot {
        let (id, snapshot) = mobile_snapshot(snapshot)?;
        result["threadId"] = json!(id);
        snapshot
    } else {
        snapshot
    };
    let identity = SubscriptionIdentity::deserialize(&result)?;
    if snapshot["thread"]["id"] != identity.thread_id || !snapshot["thread"]["turns"].is_array() {
        return Err(DecodeError::Invalid("snapshot thread"));
    }
    let access = match result.get("access") {
        None => SessionAccess::Live,
        Some(access)
            if access["kind"] == "persisted"
                && access["readOnly"] == true
                && access["snapshotId"].as_str().is_some_and(|s| !s.is_empty()) =>
        {
            SessionAccess::deserialize(access)?
        }
        _ => return Err(DecodeError::Invalid("session access")),
    };
    Ok(ReadResult::Session {
        identity,
        access,
        snapshot,
        view,
    })
}

/// 整快照失效报文省略线程；仅依据原订阅身份从当前基线补全它。
pub fn decode_notification(
    mut value: Value,
    active: Option<&SubscriptionIdentity>,
) -> Result<Notification, DecodeError> {
    match value["event"].as_str() {
        Some("shell.updated") => Ok(Notification::ShellUpdated {
            identity: ShellSubscriptionIdentity::deserialize(&value)?,
            delta: ShellDelta::deserialize(&value["delta"])?,
        }),
        Some("shell.invalidated") => Ok(Notification::ShellInvalidated {
            identity: ShellSubscriptionIdentity::deserialize(&value)?,
            error: SessionError::deserialize(&value["error"])?,
        }),
        Some("session.updated") => {
            let event = if session_view(&value)? == ReadView::Conversation {
                SessionEvent::Updated {
                    identity: SubscriptionIdentity::deserialize(&value)?,
                    view: "conversation".into(),
                    patch: value
                        .get_mut("patch")
                        .ok_or(DecodeError::Invalid("missing patch"))?
                        .take(),
                }
            } else {
                let (id, snapshot) = mobile_snapshot(value["snapshot"].take())?;
                value["threadId"] = json!(id);
                SessionEvent::SnapshotUpdated {
                    identity: SubscriptionIdentity::deserialize(&value)?,
                    snapshot,
                }
            };
            Ok(Notification::Session(event))
        }
        Some("session.invalidated") => {
            let view = session_view(&value)?;
            if view == ReadView::MobileSnapshot {
                let owner = active.ok_or(DecodeError::Invalid("missing mobile subscription"))?;
                value["threadId"] = json!(owner.thread_id);
            }
            let identity = SubscriptionIdentity::deserialize(&value)?;
            Ok(Notification::Session(SessionEvent::Invalidated {
                identity,
                view: if view == ReadView::Conversation {
                    "conversation"
                } else {
                    "snapshot"
                }
                .into(),
                error: Some(SessionError::deserialize(&value["error"])?),
            }))
        }
        _ => Err(DecodeError::Invalid("notification event")),
    }
}

#[derive(Debug)]
pub struct PendingHistoryRead {
    pub identity: SubscriptionIdentity,
    pub request_cursor: Option<String>,
    pub snapshot_id: Option<String>,
}

// Core 的 own 历史按条目分页，同一轮的后续行可能只携带精简的 turn 头。
fn conversation_history_turns(rows: Vec<Value>, thread: &str) -> Result<Vec<Value>, DecodeError> {
    let mut turns: Vec<Value> = Vec::new();
    for mut row in rows {
        let id = row["sourceTurnId"]
            .as_str()
            .ok_or(DecodeError::Invalid("history turn identity"))?;
        if row["sourceThreadId"] != thread
            || row["turn"]["id"] != id
            || !row["sourceItemId"].is_string()
            || row["item"]["id"] != row["sourceItemId"]
        {
            return Err(DecodeError::Invalid("history item identity"));
        }
        if turns.last().is_none_or(|turn| turn["id"] != id) {
            let mut turn = row["turn"].take();
            turn["items"] = json!([]);
            turns.push(turn);
        }
        turns.last_mut().unwrap()["items"]
            .as_array_mut()
            .unwrap()
            .push(row["item"].take());
    }
    Ok(turns)
}

pub fn decode_history_page(
    mut result: Value,
    pending: &PendingHistoryRead,
) -> Result<HistoryPageResponse, DecodeError> {
    if !result.is_object() {
        return Err(DecodeError::Invalid("history result"));
    }
    let view = session_view(&result)?;
    // 移动整快照的分页没有 sequence；只比对原请求的流身份。
    if view == ReadView::MobileSnapshot {
        result["sequence"] = json!(pending.identity.sequence);
    }
    let identity = SubscriptionIdentity::deserialize(&result)?;
    if !pending.identity.matches_stream(&identity) || identity.sequence < pending.identity.sequence
    {
        return Err(DecodeError::Invalid("history stream mismatch"));
    }
    let (mut page, rows, complete) = match view {
        ReadView::Conversation => {
            let page = result["page"].take();
            let complete = page
                .get("complete")
                .map(bool::deserialize)
                .transpose()?
                .unwrap_or(page["nextCursor"].is_null());
            (page, "data", complete)
        }
        ReadView::MobileSnapshot => {
            let complete = !bool::deserialize(&result["hasMore"])?
                && !bool::deserialize(&result["truncated"])?
                && !bool::deserialize(&result["unavailable"])?;
            (result, "turns", complete)
        }
        ReadView::Shell => unreachable!(),
    };
    let snapshot_id = Option::<String>::deserialize(&page["snapshotId"])?;
    if pending.snapshot_id.is_some() && snapshot_id != pending.snapshot_id {
        return Err(DecodeError::Invalid("history snapshot mismatch"));
    }
    let next_cursor = Option::<String>::deserialize(
        page.get("nextCursor")
            .ok_or(DecodeError::Invalid("missing nextCursor"))?,
    )?;
    let rows = serde_json::from_value(
        page.get_mut(rows)
            .ok_or(DecodeError::Invalid("history rows"))?
            .take(),
    )?;
    let turns = if view == ReadView::Conversation {
        conversation_history_turns(rows, &identity.thread_id)?
    } else {
        rows
    };
    Ok(HistoryPageResponse {
        subscription_id: identity.subscription_id,
        thread_id: identity.thread_id,
        request_cursor: pending.request_cursor.clone(),
        next_cursor,
        snapshot_id,
        complete,
        turns,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub enum ErrorAction {
    Revoked,
    Blocked,
    RefreshGrant,
    SubmissionUnknown,
    RetryableTransport,
    Terminal,
}

pub fn classify_error(value: Value) -> Result<(ErrorAction, RemoteError), DecodeError> {
    let error: RemoteError = serde_json::from_value(value)?;
    let action = match error.code.as_str() {
        "AUTH_REVOKED" | "FORBIDDEN" => ErrorAction::Revoked,
        "PROTOCOL_UNSUPPORTED" | "HOST_MISMATCH" => ErrorAction::Blocked,
        "GRANT_CHANGED" => ErrorAction::RefreshGrant,
        "SUBMISSION_UNKNOWN" => ErrorAction::SubmissionUnknown,
        _ if error.submission_unknown == Some(true) => ErrorAction::SubmissionUnknown,
        "DISCONNECTED" | "TIMEOUT" => ErrorAction::RetryableTransport,
        _ if error.retryable == Some(true) => ErrorAction::RetryableTransport,
        _ => ErrorAction::Terminal,
    };
    Ok((action, error))
}

#[cfg(test)]
mod tests;
