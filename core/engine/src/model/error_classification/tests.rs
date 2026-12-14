use super::*;
use crate::model::{HttpModel, Message, Model, RequestPurpose, is_network_error, tool_index};
use std::sync::Arc;

#[test]
fn typed_model_outcomes_survive_context_and_preserve_retry_policy() {
    for (failure, code, network) in [
        (
            ModelFailure::Truncated,
            "LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED",
            false,
        ),
        (ModelFailure::EmptyCompletion, "LLM_RESPONSE_FAILED", false),
        (ModelFailure::ResponseTimeout, "LLM_RESPONSE_TIMEOUT", true),
        (ModelFailure::Transport, "LLM_RESPONSE_FAILED", true),
    ] {
        let error = anyhow::Error::new(failure).context("outer");
        assert_eq!(terminal_outcome(&error).unwrap().code, code);
        assert_eq!(is_network_error(&error), network);
    }
    let error = tool_index(&json!({"index":-1}), 1, 0, 0, 0).unwrap_err();
    let outcome = terminal_outcome(&error).unwrap();
    assert_eq!(outcome.code, "LLM_RESPONSE_FAILED");
    assert_eq!(outcome.details.unwrap()["code"], "invalid_tool_call_index");
}

#[test]
fn empty_stream_streak_requires_the_same_dispatched_body_and_error_class() {
    use crate::watchdog::{RetryDecision, RetryState};
    use areal_config::NetworkRetryMode::Persistent;
    let mut state = RetryState::default();
    let mut decide = |body, code, attempts| {
        let mut audit = audit::Audit::new(None, &json!({"input":body}), RequestPurpose::Solve);
        audit.value["httpAttempts"] = json!(attempts);
        let mut error = anyhow::Error::new(StreamError::from_value(&json!({"code":code}), "error"));
        audit.bind_stream_error(&mut error);
        state.decide(false, Persistent, &error, 0, false)
    };
    for (body, code, attempts) in [
        (1, "api_error", 1),
        (1, "api_error", 1),
        (2, "api_error", 1),
        (2, "api_error", 1),
        (2, "server_error", 1),
        (2, "server_error", 1),
        (2, "server_error", 2),
        (2, "server_error", 1),
    ] {
        assert!(matches!(
            decide(body, code, attempts),
            RetryDecision::Backoff(_)
        ));
    }
    assert_eq!(
        decide(2, "server_error", 1),
        RetryDecision::RepeatedEmptyStream
    );
}

#[test]
fn overload_stream_errors_use_longer_backoff_and_remain_bounded() {
    use crate::watchdog::{RetryDecision, RetryState};
    use areal_config::NetworkRetryMode::Persistent;
    let mut state = RetryState::default();
    let make_err = || {
        let mut audit = audit::Audit::new(None, &json!({"input": 1}), RequestPurpose::Solve);
        audit.value["httpAttempts"] = json!(1);
        let mut error = anyhow::Error::new(StreamError::from_value(
            &json!({"code": "server_is_overloaded", "type": "service_unavailable_error"}),
            "error",
        ));
        audit.bind_stream_error(&mut error);
        error
    };
    let expected_delays = [2_000, 4_000, 8_000, 16_000, 30_000];
    for (retry, ms) in expected_delays.into_iter().enumerate() {
        assert_eq!(
            state.decide(false, Persistent, &make_err(), retry, false),
            RetryDecision::Backoff(Duration::from_millis(ms)),
            "retry={retry}"
        );
    }
    assert_eq!(
        state.decide(false, Persistent, &make_err(), 5, false),
        RetryDecision::RepeatedEmptyStream
    );
}

#[test]
fn stream_metadata_is_classified_without_provider_message_or_credentials() {
    let detail = StreamError::from_value(
        &json!({
            "code":"context_length_exceeded", "type":"invalid_request_error",
            "message":"secret prompt", "reason":"secret-token"
        }),
        "error",
    );
    let error = anyhow::Error::new(detail).context("outer");
    assert!(!is_network_error(&error));
    let outcome = terminal_outcome(&error).unwrap();
    assert_eq!(outcome.code, "LLM_CONTEXT_WINDOW_EXCEEDED");
    assert_eq!(outcome.source, "provider_stream");
    assert!(!serde_json::to_string(&outcome).unwrap().contains("secret"));
}

#[tokio::test]
async fn http_context_body_limit_and_untrusted_bodies_remain_distinct() {
    use axum::{Router, http::StatusCode, routing::post};
    for (status, body, code, expected_reason) in [
        (
            400,
            json!({"error":{"code":"context_length_exceeded","message":"secret"}}).to_string(),
            "LLM_CONTEXT_WINDOW_EXCEEDED",
            None,
        ),
        (
            400,
            json!({"error":{"code":"unsupported_value","param":"reasoning.effort","message":"secret"}}).to_string(),
            "MODEL_PARAMETER_UNSUPPORTED",
            None,
        ),
        (
            413,
            json!({"error":{"code":"context_length_exceeded"}}).to_string(),
            "MODEL_REQUEST_TOO_LARGE",
            Some("request_body_too_large"),
        ),
        (
            400,
            json!({"error":{"message":"context_length_exceeded secret"}}).to_string(),
            "LLM_RESPONSE_FAILED",
            None,
        ),
        (
            400,
            "secret".repeat(20000),
            "LLM_RESPONSE_FAILED",
            Some("http_error"),
        ),
        (
            401,
            "secret invalid credential".into(),
            "LLM_RESPONSE_FAILED",
            Some("http_error"),
        ),
        (
            408,
            String::new(),
            "LLM_RESPONSE_TIMEOUT",
            Some("response_timeout"),
        ),
        (
            429,
            json!({"error":{"code":"insufficient_quota","message":"secret"}}).to_string(),
            "LLM_RESPONSE_FAILED",
            None,
        ),
        (
            429,
            json!({"error":{"code":"budget_exhausted","message":"secret"}}).to_string(),
            "MODEL_SHARED_BUDGET_EXHAUSTED",
            None,
        ),
    ] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server =
            tokio::spawn(async move {
                axum::serve(listener, Router::new().route("/", post(move || async move {
                (StatusCode::from_u16(status).unwrap(), body)
            }))).await.unwrap();
            });
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(format!("http://{address}/"))
            .send()
            .await
            .unwrap();
        let error = http_failure(response, None, None).await;
        let outcome = terminal_outcome(&error).unwrap();
        assert_eq!(outcome.code, code);
        if let Some(reason) = expected_reason {
            assert_eq!(outcome.details.as_ref().unwrap()["reason"], reason);
        }
        if status != 408 {
            assert_eq!(outcome.details.as_ref().unwrap()["httpStatus"], status);
        }
        assert!(!serde_json::to_string(&outcome).unwrap().contains("secret"));
        server.abort();
    }
}

#[tokio::test]
async fn unsupported_parameters_http_error_has_safe_guidance_correlation_and_private_detail_without_retry()
 {
    for (parameter, guidance) in [
        ("reasoning.effort", "service default"),
        ("service_tier", "Fast mode off"),
    ] {
        use axum::{Router, http::StatusCode, routing::post};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = calls.clone();
        let app = Router::new().route("/", post(move || {
        let seen = seen.clone();
        async move {
            seen.fetch_add(1, Ordering::SeqCst);
            (StatusCode::BAD_REQUEST, [("x-request-id", "req_fixture_400")],
                json!({"error":{"code":"unsupported_value","param":parameter,"message":"private-provider-marker"}}).to_string())
        }
    }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let directory = tempfile::tempdir().unwrap();
        let mut model = HttpModel::new(endpoint, "custom".into(), None)
            .unwrap()
            .with_audit_directory(directory.path().to_owned());
        model.client = reqwest::Client::builder().no_proxy().build().unwrap();
        let error = match model
            .chat(vec![Message::text("user", "hello")], vec![])
            .await
        {
            Ok(_) => panic!("unsupported parameter must fail"),
            Err(error) => error,
        };
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(error.to_string().contains(guidance));
        assert!(!format!("{error:?}").contains("private-provider-marker"));
        let outcome = terminal_outcome(&error).unwrap();
        assert_eq!(outcome.code, "MODEL_PARAMETER_UNSUPPORTED");
        assert_eq!(outcome.details.as_ref().unwrap()["parameter"], parameter);
        assert_eq!(outcome.details.unwrap()["requestId"], "req_fixture_400");
        let journal = std::fs::read_to_string(directory.path().join("requests.jsonl")).unwrap();
        assert!(!journal.contains("private-provider-marker"));
        let record: Value = serde_json::from_str(journal.lines().last().unwrap()).unwrap();
        assert!(
            std::fs::read_to_string(record["errorDetailFile"].as_str().unwrap())
                .unwrap()
                .contains("private-provider-marker")
        );
        server.abort();
        let _ = server.await;
    }
}

#[test]
fn compatible_gateway_stream_errors_classify_numeric_codes_camel_types_and_context_limits() {
    // 1. vLLM (经典 + 0.6.4+ + 0.8+) 与 SGLang 真实流式超长拒绝 -> LLM_CONTEXT_WINDOW_EXCEEDED 且零原文泄露
    for payload in [
        json!({
            "error": {
                "message": "This model's maximum context length is 262144 tokens. However, your messages resulted in 262172 tokens (private-secret).",
                "type": "BadRequestError",
                "param": null,
                "code": 400
            }
        }),
        json!({
            "error": {
                "message": "You passed 262172 input tokens and requested 0 output tokens. However, the model's context length is only 262144 tokens (private-secret).",
                "type": "BadRequestError",
                "code": 400
            }
        }),
        json!({
            "error": {
                "message": "The decoder prompt (length 262172) is longer than the maximum model length of 262144. (private-secret)",
                "status_code": 400
            }
        }),
        json!({
            "error": {
                "message": "The input (262172 tokens) is longer than the model's context length (262144 tokens). private-secret",
                "type": "InvalidRequestError"
            }
        }),
    ] {
        let vllm_overflow = StreamError::from_value(&payload, "error");
        let err = anyhow::Error::new(vllm_overflow);
        assert!(!is_network_error(&err));
        let outcome = terminal_outcome(&err).unwrap();
        assert_eq!(outcome.code, "LLM_CONTEXT_WINDOW_EXCEEDED", "{payload}");
        assert_eq!(
            outcome.details.as_ref().unwrap()["messageSummary"],
            "context length exceeded"
        );
        assert!(
            !serde_json::to_string(&outcome)
                .unwrap()
                .contains("private-secret")
        );
    }

    // 2. 兼容网关暂态错误（整数 500/502/503/504/429、upstream_http_* 子码及驼峰 InternalServerError / RateLimitError / UpstreamStreamFailed）可被 watchdog 识别为可重试网络错误
    for payload in [
        json!({"error": {"message": "upstream overloaded", "type": "InternalServerError", "code": 500}}),
        json!({"error": {"message": "backend down", "code": 503}}),
        json!({"error": {"message": "gateway timeout", "type": "GatewayTimeoutError", "code": 504}}),
        json!({"error": {"message": "rate limit", "type": "RateLimitError", "code": 429}}),
        json!({"error": {"message": "rate limit", "type": "rate_limit_error", "code": "upstream_http_429", "retryable": true, "upstream_status": 429}}),
        json!({"error": {"message": "upstream stream cut", "code": "UpstreamStreamFailed", "upstream_status": 502}}),
        json!({"error": {"message": "upstream 503", "upstream_status": 503}}),
    ] {
        let detail = StreamError::from_value(&payload, "error");
        let err = anyhow::Error::new(detail);
        assert!(is_network_error(&err), "must be retryable: {payload}");
    }

    // 3. 反例保护：无结构化 400/BadRequest 标签的裸自由文本、非上下文超限前缀的普通 BadRequestError、upstream_http_400 或未知子码绝不误判或盲目重试
    for payload in [
        json!({"error": {"message": "This model's maximum context length is 262144 secret"}}),
        json!({"error": {"message": "Invalid JSON in tool arguments: This model's maximum context length is 262144", "type": "BadRequestError", "code": 400}}),
        json!({"error": {"message": "bad payload", "type": "invalid_request_error", "code": "upstream_http_400", "upstream_status": 400}}),
        json!({"error": {"message": "unknown rejection", "type": "rate_limit_error", "code": "provider_new_rejection"}}),
    ] {
        let detail = StreamError::from_value(&payload, "error");
        let err = anyhow::Error::new(detail);
        assert!(!is_network_error(&err), "must not retry: {payload}");
        assert_eq!(terminal_outcome(&err).unwrap().code, "LLM_RESPONSE_FAILED");
    }
}

#[test]
fn structured_vllm_context_length_response_failed_maps_without_leaking_message() {
    let detail = StreamError::from_value(
        &json!({
            "type": "response.failed",
            "response": {
                "error": {
                    "code": "invalid_request_error",
                    "message": "BadRequestError: The input (270056 tokens) is longer than the model's context length (262144 tokens). secret-prompt"
                }
            }
        }),
        "response.failed",
    );
    let error = anyhow::Error::new(detail);
    assert!(!is_network_error(&error));
    let outcome = terminal_outcome(&error).unwrap();
    assert_eq!(outcome.code, "LLM_CONTEXT_WINDOW_EXCEEDED");
    assert!(
        !serde_json::to_string(&outcome)
            .unwrap()
            .contains("secret-prompt")
    );
}

#[tokio::test]
async fn numeric_http_status_code_in_error_envelope_preserves_transient_retryability() {
    use axum::{Router, http::StatusCode, routing::post};
    for (status, body, expected_retryable) in [
        (
            502,
            json!({"error":{"type":"server_error","code":502}}).to_string(),
            true,
        ),
        (
            503,
            json!({"error":{"type":"service_unavailable","code":503,"message":"overloaded"}})
                .to_string(),
            true,
        ),
        (
            429,
            json!({"error":{"type":"insufficient_quota","code":429}}).to_string(),
            false,
        ),
        (
            502,
            json!({"error":{"type":"server_error","code":73}}).to_string(),
            false,
        ),
    ] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route(
                    "/",
                    post(move || async move { (StatusCode::from_u16(status).unwrap(), body) }),
                ),
            )
            .await
            .unwrap();
        });
        let response = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .post(format!("http://{address}/"))
            .send()
            .await
            .unwrap();
        let err = http_failure(response, None, None).await;
        assert_eq!(
            is_network_error(&err),
            expected_retryable,
            "status={status}"
        );
        server.abort();
        let _ = server.await;
    }
}
