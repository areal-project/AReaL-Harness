use super::{
    tests::{expected, receipt},
    *,
};
use proptest::{
    prelude::*,
    test_runner::{FileFailurePersistence, RngAlgorithm, RngSeed},
};

fn config(path: &'static str) -> ProptestConfig {
    let mut config = ProptestConfig {
        cases: 128,
        max_shrink_iters: 256,
        rng_algorithm: RngAlgorithm::ChaCha,
        rng_seed: RngSeed::Fixed(63001),
        failure_persistence: None,
        ..ProptestConfig::default()
    };
    // 本地保留缩减种子，稳定反例写成命名测试。CI 不写回工作树。
    if std::env::var_os("CI").is_none() {
        config.failure_persistence = Some(Box::new(FileFailurePersistence::Direct(path)));
    }
    config
}

proptest! {
    #![proptest_config(config("proptest-regressions/submissions/receipt.txt"))]
    #[test]
    fn only_one_original_receipt_can_settle(
        strict in any::<bool>(), failed in any::<bool>(), n in any::<u16>(),
        faults in prop::collection::vec(prop::sample::select(vec![
            "/operation/requestId", "/operation/method", "/operation/target/threadId",
            "/identity", "/digest",
        ]), 0..=6),
        copies in 0usize..=2, position in 0usize..=6,
    ) {
        let mut expected = expected();
        expected.strict = strict;
        let mut original = receipt();
        for (field, id) in [("requestId", format!("r{n}")), ("threadId", format!("t{n}"))] {
            expected.params[field] = json!(id);
            original[field] = json!(id);
        }
        original["operation"]["requestId"] = original["requestId"].clone();
        original["operation"]["target"]["threadId"] = original["threadId"].clone();
        if failed {
            original["status"] = json!("failed");
        }
        let mut rows: Vec<_> = faults.iter().map(|path| {
            let mut row = original.clone();
            *row.pointer_mut(path).unwrap() = json!("other");
            row
        }).collect();
        for _ in 0..copies {
            rows.insert(position.min(rows.len()), original.clone());
        }
        original["accepted"] = json!(true);
        let wanted = (copies == 1).then_some(original);
        for _ in 0..2 {
            let got = reconcile(&expected, &json!({"data":rows}), &Value::Null, None);
            prop_assert_eq!(got.as_ref(), wanted.as_ref());
            rows.reverse();
        }
    }
}

pub(super) fn creation_proof(n: u16) -> (ExpectedSubmission, Value, Value) {
    let instance = |i: u32| format!("00000000-0000-4000-8000-{i:012x}");
    let old = u32::from(n) * 2;
    let mut binding = json!({"identity":"owner","journalEpoch":"baef631d-61ec-44ca-91df-54d175d9cf35",
        "coreInstanceId":instance(old)});
    let expected = ExpectedSubmission {
        method: "areal/thread/start".into(),
        params: json!({"requestId":format!("r{n}"),"creationAdmission":binding}),
        operation: None,
        identity: Some("owner".into()),
        digest: None,
        strict: false,
    };
    let mut proof = binding.clone();
    proof["method"] = json!("areal/thread/start");
    proof["status"] = json!("notAdmitted");
    proof["requestId"] = expected.params["requestId"].clone();
    binding["coreInstanceId"] = json!(instance(old + 1));
    (
        expected,
        json!({"data":[],"creationAdmission":proof}),
        binding,
    )
}

proptest! {
    #![proptest_config(config("proptest-regressions/submissions/proof.txt"))]
    #[test]
    fn negative_proof_requires_retired_generation(
        n in any::<u16>(),
        fault in prop::sample::select(vec![
            "missing current instance", "same instance", "current identity", "current epoch",
            "identity", "journalEpoch", "coreInstanceId", "requestId", "method", "status",
            "foreign row", "missing data",
        ]),
    ) {
        let (expected, mut result, mut current) = creation_proof(n);
        let rejected = reconcile(&expected, &result, &current, None).unwrap();
        prop_assert_eq!(&rejected["requestId"], &expected.params["requestId"]);
        prop_assert_eq!(&rejected["status"], "failed");
        prop_assert_eq!(&rejected["accepted"], false);
        prop_assert_eq!(&rejected["error"]["data"]["reason"], "NOT_ADMITTED");
        let proof = &mut result["creationAdmission"];
        match fault {
            "missing current instance" => { current.as_object_mut().unwrap().remove("coreInstanceId"); }
            "same instance" => current["coreInstanceId"] = proof["coreInstanceId"].clone(),
            "current identity" => current["identity"] = json!("other"),
            "current epoch" => current["journalEpoch"] = current["coreInstanceId"].clone(),
            "foreign row" => result["data"] = json!([receipt()]),
            "missing data" => { result.as_object_mut().unwrap().remove("data"); }
            "status" => proof["status"] = json!("unconfirmed"),
            "method" => proof["method"] = json!("areal/task/create"),
            field => proof[field] = json!("other"),
        }
        prop_assert_eq!(reconcile(&expected, &result, &current, None), None);
    }
}

#[test]
fn malformed_current_instance_cannot_prove_retirement() {
    let (expected, result, mut current) = creation_proof(5);
    current.as_object_mut().unwrap().remove("coreInstanceId");
    assert_eq!(reconcile(&expected, &result, &current, None), None);
    for id in [
        Value::Null,
        json!(42),
        json!(""),
        json!("  "),
        json!("garbage"),
        json!("00000000-0000-4000-8000-00000000000z"),
        json!("00000000-0000-4000-8000-00000000000A"),
    ] {
        current["coreInstanceId"] = id;
        assert_eq!(
            reconcile(&expected, &result, &current, None),
            None,
            "{current}"
        );
    }
}

#[test]
fn proof_cannot_override_bound_owner_or_operation() {
    let (mut expected, result, current) = creation_proof(0);
    expected.identity = Some("other".into());
    assert_eq!(reconcile(&expected, &result, &current, None), None);
    expected.identity = None;
    let operation = expected.operation();
    for field in ["requestId", "method"] {
        let mut changed = operation.clone();
        changed[field] = json!("other");
        expected.operation = Some(changed);
        assert_eq!(
            reconcile(&expected, &result, &current, None),
            None,
            "{field}"
        );
    }
}

#[test]
fn proof_must_name_the_original_method() {
    let (expected, mut result, current) = creation_proof(0);
    result["creationAdmission"]
        .as_object_mut()
        .unwrap()
        .remove("method");
    assert_eq!(reconcile(&expected, &result, &current, None), None);
    result["creationAdmission"]["method"] = json!("areal/task/create");
    assert_eq!(reconcile(&expected, &result, &current, None), None);
}

#[test]
fn matching_absences_do_not_bind_the_original_request() {
    for field in ["journalEpoch", "coreInstanceId", "identity", "requestId"] {
        let (mut expected, mut result, mut current) = creation_proof(0);
        let original = if field == "requestId" {
            &mut expected.params
        } else {
            &mut expected.params["creationAdmission"]
        };
        original.as_object_mut().unwrap().remove(field);
        result["creationAdmission"]
            .as_object_mut()
            .unwrap()
            .remove(field);
        if field != "coreInstanceId" {
            current.as_object_mut().unwrap().remove(field);
        }
        assert_eq!(
            reconcile(&expected, &result, &current, None),
            None,
            "{field}"
        );
    }
}

#[test]
fn unique_creation_receipt_overrides_negative_proof_but_duplicates_do_not() {
    let (expected, mut result, current) = creation_proof(0);
    let row = json!({"method":expected.method,"requestId":"r0","identity":"owner",
        "threadId":"t","status":"completed","operation":{"method":expected.method,
        "requestId":"r0","target":{"kind":"thread","threadId":"t"}}});
    result["data"] = json!([row]);
    let accepted = reconcile(&expected, &result, &current, None).unwrap();
    assert_eq!(accepted["accepted"], true);
    assert_eq!(accepted["threadId"], "t");
    result["data"] = json!([row, row]);
    assert_eq!(reconcile(&expected, &result, &current, None), None);
}

#[test]
fn only_loose_receipts_can_fall_back_to_outer_fields_or_scope() {
    let mut expected = expected();
    for field in ["method", "requestId"] {
        let mut row = receipt();
        row["operation"].as_object_mut().unwrap().remove(field);
        let result = json!({"data":[row]});
        expected.strict = false;
        assert!(reconcile(&expected, &result, &Value::Null, None).is_some());
        expected.strict = true;
        assert_eq!(
            reconcile(&expected, &result, &Value::Null, None),
            None,
            "{field}"
        );
    }
    let mut row = receipt();
    row["threadId"] = json!("other");
    assert_eq!(
        reconcile(&expected, &json!({"data":[row]}), &Value::Null, None),
        None
    );
    row.as_object_mut().unwrap().remove("threadId");
    row.as_object_mut().unwrap().remove("operation");
    let result = json!({"data":[row]});
    assert_eq!(reconcile(&expected, &result, &Value::Null, Some("t")), None);
    expected.strict = false;
    assert!(reconcile(&expected, &result, &Value::Null, Some("t")).is_some());
    assert_eq!(
        reconcile(&expected, &result, &Value::Null, Some("other")),
        None
    );
}
