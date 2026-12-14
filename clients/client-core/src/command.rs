use serde::Serialize;
use serde_json::{Value, json};

pub fn task_draft_time_zone(configuration: &Value) -> Option<&str> {
    let mut lines = configuration["options"]["appendInstructions"]
        .as_str()?
        .split('\n');
    if lines.next()? != "AREAL_TASK_DRAFT_V1" {
        return None;
    }
    lines.next()?.strip_prefix("Time zone: ")
}

#[derive(Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Decision<'a> {
    Continue,
    Rejected {
        request_id: &'a Value,
        submission_unknown: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        code: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'a str>,
    },
    Unconfirmed {
        request_id: &'a Value,
        submission_unknown: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<&'a str>,
    },
}
fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}
pub fn settle_host_command(result: &Value) -> Decision<'_> {
    if result["admissionState"] == "pending" {
        Decision::Continue
    } else {
        admit_host_command(result)
    }
}
pub fn admit_host_command(result: &Value) -> Decision<'_> {
    let request_id = &result["commandId"];
    let detail = &result["error"];
    let reason = detail["reason"].as_str();
    match result["admissionState"].as_str() {
        Some("accepted") => Decision::Continue,
        Some("rejected") => Decision::Rejected {
            request_id,
            submission_unknown: false,
            code: nonempty(&detail["code"]),
            message: nonempty(&detail["message"]),
            reason,
        },
        _ => Decision::Unconfirmed {
            request_id,
            submission_unknown: true,
            reason,
        },
    }
}

pub fn host_command_outcome(result: &Value, request_id: &str) -> Result<Value, &'static str> {
    if !result.is_object() {
        return Err("invalidResult");
    }
    if result["commandId"] != request_id {
        return Err("identityChanged");
    }
    let state = &result["admissionState"];
    let mut out = json!({"admissionState":state});
    match state.as_str() {
        Some("accepted") => {
            out["accepted"] = json!(true);
            out["status"] = json!("completed");
        }
        Some("rejected") => {
            out["accepted"] = json!(false);
            out["status"] = json!("failed");
            if let Some(message) = nonempty(&result["error"]["message"]) {
                out["message"] = json!(message);
            }
        }
        Some("pending" | "unknown" | "notFound") => (),
        _ => return Err("invalidState"),
    }
    if result["turnId"].is_string() {
        out["turnId"] = result["turnId"].clone();
    }
    if let Some(thread) = result["threadId"]
        .as_str()
        .or_else(|| result["target"]["threadId"].as_str())
        .filter(|t| !t.is_empty())
    {
        out["threadId"] = json!(thread);
        let method = match result["method"].as_str() {
            Some("session.send") => Some("turn/start"),
            Some("session.control") if result["target"]["operation"] == "steer" => {
                Some("turn/steer")
            }
            _ => None,
        };
        if let Some(method) = method {
            out["operation"] = json!({"method":method,"requestId":request_id,"target":{"kind":"thread","threadId":thread}});
        }
    }
    Ok(out)
}

pub fn closed_side_outcome(thread_id: &str) -> Value {
    json!({"method":"areal/side/close","threadId":thread_id,"accepted":true,"cleanupConfirmed":true})
}
pub fn pending_owner_key(host_id: &str, request_id: &str) -> String {
    json!([host_id, request_id]).to_string()
}
pub fn choose_receipt_owner<'a>(gateway: Option<&'a str>, fallback: &'a str) -> &'a str {
    gateway.unwrap_or(fallback)
}
pub fn should_read_draft(state: &str, threads: &[String], authorized: bool) -> bool {
    state == "notFound" && !threads.is_empty() && authorized
}
pub fn should_read_native(state: &str, gateway: Option<&str>, authorized: bool) -> bool {
    state == "notFound" && gateway.is_none() && authorized
}
pub fn draft_receipt_matches(draft: &Value, request_id: &str, threads: &[String]) -> bool {
    draft["requestId"] == request_id
        && draft["submissionUnknown"] == false
        && draft["receipt"]["turnId"].is_string()
        && threads.iter().any(|t| draft["receipt"]["threadId"] == *t)
}
pub fn native_receipt_matches<'a>(native: &'a Value, request_id: &str) -> Option<&'a Value> {
    let original = &native["outcomes"][request_id];
    (original["operation"]["requestId"] == request_id).then_some(original)
}
