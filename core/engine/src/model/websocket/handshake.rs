//! 在同一次 HTTP/1.1 请求上区分有界的拒绝响应和 101 升级；拒绝不重放，成功才发送业务帧。
use super::*;
use reqwest::header;
use tokio_tungstenite::tungstenite::{
    handshake::{client::generate_key, derive_accept_key},
    protocol::{Role, WebSocketConfig},
};

fn accepted(version: reqwest::Version, headers: &header::HeaderMap, key: &str) -> bool {
    let single = |name| {
        let mut values = headers.get_all(name).iter();
        let value = values.next()?.to_str().ok()?;
        values.next().is_none().then_some(value)
    };
    version == reqwest::Version::HTTP_11
        && single(header::UPGRADE).is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
        && headers
            .get_all(header::CONNECTION)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .any(|token| token.trim().eq_ignore_ascii_case("upgrade"))
        && single(header::SEC_WEBSOCKET_ACCEPT)
            .is_some_and(|v| v == derive_accept_key(key.as_bytes()))
        && !headers.contains_key(header::SEC_WEBSOCKET_EXTENSIONS)
        && !headers.contains_key(header::SEC_WEBSOCKET_PROTOCOL)
}

impl HttpModel {
    pub(super) async fn websocket_handshake(
        &self,
        owner: Option<&Owner>,
        purpose: RequestPurpose,
        audit: &mut audit::Audit,
    ) -> Result<Socket> {
        let mut builder = reqwest::Client::builder()
            .http1_only()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never());
        // 沿用直连 WS 的系统信任根和显式 crypto provider，不接管 SSE 的代理配置。
        if reqwest::Url::parse(&self.endpoint)?.scheme() == "https" {
            let mut roots = rustls::RootCertStore::empty();
            roots.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
            anyhow::ensure!(!roots.is_empty(), "no system TLS trust roots available");
            let config = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
            builder = builder.use_preconfigured_tls(config);
        } else {
            // 明文 WS 已禁重定向；构建短生命周期连接时无需同步读取系统根证书。
            builder = builder.tls_built_in_root_certs(false);
        }
        let key = generate_key();
        let is_subagent = REQUEST_SUBAGENT.try_with(|v| *v).unwrap_or(false);
        let affinity_headers = affinity::websocket_affinity_headers(
            owner,
            is_subagent,
            self.options.session_id.as_deref(),
            self.options.session_id_header.as_deref(),
            purpose,
        );
        let custom_headers = affinity::custom_request_headers(
            &self.options.extra_headers,
            owner,
            is_subagent,
            self.options.session_id.as_deref(),
            purpose,
        );
        let mut request = builder.build()?.get(&self.endpoint);
        if !affinity_headers.is_empty() {
            request = request.headers(affinity_headers);
        }
        if !custom_headers.is_empty() {
            request = request.headers(custom_headers);
        }
        request = request
            .header(header::CONNECTION, "Upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_KEY, &key)
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header("OpenAI-Beta", "responses_websockets=2026-02-06");
        if let Some(credential) = &self.key {
            let mut value = header::HeaderValue::from_str(&format!("Bearer {credential}"))
                .map_err(|_| anyhow::anyhow!("invalid model credential"))?;
            value.set_sensitive(true);
            request = request.header(header::AUTHORIZATION, value);
        }
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        RequestCapacity::check_dispatch(audit, audit::DispatchStage::WebsocketHandshake)?;
        audit.value["httpAttempts"] = json!(1);
        let response = tokio::time::timeout_at(deadline, request.send())
            .await
            .map_err(|_| ModelFailure::Transport)?
            .map_err(|_| ModelFailure::Transport)?;
        audit.value["httpStatus"] = json!(response.status().as_u16());
        if response.status() != reqwest::StatusCode::SWITCHING_PROTOCOLS {
            return Err(http_failure(response, Some(deadline), None).await);
        }
        if !accepted(response.version(), response.headers(), &key) {
            return Err(ModelFailure::Transport.into());
        }
        let upgraded = tokio::time::timeout_at(deadline, response.upgrade())
            .await
            .map_err(|_| ModelFailure::Transport)?
            .map_err(|_| ModelFailure::Transport)?;
        let mut config = WebSocketConfig::default();
        config.max_message_size = Some(MAX_SSE_BYTES);
        config.max_frame_size = Some(MAX_SSE_BYTES);
        Ok(WebSocketStream::from_raw_socket(upgraded, Role::Client, Some(config)).await)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Router,
        body::{Body, Bytes},
        response::Response,
        routing::get,
    };
    use std::convert::Infallible;

    #[tokio::test]
    async fn split_and_chunked_handshake_rejections_use_the_original_http_body() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        for (chunked, code) in [
            (false, "insufficient_quota"),
            (true, "budget_exhausted"),
            (true, "rate_limit_exceeded"),
            (true, "unrecognized_provider_code"),
        ] {
            let count = Arc::new(AtomicUsize::new(0));
            let seen = count.clone();
            let app = Router::new().route(
                "/",
                get(move || {
                    seen.fetch_add(1, Ordering::SeqCst);
                    async move {
                        let body = json!({"error":{"type":"server_error","code":code}}).to_string();
                        let size = body.len();
                        let midpoint = size / 2;
                        let parts = [
                            Bytes::copy_from_slice(&body.as_bytes()[..midpoint]),
                            Bytes::copy_from_slice(&body.as_bytes()[midpoint..]),
                        ];
                        let stream = futures_util::stream::iter(parts.into_iter().enumerate())
                            .then(|(index, bytes)| async move {
                                if index == 1 {
                                    tokio::time::sleep(Duration::from_millis(40)).await;
                                }
                                Ok::<_, Infallible>(bytes)
                            });
                        let mut response = Response::builder()
                            .status(429)
                            .header("x-request-id", "req_quota");
                        if !chunked {
                            response = response.header("content-length", size);
                        }
                        response.body(Body::from_stream(stream)).unwrap()
                    }
                }),
            );
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = format!("http://{}/", listener.local_addr().unwrap());
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let model = HttpModel::with_protocol(
                endpoint,
                "fixture".into(),
                None,
                ModelProtocol::Responses,
            )
            .unwrap()
            .with_options(ModelOptions {
                responses_websocket: true,
                ..Default::default()
            })
            .unwrap();
            let error = model
                .chat(vec![Message::text("user", "hello")], vec![])
                .await
                .err()
                .unwrap();
            let outcome = terminal_outcome(&error).unwrap();
            let transient = code == "rate_limit_exceeded";
            assert_eq!(is_network_error(&error), transient, "{code}");
            if !transient {
                let details = outcome.details.unwrap();
                assert_eq!(details["code"].as_str(), known_error_label(code));
                assert_eq!(details["requestId"], "req_quota");
                assert_eq!(
                    outcome.code == "MODEL_SHARED_BUDGET_EXHAUSTED",
                    code == "budget_exhausted"
                );
            }
            assert_eq!(count.load(Ordering::SeqCst), 1);
            server.abort();
            let _ = server.await;
        }
    }

    #[test]
    fn successful_upgrade_requires_the_unique_challenge_and_negotiated_protocol() {
        let key = generate_key();
        let mut headers = header::HeaderMap::new();
        headers.insert(header::CONNECTION, "keep-alive, Upgrade".parse().unwrap());
        headers.insert(header::UPGRADE, "WebSocket".parse().unwrap());
        headers.insert(
            header::SEC_WEBSOCKET_ACCEPT,
            derive_accept_key(key.as_bytes()).parse().unwrap(),
        );
        let version = reqwest::Version::HTTP_11;
        assert!(accepted(version, &headers, &key));
        assert!(!accepted(reqwest::Version::HTTP_10, &headers, &key));
        assert!(!accepted(version, &headers, &generate_key()));
        headers.insert(
            header::SEC_WEBSOCKET_PROTOCOL,
            "unrequested".parse().unwrap(),
        );
        assert!(!accepted(version, &headers, &key));
        headers.remove(header::SEC_WEBSOCKET_PROTOCOL);
        headers.append(header::SEC_WEBSOCKET_ACCEPT, "duplicate".parse().unwrap());
        assert!(!accepted(version, &headers, &key));
    }

    #[tokio::test]
    async fn invalid_credential_fails_before_a_wire_attempt_and_is_not_retryable() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let model = HttpModel::with_protocol(
            format!("http://{}/", listener.local_addr().unwrap()),
            "fixture".into(),
            Some("fixture\ninvalid-header".into()),
            ModelProtocol::Responses,
        )
        .unwrap();
        let mut audit = audit::Audit::new(None, &json!({}), RequestPurpose::Solve);
        let error = model
            .websocket_handshake(None, RequestPurpose::Solve, &mut audit)
            .await
            .unwrap_err();
        assert_eq!(error.to_string(), "invalid model credential");
        assert!(!is_network_error(&error));
        assert_eq!(audit.value["httpAttempts"], 0);
    }
}
