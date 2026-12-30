//! 供应商保存只核对原凭据事务，不从查询重放写入或提交配置。
use super::*;

pub(super) fn binding(owner: &str, target: &str, receipt: &Value) -> Value {
    let identity = json!([
        owner,
        target,
        receipt["requestId"],
        receipt["slot"],
        receipt["entryId"],
        receipt["previousRevision"]
    ]);
    json!({"catalogRevision":target,"binding":storage::digest(identity.to_string().as_bytes())})
}

impl Vault {
    pub(crate) async fn replace_provider(
        &self,
        command: &str,
        slot: Slot,
        key: String,
        owner: &str,
        target: &str,
        registry: &WorkbenchOwner,
    ) -> Result<Value> {
        wire::request_id(command)?;
        ensure!(
            matches!(slot, Slot::ProviderCredential { .. }),
            "invalid provider slot"
        );
        let seed = registry.vault_seed(&slot)?;
        let params = json!({"requestId":command,"slot":slot});
        let input = Replace {
            request_id: command.into(),
            expected_generation: String::new(),
            expected_revision: 0,
            slot,
            value: Value::String(key),
        };
        let owner = owner.to_owned();
        let target = target.to_owned();
        self.run(params, move |worker| {
            worker.replace_seed(input, seed, false, Some((&owner, &target)))
        })
        .await
    }

    pub(super) fn provider_write_rejected(&self, entry: &str, cause: &anyhow::Error) -> bool {
        // 新 UUID 只写一个不可变文件。写后同步或读回失败不能仅凭 storageLocked 认定未写入。
        if cause
            .downcast_ref::<wire::Error>()
            .is_some_and(|e| e.code == "outcomeUnknown")
        {
            return false;
        }
        #[cfg(test)]
        if self.isolated_files {
            return matches!(self.path(entry).try_exists(), Ok(false));
        }
        #[cfg(target_os = "macos")]
        let path = crate::credential_io::sealed_path(&self.home, entry);
        #[cfg(not(target_os = "macos"))]
        let path = self.path(entry);
        matches!(path.try_exists(), Ok(false))
    }

    pub(crate) async fn provider_save_receipt(
        &self,
        id: &str,
        owner: &str,
    ) -> Result<Option<Value>> {
        let Some(original) = Self::operation_offline(&self.home, id)? else {
            return Ok(None);
        };
        let Some(target) = original["providerSave"]["catalogRevision"].as_str() else {
            return Ok(None);
        };
        let slot: Slot = serde_json::from_value(original["slot"].clone())?;
        let Some(entry) = original["entryId"]
            .as_str()
            .filter(|entry| wire::request_id(entry).is_ok())
        else {
            return Ok(None);
        };
        if original["requestId"] != id
            || original["method"] != "vault.replace"
            || original["previousRevision"] != 0
            || !slot.is_valid_identity()
            || !matches!(&slot, Slot::ProviderCredential {reference, ..} if reference == &format!("AREAL_CREDENTIAL_{}", id.replace('-',"")))
            || original["providerSave"] != binding(owner, target, &original)
            || self.slot_in_flight(&slot)
        {
            return Ok(None);
        }
        let entry = entry.to_owned();
        let id = id.to_owned();
        self.run(json!({"slot":slot}), move |worker| {
            let Some(mut state) = worker.stored_state(&slot)? else {
                return Ok(None);
            };
            if Self::operation_offline(&worker.home, &id)?.as_ref() != Some(&original) {
                return Ok(None);
            }
            let empty = state.revision == 0 && state.entry_id.is_none() && state.receipt.is_none();
            match original["state"].as_str() {
                Some("blocked")
                    if empty
                        && original.get("revision").is_none()
                        && original["error"]["code"].is_string() =>
                {
                    Ok(Some(original))
                }
                Some("acceptedPending") if empty && original.get("revision").is_none() => {
                    worker.without_interaction(|vault| {
                        vault.recover_pending(&mut state, original, entry)
                    })?;
                    Self::operation_offline(&worker.home, &id)
                }
                Some("completed")
                    if original["revision"] == 1
                        && state.revision == 1
                        && state.entry_id.as_ref() == Some(&entry)
                        && state.receipt.as_ref() == Some(&original) =>
                {
                    Ok(Some(original))
                }
                _ => Ok(None),
            }
        })
        .await
    }
}
