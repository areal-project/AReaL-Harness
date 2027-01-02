//! A receipt is consulted only for its original request. Remember observed keys
//! so disappearance cannot silently turn an unknown result into a new request.
use super::*;
use std::path::Path;

#[derive(Default)]
pub(super) struct Recovery {
    pub(super) lease: std::sync::Weak<std::fs::File>,
    observed: RefCell<BTreeSet<String>>,
}
impl Recovery {
    pub(super) fn new(lease: &Arc<std::fs::File>) -> Self {
        Self {
            lease: Arc::downgrade(lease),
            ..Default::default()
        }
    }
    pub(super) fn remember(&self, id: &str) {
        self.observed.borrow_mut().insert(id.to_owned());
    }
}

pub(super) fn stop_pointer(home: &Path, allow_quarantine: bool) -> Result<Option<Value>> {
    if areal_local_service::inventory::tracked(home)? {
        return Ok(None);
    }
    let path = home.join("host/stop.json");
    match storage::read_optional::<Value>(&path) {
        Ok(None) => return Ok(None),
        Ok(Some(pointer)) if valid_stop_pointer(&pointer) => return Ok(Some(pointer)),
        Ok(Some(_)) => {}
        Err(err) if err.is::<serde_json::Error>() => {}
        Err(_) => return Err(error("readError", "unreadable stop pointer")),
    }
    ensure!(
        allow_quarantine,
        error("readError", "cannot verify managed stop intent")
    );
    storage::quarantine_corrupt_config(&path)
        .map_err(|_| error("readError", "cannot quarantine stop pointer"))?
        .ok_or_else(|| error("readError", "stop pointer changed"))?;
    crate::fault_events::record_and_log(
        "stopPointerCorrupt",
        "host.recovery",
        "stop",
        "stop.json",
        true,
    );
    Ok(None)
}

impl Host {
    pub(super) fn write_operation(&self, id: &str, op: &Operation) -> Result<()> {
        let path = wire::operation_path(&self.home, id);
        let stored;
        let op = if op.receipt["projects"].is_array()
            && areal_local_service::inventory::tracked(&self.home)?
        {
            let mut evidence = op.evidence.clone();
            evidence["stopTombstone"] = lifecycle_v2::tombstone(op)?;
            stored = Operation {
                digest: op.digest.clone(),
                receipt: op.receipt.clone(),
                evidence,
            };
            &stored
        } else {
            op
        };
        crate::records::write(&path, op)?;
        self.recovery.remember(id);
        Ok(())
    }
    pub(super) fn read_operation(&self, id: &str) -> Result<Option<Operation>> {
        let path = wire::operation_path(&self.home, id);
        let op: Option<Operation> = crate::records::optional(&path)
            .map_err(|_| error("readError", "unreadable operation"))?;
        if let Some(record) = &op {
            lifecycle_v2::validate(record)?;
            ensure!(
                record.receipt["requestId"] == id,
                error("readError", "foreign operation")
            );
            self.recovery.remember(id);
        } else {
            ensure!(
                !self.recovery.observed.borrow().contains(id),
                error("readError", "lost operation")
            );
        }
        Ok(op)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "current_thread")]
    async fn corrupt_legacy_stop_pointer_preserves_bytes_regardless_of_other_receipts() {
        for pending in [true, false] {
            let root = tempfile::tempdir().unwrap();
            let host = schedules::tests::fixture(root.path());
            let original = uuid::Uuid::new_v4().to_string();
            let record = Operation {
                digest: "fixture".into(),
                evidence: Value::Null,
                receipt: json!({"requestId":original,"method":"host.stop","projects":[],
                    "state":if pending {"acceptedPending"} else {"completed"}}),
            };
            host.write_operation(&original, &record).unwrap();
            let path = host.home.join("host/stop.json");
            storage::write_bytes(&path, b"{broken").unwrap();
            let request = uuid::Uuid::new_v4().to_string();
            let input=serde_json::from_value(json!({"requestId":request,"expectedGeneration":host.identity.generation,"strategy":"ifIdle"})).unwrap();
            stop_pointer(&host.home, true).unwrap();
            let result = host.stop_host(input).await;
            assert_eq!(
                host.read_operation(&original).unwrap().unwrap().receipt,
                record.receipt
            );
            assert_eq!(result.unwrap()["state"], "completed");
            assert_eq!(storage::read::<Value>(&path).unwrap()["requestId"], request);
            assert!(
                std::fs::read_dir(path.parent().unwrap())
                    .unwrap()
                    .flatten()
                    .any(|file| file
                        .file_name()
                        .to_string_lossy()
                        .starts_with("stop.json.corrupt.")
                        && std::fs::read(file.path()).unwrap() == b"{broken")
            );
            assert!(
                crate::fault_events::snapshot()
                    .iter()
                    .any(|e| e.code == "stopPointerCorrupt" && e.quarantined)
            );
        }
    }

    #[test]
    fn lost_unsettled_record_and_corrupt_row_only_fail_their_own_lookups() {
        for receipt in [
            json!({"method":"host.stop","requestId":"lost","state":"settlementIncomplete","projects":[],"localRelay":{"state":"settlementIncomplete"}}),
            json!({"method":"host.update","requestId":"lost","state":"acceptedPending"}),
            json!({"method":"host.update","requestId":"lost","state":"admissionUnknown"}),
        ] {
            let root = tempfile::tempdir().unwrap();
            let host = schedules::tests::fixture(root.path());
            let op = Operation {
                receipt,
                evidence: Value::Null,
                digest: "fixture".into(),
            };
            host.write_operation("lost", &op).unwrap();
            let path = wire::operation_path(&host.home, "lost");
            crate::records::fixture::remove(&path);
            let bad = wire::operation_path(&host.home, "bad");
            crate::records::fixture::seed(&bad, b"{broken", 0);
            for _ in 0..2 {
                assert!(host.read_operation("bad").is_err());
                assert!(host.read_operation("other").unwrap().is_none());
                assert_eq!(crate::records::fixture::read(&bad), b"{broken");
                assert!(
                    host.read_operation("lost")
                        .err()
                        .unwrap()
                        .to_string()
                        .contains("readError")
                );
            }
        }
    }
}
