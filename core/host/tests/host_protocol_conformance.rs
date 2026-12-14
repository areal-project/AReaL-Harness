#[path = "../../protocol/generated/host_protocol.rs"]
mod generated;
#[allow(dead_code)]
#[path = "../src/wire.rs"]
mod wire;

use serde_json::{Value, json};
use tokio::io::BufReader;

fn hello() -> Value {
    json!({
        "version": 1,
        "id": "hello-conformance",
        "method": "hello",
        "params": {"protocolVersions": [1], "capabilities": [], "authToken": "isolated-test"}
    })
}

#[test]
fn provider_key_reply_redacts_debug_without_changing_the_local_wire() {
    let value = json!({"apiKey":"synthetic-private-key"});
    let reply: generated::LocalProviderRevealKeyResult =
        serde_json::from_value(value.clone()).unwrap();
    assert_eq!(
        format!("{reply:?}"),
        "LocalProviderRevealKeyResult([REDACTED])"
    );
    assert_eq!(serde_json::to_value(reply).unwrap(), value);
}

#[tokio::test]
async fn generated_hello_crosses_the_actual_local_wire_and_request_owner() {
    let value = hello();
    let generated: generated::LocalHelloRequest = serde_json::from_value(value.clone()).unwrap();
    let mut bytes = Vec::new();
    wire::write(&mut bytes, &generated).await.unwrap();
    assert_eq!(bytes.last(), Some(&b'\n'));
    assert_eq!(bytes.iter().filter(|&&byte| byte == b'\n').count(), 1);
    let observed = wire::read(&mut BufReader::new(bytes.as_slice()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(observed, value);
    let owner: wire::Request = serde_json::from_value(observed).unwrap();
    assert_eq!(owner.version, 1);
    assert_eq!(owner.id, "hello-conformance");
    assert_eq!(owner.method, "hello");
    let params: generated::LocalHelloParams = serde_json::from_value(owner.params).unwrap();
    assert_eq!(serde_json::to_value(params).unwrap(), value["params"]);
}

#[test]
fn generated_envelope_and_actual_request_owner_reject_unknown_and_missing_fields() {
    let mut unknown = hello();
    unknown["unexpected"] = json!(true);
    assert!(serde_json::from_value::<wire::Request>(unknown.clone()).is_err());
    assert!(serde_json::from_value::<generated::LocalHelloRequest>(unknown).is_err());
    for field in ["version", "id", "method", "params"] {
        let mut missing = hello();
        missing.as_object_mut().unwrap().remove(field);
        assert!(serde_json::from_value::<wire::Request>(missing.clone()).is_err());
        assert!(serde_json::from_value::<generated::LocalHelloRequest>(missing).is_err());
    }
    let mut params = hello()["params"].clone();
    params["unexpected"] = json!(true);
    assert!(serde_json::from_value::<generated::LocalHelloParams>(params).is_err());
}

#[tokio::test]
async fn actual_local_frame_budget_counts_utf8_bytes_and_the_line_feed() {
    assert_eq!(wire::MAX_FRAME, 1_048_576);
    let mut value = json!({"text": "界".repeat((wire::MAX_FRAME - 12) / 3)});
    let padding = wire::MAX_FRAME - serde_json::to_vec(&value).unwrap().len() - 1;
    value["text"] = json!(format!(
        "{}{}",
        value["text"].as_str().unwrap(),
        "x".repeat(padding)
    ));
    assert_eq!(
        serde_json::to_vec(&value).unwrap().len() + 1,
        wire::MAX_FRAME
    );
    let mut bytes = Vec::new();
    wire::write(&mut bytes, &value).await.unwrap();
    assert_eq!(bytes.len(), wire::MAX_FRAME);
    let mut reader = BufReader::with_capacity(7, bytes.as_slice());
    assert_eq!(wire::read(&mut reader).await.unwrap(), Some(value.clone()));
    assert!(wire::read(&mut reader).await.unwrap().is_none());

    let over = json!({"text": format!("{}x", value["text"].as_str().unwrap())});
    let mut output = Vec::new();
    assert!(wire::write(&mut output, &over).await.is_err());
    assert!(
        output.is_empty(),
        "oversize output must not publish a partial frame"
    );
    let mut bytes = serde_json::to_vec(&over).unwrap();
    bytes.push(b'\n');
    assert_eq!(bytes.len(), wire::MAX_FRAME + 1);
    assert!(
        wire::read(&mut BufReader::with_capacity(11, bytes.as_slice()))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn actual_local_reader_rejects_truncated_invalid_utf8_and_unbounded_frames() {
    for bytes in [b"{\"x\":1}".as_slice(), b"\"\xff\"\n".as_slice()] {
        assert!(wire::read(&mut BufReader::new(bytes)).await.is_err());
    }
    let bytes = vec![b' '; wire::MAX_FRAME + 1];
    assert!(
        wire::read(&mut BufReader::with_capacity(13, bytes.as_slice()))
            .await
            .is_err()
    );
}

#[test]
fn browser_extensions_are_closed_on_all_three_transports() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-host-protocol-v1.json")).unwrap();
    let mut count = 0;
    for (method, entry) in schema["x-current"]["remote"]["methods"]
        .as_object()
        .unwrap()
    {
        if !method.starts_with("browser.")
            || !(method.ends_with(".query") || method.ends_with(".command"))
        {
            continue;
        }
        let read = method.ends_with(".query");
        assert_eq!(entry["x-lane"], if read { "query" } else { "mutation" });
        for transport in ["local", "remote", "loopback"] {
            let entry = &schema["x-current"][transport]["methods"][method];
            let def = &schema["$defs"][entry["request"]
                .as_str()
                .unwrap()
                .trim_start_matches("#/$defs/")];
            let request = def["examples"][0].clone();
            let accepts = |value: Value| match transport {
                "local" => serde_json::from_value::<generated::LocalRequest>(value).is_ok(),
                "remote" => serde_json::from_value::<generated::RemoteRequest>(value).is_ok(),
                _ => serde_json::from_value::<generated::LoopbackRequest>(value).is_ok(),
            };
            assert!(accepts(request.clone()), "{transport} {method}");
            if transport == "loopback" {
                assert_eq!(
                    serde_json::from_value::<generated::LoopbackReadRequest>(request.clone())
                        .is_ok(),
                    read
                );
            }
            for (field, value) in [
                ("op", json!("unknown")),
                ("op", json!(2)),
                ("required_permissions", json!([])),
                ("script", json!("x")),
            ] {
                let mut bad = request.clone();
                bad["params"][field] = value;
                assert!(!accepts(bad), "{transport} {method} {field}");
            }
            for field in [
                "projectId",
                "serviceGeneration",
                "gatewayGeneration",
                "grantRevision",
                "commandId",
            ] {
                let mut bad = request.clone();
                let envelope = if transport == "local" {
                    &mut bad["params"]
                } else {
                    &mut bad
                };
                if field == "commandId" {
                    if read {
                        envelope[field] = json!("01234567-89ab-cdef-0123-456789abcdef");
                    } else {
                        envelope.as_object_mut().unwrap().remove(field);
                    }
                } else {
                    envelope["context"].as_object_mut().unwrap().remove(field);
                }
                assert!(!accepts(bad), "{transport} {method} {field}");
            }
            count += 1;
        }
    }
    assert_eq!(count, 18);
}

#[test]
fn browser_human_discovery_has_closed_parameters_and_results() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../schemas/areal-host-protocol-v1.json")).unwrap();
    let original = &schema["$defs"]["BrowserTransferCommandResult"]["examples"][0];
    for op in ["discoverFrames", "registerDocument"] {
        let mut params = json!({"op":op,"fence":original["state"]["fence"],"userIntent":true});
        let mut result = original.clone();
        result.as_object_mut().unwrap().remove("intentId");
        result["op"] = json!(op);
        if op == "discoverFrames" {
            result["frames"] = json!([{"frameId":original["commandId"],"origin":"https://example.org","revision":1,"documentGeneration":1}]);
        } else {
            params["relativePath"] = json!("report.html");
            params["scope"] = json!("exactHtml");
            result["documentRef"] = original["commandId"].clone();
        }
        let accepts =
            |v| serde_json::from_value::<generated::BrowserTransferCommandParams>(v).is_ok();
        let receipt =
            |v| serde_json::from_value::<generated::BrowserTransferCommandResult>(v).is_ok();
        assert!(accepts(params.clone()));
        assert!(receipt(result.clone()));
        params.as_object_mut().unwrap().remove("userIntent");
        assert!(!accepts(params.clone()));
        params["userIntent"] = json!(true);
        params["path"] = json!("file:///private");
        assert!(!accepts(params));
        if op == "discoverFrames" {
            result["frames"][0]["text"] = json!("private");
        } else {
            result["path"] = json!("private");
        }
        assert!(!receipt(result));
    }
}
