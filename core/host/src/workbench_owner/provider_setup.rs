//! 默认域的每次轮换分配不可变引用。配置 rename 是唯一发布点，回执只记录非秘密证据。
use super::*;
use areal_config::{ConfigInputs, ModelProtocolConfig, models};
use areal_protocol::host::LocalSetupCommitParams as Commit;
use uuid::Uuid;

const PREFIX: &str = "AREAL_CREDENTIAL_SETUP_";

fn reference(id: &str) -> Result<String> {
    let uuid = Uuid::parse_str(id)
        .map_err(|_| error("invalidRequest", "canonical request UUID required"))?;
    ensure!(
        uuid.to_string() == id,
        error("invalidRequest", "canonical request UUID required")
    );
    Ok(format!("{PREFIX}{}", uuid.simple()))
}

pub(crate) fn setup_id(name: &str) -> Option<String> {
    let id = Uuid::parse_str(name.strip_prefix(PREFIX)?)
        .ok()?
        .to_string();
    (reference(&id).ok()? == name).then_some(id)
}

fn inputs(home: &Path) -> ConfigInputs {
    ConfigInputs {
        cwd: home.into(),
        homedir: home.parent().map(Path::to_path_buf),
        env: [("AREAL_HARNESS_HOME".into(), home.as_os_str().into())].into(),
        ..Default::default()
    }
}

fn domain(home: &Path) -> String {
    storage::digest(home.join("config.toml").as_os_str().as_encoded_bytes())
}

fn directory(home: &Path) -> PathBuf {
    home.join("host/provider-setups")
}

fn path(home: &Path, id: &str) -> Result<PathBuf> {
    reference(id)?;
    Ok(directory(home).join(format!("{id}.json")))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Binding {
    request_id: String,
    generation: String,
    config_id: String,
    provider_id: String,
    endpoint_digest: String,
    source_id: Option<String>,
    reference: String,
    slot_revision: u64,
    entry_id: Option<String>,
    previous_revision: String,
    config_revision: String,
    state: State,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum State {
    Preparing,
    Prepared,
    Completed,
    // 原操作已完成，保留回执和轮换版本，但该条目已被凭据重置撤销。
    Reset,
    Rejected(String),
}

impl Binding {
    fn load(home: &Path, id: &str) -> Result<Option<Self>> {
        let file = path(home, id)?;
        if !directory(home).try_exists()? {
            return Ok(None);
        }
        storage::check_private_dir(&directory(home))?;
        let Some(record) = storage::read_optional::<Self>(&file)? else {
            return Ok(None);
        };
        ensure!(
            record.request_id == id
                && record.config_id == domain(home)
                && record.reference == reference(id)?
                && record
                    .entry_id
                    .as_ref()
                    .is_none_or(|v| v == &entry_id(home, id))
                && (record.slot_revision > 0) == record.entry_id.is_some()
                && !record.generation.is_empty()
                && record.config_revision.len() == 64
                && record.previous_revision.len() == 64,
            "invalid provider publication"
        );
        Ok(Some(record))
    }
    fn save(&self, home: &Path) -> Result<()> {
        storage::write(&path(home, &self.request_id)?, self)
    }
    fn published(&self, doc: &models::ModelConfiguration) -> bool {
        // 后续编辑可能推进版本。只有本次请求独有的引用仍属于原供应商时才能补证发布。
        matches!(self.state, State::Completed | State::Reset)
            || (self.state == State::Prepared
                && (self.config_revision == doc.revision
                    || (self.entry_id.is_some()
                        && doc.data.iter().any(|p| {
                            p.id == self.provider_id
                                && p.api_key_env.as_deref() == Some(&self.reference)
                        }))))
    }
    fn receipt(&self, home: &Path) -> Value {
        let mut reply =
            json!({"requestId":self.request_id,"generation":self.generation,"state":"unknown"});
        if let State::Rejected(code) = &self.state {
            reply["state"] = json!("rejected");
            reply["code"] = json!(code);
        } else if matches!(self.state, State::Completed | State::Reset)
            || (self.state == State::Prepared
                && models::read(&inputs(home), &[]).is_ok_and(|v| self.published(&v)))
        {
            reply["state"] = json!("completed");
            reply["configRevision"] = json!(self.config_revision);
            reply["slotRevision"] = json!(self.slot_revision);
        }
        reply
    }
    fn reject(&mut self, home: &Path, vault: &vault::Vault, code: &str) -> Result<Value> {
        if let Some(entry) = &self.entry_id {
            vault.discard_setup_entry(entry)?;
        }
        self.state = State::Rejected(code.to_owned());
        self.save(home)?;
        Ok(self.receipt(home))
    }
    pub(crate) fn entry(&self) -> Option<&str> {
        self.entry_id.as_deref()
    }
    pub(crate) async fn read(&self, vault: &vault::Vault) -> Result<Value> {
        self.read_with_interaction(vault, false).await
    }
    pub(crate) async fn read_with_interaction(
        &self,
        vault: &vault::Vault,
        interaction_allowed: bool,
    ) -> Result<Value> {
        let entry = self.entry_id.clone().context("no provider slot")?;
        vault
            .run(json!({"entryId":entry}), move |worker| {
                let value = worker.read_credential(&entry, interaction_allowed)?;
                value
                    .filter(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
                    .ok_or_else(|| error("storageMissing", "provider credential is missing"))
            })
            .await
    }
}

// 独立命名空间，清理仅能指向此 home、此请求派生的准备项。
fn entry_id(home: &Path, id: &str) -> String {
    let digest = storage::digest(format!("provider-setup-v1:{}:{id}", domain(home)).as_bytes());
    Uuid::parse_str(&digest[..32]).unwrap().to_string()
}

#[cfg(target_os = "macos")]
pub(crate) fn setup_owns_entry(home: &Path, id: &str, entry: &str) -> bool {
    Binding::load(home, id).ok().flatten().is_some_and(|r| {
        r.entry_id.as_deref() == Some(entry)
            && !matches!(r.state, State::Rejected(_) | State::Reset)
    })
}

// 调用方已取得 Vault 重置独占权。只接纳可按请求和 home 复核的发布记录。
pub(crate) fn reset_candidates(home: &Path) -> Result<BTreeMap<String, String>> {
    inventory_candidates(home)?.collect()
}

pub(crate) fn inventory_candidates(
    home: &Path,
) -> Result<impl Iterator<Item = Result<(String, String)>>> {
    Ok(storage::json_records(&directory(home), false)?
        .into_iter()
        .filter_map(move |file| inventory_candidate(home, &file).transpose()))
}

fn inventory_candidate(home: &Path, file: &Path) -> Result<Option<(String, String)>> {
    let id = file
        .file_stem()
        .and_then(|s| s.to_str())
        .context("invalid setup record")?;
    let record = Binding::load(home, id)?.context("missing setup record")?;
    ensure!(
        !matches!(record.state, State::Preparing | State::Prepared),
        error("operationPending", "provider setup pending")
    );
    if record.state == State::Completed
        && let Some(entry) = record.entry_id
    {
        return Ok(Some((record.request_id, entry)));
    }
    Ok(None)
}

#[cfg(all(test, target_os = "macos"))]
pub(crate) fn migration_fixture(home: &Path, pending: bool) -> Result<(String, PathBuf)> {
    storage::private_dir(&directory(home))?;
    let id = Uuid::new_v4().to_string();
    let entry = entry_id(home, &id);
    Binding {
        request_id: id.clone(),
        generation: "fixture".into(),
        config_id: domain(home),
        provider_id: "fixture".into(),
        endpoint_digest: String::new(),
        source_id: None,
        reference: reference(&id)?,
        slot_revision: 1,
        entry_id: Some(entry.clone()),
        previous_revision: storage::digest(b"before"),
        config_revision: storage::digest(b"after"),
        state: if pending {
            State::Prepared
        } else {
            State::Completed
        },
    }
    .save(home)?;
    Ok((entry, path(home, &id)?))
}

pub(crate) fn revoke_for_reset(home: &Path, id: &str, entry: &str) -> Result<()> {
    let mut record = Binding::load(home, id)?.context("missing setup record")?;
    ensure!(
        record.entry() == Some(entry) && matches!(record.state, State::Completed | State::Reset),
        "reset setup changed"
    );
    if record.state == State::Completed {
        record.state = State::Reset;
        record.save(home)?;
    }
    Ok(())
}

fn conflict() -> anyhow::Error {
    error(
        "revisionConflict",
        "configuration or provider slot changed, refresh before saving",
    )
}

fn provider_revision(home: &Path, doc: &models::ModelConfiguration, provider: &str) -> Result<u64> {
    let Some(id) = doc
        .data
        .iter()
        .find(|p| p.id == provider)
        .and_then(|p| p.api_key_env.as_deref())
        .and_then(setup_id)
    else {
        return Ok(0);
    };
    let record = Binding::load(home, &id)?.ok_or_else(conflict)?;
    ensure!(
        record.published(doc) && record.provider_id == provider,
        conflict()
    );
    Ok(record.slot_revision)
}

pub fn setup_shared_config(home: &Path, config: &areal_config::ResolvedCoreConfig) -> Result<bool> {
    Ok(shared_config(
        &storage::canonical_pending(home)?,
        &storage::canonical_pending(&config.home)?,
        config.config_file.as_deref(),
    ))
}

/// 只读捕获用户确认时的两个版本。按规范路径计算配置 revision。
pub fn setup_versions(
    home: &Path,
    config: &areal_config::ResolvedCoreConfig,
    provider: &str,
) -> Result<(String, u64)> {
    let home = storage::canonical_pending(home)?;
    ensure!(
        setup_shared_config(&home, config)?,
        "setup requires the selected service home's shared config.toml"
    );
    let document = models::read(&inputs(&home), &[])?;
    let revision = provider_revision(&home, &document, provider)?;
    Ok((document.revision, revision))
}

impl WorkbenchOwner {
    fn setup_scope(&self, chosen: Option<&str>) -> Result<Option<String>> {
        let ids = self.ready_sources()?;
        if let Some(id) = chosen {
            ensure!(
                ids.contains(id),
                error("sourceNotFound", "selected provider source is not ready")
            );
            return Ok(Some(id.into()));
        }
        ensure!(
            ids.len() < 2,
            error(
                "sourceConflict",
                format!(
                    "multiple GUI sources, select --source-id explicitly from: {}",
                    ids.iter().cloned().collect::<Vec<_>>().join(", ")
                )
            )
        );
        Ok(ids.into_iter().next())
    }

    pub(crate) fn setup_receipt(&self, id: &str) -> Result<Value> {
        Ok(Binding::load(&self.home, id)?.map_or_else(
            || json!({"requestId":id,"state":"unknown"}),
            |record| record.receipt(&self.home),
        ))
    }

    pub(crate) async fn commit_setup(&self, input: Commit) -> Result<Value> {
        let home = self.home.clone();
        reference(&input.request_id)?;
        let intent = json!({"requestId":input.request_id,"method":"setup.commit"});
        self.vault
            .run(intent, move |vault| {
                let registry = Self::reader(&home);
                registry.save_setup(&vault, input, |_| Ok(()))
            })
            .await
    }

    fn save_setup(
        &self,
        vault: &vault::Vault,
        input: Commit,
        checkpoint: impl Fn(&str) -> Result<()>,
    ) -> Result<Value> {
        let home = &self.home;
        let id = &input.request_id;
        let name = reference(id)?;
        ensure!(
            vault.check_setup_owner(&input.expected_generation)?,
            error("hostStopping", "Host is stopping")
        );
        ensure!(
            Binding::load(home, id)?.is_none(),
            error(
                "requestConflict",
                "setup request already admitted, query setup.receipt"
            )
        );
        ensure!(
            (input.api_key.is_some() || input.source_id.is_none())
                && !(input.api_key.is_some() && input.api_key_env.is_some())
                && input.api_key.as_ref().is_none_or(|v| !v.trim().is_empty()
                    && v.len() <= 16384
                    && v.bytes().all(|b| (0x20..=0x7e).contains(&b)))
                && input
                    .api_key_env
                    .as_ref()
                    .is_none_or(|v| !v.starts_with("AREAL_CREDENTIAL_")),
            error("invalidRequest", "invalid provider credential")
        );
        let scope = if input.api_key.is_some() {
            self.setup_scope(input.source_id.as_deref())?
        } else {
            None
        };
        let config = inputs(home);
        let document = models::read(&config, &[])?;
        // 引用已被其他条目使用时不能把新密钥发布到它们的授权范围。
        ensure!(
            !document
                .data
                .iter()
                .any(|provider| provider.api_key_env.as_deref() == Some(&name)),
            conflict()
        );
        ensure!(
            document.revision == input.expected_config_revision
                && provider_revision(home, &document, &input.provider_id)?
                    == input.expected_slot_revision,
            conflict()
        );
        let key = input
            .api_key
            .as_ref()
            .map(|_| name.clone())
            .or(input.api_key_env);
        ensure!(
            input.api_key.is_some() || !document.data.iter().any(|p| p.id == input.provider_id),
            error("invalidRequest", "provider already exists")
        );
        let update = document.setup_update(
            input.provider_id.clone(),
            input.endpoint.clone(),
            input.model_id,
            key,
        );
        let draft = models::prepare_write(&config, update, &[]).map_err(|e| {
            if e.kind == areal_config::ConfigErrorKind::Conflict {
                conflict()
            } else {
                error("invalidRequest", "cannot prepare provider configuration")
            }
        })?;
        let entry = input.api_key.as_ref().map(|_| entry_id(home, id));
        let mut record = Binding {
            request_id: id.clone(),
            generation: input.expected_generation,
            config_id: domain(home),
            provider_id: input.provider_id,
            endpoint_digest: storage::digest(input.endpoint.as_bytes()),
            source_id: scope,
            reference: name,
            slot_revision: if entry.is_some() {
                input
                    .expected_slot_revision
                    .checked_add(1)
                    .ok_or_else(conflict)?
            } else {
                0
            },
            entry_id: entry.clone(),
            previous_revision: input.expected_config_revision,
            config_revision: draft.revision().to_owned(),
            state: State::Preparing,
        };
        storage::private_dir(&directory(home))?;
        File::open(home.join("host"))?.sync_all()?;
        if let Some(entry) = &record.entry_id {
            ensure!(
                !vault.setup_entry_exists(entry)?,
                error("requestConflict", "setup entry already exists")
            );
        }
        record.save(home)?;
        checkpoint("admitted")?;
        if !vault.check_setup_owner(&record.generation)? {
            return record.reject(home, vault, "hostStopping");
        }
        if let (Some(entry), Some(secret)) = (entry, input.api_key)
            && let Err(cause) = vault.write_setup(&entry, &Value::String(secret))
        {
            let active = vault.check_setup_owner(&record.generation)?;
            let code = cause
                .downcast_ref::<wire::Error>()
                .map_or("storageLocked", |e| e.code);
            if code == "outcomeUnknown" {
                return Ok(record.receipt(home));
            }
            return record.reject(home, vault, if active { code } else { "hostStopping" });
        }
        checkpoint("written")?;
        if !vault.check_setup_owner(&record.generation)? {
            return record.reject(home, vault, "hostStopping");
        }
        record.state = State::Prepared;
        if record.save(home).is_err() {
            return record.reject(home, vault, "storageUnavailable");
        }
        checkpoint("prepared")?;
        if !vault.check_setup_owner(&record.generation)? {
            return record.reject(home, vault, "hostStopping");
        }
        if record.entry_id.is_some()
            && self.setup_scope(input.source_id.as_deref()).ok() != Some(record.source_id.clone())
        {
            return record.reject(home, vault, "sourceConflict");
        }
        // 提交前即使外部编辑使配置无法解析，也能确定本请求尚未发布。
        let unchanged = models::read(&config, &[]).is_ok_and(|current| {
            current.revision == record.previous_revision
                && provider_revision(home, &current, &record.provider_id).ok()
                    == Some(input.expected_slot_revision)
        });
        if !unchanged {
            return record.reject(home, vault, "revisionConflict");
        }
        let (_, _config_lock) = match draft.commit_keeping_lock() {
            Ok(committed) => committed,
            Err(cause) => {
                if cause.kind == areal_config::ConfigErrorKind::Conflict {
                    return record.reject(home, vault, "revisionConflict");
                }
                if models::read(&config, &[])
                    .is_ok_and(|current| current.revision == record.previous_revision)
                {
                    return record.reject(home, vault, "storageUnavailable");
                }
                return Ok(record.receipt(home));
            }
        };
        checkpoint("committed")?;
        // 已发布后停机也要完成原回执，只有所有权丢失才交给下一代恢复。
        vault.check_setup_owner(&record.generation)?;
        record.state = State::Completed;
        record.save(home)?;
        Ok(record.receipt(home))
    }

    // 仅在新 Host 取得命名锁且还未开放写入时结算，绝不重放配置或凭据。
    pub(crate) fn recover_setups(&self) -> Result<()> {
        let root = directory(&self.home);
        if !root.try_exists()? {
            return Ok(());
        }
        storage::check_private_dir(&root)?;
        for file in storage::json_records(&root, false)? {
            let Some(id) = file.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            let Ok(Some(mut record)) = Binding::load(&self.home, id) else {
                continue;
            };
            if !matches!(record.state, State::Preparing | State::Prepared) {
                continue;
            }
            let Ok(current) = models::read(&inputs(&self.home), &[]) else {
                continue;
            };
            if record.published(&current) {
                record.state = State::Completed;
                record.save(&self.home)?;
            } else if current.revision == record.previous_revision {
                record.reject(&self.home, &self.vault, "interrupted")?;
            }
        }
        Ok(())
    }
}

#[derive(Default, Clone, PartialEq, Eq)]
pub(crate) struct ProviderBindings {
    pub(crate) slots: BTreeMap<String, Binding>,
    pub(crate) unavailable: BTreeMap<String, CredentialBinding>,
    revision: String,
}
impl ProviderBindings {
    pub(crate) fn stamp(&self) -> Value {
        json!([self.revision, self.slots, self.unavailable])
    }
    pub(crate) fn references(
        &self,
        registry: &WorkbenchOwner,
        source: Option<&str>,
    ) -> Result<Vec<String>> {
        let mut refs = source
            .map(|id| registry.vault.provider_references(id))
            .transpose()?
            .unwrap_or_default();
        refs.retain(|name| !self.unavailable.contains_key(name));
        refs.extend(self.slots.keys().cloned());
        Ok(refs.into_iter().collect())
    }
}

impl WorkbenchOwner {
    pub(crate) fn provider_bindings(
        &self,
        inputs: &ConfigInputs,
        source: Option<&str>,
    ) -> Result<ProviderBindings> {
        if !directory(&self.home).try_exists()? {
            return Ok(Default::default());
        }
        if !shared_config(&self.home, &self.home, Some(&models::config_path(inputs)?)) {
            return Ok(Default::default());
        }
        let (doc, resolved) = models::read_resolved(inputs, &[])?;
        if !shared_config(&self.home, &resolved.home, Some(&doc.path)) {
            return Ok(Default::default());
        }
        let mut view = ProviderBindings {
            revision: doc.revision.clone(),
            ..Default::default()
        };
        for provider in &doc.data {
            let Some(name) = &provider.api_key_env else {
                continue;
            };
            let Some(id) = setup_id(name) else { continue };
            let record = match Binding::load(&self.home, &id) {
                Ok(Some(record)) => record,
                Ok(None) => continue,
                Err(_) => {
                    view.unavailable
                        .insert(name.clone(), CredentialBinding::InvalidMetadata);
                    continue;
                }
            };
            let state = self.check_provider(&record, &doc, &resolved, source);
            match state {
                Ok(()) => {
                    view.slots.insert(name.clone(), record);
                }
                Err(reason) => {
                    view.unavailable.insert(name.clone(), reason);
                }
            }
        }
        Ok(view)
    }

    fn check_provider(
        &self,
        record: &Binding,
        doc: &models::ModelConfiguration,
        resolved: &areal_config::ResolvedCoreConfig,
        source: Option<&str>,
    ) -> Result<(), CredentialBinding> {
        use CredentialBinding::*;
        let name = record.reference.as_str();
        if record.state == State::Reset {
            return Err(MissingEnv);
        }
        let providers = &doc.data;
        if !record.published(doc) || record.entry_id.is_none() {
            return Err(MigrationPending);
        }
        let mut ids = self.ready_sources().map_err(|_| InvalidMetadata)?;
        if let Some(owner) = self.native_owner().map_err(|_| InvalidMetadata)? {
            ids.clear();
            ids.insert(owner);
        }
        if let Some(scope) = &record.source_id {
            if !ids.contains(scope) || source.is_some_and(|id| id != scope) {
                return Err(MultiSourceConflict);
            }
        } else if ids.len() > 1 || source.is_some_and(|id| !ids.contains(id)) {
            return Err(MultiSourceConflict);
        }
        let target = |id: &str, endpoint: &str, protocol| {
            id == record.provider_id
                && protocol == ModelProtocolConfig::ChatCompletions
                && storage::digest(endpoint.as_bytes()) == record.endpoint_digest
        };
        let selected = &resolved.model;
        if !providers.iter().any(|p| {
            p.api_key_env.as_deref() == Some(name) && target(&p.id, &p.endpoint, p.protocol)
        }) || providers.iter().any(|p| {
            p.api_key_env.as_deref() == Some(name) && !target(&p.id, &p.endpoint, p.protocol)
        }) || (selected.api_key_env.as_deref() == Some(name)
            && !target(&selected.provider, &selected.endpoint, selected.protocol))
            || selected.headers_env.as_deref() == Some(name)
            || selected.session_id_env.as_deref() == Some(name)
        {
            return Err(TargetChanged);
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "setup/tests.rs"]
pub(crate) mod tests;
