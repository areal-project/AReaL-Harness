//! 只按原身份读取已发布的项目及操作回执。中断的交接不补写、不解锁。
use super::*;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Publication {
    version: u32,
    source_digest: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_id: Option<String>,
}

impl WorkbenchOwner {
    pub(super) fn source_digest(&self, r: &Record) -> Result<String> {
        Ok(storage::digest(&serde_json::to_vec(&json!({
            "source":r.source,"sourceId":r.source_id,"manifestDigest":r.manifest_digest,
            "bindings":r.bindings,"originals":r.originals,"secrets":r.secrets,
        }))?))
    }

    pub(super) fn source_ready(&self, r: &Record) -> Result<bool> {
        if r.phase == Phase::Registered || self.committed(r)?.is_some() {
            return Ok(true);
        }
        let publication: Option<Publication> =
            storage::read_json(&self.directory(&r.request_id)?.join("source-published.json"))?;
        let Some(publication) = publication else {
            return Ok(false);
        };
        ensure!(
            publication.version == 1
                && publication.source_digest == self.source_digest(r)?
                && publication.project_id.is_none(),
            "source publication identity changed"
        );
        Ok(true)
    }

    pub(super) fn project_ready(&self, r: &Record, binding: &Binding) -> Result<bool> {
        if self.committed(r)?.is_some() {
            return Ok(true);
        }
        if !self.source_ready(r)? {
            return Ok(false);
        }
        let publication: Option<Publication> = storage::read_json(
            &self
                .directory(&r.request_id)?
                .join("projects")
                .join(format!("{}.json", binding.alias.project_id)),
        )?;
        let Some(publication) = publication else {
            return Ok(false);
        };
        ensure!(
            publication.version == 1
                && publication.source_digest == self.source_digest(r)?
                && publication.project_id.as_deref() == Some(binding.project_id.as_str()),
            "project publication identity changed"
        );
        Ok(true)
    }
    pub(super) fn result(&self, r: &Record) -> Result<Value> {
        if let Some(commit) = self.committed(r)? {
            return Ok(
                json!({"kind":"ready","requestId":r.request_id,"migrationId":r.request_id,"phase":"committed","receipt":commit.receipt,"pendingSecrets":[]}),
            );
        }
        let secrets: Vec<_> = r
            .secrets
            .iter()
            .filter(|s| {
                !r.vault_receipts.iter().any(|receipt| {
                    receipt.slot == s.slot
                        && receipt.source_digest == s.source_digest
                        && Self::secret_ready(r, receipt)
                })
            })
            .map(|secret| {
                let mut value = serde_json::to_value(secret).expect("serializable secret manifest");
                value["requestId"] = json!(
                    r.vault_receipts
                        .iter()
                        .find(|receipt| receipt.slot == secret.slot
                            && receipt.source_digest == secret.source_digest)
                        .map(|receipt| receipt.request_id.as_str())
                        .unwrap_or(&secret.entry_id)
                );
                value
            })
            .collect();
        Ok(
            // 过渡：到 0.2.0 删。只读投影原请求的未决状态。
            json!({"kind":if r.blockers.iter().any(|blocker| blocker["code"] == "legacyPending") {"legacyPending"}else{"blocked"},"requestId":r.request_id,"migrationId":r.request_id,"sourceId":r.source_id,"phase":r.phase,"blockers":r.blockers,"pendingSecrets":secrets,"bindings":r.bindings,"manifestDigest":r.manifest_digest,"sourcePublished":self.source_ready(r)?}),
        )
    }
    pub(super) fn committed(&self, r: &Record) -> Result<Option<Commit>> {
        let commit: Option<Commit> =
            storage::read_json(&self.directory(&r.request_id)?.join("committed.json"))?;
        if let Some(commit) = &commit {
            ensure!(
                commit.bundle_digest == self.bundle_digest(r)?,
                "import commit digest mismatch"
            );
        }
        Ok(commit)
    }
    pub(super) fn bundle_digest(&self, r: &Record) -> Result<String> {
        let mut bundle = json!({"source":r.source,"sourceId":r.source_id,"manifestDigest":r.manifest_digest,"bindings":r.bindings,"vaultReceipts":r.vault_receipts,"fences":r.fences});
        if !r.prior_boot_adoptions.is_empty() {
            bundle["priorBootAdoptions"] = serde_json::to_value(&r.prior_boot_adoptions)?;
        }
        Ok(storage::digest(&serde_json::to_vec(&bundle)?))
    }
    pub fn operation(&self, id: &str) -> Result<Option<Value>> {
        for r in self.records()? {
            if let Some(operation) = r.registration_receipt(id) {
                return Ok(Some(operation));
            }
            if let Some(operation) = self.retirement_operation(&r, id)? {
                return Ok(Some(operation));
            }
            if r.request_id == id || r.request_aliases.iter().any(|alias| alias == id) {
                return Ok(Some(
                    json!({"requestId":id,"method":"gui.import","state":if self.committed(&r)?.is_some(){"completed"}else{"acceptedPending"},"result":self.result(&r)?}),
                ));
            }
            if let Some(index) = r.vault_receipts.iter().position(|v| v.request_id == id) {
                if crate::workbench_cutover::owner(&self.home)?
                    .is_some_and(|(old, _)| old == r.source_id)
                    && let Some(receipt) = vault::Vault::operation_offline(&self.home, id)?
                {
                    return Ok(Some(receipt));
                }
                let receipt = &r.vault_receipts[index];
                return Ok(Some(
                    json!({"requestId":id,"method":"gui.importSecret","state":receipt.state,"result":receipt}),
                ));
            }
        }
        Ok(None)
    }
    pub(super) fn fence_bytes(&self, r: &Record, file: &OriginalFile) -> Result<Vec<u8>> {
        let backup_id = match &file.original {
            Original::Absent => None,
            Original::Bytes { backup_id, .. } => Some(backup_id),
        };
        // 过渡：到 0.2.0 删。接管 Relay 必须核对原哨兵的精确字节。
        Ok(format!("{FENCE}{}\n",serde_json::to_string(&json!({"migrationId":r.request_id,"backupId":backup_id,"restore":"Use Host import recovery; do not restore legacy writers."}))?).into_bytes())
    }
    pub(super) fn original_json(&self, r: &Record, name: &str) -> Result<Option<Value>> {
        let file = r
            .originals
            .iter()
            .find(|f| f.relative_name == name)
            .context("missing manifest role")?;
        match &file.original {
            Original::Absent => Ok(None),
            Original::Bytes {
                backup_id, sha256, ..
            } => {
                let bytes = storage::read_bytes(
                    &self
                        .directory(&r.request_id)?
                        .join("backups")
                        .join(format!("{backup_id}.bytes")),
                )?
                .context("missing backup")?;
                ensure!(storage::digest(&bytes) == *sha256, "backup digest mismatch");
                Ok(Some(serde_json::from_slice(&bytes)?))
            }
        }
    }
}

impl Record {
    fn registration_receipt(&self, id: &str) -> Option<Value> {
        (self.phase == Phase::Registered && self.request_id == id).then(|| json!({"requestId":id,"method":"gui.registerSource","state":"completed","result":{"sourceId":self.source_id}}))
    }
}
