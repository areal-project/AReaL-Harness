//! 提交回执的绑定规则。Core 与 Host 共用；缺少原回执从不意味着未受理。
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExpectedSubmission {
    pub method: String,
    pub params: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub strict: bool,
}
impl ExpectedSubmission {
    pub fn operation(&self) -> Value {
        self.operation.clone().unwrap_or_else(|| {
            let target = if creation(&self.method).is_some() {
                json!({"kind":"project"})
            } else if let Some(task) = self.params.get("taskId").filter(|id| id.is_string()) {
                json!({"kind":"task","taskId":task})
            } else if let Some(thread) = self.params.get("threadId").filter(|id| id.is_string()) {
                json!({"kind":"thread","threadId":thread})
            } else {
                json!({"kind":"project"})
            };
            json!({"method":self.method,"requestId":self.params["requestId"],"target":target})
        })
    }
}
fn creation(method: &str) -> Option<&'static str> {
    match method {
        "areal/thread/start" | "areal/thread/fork" | "areal/side/start" | "areal/side/create" => {
            Some("thread")
        }
        "areal/task/create" => Some("task"),
        _ => None,
    }
}
fn receipt_method(method: &str) -> &str {
    if matches!(
        method,
        "areal/process/write"
            | "areal/process/closeStdin"
            | "areal/process/resize"
            | "areal/process/terminate"
    ) {
        "areal/process/control"
    } else {
        method
    }
}
fn matches(expected: &ExpectedSubmission, receipt: &Value, scoped: Option<&str>) -> bool {
    let operation = expected.operation();
    let actual = receipt.get("operation");
    if actual
        .and_then(|value| value.get("requestId"))
        .unwrap_or(&receipt["requestId"])
        != &operation["requestId"]
        || actual
            .and_then(|value| value.get("method"))
            .unwrap_or(&receipt["method"])
            != receipt_method(&expected.method)
        || expected
            .digest
            .as_ref()
            .is_some_and(|digest| receipt["digest"] != *digest)
        || expected
            .identity
            .as_ref()
            .is_some_and(|identity| receipt["identity"] != *identity)
    {
        return false;
    }
    if expected.strict
        && (!receipt["operation"]["requestId"].is_string()
            || !receipt["operation"]["method"].is_string()
            || receipt["requestId"] != operation["requestId"]
            || receipt["method"] != receipt_method(&expected.method))
    {
        return false;
    }
    if let Some(created) = creation(&expected.method) {
        let id = if created == "task" {
            receipt
                .get("taskId")
                .or_else(|| receipt["result"].get("id"))
        } else {
            receipt
                .get("threadId")
                .or_else(|| receipt["result"].get("threadId"))
                .or_else(|| receipt["result"]["thread"].get("id"))
        };
        return id.is_some_and(|id| {
            id.is_string()
                && actual.is_none_or(|actual| {
                    actual["target"]["kind"] == created
                        && actual["target"][if created == "task" {
                            "taskId"
                        } else {
                            "threadId"
                        }] == *id
                })
        });
    }
    if let Some(actual) = actual {
        if actual["target"] != operation["target"] {
            return false;
        }
        if expected.strict {
            match operation["target"]["kind"].as_str() {
                Some("thread") => return receipt["threadId"] == operation["target"]["threadId"],
                Some("task") => return receipt["taskId"] == operation["target"]["taskId"],
                _ => {}
            }
        }
        return true;
    }
    match operation["target"]["kind"].as_str() {
        Some("thread") => {
            receipt["threadId"].as_str().or(scoped) == operation["target"]["threadId"].as_str()
        }
        Some("task") => receipt["taskId"] == operation["target"]["taskId"],
        Some("project") => {
            receipt.get("threadId").is_none_or(Value::is_null)
                && receipt.get("taskId").is_none_or(Value::is_null)
        }
        _ => false,
    }
}

// Core 用 UUID 的小写连字符形式发布绑定。只比较规范值，避免把同一实例的不同写法当成换代。
fn binding_uuid(value: &Value) -> bool {
    value.as_str().is_some_and(|id| {
        id.len() == 36
            && id.bytes().enumerate().all(|(i, byte)| match i {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
            })
    })
}

/// 只返回唯一且属于原方法、主体、目标与摘要的回执；歧义继续保持 UNKNOWN。
pub fn reconcile(
    expected: &ExpectedSubmission,
    result: &Value,
    coverage: &Value,
    scoped: Option<&str>,
) -> Option<Value> {
    let rows = result["data"].as_array()?;
    let mut candidates = rows
        .iter()
        .filter(|receipt| matches(expected, receipt, scoped));
    if let Some(receipt) = candidates.next() {
        if candidates.next().is_some() {
            return None;
        }
        let mut receipt = receipt.clone();
        receipt["accepted"] = json!(true);
        return Some(receipt);
    }
    if !rows.is_empty() || expected.method != "areal/thread/start" {
        return None;
    }
    let original = &expected.params["creationAdmission"];
    let proof = &result["creationAdmission"];
    let request_id = expected.params["requestId"].as_str()?;
    let identity = original["identity"].as_str()?;
    let operation = expected.operation();
    if request_id.trim().is_empty()
        || identity.trim().is_empty()
        || expected
            .identity
            .as_deref()
            .is_some_and(|owner| owner != identity)
        || operation["requestId"] != request_id
        || operation["method"] != expected.method
        || !binding_uuid(&original["journalEpoch"])
        || !binding_uuid(&original["coreInstanceId"])
        || !binding_uuid(&coverage["coreInstanceId"])
    {
        return None;
    }
    if proof["method"] == expected.method
        && proof["status"] == "notAdmitted"
        && coverage["identity"] == original["identity"]
        && proof["identity"] == original["identity"]
        && coverage["journalEpoch"] == original["journalEpoch"]
        && coverage["coreInstanceId"] != original["coreInstanceId"]
        && proof["requestId"] == expected.params["requestId"]
        && proof["journalEpoch"] == original["journalEpoch"]
        && proof["coreInstanceId"] == original["coreInstanceId"]
    {
        return Some(
            json!({"method":expected.method,"requestId":expected.params["requestId"],"status":"failed","accepted":false,
            "operation":operation,"error":{"message":"原创建请求未受理，可重新提交。","data":{"reason":"NOT_ADMITTED"}}}),
        );
    }
    None
}

pub fn remote_control(entry: &Value) -> bool {
    let params = &entry["params"];
    let remote = &entry["remote"];
    let target = &remote["target"];
    if !entry["operationId"].is_string() {
        return false;
    }
    match entry["method"].as_str() {
        Some("turn/interrupt") => {
            remote["method"] == "turn.stop"
                && remote["capability"] == "interrupt"
                && params["threadId"].is_string()
                && params["turnId"].is_string()
                && target["threadId"] == params["threadId"]
                && target["expectedTurnId"] == params["turnId"]
        }
        Some("areal/interaction/respond") => {
            remote["method"] == "interaction.respond"
                && remote["capability"] == "answer"
                && ["threadId", "turnId", "requestId"]
                    .iter()
                    .all(|key| params[key].is_string())
                && target["threadId"] == params["threadId"]
                && target["turnId"] == params["turnId"]
                && target["interactionId"] == params["requestId"]
        }
        Some("areal/channel/reply") => {
            remote["method"] == "task.question.reply"
                && remote["capability"] == "answer"
                && params["requestId"] == entry["operationId"]
                && ["taskId", "runId", "questionId"]
                    .iter()
                    .all(|key| params[key].is_string() && target[key] == params[key])
        }
        Some("areal/task/pause") => {
            remote["method"] == "task.pause"
                && remote["capability"] == "pauseTask"
                && params["requestId"] == entry["operationId"]
                && ["taskId", "expectedRunId"]
                    .iter()
                    .all(|key| params[key].is_string() && target[key] == params[key])
                && params["expectedRevision"].as_i64().is_some_and(|revision| {
                    (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&revision)
                })
                && target["expectedRevision"] == params["expectedRevision"]
        }
        _ => false,
    }
}

#[cfg(test)]
mod pbt;

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn expected() -> ExpectedSubmission {
        serde_json::from_value(json!({"method":"areal/turn/start","params":{"requestId":"r","threadId":"t"},"digest":"digest","identity":"owner"})).unwrap()
    }
    pub(super) fn receipt() -> Value {
        json!({"requestId":"r","method":"areal/turn/start","threadId":"t","digest":"digest","identity":"owner","status":"completed","operation":{"requestId":"r","method":"areal/turn/start","target":{"kind":"thread","threadId":"t"}},"result":{"turn":{"id":"turn"}}})
    }
    #[test]
    fn matches_only_original_method_identity_digest_and_target() {
        let expected = expected();
        let original = receipt();
        assert_eq!(
            reconcile(
                &expected,
                &json!({"data":[original]}),
                &Value::Null,
                Some("t")
            )
            .unwrap()["accepted"],
            true
        );
        for (field, value) in [
            ("identity", json!("another")),
            ("digest", json!("another")),
            (
                "operation",
                json!({"requestId":"r","method":"areal/turn/start","target":{"kind":"thread","threadId":"another"}}),
            ),
        ] {
            let mut altered = receipt();
            altered[field] = value;
            assert!(
                reconcile(
                    &expected,
                    &json!({"data":[altered]}),
                    &Value::Null,
                    Some("t")
                )
                .is_none()
            );
        }
    }
    #[test]
    fn missing_or_ambiguous_receipts_remain_unknown() {
        assert!(reconcile(&expected(), &json!({"data":[]}), &Value::Null, None).is_none());
        assert!(
            reconcile(
                &expected(),
                &json!({"data":[receipt(),receipt()]}),
                &Value::Null,
                None
            )
            .is_none()
        );
    }
    #[test]
    fn negative_creation_proof_requires_original_identity_epoch_and_instance() {
        let (expected, mut proof, coverage) = pbt::creation_proof(0);
        assert_eq!(
            reconcile(&expected, &proof, &coverage, None).unwrap()["accepted"],
            false
        );
        proof["creationAdmission"]["coreInstanceId"] = coverage["coreInstanceId"].clone();
        assert!(reconcile(&expected, &proof, &coverage, None).is_none());
    }
}
