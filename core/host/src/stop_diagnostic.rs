use super::*;

// 过渡：到 0.2.0 删；旧停止回执没有可证明的拒绝原因，不能推断为仍有活动任务。
const UNKNOWN_REFUSAL: &str = "legacyUnknown";

// 仅在协商后的响应副本中附加详情。stop.json、离线 CLI 及 v1 保留原结构。
impl Host {
    pub(super) fn project_stop_diagnostic(&self, method: &str, mut result: Value) -> Result<Value> {
        let receipt = match method {
            "host.operation" if result["operation"]["projects"].is_array() => {
                &mut result["operation"]
            }
            "host.stop" => &mut result,
            _ => return Ok(result),
        };
        if receipt["state"] == "completed" {
            return Ok(result);
        }
        let Some(id) = receipt["requestId"].as_str() else {
            return Ok(result);
        };
        let op = self.receipt(id)?.context("missing stop receipt")?;
        let mut detail = diagnostic(receipt, &op.evidence);
        if let Some(id) = detail["projectId"].as_str()
            && let Some(slot) = self.slots.borrow().get(id)
            && let Some(name) = slot
                .registration
                .workspace
                .file_name()
                .and_then(|s| s.to_str())
            && (1..=64).contains(&name.len())
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        {
            detail["projectLabel"] = json!(name);
        }
        receipt["stopDiagnostic"] = detail;
        Ok(result)
    }
}

pub(super) fn diagnostic(receipt: &Value, evidence: &Value) -> Value {
    let blocker = &receipt["blocker"];
    if blocker.is_object() {
        let mut out = blocker.clone();
        let fields = out.as_object_mut().unwrap();
        fields.remove("stage");
        out["phase"] = blocker["stage"].clone();
        out["category"] = if evidence["missingProofCategory"] == "cleanupUnconfirmed" {
            out["missingProofCategory"] = json!("cleanupUnconfirmed");
            json!("missingCleanupProof")
        } else if blocker["method"] == "project.ensure" {
            json!("unresolvedStartup")
        } else if settled_refusal(receipt) {
            json!(UNKNOWN_REFUSAL)
        } else {
            json!("globalStopPending")
        };
        return out;
    }
    let mut out = json!({"method":"host.stop","phase":receipt["state"],"category":"globalStopPending",
        "generation":receipt["generation"],"blockerRequestId":receipt["requestId"]});
    if !settled_refusal(receipt) {
        return out;
    }
    out["category"] = json!(UNKNOWN_REFUSAL);
    if evidence["activeWork"] == true && evidence["projectId"].is_string() {
        out["category"] = json!("activeWork");
        out["projectId"] = evidence["projectId"].clone();
    } else if receipt["hostBlocked"] == true && evidence["activeWork"] == true {
        out["category"] = json!("activeWork");
    } else if let Some(target) = receipt["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|target| target["dispatch"] == "started" && target["receipt"]["state"] == "blocked")
    {
        let child = &target["receipt"];
        if child["lifecycle"]["ifIdle"]["allowed"] == false
            || child["message"] == "service is busy; wait for work to settle or stop with --cancel"
        {
            out["category"] = json!("activeWork");
        }
        out["projectId"] = target["projectId"].clone();
        out["blockerRequestId"] = target["requestId"].clone();
        out["method"] = json!("project.stop");
        out["generation"] = target["serviceGeneration"].clone();
    }
    out
}

#[test]
fn negotiated_categories_do_not_change_old_projection() {
    let mut receipt = json!({"requestId":"stop","generation":"now","state":"blocked","hostBlocked":true,"projects":[]});
    assert_eq!(
        diagnostic(&receipt, &Value::Null)["category"],
        // 过渡：到 0.2.0 删；随旧停止回执的未知原因投影一起移除。
        "legacyUnknown"
    );
    receipt["message"] = json!("Host has activeBrowserPages");
    assert_eq!(
        diagnostic(&receipt, &json!({"activeWork":true}))["category"],
        "activeWork"
    );
    receipt["blocker"] = json!({"method":"project.ensure","projectId":"p","blockerRequestId":"original","generation":"old","stage":"dispatchStarted"});
    assert_eq!(
        diagnostic(&receipt, &Value::Null)["category"],
        "unresolvedStartup"
    );
    assert_eq!(
        diagnostic(
            &receipt,
            &json!({"missingProofCategory":"cleanupUnconfirmed"})
        )["category"],
        "missingCleanupProof"
    );
    receipt["blocker"]["method"] = json!("host.stop");
    assert_eq!(
        diagnostic(&receipt, &Value::Null)["category"],
        // 过渡：到 0.2.0 删；随旧停止回执的未知原因投影一起移除。
        "legacyUnknown"
    );
    let pending = json!({"requestId":"stop","state":"settlementIncomplete","projects":[]});
    assert_eq!(
        diagnostic(&pending, &Value::Null)["category"],
        "globalStopPending"
    );
    assert_eq!(
        activation_recovery::stop_projection("host.stop", true, Ok(receipt.clone())).unwrap(),
        receipt
    );
    assert!(activation_recovery::stop_projection("host.stop", false, Ok(receipt.clone())).is_err());
    assert_eq!(
        activation_recovery::stop_projection(
            "host.operation",
            false,
            Ok(json!({"operation":receipt}))
        )
        .unwrap(),
        json!({"operation":null})
    );
}

#[test]
fn settled_non_busy_refusals_never_suggest_polling_an_unsettled_stop() {
    for (dispatch, interrupted) in [
        ("notStarted", true),
        ("notStarted", false),
        ("started", false),
    ] {
        let receipt = json!({"state":"blocked","preparationInterrupted":interrupted,"requestId":"stop",
            "generation":"g","projects":[{"projectId":"p","dispatch":dispatch,"requestId":"target","serviceGeneration":"s","receipt":{"state":"blocked"}}]});
        assert!(settled_refusal(&receipt));
        assert_eq!(
            diagnostic(&receipt, &Value::Null)["category"],
            // 过渡：到 0.2.0 删；随旧停止回执的未知原因投影一起移除。
            "legacyUnknown"
        );
    }
}

#[test]
fn diagnostic_exposes_only_a_safe_workspace_basename() {
    let root = tempfile::tempdir().unwrap();
    let host = schedules::tests::fixture(root.path());
    let receipt = json!({"requestId":"stop","generation":"g","state":"blocked","hostBlocked":true,"projects":[],
        "blocker":{"method":"project.ensure","projectId":"project","blockerRequestId":"original","generation":"old","stage":"dispatchStarted"}});
    host.write_operation(
        "stop",
        &Operation {
            digest: "fixture".into(),
            receipt: receipt.clone(),
            evidence: Value::Null,
        },
    )
    .unwrap();
    let project = || {
        host.project_stop_diagnostic("host.stop", receipt.clone())
            .unwrap()["stopDiagnostic"]
            .clone()
    };
    assert_eq!(project()["projectLabel"], "workspace");
    host.slots
        .borrow_mut()
        .get_mut("project")
        .unwrap()
        .registration
        .workspace = root.path().join("untrusted name");
    assert!(project().get("projectLabel").is_none());
}
