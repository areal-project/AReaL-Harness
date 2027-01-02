//! 来源范围的 Vault 种子、凭据引用与退役证明。绝不改写历史文件或替换当前槽。
use super::*;
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Site {
    Source,
    Backup,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Target {
    site: Site,
    relative_name: String,
    backup_id: String,
    before_digest: String,
    after_digest: String,
    byte_length: u64,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Item {
    target: Target,
    derived_from_original: bool,
    applied: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Plan {
    request_id: String,
    migration_id: String,
    source_id: String,
    manifest_digest: String,
    committed_bundle_digest: String,
    plan_id: String,
    completed: bool,
    items: Vec<Item>,
}
impl Plan {
    fn progress(&self) -> Value {
        json!({"requestId":self.request_id,"migrationId":self.migration_id,"planId":self.plan_id,"state":if self.completed {"completed"} else {"applying"},"next":null})
    }
}
impl WorkbenchOwner {
    pub(crate) fn source_credential_metadata(&self, source: &str) -> Result<Value> {
        if self.native_owner()?.as_deref() == Some(source) {
            return Ok(
                json!({"references":self.vault.provider_references(source)?,"migratedConfigPaths":[]}),
            );
        }
        let record = self.profile_source(&self.source_profile(source)?)?;
        self.credential_metadata(&record)
    }

    pub(super) fn credential_metadata(&self, record: &Record) -> Result<Value> {
        let mut references = self.vault.provider_references(&record.source_id)?;
        for secret in &record.secrets {
            if let vault::Slot::ProviderCredential { reference, .. } = &secret.slot {
                references.insert(reference.clone());
            }
        }
        if record.phase == Phase::Registered {
            return Ok(json!({"references":references,"migratedConfigPaths":[]}));
        }
        let plan = self.retirement_plan(&record.request_id)?;
        let mut result = json!({"references":references,"migratedConfigPaths":[]});
        for name in ["provider-credentials.json", "providers.json"] {
            let file = record
                .originals
                .iter()
                .find(|f| f.relative_name == name)
                .context("missing credential manifest")?;
            let Original::Bytes {
                backup_id, sha256, ..
            } = &file.original
            else {
                continue;
            };
            let bytes = storage::read_bytes(
                &self
                    .directory(&record.request_id)?
                    .join("backups")
                    .join(format!("{backup_id}.bytes")),
            )?
            .context("missing credential metadata backup")?;
            let digest = storage::digest(&bytes);
            let retired = plan
                .as_ref()
                .and_then(|p| {
                    p.items.iter().find(|item| {
                        item.target.site == Site::Backup
                            && item.target.backup_id == *backup_id
                            && item.target.before_digest == *sha256
                    })
                })
                .is_some_and(|item| item.target.after_digest == digest);
            ensure!(
                digest == *sha256 || retired,
                "credential metadata backup digest mismatch"
            );
            let mut value: Value = serde_json::from_slice(&bytes)?;
            if name == "provider-credentials.json" {
                result["migratedConfigPaths"] = value.get("migrated").cloned().unwrap_or(json!([]));
                continue;
            }
            if let Some(providers) = value.get_mut("data").and_then(Value::as_array_mut) {
                for provider in providers {
                    if let Some(object) = provider.as_object_mut() {
                        object.remove("secret");
                        object.remove("apiKeyEnv");
                        if let Some(id) = object.get("id").and_then(Value::as_str) {
                            let reference = format!("AREAL_CREDENTIAL_{id}");
                            if record.secrets.iter().any(|secret| secret.relative_name == name
                                && matches!(&secret.slot, vault::Slot::ProviderCredential { reference: r, .. } if *r == reference)) {
                                object.insert("apiKeyEnv".into(), json!(reference));
                            }
                        }
                    }
                }
            }
            // 过渡：到 0.2.0 删。已发布的配置只返回非秘密字段。
            result["legacyProviders"] = value;
        }
        Ok(result)
    }
    fn retirement_path(&self, request: &str) -> Result<PathBuf> {
        Ok(self.directory(request)?.join("retirement.json"))
    }
    fn retirement_plan(&self, request: &str) -> Result<Option<Plan>> {
        storage::read_json(&self.retirement_path(request)?)
    }
    pub fn retirement_status(&self, request: &str) -> Result<Value> {
        Ok(self
            .retirement_plan(request)?
            .map(|plan| plan.progress())
            .unwrap_or(Value::Null))
    }
    pub(super) fn retirement_operation(
        &self,
        record: &Record,
        request: &str,
    ) -> Result<Option<Value>> {
        Ok(self.retirement_plan(&record.request_id)?.filter(|plan| plan.request_id == request).map(|plan| json!({"requestId":request,"method":"gui.retirementPrepare","state":if plan.completed {"completed"} else {"acceptedPending"},"result":plan.progress()})))
    }
    pub(super) fn secret_ready(record: &Record, receipt: &vault::Receipt) -> bool {
        receipt.state == "completed"
            && (receipt.slot != vault::Slot::RemoteIdentity
                || record.verified_remote_entry.as_deref() == Some(receipt.entry_id.as_str()))
    }
    pub(crate) fn subscription_retired(&self, source_id: &str, migration_id: &str) -> Result<()> {
        wire::request_id(source_id)?;
        if self.committed_owner()?.as_deref() == Some(source_id) {
            ensure!(
                self.source_migration_id(source_id)? == migration_id,
                "sourceNotFound"
            );
            if source_id == migration_id {
                return Ok(());
            }
            let record = self.read(migration_id)?;
            ensure!(
                crate::workbench_cutover::owner(&self.home)?
                    .is_some_and(|(old, new)| old == record.source_id && new == source_id)
                    && self.source_ready(&record)?,
                "sourceNotFound"
            );
            ensure!(
                record.phase == Phase::Registered
                    || self.retirement_status(migration_id)?["state"] == "completed",
                "migrationPending"
            );
            return Ok(());
        }
        let record = self.read(migration_id)?;
        ensure!(
            record.source_id == source_id && self.source_ready(&record)?,
            error(
                "sourceNotFound",
                "subscription source does not match committed migration"
            )
        );
        ensure!(
            record.phase == Phase::Registered
                || self.retirement_status(migration_id)?["state"] == "completed",
            // 过渡：到 0.2.0 删。原来源未退役时不能接管订阅。
            error("legacyPending", "legacy source retirement is incomplete")
        );
        Ok(())
    }
    pub fn remote_seed(&self) -> Result<Option<(String, String, Vec<String>)>> {
        let selected = crate::remote_state::RemoteState::selected_source(&self.home)?;
        let mapping = crate::workbench_cutover::owner(&self.home)?;
        let mut pending = false;
        for r in self.records()? {
            let owner = mapping
                .as_ref()
                .filter(|(old, _)| *old == r.source_id)
                .map_or(&r.source_id, |(_, new)| new);
            if selected.as_ref().is_some_and(|source| source != owner)
                || selected.is_none()
                    && mapping.as_ref().is_some_and(|(old, _)| *old != r.source_id)
            {
                continue;
            }
            let committed = self.committed(&r)?.is_some();
            if self.source_ready(&r)?
                && r.secrets
                    .iter()
                    .any(|secret| secret.slot == vault::Slot::RemoteIdentity)
            {
                pending |= !r.vault_receipts.iter().any(|receipt| {
                    receipt.slot == vault::Slot::RemoteIdentity
                        && (committed || Self::secret_ready(&r, receipt))
                });
            }
            if self.source_ready(&r)?
                && let Some(receipt) = r.vault_receipts.iter().find(|v| {
                    v.slot == vault::Slot::RemoteIdentity
                        && (committed || Self::secret_ready(&r, v))
                })
            {
                return Ok(Some((
                    owner.clone(),
                    receipt.entry_id.clone(),
                    r.bindings
                        .iter()
                        .map(|b| b.alias.project_id.clone())
                        .collect(),
                )));
            }
        }
        ensure!(
            !pending,
            error(
                "migrationPending",
                "Remote identity migration is not complete"
            )
        );
        Ok(None)
    }
    /// 尚未物化的迁移槽也持有密文；全库恢复必须核对这些引用。
    pub(crate) fn reset_seeds(&self) -> Result<Vec<vault::Receipt>> {
        self.inventory_seeds()?.collect()
    }
    pub(crate) fn inventory_seeds(&self) -> Result<impl Iterator<Item = Result<vault::Receipt>>> {
        Ok(self.scan_records()?.flat_map(|record| match record {
            Ok(record) => record
                .vault_receipts
                .into_iter()
                .map(|receipt| {
                    // 旧导入写者已移除。全库重置只归档未决条目，不把回执提升为已完成。
                    ensure!(
                        matches!(receipt.state.as_str(), "completed" | "acceptedPending"),
                        error("operationPending", "unrecognized credential import state")
                    );
                    Ok(receipt)
                })
                .collect::<Vec<_>>(),
            Err(cause) => vec![Err(cause)],
        }))
    }
    pub fn vault_seed(&self, slot: &vault::Slot) -> Result<Option<vault::Receipt>> {
        let source = slot.source_id()?;
        if self.native_owner()?.as_deref() == Some(source) {
            return Ok(None);
        }
        // 切换后旧种子仅作审计，不能覆盖新槽上已物化的撤销。
        if let Some((old, new)) = crate::workbench_cutover::owner(&self.home)? {
            if source == new {
                return Ok(None);
            }
            ensure!(
                source != old,
                error("sourceNotFound", "credential owner retired")
            );
        }
        for record in self.records()? {
            if record.source_id == source && self.source_ready(&record)? {
                let receipt = record
                    .vault_receipts
                    .iter()
                    .find(|receipt| receipt.slot == *slot && receipt.state == "completed")
                    .cloned();
                ensure!(
                    !record.secrets.iter().any(|secret| secret.slot == *slot
                        && !record.vault_receipts.iter().any(|entry| entry.slot == *slot
                            && entry.source_digest == secret.source_digest
                            && entry.state == "completed")),
                    error(
                        "migrationPending",
                        "credential slot migration is not complete"
                    )
                );
                return Ok(receipt);
            }
        }
        Err(error("sourceNotFound", "vault source is not published"))
    }
    fn explicit_project_source(&self, project: &ProjectRegistration) -> Result<Option<String>> {
        for r in self.records()? {
            if r.bindings
                .iter()
                .any(|b| b.project_id == project.project_id)
                && self.source_ready(&r)?
            {
                return Ok(Some(r.source_id));
            }
        }
        Ok(None)
    }
    pub fn credential_source(&self, project: &ProjectRegistration) -> Result<Option<String>> {
        if matches!(project.source, ProjectSource::Gui { .. })
            && let Some(owner) = self.native_owner()?
            && self.home.join("host/cutover-v2.json").try_exists()?
        {
            return Ok(Some(owner));
        }
        if self.committed_owner()?.is_some() {
            return Ok(None);
        }
        if let Some(source) = self.explicit_project_source(project)? {
            return Ok(Some(source));
        }
        if let ProjectSource::Gui { profile, .. } = &project.source {
            return Ok(Some(self.profile_source(profile)?.source_id));
        }
        Ok(None)
    }
    pub fn shared_credential_source(
        &self,
        project: &ProjectRegistration,
        shared: bool,
    ) -> Result<Option<String>> {
        if !shared && matches!(project.source, ProjectSource::Cli) {
            return Ok(None);
        }
        if let Some(source) = self.credential_source(project)? {
            return Ok(Some(source));
        }
        self.fallback_credential_source(project, shared)
    }
    // 目录和管理操作只对相同的已发布来源生效。默认 provider 域不授予插件或订阅权限。
    pub(crate) fn project_uses_source(
        &self,
        project: &ProjectRegistration,
        shared: bool,
        source: &str,
    ) -> Result<bool> {
        if !shared && !matches!(project.source, ProjectSource::Gui { .. }) {
            return Ok(false);
        }
        if self.native_owner()?.as_deref() == Some(source) {
            return Ok(true);
        }
        if self.committed_owner()?.is_some() {
            return Ok(false);
        }
        if let Some(bound) = self.explicit_project_source(project)? {
            return Ok(bound == source);
        }
        // 目录只验证当前来源，其他 Profile 尚未完成导入不影响本来源。
        if let ProjectSource::Gui { profile, .. } = &project.source {
            return Ok(*profile == self.source_profile(source)?);
        }
        Ok(self.fallback_credential_source(project, shared)?.as_deref() == Some(source))
    }
    pub(crate) fn fallback_credential_source(
        &self,
        project: &ProjectRegistration,
        shared: bool,
    ) -> Result<Option<String>> {
        if !shared || !matches!(project.source, ProjectSource::Cli) {
            return Ok(None);
        }
        if let Some(owner) = self.native_owner()? {
            return Ok(Some(owner));
        }
        let sources = self.ready_sources()?;
        Ok(if sources.len() == 1 {
            sources.into_iter().next()
        } else {
            None
        })
    }
    pub(super) fn ready_sources(&self) -> Result<BTreeSet<String>> {
        if let Some(owner) = self.committed_owner()? {
            return Ok(BTreeSet::from([owner]));
        }
        let mut sources = BTreeSet::new();
        for record in self.records()? {
            if self.source_ready(&record)? {
                sources.insert(record.source_id);
            }
        }
        Ok(sources)
    }
    pub async fn credential_for_source_async(
        &self,
        source_id: &str,
        reference: &str,
    ) -> Result<Option<String>> {
        if !reference.starts_with("AREAL_CREDENTIAL_") {
            return Ok(None);
        }
        let subscription = reference == "AREAL_CREDENTIAL_areal_openai";
        let owner = crate::workbench_cutover::owner(&self.home)?;
        let source = owner
            .as_ref()
            .filter(|(old, _)| old == source_id)
            .map_or(source_id, |(_, new)| new);
        let slot = vault::Slot::model(source, reference);
        // 启动和计划没有交互授权意图。仅由显式的桌面授权操作触发系统提示。
        let result = self
            .vault
            .dispatch_async(
                "vault.read",
                json!({"slot":slot,"interactionAllowed":false}),
                "",
                self,
            )
            .await?;
        let value = if subscription {
            &result["value"]["token"]
        } else {
            &result["value"]
        };
        Ok(value.as_str().map(str::to_owned))
    }
}
