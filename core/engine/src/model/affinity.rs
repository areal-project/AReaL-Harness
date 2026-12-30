//! 跨协议请求会话亲和路由、分层会话标识派生与上游自定义 HTTP 头部安全组装。
//! HTTP 短期路由状态与自定义头部不进入模型正文、持久历史或公开审计明文。
use super::{ModelProtocol, RequestPurpose};
use areal_config::headers::{
    MAX_CUSTOM_HEADERS, is_valid_header_value, is_valid_session_id, normalize_custom_header_name,
};
use reqwest::{
    StatusCode,
    header::{HeaderMap, HeaderName, HeaderValue},
};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};

#[derive(Clone, Hash, PartialEq, Eq)]
struct Key {
    model: uuid::Uuid,
    thread: String,
    turn: String,
    purpose: RequestPurpose,
}

struct Entry {
    touched: Instant,
    state: Arc<OnceLock<HeaderValue>>,
}

pub(super) struct Pool {
    entries: Mutex<HashMap<Key, Entry>>,
    max_entries: usize,
    idle: Duration,
}

impl Default for Pool {
    fn default() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            max_entries: 128,
            idle: Duration::from_secs(1800),
        }
    }
}

pub(super) struct Lease {
    session: HeaderValue,
    custom_session_header: Option<HeaderName>,
    thread: HeaderValue,
    turn: HeaderValue,
    purpose: RequestPurpose,
    state: Option<Arc<OnceLock<HeaderValue>>>,
}

pub(super) fn purpose_label(purpose: RequestPurpose) -> &'static str {
    match purpose {
        RequestPurpose::Solve => "solve",
        RequestPurpose::Summary => "summary",
        RequestPurpose::PromptPrediction => "promptPrediction",
        RequestPurpose::PermissionReview => "permissionReview",
    }
}

pub(super) fn valid_identity(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

/// 派生跨轮次稳定的会话亲和标识：
/// - 未提供有效上游会话 ID 时，主线程与子线程均使用各自原生 `thread_id`；
/// - 提供有效上游会话 ID 时，主线程使用 `<upstream>`，子线程派生为 `<upstream>:<child_thread_id>` 以在 DP 路由中分流。
pub(super) fn resolve_session_id(
    thread: &str,
    is_subagent: bool,
    upstream_session_id: Option<&str>,
) -> Option<String> {
    if !valid_identity(thread) {
        return None;
    }
    if let Some(upstream) = upstream_session_id
        .map(str::trim)
        .filter(|value| is_valid_session_id(value))
    {
        if is_subagent {
            Some(format!("{upstream}:{thread}"))
        } else {
            Some(upstream.to_owned())
        }
    } else {
        Some(thread.to_owned())
    }
}

pub(super) fn prompt_cache_key(
    protocol: ModelProtocol,
    model: &str,
    credential: Option<&str>,
    owner: Option<(String, String)>,
    is_subagent: bool,
    upstream_session_id: Option<&str>,
    purpose: RequestPurpose,
) -> Option<String> {
    let (thread, turn) = owner?;
    if !valid_identity(&thread) || !valid_identity(&turn) {
        return None;
    }
    let parent =
        if matches!(purpose, RequestPurpose::Solve | RequestPurpose::Summary) && !is_subagent {
            super::SIDE_CACHE_PARENT
                .try_with(Clone::clone)
                .ok()
                .flatten()
        } else {
            None
        };
    let session = resolve_session_id(
        parent.as_deref().unwrap_or(&thread),
        is_subagent,
        upstream_session_id,
    )?;
    // 摘要与求解可复用相同前缀的缓存路由；权限审核等辅助用途仍隔离。
    // 这里只是缓存提示，HTTP/WebSocket 的 Turn 状态仍按真实用途隔离。
    let cache_purpose = if purpose == RequestPurpose::Summary {
        RequestPurpose::Solve
    } else {
        purpose
    };
    // 不将凭据原文、工作区或业务内容作为传输键，也不改变历史前缀。
    let mut digest = Sha256::new();
    for part in [
        match protocol {
            ModelProtocol::Responses => "areal.responses.prompt-cache.v1",
            ModelProtocol::ChatCompletions => "areal.chat.prompt-cache.v1",
        },
        model,
        credential.unwrap_or_default(),
        &session,
        &format!("{cache_purpose:?}"),
    ] {
        digest.update((part.len() as u64).to_le_bytes());
        digest.update(part.as_bytes());
    }
    Some(format!("{:x}", digest.finalize()))
}

fn valid_custom_header_name(raw: Option<&str>) -> Option<HeaderName> {
    let normalized = normalize_custom_header_name(raw?).ok()?;
    HeaderName::from_bytes(normalized.as_bytes()).ok()
}

/// 单遍展开 `{session_id}`、`{thread_id}`、`{turn_id}`、`{purpose}` 模板占位符。
/// 若模板引用了会话/线程归属占位符但当前请求没有合法 `REQUEST_OWNER`，返回 `None` 以安全跳过该动态头部。
fn expand_header_template(
    template: &str,
    session_id: Option<&str>,
    thread_id: Option<&str>,
    turn_id: Option<&str>,
    purpose: RequestPurpose,
) -> Option<String> {
    let mut result = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        result.push_str(&rest[..open]);
        let after_open = &rest[open + 1..];
        let Some(close) = after_open.find('}') else {
            result.push_str(&rest[open..]);
            rest = "";
            break;
        };
        let token = &after_open[..close];
        match token {
            "session_id" => result.push_str(session_id?),
            "thread_id" => result.push_str(thread_id?),
            "turn_id" => result.push_str(turn_id?),
            "purpose" => result.push_str(purpose_label(purpose)),
            _ => {
                result.push('{');
                result.push_str(token);
                result.push('}');
            }
        }
        rest = &after_open[close + 1..];
    }
    result.push_str(rest);
    Some(result)
}

/// 组装上游自定义透传 HTTP 头部，二次拦截受保护头部与任何非法字节，确保绝不触发请求构建失败。
pub(super) fn custom_request_headers(
    extra_headers: &[(String, String)],
    owner: Option<&(String, String)>,
    is_subagent: bool,
    upstream_session_id: Option<&str>,
    purpose: RequestPurpose,
) -> HeaderMap {
    let valid_owner = owner
        .filter(|(thread, turn)| valid_identity(thread) && valid_identity(turn))
        .map(|(thread, turn)| (thread.as_str(), turn.as_str()));
    let session = valid_owner
        .and_then(|(thread, _)| resolve_session_id(thread, is_subagent, upstream_session_id));

    let mut headers = HeaderMap::new();
    for (raw_name, raw_template) in extra_headers.iter().take(MAX_CUSTOM_HEADERS) {
        let Some(name) = valid_custom_header_name(Some(raw_name.as_str())) else {
            continue;
        };
        let Some(expanded) = expand_header_template(
            raw_template,
            session.as_deref(),
            valid_owner.map(|(thread, _)| thread),
            valid_owner.map(|(_, turn)| turn),
            purpose,
        ) else {
            continue;
        };
        let trimmed = expanded.trim();
        if !is_valid_header_value(trimmed) {
            continue;
        }
        let Ok(mut value) = HeaderValue::from_str(trimmed) else {
            continue;
        };
        value.set_sensitive(true);
        headers.insert(name, value);
    }
    headers
}

/// 为 Responses WebSocket 握手生成会话亲和头部；非法 owner 自动降级跳过，不阻断连接建立。
pub(super) fn websocket_affinity_headers(
    owner: Option<&(String, String)>,
    is_subagent: bool,
    upstream_session_id: Option<&str>,
    custom_session_header: Option<&str>,
    purpose: RequestPurpose,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    if purpose != RequestPurpose::Solve {
        return headers;
    }
    let Some((thread, turn)) = owner else {
        return headers;
    };
    if !valid_identity(thread) || !valid_identity(turn) {
        return headers;
    }
    let Some(session) = resolve_session_id(thread, is_subagent, upstream_session_id) else {
        return headers;
    };
    let (Ok(session_value), Ok(thread_value)) = (
        HeaderValue::from_str(&session),
        HeaderValue::from_str(thread),
    ) else {
        return headers;
    };
    headers.insert("x-session-id", session_value.clone());
    headers.insert("session-id", session_value.clone());
    headers.insert("session_id", session_value.clone());
    if let Some(custom) = valid_custom_header_name(custom_session_header) {
        headers.insert(custom, session_value);
    }
    headers.insert("thread-id", thread_value);
    headers
}

impl Pool {
    #[expect(
        clippy::too_many_arguments,
        reason = "租约按模型、协议、会话身份和请求用途隔离"
    )]
    pub(super) fn begin(
        &self,
        model: uuid::Uuid,
        protocol: ModelProtocol,
        owner: Option<(String, String)>,
        is_subagent: bool,
        upstream_session_id: Option<&str>,
        custom_session_header: Option<&str>,
        purpose: RequestPurpose,
    ) -> Option<Lease> {
        self.begin_at(
            model,
            protocol,
            owner,
            is_subagent,
            upstream_session_id,
            custom_session_header,
            purpose,
            Instant::now(),
        )
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "租约过期判定需在相同会话维度下注入时钟"
    )]
    fn begin_at(
        &self,
        model: uuid::Uuid,
        protocol: ModelProtocol,
        owner: Option<(String, String)>,
        is_subagent: bool,
        upstream_session_id: Option<&str>,
        custom_session_header: Option<&str>,
        purpose: RequestPurpose,
        now: Instant,
    ) -> Option<Lease> {
        let (thread, turn) = owner?;
        if !valid_identity(&thread) || !valid_identity(&turn) {
            return None;
        }
        let session = resolve_session_id(&thread, is_subagent, upstream_session_id)?;
        let session_header = HeaderValue::from_str(&session).ok()?;
        let thread_header = HeaderValue::from_str(&thread).ok()?;
        let turn_header = HeaderValue::from_str(&turn).ok()?;
        let custom_header = valid_custom_header_name(custom_session_header);
        // Responses 协议维护每 Turn 服务端路由状态槽；Chat Completions 仅发送无状态会话亲和头。
        let state = if protocol == ModelProtocol::Responses {
            let key = Key {
                model,
                thread,
                turn,
                purpose,
            };
            let mut entries = self.entries.lock().unwrap();
            entries.retain(|_, entry| now.saturating_duration_since(entry.touched) < self.idle);
            let entry = entries.entry(key).or_insert_with(|| Entry {
                touched: now,
                state: Arc::new(OnceLock::new()),
            });
            entry.touched = now;
            let state = entry.state.clone();
            while entries.len() > self.max_entries {
                let oldest = entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.touched)
                    .map(|(key, _)| key.clone())
                    .unwrap();
                entries.remove(&oldest);
            }
            Some(state)
        } else {
            None
        };
        Some(Lease {
            session: session_header,
            custom_session_header: custom_header,
            thread: thread_header,
            turn: turn_header,
            purpose,
            state,
        })
    }
}

impl Lease {
    pub(super) fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert("x-session-id", self.session.clone());
        headers.insert("session-id", self.session.clone());
        headers.insert("session_id", self.session.clone());
        if let Some(custom) = &self.custom_session_header {
            headers.insert(custom.clone(), self.session.clone());
        }
        headers.insert("thread-id", self.thread.clone());
        headers.insert("x-areal-thread-id", self.thread.clone());
        headers.insert("x-areal-turn-id", self.turn.clone());
        headers.insert(
            "x-areal-model-purpose",
            HeaderValue::from_static(purpose_label(self.purpose)),
        );
        if let Some(state) = self.state.as_ref().and_then(|slot| slot.get()) {
            headers.insert("x-codex-turn-state", state.clone());
        }
        headers
    }

    pub(super) fn capture(&self, status: StatusCode, headers: &HeaderMap) {
        let Some(slot) = &self.state else {
            return;
        };
        if status.is_success()
            && let Some(value) = headers.get("x-codex-turn-state")
            && !value.is_empty()
            && value.as_bytes().len() <= 8192
            && value.to_str().is_ok()
        {
            // 迟到请求只持有原槽；回收或换配置后不能重新插入池或污染新槽。
            let _ = slot.set(value.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn owner(turn: &str) -> Option<(String, String)> {
        Some(("thread".into(), turn.into()))
    }
    fn capture(lease: &Lease, value: &str) {
        let mut headers = HeaderMap::new();
        headers.insert("x-codex-turn-state", HeaderValue::from_str(value).unwrap());
        lease.capture(StatusCode::OK, &headers);
    }

    #[test]
    fn summary_shares_only_cache_routing_with_solve() {
        let key = prompt_cache_key(
            ModelProtocol::Responses,
            "fixture",
            Some("credential"),
            owner("a"),
            false,
            None,
            RequestPurpose::Solve,
        );
        assert_eq!(
            key,
            prompt_cache_key(
                ModelProtocol::Responses,
                "fixture",
                Some("credential"),
                owner("b"),
                false,
                None,
                RequestPurpose::Summary
            )
        );
        for (model, credential, owner, purpose) in [
            (
                "other",
                Some("credential"),
                owner("a"),
                RequestPurpose::Summary,
            ),
            (
                "fixture",
                Some("other"),
                owner("a"),
                RequestPurpose::Summary,
            ),
            (
                "fixture",
                Some("credential"),
                Some(("child".into(), "a".into())),
                RequestPurpose::Summary,
            ),
            (
                "fixture",
                Some("credential"),
                owner("a"),
                RequestPurpose::PermissionReview,
            ),
        ] {
            assert_ne!(
                key,
                prompt_cache_key(
                    ModelProtocol::Responses,
                    model,
                    credential,
                    owner,
                    false,
                    None,
                    purpose,
                )
            );
        }
    }

    #[test]
    fn hierarchical_session_id_separates_root_and_subagent_while_falling_back_safely() {
        assert_eq!(
            resolve_session_id("root-thread", false, None).as_deref(),
            Some("root-thread")
        );
        assert_eq!(
            resolve_session_id("child-thread", true, None).as_deref(),
            Some("child-thread")
        );
        assert_eq!(
            resolve_session_id("root-thread", false, Some("task-42:a1")).as_deref(),
            Some("task-42:a1")
        );
        assert_eq!(
            resolve_session_id("child-1", true, Some("task-42:a1")).as_deref(),
            Some("task-42:a1:child-1")
        );
        // 非法外部 session_id 自动回退原生 thread_id，绝不阻断或注入非法头。
        for invalid in ["", "   ", "bad\r\nvalue", "has space", &"x".repeat(129)] {
            assert_eq!(
                resolve_session_id("root-thread", false, Some(invalid)).as_deref(),
                Some("root-thread")
            );
        }
        assert!(resolve_session_id("bad\r\nthread", false, Some("task-42")).is_none());
    }

    #[test]
    fn chat_completions_sends_session_affinity_without_turn_state_tracking() {
        let pool = Pool::default();
        let model = uuid::Uuid::new_v4();
        let lease = pool
            .begin(
                model,
                ModelProtocol::ChatCompletions,
                Some(("child-7".into(), "turn-2".into())),
                true,
                Some("job-9"),
                Some("X-Router-Session"),
                RequestPurpose::Solve,
            )
            .unwrap();
        let headers = lease.headers();
        assert_eq!(headers["x-session-id"], "job-9:child-7");
        assert_eq!(headers["session-id"], "job-9:child-7");
        assert_eq!(headers["x-router-session"], "job-9:child-7");
        assert_eq!(headers["thread-id"], "child-7");
        assert_eq!(headers["x-areal-thread-id"], "child-7");
        assert_eq!(headers["x-areal-turn-id"], "turn-2");
        assert_eq!(headers["x-areal-model-purpose"], "solve");
        assert!(!headers.contains_key("x-codex-turn-state"));
        capture(&lease, "ignored-on-chat");
        let next = pool
            .begin(
                model,
                ModelProtocol::ChatCompletions,
                Some(("child-7".into(), "turn-2".into())),
                true,
                Some("job-9"),
                None,
                RequestPurpose::Solve,
            )
            .unwrap();
        assert!(!next.headers().contains_key("x-codex-turn-state"));
        assert!(pool.entries.lock().unwrap().is_empty());
    }

    #[test]
    fn custom_headers_expand_templates_and_drop_protected_or_ownerless_entries() {
        let configured = vec![
            ("X-Tenant".into(), "alpha".into()),
            ("X-Route-Key".into(), "pfx-{session_id}-{purpose}".into()),
            ("X-Turn-Trace".into(), "{thread_id}/{turn_id}".into()),
            ("Authorization".into(), "Bearer attacker".into()),
            ("Content-Type".into(), "text/plain".into()),
            ("Sec-WebSocket-Key".into(), "spoof".into()),
            ("X-Areal-Thread-Id".into(), "spoof".into()),
            ("X-Bad-Control".into(), "bad\r\nheader".into()),
        ];
        let owned = ("child-a".to_owned(), "turn-3".to_owned());
        let with_owner = custom_request_headers(
            &configured,
            Some(&owned),
            true,
            Some("upstream-1"),
            RequestPurpose::Summary,
        );
        assert_eq!(with_owner["x-tenant"], "alpha");
        assert_eq!(with_owner["x-route-key"], "pfx-upstream-1:child-a-summary");
        assert_eq!(with_owner["x-turn-trace"], "child-a/turn-3");
        assert!(!with_owner.contains_key("authorization"));
        assert!(!with_owner.contains_key("content-type"));
        assert!(!with_owner.contains_key("sec-websocket-key"));
        assert!(!with_owner.contains_key("x-areal-thread-id"));
        assert!(!with_owner.contains_key("x-bad-control"));
        assert!(with_owner["x-tenant"].is_sensitive());

        // 无 REQUEST_OWNER 时自动跳过依赖会话归属的动态模板头，保留纯静态与 purpose 头。
        let without_owner = custom_request_headers(
            &[
                ("X-Tenant".into(), "alpha".into()),
                ("X-Purpose-Only".into(), "mode-{purpose}".into()),
                ("X-Route-Key".into(), "{session_id}".into()),
            ],
            None,
            false,
            Some("upstream-1"),
            RequestPurpose::Solve,
        );
        assert_eq!(without_owner["x-tenant"], "alpha");
        assert_eq!(without_owner["x-purpose-only"], "mode-solve");
        assert!(!without_owner.contains_key("x-route-key"));
    }

    #[test]
    fn first_state_is_scoped_by_model_thread_turn_and_purpose() {
        let pool = Pool::default();
        let model = uuid::Uuid::new_v4();
        let first = pool
            .begin(
                model,
                ModelProtocol::Responses,
                owner("turn"),
                false,
                None,
                None,
                RequestPurpose::Solve,
            )
            .unwrap();
        assert_eq!(first.headers()["session_id"], "thread");
        assert_eq!(first.headers()["session-id"], "thread");
        assert_eq!(first.headers()["x-session-id"], "thread");
        capture(&first, "first");
        capture(&first, "later");
        assert_eq!(
            pool.begin(
                model,
                ModelProtocol::Responses,
                owner("turn"),
                false,
                None,
                None,
                RequestPurpose::Solve,
            )
            .unwrap()
            .headers()["x-codex-turn-state"],
            "first"
        );
        for (scope, value, purpose) in [
            (uuid::Uuid::new_v4(), owner("turn"), RequestPurpose::Solve),
            (model, owner("other"), RequestPurpose::Solve),
            (
                model,
                Some(("child".into(), "turn".into())),
                RequestPurpose::Solve,
            ),
            (model, owner("turn"), RequestPurpose::Summary),
            (model, owner("turn"), RequestPurpose::PermissionReview),
        ] {
            assert!(
                !pool
                    .begin(
                        scope,
                        ModelProtocol::Responses,
                        value,
                        false,
                        None,
                        None,
                        purpose,
                    )
                    .unwrap()
                    .headers()
                    .contains_key("x-codex-turn-state")
            );
        }
        assert!(
            pool.begin(
                model,
                ModelProtocol::Responses,
                None,
                false,
                None,
                None,
                RequestPurpose::Solve
            )
            .is_none()
        );
        assert!(
            pool.begin(
                model,
                ModelProtocol::Responses,
                Some(("bad\r\nowner".into(), "turn".into())),
                false,
                None,
                None,
                RequestPurpose::Solve
            )
            .is_none()
        );
    }

    #[test]
    fn eviction_expiry_and_invalid_responses_do_not_resurrect_state() {
        let pool = Pool {
            max_entries: 1,
            idle: Duration::from_secs(10),
            ..Default::default()
        };
        let model = uuid::Uuid::new_v4();
        let now = Instant::now();
        let old = pool
            .begin_at(
                model,
                ModelProtocol::Responses,
                owner("old"),
                false,
                None,
                None,
                RequestPurpose::Solve,
                now,
            )
            .unwrap();
        pool.begin_at(
            model,
            ModelProtocol::Responses,
            owner("new"),
            false,
            None,
            None,
            RequestPurpose::Solve,
            now + Duration::from_secs(1),
        )
        .unwrap();
        capture(&old, "late");
        let fresh = pool
            .begin_at(
                model,
                ModelProtocol::Responses,
                owner("old"),
                false,
                None,
                None,
                RequestPurpose::Solve,
                now + Duration::from_secs(2),
            )
            .unwrap();
        assert!(!fresh.headers().contains_key("x-codex-turn-state"));
        let mut headers = HeaderMap::new();
        headers.insert("x-codex-turn-state", HeaderValue::from_static("failure"));
        fresh.capture(StatusCode::SERVICE_UNAVAILABLE, &headers);
        capture(&fresh, &"x".repeat(8193));
        assert!(!fresh.headers().contains_key("x-codex-turn-state"));
        capture(&fresh, "valid");
        let expired = pool
            .begin_at(
                model,
                ModelProtocol::Responses,
                owner("old"),
                false,
                None,
                None,
                RequestPurpose::Solve,
                now + Duration::from_secs(12),
            )
            .unwrap();
        capture(&fresh, "late-expired");
        assert!(!expired.headers().contains_key("x-codex-turn-state"));
        assert_eq!(pool.entries.lock().unwrap().len(), 1);
    }
}
