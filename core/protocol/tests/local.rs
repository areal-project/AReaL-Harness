use areal_protocol::local::*;
use serde::Deserialize;
use serde_json::json;
use std::path::Path;

#[test]
fn binding_requires_current_owner_credentials_and_socket() {
    let raw = json!({"uid":42,"lock":[1,2],"bootUUID":"boot","tokenDigest":"digest"});
    let proof = BindingProof::deserialize(&raw).unwrap();
    assert!(proof.owner_matches(42, (1, 2)));
    assert!(!proof.owner_matches(42, (1, 3)));
    assert!(!proof.owner_matches(43, (1, 2)));
    assert!(proof.credentials_match("boot", "digest"));
    assert!(!proof.credentials_match("prior", "digest"));
    assert!(!proof.credentials_match("boot", "stale"));
    let dir = Path::new("/host");
    let socket = dir.join("control.sock");
    let valid = |s: &str| paths_match(dir, &socket, Path::new(s), Path::new("/host/auth.json"));
    assert!(valid("/host/control.sock"));
    assert!(!valid("/host/replaced.sock"));
    assert!(!valid("/host/./control.sock"));
}

#[test]
fn peer_and_reply_belong_to_original_host() {
    assert!(peer_matches(42, 10, 42, Some(10)));
    assert!(!peer_matches(42, 10, 43, Some(10)));
    assert!(!peer_matches(42, 10, 42, Some(11)));
    assert!(!peer_matches(42, 10, 42, None));
    assert!(!peer_matches(42, 0, 42, Some(0)));
    let hello = json!({"hostId":"h", "generation":"g"});
    assert!(hello_matches(&hello, "h", "g"));
    assert!(!hello_matches(&hello, "other", "g"));
    assert!(!hello_matches(&hello, "h", "prior"));
}

#[test]
fn socket_limit_counts_encoded_bytes() {
    for size in [103, 104] {
        let dir = format!("/é{}", "a".repeat(size - "/é/control.sock".len()));
        let path = control_socket_path(Path::new(&dir), 42, |bytes| {
            assert_eq!(bytes, dir.as_bytes());
            "hash".into()
        });
        assert_eq!(
            path,
            if size == 103 {
                Path::new(&dir).join("control.sock")
            } else {
                "/tmp/areal-42/hash.sock".into()
            }
        );
    }
}

#[test]
fn stop_diagnostic_projects_only_known_fields() {
    let mut r = json!({"requestId":"s","stopDiagnostic":{"category":"activeWork","blockerRequestId":"b","generation":"g","phase":"p","method":"m","secret":"hidden"}});
    let detail = StopDiagnostic::parse(&r).unwrap().into_value();
    assert_eq!(detail["stopId"], "s");
    assert_eq!(detail["blockerRequestId"], "b");
    assert!(detail.get("secret").is_none());
    r["stopDiagnostic"]["category"] = json!("unknown");
    assert!(StopDiagnostic::parse(&r).is_none());
    r["stopDiagnostic"]["category"] = json!("activeWork");
    r["stopDiagnostic"]["phase"] = json!("");
    assert!(StopDiagnostic::parse(&r).is_none());
}

#[test]
fn close_reason_requires_the_matching_code() {
    let reason = Some("SUBSCRIPTION_LAGGED");
    assert_eq!(
        WsCloseClass::peer(Some(1013), reason).detail,
        "peer_reported_subscription_lagged"
    );
    assert_eq!(WsCloseClass::peer(Some(1009), reason).detail, "close_frame");
    assert_eq!(
        WsCloseClass::peer(Some(1013), Some("private")).detail,
        "close_frame"
    );
}

#[test]
fn websocket_write_failure_preserves_cause() {
    let write = WsCloseClass::failure("rpc_reply", WsFailure::BrokenPipe);
    assert_eq!(write.code, "request_send_failed");
    assert_eq!(write.detail, "broken_pipe");
    assert_eq!(
        WsCloseClass::failure("pong", WsFailure::Timeout).detail,
        "write_timeout"
    );
    assert_eq!(
        WsCloseClass::failure("read", WsFailure::UnexpectedEof).code,
        "stream_eof"
    );
}
