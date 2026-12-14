use super::{ModelProtocol, audit, capacity, private_error_detail, terminal_outcome};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

/// Failures of inference, before any tool calls from that response are executed.
/// This classification never establishes that earlier tool operations settled.
#[derive(
    Clone,
    Copy,
    Debug,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    thiserror::Error,
    schemars::JsonSchema,
)]
#[serde(rename_all = "camelCase")]
pub enum ModelFailure {
    #[error("model stream transport failed")]
    Transport,
    #[error("model response timeout")]
    ResponseTimeout,
    #[error("model HTTP status 429 Too Many Requests")]
    RateLimited,
    #[error("model service temporarily unavailable")]
    Unavailable,
    #[error("model stopped with reason: length")]
    Truncated,
    #[error("model stream ended without a finish reason")]
    Incomplete,
    #[error("model stopped without visible output or tool calls")]
    EmptyCompletion,
    #[error("verification process has not been observed to finish")]
    PendingVerification,
    #[error("model completed with invalid tool arguments")]
    InvalidToolArguments,
}

// 只有协议适配器确认终态和最终用量后才能添加；普通 Usage 增量不具备此保证。
#[derive(Debug, thiserror::Error)]
#[error("provider terminal response includes final usage")]
pub(crate) struct FinalUsageError;

// 透明保留 ModelFailure::Incomplete 的公开错误文本与链路类型，仅关联本次流请求摘要供连续空流熔断比对。
#[derive(Debug, thiserror::Error)]
#[error("{}", ModelFailure::Incomplete)]
pub(crate) struct IncompleteStreamAttempt {
    pub(crate) body_sha256: String,
    pub(crate) after_transport_retry: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("{message}")]
pub(crate) struct ProviderProtocolError {
    pub(crate) message: &'static str,
    pub(crate) reason: &'static str,
}

pub(crate) fn is_transient_error_label(label: &str) -> bool {
    matches!(
        label,
        "rate_limit_exceeded"
            | "rate_limit_error"
            | "rate_limited"
            | "rate_limit"
            | "tpm_limit_exceeded"
            | "rpm_limit_exceeded"
            | "concurrency_limit_exceeded"
            | "too_many_requests"
            | "server_error"
            | "internal_error"
            | "internal_server_error"
            | "upstream_error"
            | "server_is_overloaded"
            | "service_unavailable_error"
            | "service_unavailable"
            | "temporarily_unavailable"
            | "api_error"
            | "overloaded_error"
            | "overloaded"
            | "bad_gateway"
            | "gateway_timeout"
            | "request_timeout"
            | "timeout"
            | "upstream_timeout"
            | "upstream_unavailable"
    )
}

pub(crate) fn is_permanent_error_label(label: &str) -> bool {
    matches!(
        label,
        "insufficient_quota"
            | "billing_hard_limit_reached"
            | "quota_exceeded"
            | "budget_exhausted"
            | "billing_not_active"
            | "context_length_exceeded"
            | "invalid_request_error"
            | "invalid_request"
            | "bad_request"
            | "bad_request_error"
            | "invalid_argument"
            | "unsupported_parameter"
            | "unsupported_value"
            | "invalid_api_key"
            | "authentication_error"
            | "unauthorized"
            | "unauthenticated"
            | "forbidden"
            | "permission_error"
            | "permission_denied"
            | "access_denied"
            | "account_deactivated"
            | "organization_suspended"
            | "not_found_error"
            | "model_not_found"
            | "content_policy_violation"
            | "content_filter"
            | "max_tokens"
            | "max_output_tokens"
            | "request_too_large"
            | "invalid_messages"
            | "validation_error"
            | "previous_response_not_found"
    )
}

fn numeric_status_label(status: u64) -> Option<&'static str> {
    match status {
        400 | 422 => Some("bad_request"),
        401 => Some("unauthorized"),
        403 => Some("forbidden"),
        404 => Some("not_found_error"),
        408 | 504 | 524 => Some("gateway_timeout"),
        409 | 425 | 500 | 520 | 521 | 522 | 523 => Some("server_error"),
        413 => Some("request_too_large"),
        429 => Some("too_many_requests"),
        502 => Some("bad_gateway"),
        503 => Some("service_unavailable"),
        529 => Some("overloaded"),
        _ => None,
    }
}

fn normalized_gateway_label(token: &str) -> Option<&'static str> {
    if token.is_empty() || token.len() > 64 || !token.is_ascii() {
        return None;
    }
    if let Ok(code) = token.parse::<u64>() {
        return numeric_status_label(code);
    }
    let lower = token.to_ascii_lowercase();
    for prefix in [
        "upstream_http_",
        "upstream_status_",
        "http_status_",
        "http_",
        "status_",
    ] {
        if let Some(rest) = lower.strip_prefix(prefix)
            && let Ok(code) = rest.parse::<u64>()
        {
            return numeric_status_label(code);
        }
    }
    let compact: String = lower
        .bytes()
        .filter(|b| !matches!(b, b'_' | b'-' | b'.'))
        .map(|b| b as char)
        .collect();
    match compact.as_str() {
        "badrequesterror"
        | "badrequest"
        | "upstreambadrequest"
        | "requestdecodefailed"
        | "requestconvertfailed"
        | "protocolincompatible" => Some("bad_request"),
        "invalidrequesterror" => Some("invalid_request_error"),
        "invalidrequest" => Some("invalid_request"),
        "invalidargumenterror" | "invalidargument" => Some("invalid_argument"),
        "contextlengthexceedederror" | "contextlengthexceeded" => Some("context_length_exceeded"),
        "requesttoolargeerror" | "payloadtoolargeerror" | "requesttoolarge" => {
            Some("request_too_large")
        }
        "maxtokenserror" | "maxoutputtokenserror" => Some("max_output_tokens"),
        "authenticationerror" | "unauthenticatederror" | "upstreamauthfailed" => {
            Some("authentication_error")
        }
        "unauthorizederror" => Some("unauthorized"),
        "permissiondeniederror" | "permissionerror" | "forbiddenerror" | "accessdeniederror" => {
            Some("permission_denied")
        }
        "notfounderror" | "modelnotfounderror" | "upstreammodelnotfound" | "unknownroute" => {
            Some("not_found_error")
        }
        "ratelimiterror" | "ratelimitexceedederror" | "upstreamratelimited" => {
            Some("rate_limit_error")
        }
        "toomanyrequestserror" => Some("too_many_requests"),
        "internalservererror" | "internalerror" | "servererror" | "apierror" => {
            Some("server_error")
        }
        "badgatewayerror" => Some("bad_gateway"),
        "serviceunavailableerror" => Some("service_unavailable"),
        "overloadederror" | "serverisoverloaded" | "upstreamoverloaded" | "gatewayoverloaded" => {
            Some("overloaded")
        }
        "gatewaytimeouterror" | "apitimeouterror" | "timeouterror" | "readtimeouterror" => {
            Some("gateway_timeout")
        }
        "upstreamtimeout" => Some("upstream_timeout"),
        "apiconnectionerror"
        | "upstreamunavailable"
        | "upstreamstreamfailed"
        | "upstreamunhealthy"
        | "routenotready"
        | "upstreamerror" => Some("upstream_unavailable"),
        _ => None,
    }
}

pub(super) fn known_error_label(label: &str) -> Option<&str> {
    let token = label.trim();
    if is_transient_error_label(token) || is_permanent_error_label(token) {
        Some(token)
    } else {
        normalized_gateway_label(token)
    }
}

fn context_limit_message_prefix(message: &str) -> bool {
    let trimmed = message.trim_start();
    let trimmed = trimmed
        .strip_prefix("BadRequestError:")
        .or_else(|| trimmed.strip_prefix("InvalidRequestError:"))
        .map_or(trimmed, str::trim_start);
    trimmed.starts_with("This model's maximum context length is ")
        || trimmed.starts_with("Requested token count exceeds the model's maximum context length")
        || trimmed.starts_with("prompt is too long:")
        || (trimmed.starts_with("'max_tokens' or 'max_completion_tokens' is too large:")
            && trimmed.contains("maximum context length is "))
        || (trimmed.starts_with("The decoder prompt (length ")
            && trimmed.contains("is longer than the maximum model length of "))
        || (trimmed.starts_with("You passed ")
            && trimmed.contains("the model's context length is only "))
        || (trimmed.starts_with("The input (")
            && trimmed.contains("is longer than the model's context length"))
        || (trimmed.starts_with("The input token count (")
            && trimmed.contains("exceeds the maximum number of tokens"))
}

/// Bounded protocol metadata only. Provider messages and response bodies may
/// contain prompts or credentials and are never copied into this diagnostic.
#[derive(Debug, Serialize, thiserror::Error)]
#[error(
    "model reported a streaming error (event={event_type}, code={code:?}, type={error_type:?}, reason={reason:?})"
)]
#[serde(rename_all = "camelCase")]
pub(super) struct StreamError {
    event_type: &'static str,
    pub(super) code: Option<String>,
    pub(super) error_type: Option<String>,
    pub(super) reason: Option<String>,
    error_shape: &'static str,
    parameter: Option<&'static str>,
    pub(super) message_summary: Option<&'static str>,
    #[serde(skip)]
    has_permanent: bool,
    #[serde(skip)]
    pub(super) has_transient: bool,
    #[serde(skip)]
    has_unrecognized: bool,
    #[serde(skip)]
    pub(super) body_sha256: Option<String>,
    #[serde(skip)]
    pub(super) after_transport_retry: bool,
    #[serde(skip)]
    pub(super) private_detail: PrivateErrorDetail,
}

pub(super) struct PrivateErrorDetail(pub(super) Value);
impl std::fmt::Debug for PrivateErrorDetail {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("<private provider error>")
    }
}

impl StreamError {
    pub(super) fn blocks_network_retry(&self) -> bool {
        self.has_permanent || self.has_unrecognized
    }

    pub(super) fn is_explicit(envelope: &Value, sse_event: Option<&str>) -> bool {
        let error_type = |label: &str| {
            matches!(label, "error" | "response.failed" | "response.incomplete")
                || known_error_label(label).is_some()
        };
        sse_event.is_some_and(error_type)
            || envelope["type"].as_str().is_some_and(error_type)
            || envelope["code"]
                .as_str()
                .is_some_and(|v| known_error_label(v).is_some())
            || envelope["reason"]
                .as_str()
                .is_some_and(|v| known_error_label(v).is_some())
            || !envelope["error"].is_null()
            || !envelope["incomplete_details"].is_null()
            || !envelope["response"]["error"].is_null()
            || !envelope["response"]["incomplete_details"].is_null()
    }

    #[cfg(test)]
    pub(super) fn from_value(value: &Value, event_type: &'static str) -> Self {
        Self::from_envelope(value, None, event_type)
    }

    pub(super) fn from_envelope(
        envelope: &Value,
        sse_event: Option<&str>,
        event_type: &'static str,
    ) -> Self {
        fn structured(value: &Value) -> Option<&str> {
            match value {
                Value::Null => None,
                Value::String(s) => Some(s),
                Value::Number(n) => Some(
                    n.as_u64()
                        .and_then(numeric_status_label)
                        .unwrap_or("<unknown>"),
                ),
                _ => Some("<unknown>"),
            }
        }
        fn field_token<'a>(obj: &'a Value, field: &str) -> Option<&'a str> {
            match &obj[field] {
                Value::String(s) => Some(s.as_str()),
                Value::Number(n) if field == "code" => n.as_u64().and_then(numeric_status_label),
                Value::Null if field == "code" => obj["status_code"]
                    .as_u64()
                    .or_else(|| obj["upstream_status"].as_u64())
                    .and_then(numeric_status_label),
                _ => None,
            }
        }
        fn scalar_label(raw: &str) -> Option<&str> {
            let raw = raw.trim();
            (!raw.is_empty()
                && raw
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.')))
            .then_some(raw)
        }
        let primary = envelope
            .get("error")
            .filter(|v| !v.is_null())
            .or_else(|| envelope["response"].get("error").filter(|v| !v.is_null()))
            .or_else(|| envelope.get("incomplete_details").filter(|v| !v.is_null()))
            .or_else(|| {
                envelope["response"]
                    .get("incomplete_details")
                    .filter(|v| !v.is_null())
            })
            .unwrap_or(envelope);

        let mut has_permanent = false;
        let mut has_transient = false;
        let mut has_unrecognized = false;
        let mut observe = |raw: Option<&str>, ignore_wrapper: bool| {
            let Some(token) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
                return;
            };
            if ignore_wrapper
                && matches!(
                    token,
                    "error" | "response.failed" | "response.incomplete" | "http_error"
                )
            {
                return;
            }
            let resolved = known_error_label(token).unwrap_or(token);
            if is_permanent_error_label(resolved) {
                has_permanent = true;
            } else if is_transient_error_label(resolved) {
                has_transient = true;
            } else {
                has_unrecognized = true;
            }
        };

        if let Some(ev) = sse_event.filter(|v| *v != "message") {
            observe(Some(ev), true);
        }
        if let Some(s) = envelope.as_str().and_then(scalar_label) {
            observe(Some(s), false);
        }
        observe(structured(&envelope["code"]), false);
        if envelope["code"].is_null() {
            observe(
                envelope["status_code"]
                    .as_u64()
                    .or_else(|| envelope["upstream_status"].as_u64())
                    .and_then(numeric_status_label),
                false,
            );
        }
        observe(structured(&envelope["type"]), true);
        observe(structured(&envelope["reason"]), false);
        for nested in [
            envelope.get("error"),
            envelope.get("incomplete_details"),
            envelope["response"].get("error"),
            envelope["response"].get("incomplete_details"),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(s) = nested.as_str().and_then(scalar_label) {
                observe(Some(s), false);
            } else if nested.is_object() {
                observe(structured(&nested["code"]), false);
                if nested["code"].is_null() {
                    observe(
                        nested["status_code"]
                            .as_u64()
                            .or_else(|| nested["upstream_status"].as_u64())
                            .and_then(numeric_status_label),
                        false,
                    );
                }
                observe(structured(&nested["type"]), true);
                observe(structured(&nested["reason"]), false);
            } else if !nested.is_null() && !nested.is_string() {
                observe(Some("<unknown>"), false);
            }
        }

        let pick_label = |field: &str| -> Option<String> {
            // 错误及审计只保留已知标签；若同一字段从多个封套收到多个类别，显示决定停止重试的那个。
            [
                field_token(primary, field),
                field_token(envelope, field),
                field_token(&envelope["incomplete_details"], field),
                field_token(&envelope["response"]["error"], field),
                field_token(&envelope["response"]["incomplete_details"], field),
                if field == "type" { sse_event } else { None },
                if field == "code" {
                    primary.as_str()
                } else {
                    None
                },
            ]
            .into_iter()
            .flatten()
            .filter_map(known_error_label)
            .min_by_key(|label| is_transient_error_label(label))
            .map(str::to_owned)
        };

        let param_str = primary["param"]
            .as_str()
            .or_else(|| envelope["param"].as_str())
            .or_else(|| envelope["response"]["error"]["param"].as_str());
        let msg_str = primary["message"]
            .as_str()
            .or_else(|| envelope["message"].as_str())
            .or_else(|| envelope["response"]["error"]["message"].as_str());
        let mut code = pick_label("code");
        let error_type = pick_label("type");
        let reason = pick_label("reason");
        // vLLM/SGLang 等兼容网关常以 BadRequestError + code=400 + 固定上下文超限模板流式拒绝；
        // 仅在已有结构化 400/请求拒绝标签且消息命中服务端固定前缀时升级为静态超限标签，不采信裸自由文本。
        let structured_bad_request = [&code, &error_type, &reason]
            .into_iter()
            .flatten()
            .any(|v| {
                matches!(
                    v.as_str(),
                    "bad_request"
                        | "bad_request_error"
                        | "invalid_request_error"
                        | "invalid_request"
                        | "invalid_argument"
                )
            });
        let explicit_context_limit =
            structured_bad_request && msg_str.is_some_and(context_limit_message_prefix);
        if explicit_context_limit && code.as_deref() != Some("context_length_exceeded") {
            code = Some("context_length_exceeded".into());
            has_permanent = true;
        }

        let private_detail = private_error_detail(envelope);
        Self {
            event_type,
            code,
            error_type,
            reason,
            error_shape: match primary {
                Value::Object(_) => "object",
                Value::String(_) => "string",
                _ => "other",
            },
            parameter: match param_str {
                Some("reasoning.effort" | "reasoning_effort") => Some("reasoning.effort"),
                Some("service_tier") => Some("service_tier"),
                _ => None,
            },
            message_summary: if explicit_context_limit {
                Some("context length exceeded")
            } else {
                match msg_str {
                    Some("upstream stream request failed") => {
                        Some("upstream stream request failed")
                    }
                    Some("Unsupported service_tier: fast") => {
                        Some("Unsupported service_tier: fast")
                    }
                    _ => None,
                }
            },
            has_permanent,
            has_transient,
            has_unrecognized,
            body_sha256: None,
            after_transport_retry: false,
            private_detail: PrivateErrorDetail(private_detail),
        }
    }
}

// 非成功 HTTP 响应仅保留状态与白名单协议字段，限制读取量和耗时。
#[derive(Debug, thiserror::Error)]
#[error("model HTTP status {status}{guidance}")]
pub(super) struct HttpFailure {
    pub(super) status: reqwest::StatusCode,
    pub(super) detail: Option<StreamError>,
    pub(super) request_id: Option<String>,
    guidance: &'static str,
}

pub(super) fn correlation_id(headers: &reqwest::header::HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)?
        .to_str()
        .ok()
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 128
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
        .map(str::to_owned)
}

pub(super) fn audit_http_error(audit: &mut audit::Audit, error: &anyhow::Error) {
    if error.is::<crate::outcome::TurnCancelled>() {
        return;
    }
    if let Some(detail) = error
        .downcast_ref::<HttpFailure>()
        .and_then(|failure| failure.detail.as_ref())
    {
        audit.save_error_detail(&detail.private_detail.0);
        audit.value["streamError"] = json!(detail);
    }
    audit.value["terminalOutcome"] = json!(terminal_outcome(error));
    audit.value["outcome"] = json!("failed");
    audit.value["error"] = json!(error.to_string());
}

pub(super) async fn http_failure(
    mut response: reqwest::Response,
    outer_deadline: Option<tokio::time::Instant>,
    sent_cache_key_protocol: Option<ModelProtocol>,
) -> anyhow::Error {
    let status = response.status();
    let request_id = correlation_id(response.headers(), "x-request-id");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let detail = tokio::time::timeout_at(
        outer_deadline.map_or(deadline, |d| d.min(deadline)),
        async {
            // 非 2xx 响应体排空统一走独立的 16 路读取名额，立即归还主推理并发许可。
            let _reader = capacity::rejected_reader().await;
            let mut bytes = Vec::new();
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) if bytes.len() + chunk.len() <= 64 * 1024 => {
                        bytes.extend_from_slice(&chunk)
                    }
                    Ok(None) => break,
                    _ => return None,
                }
            }
            let check_cache_key =
                sent_cache_key_protocol.is_some() && status == reqwest::StatusCode::BAD_REQUEST;
            let value: Value = match serde_json::from_slice(&bytes) {
                Ok(value) => value,
                Err(_) if check_cache_key => {
                    Value::String(std::str::from_utf8(&bytes).ok()?.into())
                }
                Err(_) => return None,
            };
            let mut detail = StreamError::from_envelope(&value, None, "http_error");
            if check_cache_key {
                let error = value.get("error").unwrap_or(&value);
                if error["param"] == "prompt_cache_key"
                    || error["message"]
                        .as_str()
                        .or_else(|| error.as_str())
                        .is_some_and(rejects_prompt_cache_key)
                {
                    detail.parameter = Some("prompt_cache_key");
                }
            }
            Some(detail)
        },
    )
    .await
    .ok()
    .flatten();
    if !detail
        .as_ref()
        .is_some_and(StreamError::blocks_network_retry)
    {
        match status {
            reqwest::StatusCode::REQUEST_TIMEOUT => return ModelFailure::ResponseTimeout.into(),
            reqwest::StatusCode::TOO_MANY_REQUESTS => return ModelFailure::RateLimited.into(),
            status if status.is_server_error() => return ModelFailure::Unavailable.into(),
            _ => {}
        }
    }
    let guidance = match detail
        .as_ref()
        .filter(|detail| unsupported_parameter(detail))
        .and_then(|detail| detail.parameter)
    {
        Some("prompt_cache_key") => match sent_cache_key_protocol {
            Some(ModelProtocol::Responses) => {
                "; endpoint rejected prompt_cache_key: disable model.responses_prompt_cache for this endpoint"
            }
            _ => {
                "; endpoint rejected prompt_cache_key: disable model.chat_prompt_cache for this endpoint"
            }
        },
        Some("reasoning.effort") => {
            "; reasoning effort was rejected: choose a supported effort or service default in the model menu, or edit the provider/model configuration"
        }
        Some("service_tier") => {
            "; service tier was rejected: turn Fast mode off in the model menu, or edit the provider/model configuration"
        }
        _ => "",
    };
    HttpFailure {
        status,
        detail,
        request_id,
        guidance,
    }
    .into()
}

fn rejects_prompt_cache_key(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    let words: Vec<_> = lower
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .filter(|s| !s.is_empty())
        .collect();
    let Some(key) = words.iter().position(|word| *word == "prompt_cache_key") else {
        return false;
    };
    matches!(
        &words[..key],
        [
            ..,
            "unknown" | "unsupported" | "unrecognized" | "unexpected",
            "field" | "argument" | "parameter"
        ] | [.., "unexpected", "keyword", "argument"]
            | [.., "unrecognized", "request", "argument", "supplied"]
    ) || matches!(
        &words[key + 1..],
        ["is", "not", "supported", ..]
            | ["is", "unsupported", ..]
            | ["is", "an", "unknown", "field", ..]
    )
}

fn unsupported_parameter(detail: &StreamError) -> bool {
    detail.parameter == Some("prompt_cache_key")
        || matches!(detail.parameter, Some("reasoning.effort" | "service_tier"))
            && matches!(
                detail.code.as_deref(),
                Some("unsupported_parameter" | "unsupported_value")
            )
}

pub(super) fn stream_outcome(detail: &StreamError, source: &str) -> areal_protocol::TurnOutcome {
    let labels = [&detail.code, &detail.error_type, &detail.reason];
    let has = |name: &str| labels.iter().any(|v| v.as_deref() == Some(name));
    let (code, class) = if unsupported_parameter(detail) {
        ("MODEL_PARAMETER_UNSUPPORTED", "infrastructure")
    } else if has("context_length_exceeded") {
        ("LLM_CONTEXT_WINDOW_EXCEEDED", "agent")
    } else if has("request_too_large") {
        ("MODEL_REQUEST_TOO_LARGE", "infrastructure")
    } else if has("max_tokens") || has("max_output_tokens") {
        ("LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED", "agent")
    } else if has("budget_exhausted") {
        ("MODEL_SHARED_BUDGET_EXHAUSTED", "agent")
    } else {
        ("LLM_RESPONSE_FAILED", "infrastructure")
    };
    crate::outcome::outcome(code, class, source, json!(detail))
}

#[cfg(test)]
mod tests;
