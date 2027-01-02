use crate::{
    wire::{self, error},
    workbench_owner::WorkbenchOwner,
};
use anyhow::{Result, ensure};
use areal_local_service::storage;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, Ordering},
    },
};

pub(crate) fn ensure_cloud_account_resolved(home: &Path) -> Result<()> {
    let path = home.join("cloud.json");
    let raw = match crate::schedule_resources::bounded(&path, 1024 * 1024) {
        Ok(raw) => raw,
        Err(e)
            if e.downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
        {
            return Ok(());
        }
        Err(e) => return Err(e),
    };
    ensure!(raw.len() <= 1024 * 1024, "LIMIT_EXCEEDED");
    let original: Value = serde_json::from_str(&raw)?;
    ensure!(
        original.is_object()
            && original
                .get("secret")
                .is_none_or(|v| v.as_str() == Some("") || v.is_null()),
        crate::wire::error(
            "CLOUD_ACCOUNT_UNRESOLVED",
            "原 Cloud 凭据仍在 cloud.json，请核对并归档原文件后重新配置"
        )
    );
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Slot {
    ProviderCredential {
        #[serde(rename = "sourceId")]
        source_id: String,
        reference: String,
    },
    SubscriptionAccount {
        #[serde(rename = "sourceId")]
        source_id: String,
        #[serde(rename = "providerId")]
        provider_id: String,
    },
    SubscriptionTransport {
        #[serde(rename = "sourceId")]
        source_id: String,
    },
    CloudAccount {
        #[serde(rename = "sourceId")]
        source_id: String,
    },
    RemoteIdentity,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Receipt {
    pub request_id: String,
    pub slot: Slot,
    pub revision: u64,
    pub entry_id: String,
    pub source_digest: String,
    pub state: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SlotState {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "slot_version"
    )]
    version: Option<u8>,
    slot: Slot,
    revision: u64,
    entry_id: Option<String>,
    receipt: Option<Value>,
}

fn slot_version<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u8>, D::Error> {
    match u8::deserialize(d)? {
        v @ (1 | 2) => Ok(Some(v)),
        _ => Err(serde::de::Error::custom("unsupported vault slot version")),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Replace {
    request_id: String,
    expected_generation: String,
    slot: Slot,
    expected_revision: u64,
    value: Value,
}

impl Slot {
    pub(crate) fn model(source: &str, name: &str) -> Self {
        if name == "AREAL_CREDENTIAL_areal_openai" {
            Self::SubscriptionTransport {
                source_id: source.into(),
            }
        } else {
            Self::ProviderCredential {
                source_id: source.into(),
                reference: name.into(),
            }
        }
    }

    pub fn source_id(&self) -> Result<&str> {
        let source = match self {
            Self::ProviderCredential {
                source_id,
                reference,
            } => {
                if !reference.starts_with("AREAL_CREDENTIAL_") {
                    return Err(error(
                        "invalidRequest",
                        "invalid provider credential reference",
                    ));
                }
                source_id
            }
            Self::SubscriptionAccount {
                source_id,
                provider_id,
            } => {
                if provider_id.is_empty() {
                    return Err(error("invalidRequest", "invalid subscription providerId"));
                }
                source_id
            }
            Self::SubscriptionTransport { source_id } | Self::CloudAccount { source_id } => {
                source_id
            }
            Self::RemoteIdentity => {
                return Err(error(
                    "remoteStateRequired",
                    "Remote identity is owned by remote.read and remote.replace",
                ));
            }
        };
        wire::request_id(source)?;
        Ok(source)
    }

    pub fn is_valid_identity(&self) -> bool {
        matches!(self, Self::RemoteIdentity) || self.source_id().is_ok()
    }
}

#[derive(Clone)]
pub(crate) struct Vault {
    provider_reads: Arc<Mutex<BTreeMap<String, ProviderRead>>>,
    flight: Arc<Mutex<BTreeMap<String, Value>>>,
    worker: bool,
    closing: Arc<AtomicBool>,
    idle_notice: Arc<tokio::sync::Notify>,
    reset_gate: Arc<tokio::sync::RwLock<()>>,
    gates: Arc<Mutex<BTreeMap<String, Weak<tokio::sync::Mutex<()>>>>>,
    interaction_allowed: bool,
    home: PathBuf,
    owner: Arc<Mutex<Option<Arc<std::fs::File>>>>,
    #[cfg(target_os = "macos")]
    authority: Arc<Mutex<Option<crate::credential_io::Authority>>>,
    #[cfg(test)]
    isolated_files: bool,
    #[cfg(all(test, target_os = "macos"))]
    legacy_fixture_key: Option<[u8; 32]>,
    #[cfg(test)]
    pub(crate) locked: std::cell::Cell<bool>,
    #[cfg(test)]
    pub(crate) read_failure: std::cell::Cell<Option<&'static str>>,
    #[cfg(test)]
    pub(crate) read_failure_after: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    pub(crate) read_failure_once: Arc<std::sync::atomic::AtomicBool>,
    #[cfg(test)]
    pub(crate) write_failure: Option<(&'static str, bool)>,
    #[cfg(test)]
    pub(crate) before_write: Option<std::sync::Arc<dyn Fn() + Send + Sync>>,
    #[cfg(test)]
    backend_reads: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    pub(crate) interactive_reads: Arc<std::sync::atomic::AtomicUsize>,
    #[cfg(test)]
    pub(crate) authorized: Arc<Mutex<Vec<String>>>,
}
struct ProviderRead {
    generation: String,
    revision: u64,
    entry_id: Option<String>,
    value: Value,
}
struct FlightGuard {
    flight: Arc<Mutex<BTreeMap<String, Value>>>,
    notice: Arc<tokio::sync::Notify>,
    id: String,
    _leases: Vec<tokio::sync::OwnedMutexGuard<()>>,
}
impl Drop for FlightGuard {
    fn drop(&mut self) {
        self.flight.lock().unwrap().remove(&self.id);
        self.notice.notify_one();
    }
}

#[derive(Default)]
pub(crate) struct ProviderStorage {
    pub(crate) references: BTreeSet<String>,
    pub(crate) setup_entries: BTreeSet<String>,
}

#[path = "credential_migration.rs"]
mod migration;
#[path = "provider_vault.rs"]
mod provider;
#[path = "vault_reset.rs"]
mod reset;
#[path = "sqlite_credentials.rs"]
mod sqlite;

impl Vault {
    pub(crate) fn hold_owner(
        &mut self,
        owner: Arc<std::fs::File>,
        _identity: &crate::HostIdentity,
        _token: &str,
    ) {
        self.provider_reads.lock().unwrap().clear();
        #[cfg(target_os = "macos")]
        {
            *self.authority.lock().unwrap() =
                Some(crate::credential_io::Authority::new(_identity, _token));
        }
        // 异常退出或取消 Host future 时，尚未结束的系统调用仍持有同一把进程锁。
        *self.owner.lock().unwrap() = Some(owner);
    }
    #[cfg(test)]
    pub(crate) async fn hold_slot_for_test(&self, slot: &Slot) -> tokio::sync::OwnedMutexGuard<()> {
        let key = Self::slot_key(&serde_json::to_value(slot).unwrap()).unwrap();
        let gate = {
            let mut gates = self.gates.lock().unwrap();
            let gate = gates
                .get(&key)
                .and_then(Weak::upgrade)
                .unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
            gates.insert(key, Arc::downgrade(&gate));
            gate
        };
        gate.lock_owned().await
    }
    #[cfg(test)]
    pub(crate) fn set_flight_for_test(&self, key: &str, value: Option<Value>) {
        let mut flight = self.flight.lock().unwrap();
        match value {
            Some(value) => {
                flight.insert(key.to_owned(), value);
            }
            None => {
                flight.remove(key);
            }
        }
    }
    // 只有仍持有本代命名锁的停机线程能清理候选条目。失去所有权后禁止落盘。
    pub(crate) fn check_setup_owner(&self, generation: &str) -> Result<bool> {
        self.require_no_unfinished_reset()?;
        #[cfg(test)]
        if self.isolated_files && self.owner.lock().unwrap().is_none() {
            return Ok(!self.closing.load(Ordering::Acquire));
        }
        let owner = self
            .owner
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| error("generationMismatch", "Host owner is missing"))?;
        let mismatch = || error("generationMismatch", "setup owner changed");
        storage::check_lock_identity(&owner, &self.home.join("host.lock"))
            .map_err(|_| mismatch())?;
        let client = crate::Client::discover(self.home.clone()).map_err(|_| mismatch())?;
        let identity = client.identity();
        ensure!(
            identity.pid == std::process::id() && identity.generation == generation,
            mismatch()
        );
        Ok(!self.closing.load(Ordering::Acquire))
    }

    pub(crate) fn setup_entry_exists(&self, entry: &str) -> Result<bool> {
        crate::wire::request_id(entry)?;
        if self.sqlite_credentials()
            && self.credential_db()?.query_row(
                "SELECT EXISTS(SELECT 1 FROM credentials WHERE entry_id=?)",
                [entry],
                |row| row.get::<_, bool>(0),
            )?
        {
            return Ok(true);
        }
        let (dir, extension) = self.reset_files();
        let directory = self.home.join("host").join(dir);
        if !directory.try_exists()? {
            return Ok(false);
        }
        storage::check_private_dir(&directory)?;
        let path = directory.join(format!("{entry}.{extension}"));
        Ok(match std::fs::symlink_metadata(path) {
            Ok(_) => true,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
            Err(e) => return Err(e.into()),
        })
    }

    pub(crate) fn backup_remote_entry(&self, entry: &str) -> Result<()> {
        crate::wire::request_id(entry)?;
        let (dir, extension) = self.reset_files();
        let directory = self.home.join("host").join(dir);
        if !directory.try_exists()? {
            return Ok(());
        }
        storage::check_private_dir(&directory)?;
        let path = directory.join(format!("{entry}.{extension}"));
        if let Some(bytes) = storage::read_bytes(&path)? {
            crate::fault_events::backup_corrupt_config(&path, &bytes)?;
        }
        Ok(())
    }

    pub(crate) fn discard_setup_entry(&self, entry: &str) -> Result<()> {
        crate::wire::request_id(entry)?;
        if self.sqlite_credentials() {
            self.credential_db()?
                .execute("DELETE FROM credentials WHERE entry_id=?", [entry])?;
            return Ok(());
        }
        let (dir, extension) = self.reset_files();
        let directory = self.home.join("host").join(dir);
        if directory.try_exists()? {
            storage::check_private_dir(&directory)?;
            let path = directory.join(format!("{entry}.{extension}"));
            if path.try_exists()? {
                std::fs::remove_file(path)?;
                std::fs::File::open(directory)?.sync_all()?;
            }
        }
        Ok(())
    }

    pub(crate) fn idle(&self) -> Result<()> {
        if self.worker {
            return Ok(());
        }
        self.check_idle(true)
    }
    // 退出交接发生在 close 之后。此时新准入必须保持关闭，但仍须核对在途凭据事务。
    pub(crate) fn drained(&self) -> Result<()> {
        self.check_idle(false)
    }
    fn check_idle(&self, require_open: bool) -> Result<()> {
        ensure!(
            (!require_open || !self.closing.load(Ordering::Acquire))
                && self.flight.lock().unwrap().is_empty(),
            error(
                "storageBusy",
                "Host credential operation is still in progress"
            )
        );
        Ok(())
    }
    fn slot_key(value: &Value) -> Result<String> {
        let slot: Slot = serde_json::from_value(value.clone())?;
        Ok(format!(
            "slot:{}",
            storage::digest(&serde_json::to_vec(&slot)?)
        ))
    }
    pub(crate) fn recovery_blocked(&self, slot: &Slot) -> bool {
        !self.worker && self.slot_in_flight(slot)
    }
    pub(crate) fn slot_in_flight(&self, slot: &Slot) -> bool {
        let slot = serde_json::to_value(slot).expect("serializable vault slot");
        self.flight.lock().unwrap().values().any(|active| {
            active["reset"].is_string()
                || active["slot"] == slot
                || active["slots"]
                    .as_array()
                    .is_some_and(|slots| slots.contains(&slot))
        })
    }
    pub(crate) async fn run<T: Send + 'static>(
        &self,
        intent: Value,
        work: impl FnOnce(Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        self.run_locked(intent, false, work).await
    }
    async fn run_locked<T: Send + 'static>(
        &self,
        intent: Value,
        exclusive: bool,
        work: impl FnOnce(Self) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let mut reader = None;
        let mut writer = None;
        if exclusive {
            writer = Some(self.reset_gate.clone().write_owned().await);
        } else {
            reader = Some(self.reset_gate.clone().read_owned().await);
        }
        let mut keys = Vec::new();
        if !intent["slot"].is_null() {
            keys.push(Self::slot_key(&intent["slot"])?);
        }
        if let Some(slots) = intent["slots"].as_array() {
            keys.extend(
                slots
                    .iter()
                    .map(Self::slot_key)
                    .collect::<Result<Vec<_>>>()?,
            );
        }
        if let Some(id) = intent["requestId"].as_str() {
            keys.push(format!("request:{id}"));
        }
        if let Some(entry) = intent["entryId"].as_str() {
            keys.push(format!("entry:{entry}"));
        }
        keys.sort();
        keys.dedup();
        let gates: Vec<_> = {
            let mut gates = self.gates.lock().unwrap();
            gates.retain(|_, gate| gate.strong_count() > 0);
            keys.into_iter()
                .map(|key| {
                    let gate = gates
                        .get(&key)
                        .and_then(Weak::upgrade)
                        .unwrap_or_else(|| Arc::new(tokio::sync::Mutex::new(())));
                    gates.insert(key, Arc::downgrade(&gate));
                    gate
                })
                .collect()
        };
        let mut leases = Vec::new();
        for gate in gates {
            leases.push(gate.lock_owned().await);
        }
        let guard = {
            let mut flight = self.flight.lock().unwrap();
            ensure!(
                !self.closing.load(Ordering::Acquire),
                error(
                    "storageBusy",
                    "Host credential operation is still in progress"
                )
            );
            let id = uuid::Uuid::new_v4().to_string();
            flight.insert(id.clone(), intent);
            FlightGuard {
                flight: self.flight.clone(),
                notice: self.idle_notice.clone(),
                id,
                _leases: leases,
            }
        };
        let mut worker = self.clone();
        worker.worker = true;
        // 生命周期归 Host 凭据事务；丢弃连接的等待者不会取消线程或提前释放准入。
        tokio::task::spawn_blocking(move || {
            let _leases = (guard, reader, writer);
            work(worker)
        })
        .await?
    }
    pub(crate) async fn close(&self) {
        // 先停止新准入并向在途 credential_io helper 发出取消信号，再等待全部在途任务完成退出证明，
        // 绝不提前释放 owner（host.lock）。
        self.closing.store(true, Ordering::Release);
        let mut logged_slow = false;
        while !self.flight.lock().unwrap().is_empty() {
            if tokio::time::timeout(
                std::time::Duration::from_secs(2),
                self.idle_notice.notified(),
            )
            .await
            .is_err()
                && !logged_slow
            {
                logged_slow = true;
                let diag = crate::fault_events::record(
                    "vaultCloseSlowDrain",
                    "host.vault",
                    "vault",
                    "close",
                    false,
                );
                eprintln!(
                    "areal-host: waiting for in-flight credential helper exit proof during shutdown [{diag}]"
                );
            }
        }
        self.owner.lock().unwrap().take();
        self.provider_reads.lock().unwrap().clear();
    }
    fn guard_cloud_write(
        &self,
        method: &str,
        params: &Value,
        slot: &Slot,
        registry: &WorkbenchOwner,
    ) -> Result<()> {
        if let Slot::CloudAccount { source_id } = slot
            && method == "vault.replace"
            && params["expectedRevision"] == 0
        {
            let id = params["requestId"]
                .as_str()
                .ok_or_else(|| error("invalidRequest", "missing request ID"))?;
            wire::request_id(id)?;
            if !self.operation_path(id).try_exists()? && self.cloud_revision(source_id)? == 0 {
                let home = registry
                    .power_sources()?
                    .remove(source_id)
                    .ok_or_else(|| error("sourceNotFound", "Cloud source unavailable"))?;
                ensure_cloud_account_resolved(&home)?;
            }
        }
        Ok(())
    }
    pub(crate) async fn dispatch_async(
        &self,
        method: &str,
        params: Value,
        generation: &str,
        registry: &WorkbenchOwner,
    ) -> Result<Value> {
        if method == "vault.replace" {
            let input: Replace = serde_json::from_value(params.clone())?;
            wire::request_id(&input.request_id)?;
            ensure!(
                input.expected_generation == generation,
                error("generationMismatch", "Host generation changed")
            );
            let flight = self.flight.lock().unwrap();
            if let Some(active) = flight
                .values()
                .find(|active| active["requestId"] == input.request_id)
            {
                ensure!(
                    *active == params,
                    error(
                        "requestConflict",
                        "vault requestId binds different parameters"
                    )
                );
                return Self::operation_offline(&self.home, &input.request_id)?.ok_or_else(|| {
                    error(
                        "storageBusy",
                        "Host credential admission is still in progress",
                    )
                });
            }
        }
        let slot: Slot = serde_json::from_value(params["slot"].clone())?;
        self.guard_cloud_write(method, &params, &slot, registry)?;
        let seed = registry.vault_seed(&slot)?;
        let method = method.to_owned();
        let generation = generation.to_owned();
        self.run(params.clone(), move |worker| {
            worker.dispatch_seed(&method, params, &generation, seed)
        })
        .await
    }
    pub(crate) async fn subscription_slot_async(
        &self,
        slot: Slot,
        registry: &WorkbenchOwner,
    ) -> Result<(u64, Value)> {
        let result = self
            .dispatch_async("vault.read", json!({"slot":slot}), "", registry)
            .await?;
        Ok((
            result["revision"].as_u64().unwrap(),
            result["value"].clone(),
        ))
    }
    pub(crate) async fn replace_subscription_transport_async(
        &self,
        source: &str,
        request_id: &str,
        expected_revision: u64,
        value: Value,
        registry: &WorkbenchOwner,
    ) -> Result<Value> {
        wire::request_id(request_id)?;
        let input = Replace {
            request_id: request_id.to_owned(),
            expected_generation: String::new(),
            slot: Slot::SubscriptionTransport {
                source_id: source.to_owned(),
            },
            expected_revision,
            value,
        };
        let seed = registry.vault_seed(&input.slot)?;
        let intent = json!({"requestId":request_id,"slot":input.slot,"expectedRevision":expected_revision,"value":input.value});
        self.run(intent, move |worker| {
            worker.replace_seed(input, seed, true, None)
        })
        .await
    }
    pub(crate) async fn read_async(&self, entry: &str) -> Result<Option<Value>> {
        let entry = entry.to_owned();
        self.run(json!({"entryId":entry}), move |worker| {
            worker.read_credential(&entry, false)
        })
        .await
    }
    pub(crate) async fn operation_async(
        &self,
        id: &str,
        registry: &WorkbenchOwner,
    ) -> Result<Option<Value>> {
        let Some(receipt) = Self::operation_offline(&self.home, id)? else {
            return Ok(None);
        };
        if receipt["state"] != "acceptedPending"
            || self.flight.lock().unwrap().values().any(|active| {
                active["slot"] == receipt["slot"]
                    || active["slots"]
                        .as_array()
                        .is_some_and(|slots| slots.contains(&receipt["slot"]))
            })
        {
            return Ok(Some(receipt));
        }
        let slot: Slot = serde_json::from_value(receipt["slot"].clone())?;
        let seed = registry.vault_seed(&slot)?;
        let id = id.to_owned();
        self.run(json!({"slot":slot}), move |worker| {
            let mut state = worker.state_seed(&slot, seed)?;
            worker.recover(&mut state)?;
            Self::operation_offline(&worker.home, &id)
        })
        .await
    }
    pub(crate) async fn subscription_transport_is_current_async(
        &self,
        source: &str,
        revision: u64,
        entry: &str,
        registry: &WorkbenchOwner,
    ) -> Result<bool> {
        let slot = Slot::SubscriptionTransport {
            source_id: source.to_owned(),
        };
        let seed = registry.vault_seed(&slot)?;
        let entry = entry.to_owned();
        self.run(json!({"slot":slot}), move |worker| {
            let mut state = worker.state_seed(&slot, seed)?;
            worker.recover(&mut state)?;
            Ok(state.revision == revision && state.entry_id.as_deref() == Some(&entry))
        })
        .await
    }
    pub(crate) async fn claim_subscription_async(
        &self,
        source: &str,
        request: &str,
        account_revision: u64,
        transport_revision: u64,
        transport_entry: &str,
        registry: &WorkbenchOwner,
    ) -> Result<()> {
        wire::request_id(source)?;
        wire::request_id(request)?;
        let account = Slot::SubscriptionAccount {
            source_id: source.to_owned(),
            provider_id: "openai".into(),
        };
        let transport = Slot::SubscriptionTransport {
            source_id: source.to_owned(),
        };
        let account_seed = registry.vault_seed(&account)?;
        let transport_seed = registry.vault_seed(&transport)?;
        let source = source.to_owned();
        let request = request.to_owned();
        let transport_entry = transport_entry.to_owned();
        self.run(json!({"slots":[account,transport]}), move |worker| {
            let mut account = worker.state_seed(&account, account_seed)?;
            let mut transport = worker.state_seed(&transport, transport_seed)?;
            worker.recover_for_write(&mut account)?;
            worker.recover_for_write(&mut transport)?;
            ensure!(account.revision == account_revision && transport.revision == transport_revision
                && transport.entry_id.as_deref() == Some(&transport_entry)
                && worker.subscription_owner(&source)?.is_none(),
                error("revisionConflict", "subscription changed during handoff"));
            storage::private_dir(&worker.home.join("host/subscription-owners"))?;
            storage::write(&worker.home.join("host/subscription-owners").join(format!("{source}.json")),
                &json!({"owner":"nativeV1","sourceId":source,"requestId":request,"accountRevision":account_revision,"transportRevision":transport_revision}))
        }).await
    }
    pub(crate) async fn read_provider_batch(
        &self,
        source: &str,
        references: &[String],
        generation: &str,
        registry: &WorkbenchOwner,
    ) -> Result<BTreeMap<String, Result<Option<Value>>>> {
        if references.is_empty() {
            return Ok(BTreeMap::new());
        }
        wire::request_id(source)?;
        let mut slots = Vec::with_capacity(references.len());
        let mut seeds = Vec::with_capacity(references.len());
        for reference in references {
            let slot = Slot::ProviderCredential {
                source_id: source.to_owned(),
                reference: reference.clone(),
            };
            let _ = slot.source_id()?;
            seeds.push(registry.vault_seed(&slot));
            slots.push(slot);
        }
        let generation = generation.to_owned();
        let intent_slots = slots.clone();
        self.run(json!({"slots": intent_slots}), move |worker| {
            worker.without_interaction(|vault| {
                let mut outcomes: BTreeMap<String, Result<Option<Value>>> = BTreeMap::new();
                let mut pending: Vec<(String, String, u64, String)> = Vec::new();
                for (slot, seed) in slots.into_iter().zip(seeds) {
                    let Slot::ProviderCredential { ref reference, .. } = slot else {
                        continue;
                    };
                    let mut state = match seed.and_then(|seed| vault.state_seed(&slot, seed)) {
                        Ok(state) => state,
                        Err(cause) => {
                            outcomes.insert(reference.clone(), Err(cause));
                            continue;
                        }
                    };
                    if let Err(cause) = vault.recover(&mut state) {
                        outcomes.insert(reference.clone(), Err(cause));
                        continue;
                    }
                    let key = Self::slot_key(&serde_json::to_value(&slot)?)?;
                    if let Some(cached) = vault.provider_reads.lock().unwrap().get(&key)
                        && cached.generation == generation
                        && cached.revision == state.revision
                        && cached.entry_id == state.entry_id
                    {
                        outcomes.insert(reference.clone(), Ok(Some(cached.value.clone())));
                        continue;
                    }
                    match state.entry_id {
                        Some(entry_id) => {
                            pending.push((reference.clone(), key, state.revision, entry_id))
                        }
                        None => {
                            outcomes.insert(reference.clone(), Ok(None));
                        }
                    }
                }
                if pending.is_empty() {
                    return Ok(outcomes);
                }
                let entry_ids: Vec<String> = pending
                    .iter()
                    .map(|(_, _, _, entry_id)| entry_id.clone())
                    .collect();
                let batch = if vault.sqlite_credentials() {
                    vault.credential_db().map(|db| {
                        entry_ids
                            .iter()
                            .map(|entry| (entry.clone(), sqlite::read(&db, entry)))
                            .collect()
                    })
                } else {
                    vault.read_entries_batch(&entry_ids, false)
                };
                match batch {
                    Ok(mut batch) => {
                        for (reference, key, revision, entry_id) in pending {
                            match batch.remove(&entry_id) {
                                Some(Ok(Some(value))) => {
                                    vault.provider_reads.lock().unwrap().insert(
                                        key,
                                        ProviderRead {
                                            generation: generation.clone(),
                                            revision,
                                            entry_id: Some(entry_id),
                                            value: value.clone(),
                                        },
                                    );
                                    outcomes.insert(reference, Ok(Some(value)));
                                }
                                Some(Ok(None)) | None => {
                                    outcomes.insert(
                                        reference,
                                        Err(error(
                                            "storageMissing",
                                            "current vault entry is missing",
                                        )),
                                    );
                                }
                                Some(Err(cause)) => {
                                    outcomes.insert(reference, Err(cause));
                                }
                            }
                        }
                    }
                    Err(cause) => {
                        let code = cause
                            .downcast_ref::<crate::wire::Error>()
                            .map(|err| (err.code, err.message.clone()));
                        let fallback = cause.to_string();
                        for (reference, _, _, _) in pending {
                            let err = match &code {
                                Some((c, msg)) => error(c, msg.clone()),
                                None => anyhow::anyhow!("{fallback}"),
                            };
                            outcomes.insert(reference, Err(err));
                        }
                    }
                }
                Ok(outcomes)
            })
        })
        .await
    }

    pub(crate) async fn authorize_provider_storage(
        &self,
        source: &str,
        targets: ProviderStorage,
        registry: &WorkbenchOwner,
    ) -> Result<()> {
        wire::request_id(source)?;
        if self.sqlite_credentials() {
            self.inventory_legacy(registry)?;
            return self.import_pending_credentials(true).await;
        }
        let mut slots = Vec::with_capacity(targets.references.len());
        let mut seeds = Vec::with_capacity(targets.references.len());
        for reference in targets.references {
            let slot = Slot::ProviderCredential {
                source_id: source.to_owned(),
                reference,
            };
            let _ = slot.source_id()?;
            seeds.push(registry.vault_seed(&slot)?);
            slots.push(slot);
        }
        let intent_slots = slots.clone();
        self.run(json!({"slots": intent_slots}), move |worker| {
            let mut entries: Vec<_> = targets.setup_entries.into_iter().collect();
            for (slot, seed) in slots.into_iter().zip(seeds) {
                let mut state = worker.state_seed(&slot, seed)?;
                worker.recover(&mut state)?;
                if let Some(entry_id) = state.entry_id {
                    entries.push(entry_id);
                }
            }
            worker.authorize_entries(&entries)?;
            worker.provider_reads.lock().unwrap().clear();
            Ok(())
        })
        .await
    }

    pub(crate) fn invalidate_provider_reads(&self) {
        self.provider_reads.lock().unwrap().clear();
    }
    pub(crate) fn provider_references(
        &self,
        source: &str,
    ) -> Result<std::collections::BTreeSet<String>> {
        let mut references = std::collections::BTreeSet::new();
        for path in storage::json_records(&self.home.join("host/vault-slots"), false)? {
            let state: SlotState = match storage::read(&path) {
                Ok(state) => state,
                Err(_) => {
                    // 单个损坏的槽位元数据只影响引用它的供应商，不能跨来源阻断其他健康供应商目录。
                    let name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("unknown");
                    crate::fault_events::record(
                        "vaultSlotCorrupt",
                        "host.vault",
                        "vaultSlot",
                        name,
                        true,
                    );
                    continue;
                }
            };
            if let Slot::ProviderCredential {
                source_id,
                reference,
            } = state.slot
                && source_id == source
                && state.entry_id.is_some()
            {
                references.insert(reference);
            }
        }
        Ok(references)
    }
    pub(crate) fn operation_offline(home: &Path, id: &str) -> Result<Option<Value>> {
        wire::request_id(id)?;
        let vault = Self::new(home);
        let receipt: Option<Value> = storage::read_json(&vault.operation_path(id))?;
        if receipt
            .as_ref()
            .is_some_and(|value| value["state"] != "acceptedPending")
        {
            return Ok(receipt);
        }
        for path in storage::json_records(&home.join("host/vault-slots"), false)? {
            let Ok(state) = storage::read::<SlotState>(&path) else {
                continue;
            };
            if let Some(committed) = state.receipt.filter(|value| value["requestId"] == id) {
                return Ok(Some(committed));
            }
        }
        Ok(receipt)
    }
    pub(crate) fn slot_stamp(&self, slot: &Slot) -> Result<Option<crate::file_inputs::Stamp>> {
        Ok(crate::file_inputs::stamp(&self.state_path(slot)?)?)
    }
    fn state_path(&self, slot: &Slot) -> Result<PathBuf> {
        Ok(self.home.join("host/vault-slots").join(format!(
            "{}.json",
            storage::digest(&serde_json::to_vec(slot)?)
        )))
    }
    /// 已连接的 Cloud 只核对持久修订，不解密凭据或创建槽位。
    pub(crate) fn cloud_revision(&self, source: &str) -> Result<u64> {
        let slot = Slot::CloudAccount {
            source_id: source.into(),
        };
        let state: Option<SlotState> = storage::read_optional(&self.state_path(&slot)?)?;
        if let Some(state) = state {
            ensure!(state.slot == slot, "vault slot metadata mismatch");
            Ok(state.revision)
        } else {
            Ok(0)
        }
    }

    /// 目录失效只读版本与条目身份，不访问钥匙串，也不创建槽位。
    pub(crate) fn provider_stamp(&self, source: &str) -> Result<Value> {
        let mut stamps = BTreeMap::new();
        for reference in self.provider_references(source)? {
            let slot = Slot::ProviderCredential {
                source_id: source.to_owned(),
                reference: reference.clone(),
            };
            let state: SlotState = match storage::read::<SlotState>(&self.state_path(&slot)?) {
                Ok(state) if state.slot == slot => state,
                Ok(_) | Err(_) => {
                    stamps.insert(reference, json!("corrupted"));
                    continue;
                }
            };
            stamps.insert(reference, json!([state.revision, state.entry_id]));
        }
        Ok(json!(stamps))
    }
    fn state(&self, slot: &Slot, registry: &WorkbenchOwner) -> Result<SlotState> {
        self.idle()?;
        self.state_seed(slot, registry.vault_seed(slot)?)
    }
    fn stored_state(&self, slot: &Slot) -> Result<Option<SlotState>> {
        if let Some(state) = storage::read_json::<SlotState>(&self.state_path(slot)?)
            .map_err(Self::stored_read_error)?
        {
            ensure!(
                state.slot == *slot
                    && state
                        .entry_id
                        .as_deref()
                        .is_none_or(|id| wire::request_id(id).is_ok()),
                error("envelopeCorrupted", "invalid vault slot metadata")
            );
            return Ok(Some(state));
        }
        Ok(None)
    }
    pub(crate) fn bound_offline(&self, slot: &Slot, seed: Option<Receipt>) -> Result<bool> {
        // 已落盘的撤销优先于迁移回执，离线查询不能触发惰性物化。
        if let Some(state) = self.stored_state(slot)? {
            return Ok(state.revision > 0 && state.entry_id.is_some());
        }
        Ok(seed.is_some_and(|r| r.revision > 0 && wire::request_id(&r.entry_id).is_ok()))
    }
    fn state_seed(&self, slot: &Slot, seed: Option<Receipt>) -> Result<SlotState> {
        if let Some(state) = self.stored_state(slot)? {
            return Ok(state);
        }
        let state = SlotState {
            version: None,
            slot: slot.clone(),
            revision: seed.as_ref().map_or(0, |r| r.revision),
            entry_id: seed.map(|r| r.entry_id),
            receipt: None,
        };
        self.save_state(&state)?;
        Ok(state)
    }
    fn save_state(&self, state: &SlotState) -> Result<()> {
        self.provider_reads
            .lock()
            .unwrap()
            .remove(&Self::slot_key(&serde_json::to_value(&state.slot)?)?);
        storage::private_dir(&self.home.join("host/vault-slots"))?;
        std::fs::File::open(self.home.join("host"))?.sync_all()?;
        storage::write(&self.state_path(&state.slot)?, state)
    }
    fn save_operation(&self, receipt: &Value) -> Result<()> {
        storage::private_dir(&self.home.join("host/vault-operations"))?;
        std::fs::File::open(self.home.join("host"))?.sync_all()?;
        let id = receipt["requestId"]
            .as_str()
            .ok_or_else(|| error("invalidRequest", "missing vault requestId"))?;
        wire::request_id(id)?;
        storage::write(&self.operation_path(id), receipt)
    }
    fn operation_path(&self, id: &str) -> PathBuf {
        self.home
            .join("host/vault-operations")
            .join(format!("{id}.json"))
    }
    /// 按所有者 `SlotState` 严格扫描所有 `vault-slots/*.json` 中被引用的回执 ID；
    /// 任一槽位文件损坏或结构不合法时返回 `complete = false`，通知 GC 暂停裁剪 `vault-operations/`。
    pub(crate) fn protected_slot_operation_ids(
        home: &Path,
    ) -> Result<(std::collections::BTreeSet<String>, bool)> {
        let mut ids = std::collections::BTreeSet::new();
        let mut complete = true;
        let dir = home.join("host/vault-slots");
        if !dir.exists() {
            return Ok((ids, true));
        }
        let records = match storage::json_records(&dir, false) {
            Ok(records) => records,
            Err(_) => {
                // 目录损坏（如误成普通文件或权限异常）时只暂停依赖该引用集的 GC，绝不拖垮 Host 启动。
                crate::fault_events::record_and_log(
                    "vaultSlotsDirUnreadable",
                    "host.gc",
                    "vaultSlot",
                    "vault-slots",
                    true,
                );
                return Ok((ids, false));
            }
        };
        for path in records {
            match storage::read::<SlotState>(&path) {
                Ok(slot_state) => {
                    if let Some(receipt) = &slot_state.receipt {
                        if let Some(id) = receipt["requestId"].as_str() {
                            ids.insert(id.to_owned());
                        } else {
                            complete = false;
                        }
                    }
                }
                Err(_) => {
                    complete = false;
                    let name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("unknown");
                    crate::fault_events::record_and_log(
                        "vaultSlotCorrupt",
                        "host.gc",
                        "vaultSlot",
                        name,
                        true,
                    );
                }
            }
        }
        Ok((ids, complete))
    }

    fn recover(&self, state: &mut SlotState) -> Result<()> {
        let _ = self.recover_with_status(state)?;
        Ok(())
    }

    fn recover_for_write(&self, state: &mut SlotState) -> Result<()> {
        if self.recover_with_status(state)? {
            return Err(error(
                "operationPending",
                "an earlier vault operation receipt is unreadable; inspect before mutating",
            ));
        }
        Ok(())
    }

    fn recover_with_status(&self, state: &mut SlotState) -> Result<bool> {
        self.idle()?;
        let mut unreadable_found = false;
        if let Some(receipt) = &state.receipt {
            match receipt["requestId"]
                .as_str()
                .filter(|id| wire::request_id(id).is_ok())
            {
                Some(id) => {
                    let path = self.operation_path(id);
                    if !path.exists()
                        || storage::read::<Value>(&path).ok().as_ref() != Some(receipt)
                    {
                        // 操作目录损坏（如误成普通文件）时记录不可读并冻结写入，绝不打断已有凭据的安全读取。
                        if self.save_operation(receipt).is_err() {
                            unreadable_found = true;
                            crate::fault_events::record_and_log(
                                "vaultOperationsDirUnreadable",
                                "host.vault",
                                "vaultOperation",
                                "vault-operations",
                                true,
                            );
                        }
                    }
                }
                None => {
                    unreadable_found = true;
                    crate::fault_events::record_and_log(
                        "vaultOperationCorrupt",
                        "host.vault",
                        "vaultOperation",
                        "vault-slots",
                        true,
                    );
                }
            }
        }
        let records = match storage::json_records(&self.home.join("host/vault-operations"), false) {
            Ok(records) => records,
            Err(_) => {
                crate::fault_events::record_and_log(
                    "vaultOperationsDirUnreadable",
                    "host.vault",
                    "vaultOperation",
                    "vault-operations",
                    true,
                );
                return Ok(true);
            }
        };
        for path in records {
            let receipt: Value = match storage::read::<Value>(&path) {
                Ok(receipt)
                    if receipt.is_object()
                        && matches!(
                            receipt["state"].as_str(),
                            Some("acceptedPending" | "completed" | "blocked")
                        )
                        && receipt["requestId"]
                            .as_str()
                            .is_some_and(|id| wire::request_id(id).is_ok()) =>
                {
                    receipt
                }
                _ => {
                    // 保留损坏、未知状态（如 "acceptedPendin"）或缺 requestId 的原件不删除：
                    // 安全读取可继续，但写入路径必须保守冻结。
                    unreadable_found = true;
                    let name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("unknown");
                    crate::fault_events::record_and_log(
                        "vaultOperationCorrupt",
                        "host.vault",
                        "vaultOperation",
                        name,
                        true,
                    );
                    continue;
                }
            };
            if receipt["state"] != "acceptedPending" {
                continue;
            }
            let Some(op_slot) = serde_json::from_value::<Slot>(receipt["slot"].clone())
                .ok()
                .filter(Slot::is_valid_identity)
            else {
                unreadable_found = true;
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown");
                crate::fault_events::record_and_log(
                    "vaultOperationCorrupt",
                    "host.vault",
                    "vaultOperation",
                    name,
                    true,
                );
                continue;
            };
            if !receipt["previousRevision"].is_u64() {
                unreadable_found = true;
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown");
                crate::fault_events::record_and_log(
                    "vaultOperationCorrupt",
                    "host.vault",
                    "vaultOperation",
                    name,
                    true,
                );
                continue;
            }
            if op_slot != state.slot {
                continue;
            }
            let Some(id) = receipt["entryId"].as_str().map(str::to_owned) else {
                unreadable_found = true;
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown");
                crate::fault_events::record_and_log(
                    "vaultOperationCorrupt",
                    "host.vault",
                    "vaultOperation",
                    name,
                    true,
                );
                continue;
            };
            self.recover_pending(state, receipt, id)?;
        }
        Ok(unreadable_found)
    }

    fn recover_pending(&self, state: &mut SlotState, mut receipt: Value, id: String) -> Result<()> {
        let value = self.read_slot(&state.slot, &id)?;
        let failure = if receipt["previousRevision"] != state.revision {
            Some(("revisionConflict", "vault revision changed before recovery"))
        } else if value.is_none() {
            Some(("storageWriteNotApplied", "vault entry was not written"))
        } else {
            None
        };
        if let Some((code, message)) = failure {
            receipt["state"] = json!("blocked");
            receipt["error"] = json!({"code":code,"message":message});
            self.save_operation(&receipt)?;
            return Ok(());
        }
        state.revision = state
            .revision
            .checked_add(1)
            .ok_or_else(|| error("revisionConflict", "vault revision exhausted"))?;
        state.entry_id = Some(id);
        receipt["state"] = json!("completed");
        receipt["revision"] = json!(state.revision);
        state.receipt = Some(receipt.clone());
        self.save_state(state)?;
        self.save_operation(&receipt)?;
        Ok(())
    }
    pub fn operation(&self, id: &str, registry: &WorkbenchOwner) -> Result<Option<Value>> {
        wire::request_id(id)?;
        if !self.worker && !self.flight.lock().unwrap().is_empty() {
            return Self::operation_offline(&self.home, id);
        }
        let receipt = storage::read_json::<Value>(&self.operation_path(id))?;
        if receipt.is_none() {
            for path in storage::json_records(&self.home.join("host/vault-slots"), false)? {
                let state: SlotState = storage::read(&path)?;
                if let Some(receipt) = state.receipt.filter(|receipt| receipt["requestId"] == id) {
                    self.save_operation(&receipt)?;
                    return Ok(Some(receipt));
                }
            }
            return Ok(None);
        }
        let receipt = receipt.unwrap();
        if receipt["state"] != "acceptedPending" {
            return Ok(Some(receipt));
        }
        let slot: Slot = serde_json::from_value(receipt["slot"].clone())?;
        let mut state = self.state(&slot, registry)?;
        self.recover(&mut state)?;
        storage::read_json(&self.operation_path(id))
    }
    pub fn dispatch(
        &self,
        method: &str,
        params: Value,
        generation: &str,
        registry: &WorkbenchOwner,
    ) -> Result<Value> {
        self.idle()?;
        let slot: Slot = serde_json::from_value(params["slot"].clone())?;
        self.guard_cloud_write(method, &params, &slot, registry)?;
        self.dispatch_seed(method, params, generation, registry.vault_seed(&slot)?)
    }
    fn dispatch_seed(
        &self,
        method: &str,
        params: Value,
        generation: &str,
        seed: Option<Receipt>,
    ) -> Result<Value> {
        if method == "vault.read" {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Read {
                slot: Slot,
                interaction_allowed: Option<bool>,
            }
            let input: Read = serde_json::from_value(params)?;
            let read = |vault: &Self| {
                let mut state = vault.state_seed(&input.slot, seed)?;
                vault.recover(&mut state)?;
                // 只复用本代非交互 provider 读取；先恢复并核对权威 revision，失败仍可重试。
                let cache_key = if input.interaction_allowed == Some(false)
                    && matches!(input.slot, Slot::ProviderCredential { .. })
                {
                    Some(Self::slot_key(&serde_json::to_value(&input.slot)?)?)
                } else {
                    None
                };
                if let Some(key) = &cache_key
                    && let Some(cached) = vault.provider_reads.lock().unwrap().get(key)
                    && cached.generation == generation
                    && cached.revision == state.revision
                    && cached.entry_id == state.entry_id
                {
                    return Ok(json!({"revision":state.revision,"value":cached.value}));
                }
                let value = match &state.entry_id {
                    Some(id) => vault
                        .read_slot(&input.slot, id)?
                        .ok_or_else(|| error("storageMissing", "current vault entry is missing"))?,
                    None => Value::Null,
                };
                if let Some(key) = cache_key {
                    vault.provider_reads.lock().unwrap().insert(
                        key,
                        ProviderRead {
                            generation: generation.to_owned(),
                            revision: state.revision,
                            entry_id: state.entry_id,
                            value: value.clone(),
                        },
                    );
                }
                Ok(json!({"revision":state.revision,"value":value}))
            };
            return if input.interaction_allowed == Some(false) {
                self.without_interaction(read)
            } else {
                read(self)
            };
        }
        if method != "vault.replace" {
            return Err(error("methodNotFound", "unknown vault method"));
        }
        let input: Replace = serde_json::from_value(params)?;
        wire::request_id(&input.request_id)?;
        if input.expected_generation != generation {
            return Err(error("generationMismatch", "Host generation changed"));
        }
        self.replace_seed(input, seed, false, None)
    }
    fn replace(
        &self,
        input: Replace,
        registry: &WorkbenchOwner,
        native_subscription: bool,
    ) -> Result<Value> {
        self.idle()?;
        let seed = registry.vault_seed(&input.slot)?;
        self.replace_seed(input, seed, native_subscription, None)
    }
    fn replace_seed(
        &self,
        input: Replace,
        seed: Option<Receipt>,
        native_subscription: bool,
        provider: Option<(&str, &str)>,
    ) -> Result<Value> {
        let mut state = self.state_seed(&input.slot, seed)?;
        if provider.is_some()
            && let Some(previous) = Self::operation_offline(&self.home, &input.request_id)?
        {
            // 工作台的副本只能查询，不能借用同 ID 的其他写入去提交配置。
            ensure!(
                previous["state"] == "blocked"
                    && previous["slot"] == serde_json::to_value(&input.slot)?
                    && previous["previousRevision"] == input.expected_revision
                    && previous.get("providerSave").is_none(),
                error("requestConflict", "vault requestId is already in use")
            );
            return Ok(previous);
        }
        self.recover_for_write(&mut state)?;
        if let Some(previous) = Self::operation_offline(&self.home, &input.request_id)? {
            if previous["slot"] != serde_json::to_value(&input.slot)?
                || previous["previousRevision"] != input.expected_revision
            {
                return Err(error(
                    "requestConflict",
                    "vault requestId binds different parameters",
                ));
            }
            let entry = previous["entryId"]
                .as_str()
                .ok_or_else(|| error("invalidRequest", "missing vault operation entryId"))?;
            let value = self.read_slot(&input.slot, entry)?;
            if value.is_none() && previous["state"] == "completed" {
                return Err(error(
                    "storageMissing",
                    "completed vault operation entry is missing",
                ));
            }
            if value.is_some_and(|value| value != input.value) {
                return Err(error(
                    "requestConflict",
                    "vault requestId binds a different value",
                ));
            }
            return Ok(previous);
        }
        if !native_subscription {
            let source = match &input.slot {
                Slot::SubscriptionAccount {
                    source_id,
                    provider_id,
                } if provider_id == "openai" => Some(source_id),
                Slot::SubscriptionTransport { source_id } => Some(source_id),
                _ => None,
            };
            if let Some(source) = source
                && self.subscription_owner(source)?.is_some()
            {
                return Err(error(
                    "subscriptionOwnerRequired",
                    "subscription credentials are owned by the Host",
                ));
            }
        }
        if state.revision != input.expected_revision {
            return Err(error("revisionConflict", "vault revision changed"));
        }
        if !input.value.is_null() {
            match &input.slot {
                Slot::ProviderCredential { .. } => ensure!(
                    input.value.as_str().is_some_and(|s| !s.is_empty()),
                    "provider credential requires a nonempty string or null"
                ),
                _ => ensure!(
                    input.value.is_object(),
                    "subscription slot requires a complete object or null"
                ),
            }
        }
        let revision = state
            .revision
            .checked_add(1)
            .ok_or_else(|| error("revisionConflict", "vault revision exhausted"))?;
        let entry_id = uuid::Uuid::new_v4().to_string();
        let mut receipt = json!({"requestId":input.request_id,"method":"vault.replace","slot":input.slot,"previousRevision":input.expected_revision,"entryId":entry_id,"state":"acceptedPending"});
        if let Some((owner, target)) = provider {
            receipt["providerSave"] = provider::binding(owner, target, &receipt);
        }
        self.save_operation(&receipt)?;
        let apply = || -> Result<Value> {
            if let Err(cause) = self.write_slot(&input.slot, &entry_id, &input.value) {
                if provider.is_some() && self.provider_write_rejected(&entry_id, &cause) {
                    let code = cause
                        .downcast_ref::<wire::Error>()
                        .map_or("storageWriteNotApplied", |e| e.code);
                    receipt["state"] = json!("blocked");
                    receipt["error"] =
                        json!({"code":code,"message":"provider credential was not stored"});
                    self.save_operation(&receipt)?;
                    return Ok(receipt);
                }
                return Err(cause);
            }
            state.revision = revision;
            state.entry_id = Some(entry_id);
            receipt["revision"] = json!(revision);
            receipt["state"] = json!("completed");
            state.receipt = Some(receipt.clone());
            self.save_state(&state)?;
            self.save_operation(&receipt)?;
            Ok(receipt)
        };
        apply().map_err(|cause| {
            if provider.is_some() {
                error(
                    "outcomeUnknown",
                    "inspect original provider credential receipt",
                )
            } else {
                cause
            }
        })
    }
    pub(crate) fn subscription_account(
        &self,
        source: &str,
        registry: &WorkbenchOwner,
    ) -> Result<(u64, Value)> {
        self.subscription_slot(
            &Slot::SubscriptionAccount {
                source_id: source.to_owned(),
                provider_id: "openai".into(),
            },
            registry,
        )
    }
    fn subscription_slot(&self, slot: &Slot, registry: &WorkbenchOwner) -> Result<(u64, Value)> {
        let mut state = self.state(slot, registry)?;
        self.recover(&mut state)?;
        let value = match state.entry_id {
            Some(id) => self
                .read_slot(slot, &id)?
                .ok_or_else(|| error("storageMissing", "current vault entry is missing"))?,
            None => Value::Null,
        };
        Ok((state.revision, value))
    }
    pub(crate) fn subscription_transport(
        &self,
        source: &str,
        registry: &WorkbenchOwner,
    ) -> Result<(u64, Value)> {
        self.subscription_slot(
            &Slot::SubscriptionTransport {
                source_id: source.to_owned(),
            },
            registry,
        )
    }
    #[cfg(test)]
    pub(crate) fn replace_subscription_transport(
        &self,
        source: &str,
        request_id: &str,
        expected_revision: u64,
        value: Value,
        registry: &WorkbenchOwner,
    ) -> Result<Value> {
        wire::request_id(request_id)?;
        self.replace(
            Replace {
                request_id: request_id.to_owned(),
                expected_generation: String::new(),
                slot: Slot::SubscriptionTransport {
                    source_id: source.to_owned(),
                },
                expected_revision,
                value,
            },
            registry,
            true,
        )
    }
    pub(crate) fn replace_subscription_account(
        &self,
        source: &str,
        request_id: &str,
        expected_revision: u64,
        value: Value,
        registry: &WorkbenchOwner,
    ) -> Result<Value> {
        wire::request_id(request_id)?;
        self.replace(
            Replace {
                request_id: request_id.to_owned(),
                expected_generation: String::new(),
                slot: Slot::SubscriptionAccount {
                    source_id: source.to_owned(),
                    provider_id: "openai".into(),
                },
                expected_revision,
                value,
            },
            registry,
            true,
        )
    }
    pub(crate) fn subscription_owner(&self, source: &str) -> Result<Option<Value>> {
        wire::request_id(source)?;
        storage::read_json(
            &self
                .home
                .join("host/subscription-owners")
                .join(format!("{source}.json")),
        )
    }
    pub fn new(home: &Path) -> Self {
        Self {
            provider_reads: Arc::new(Mutex::new(BTreeMap::new())),
            home: home.to_owned(),
            owner: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "macos")]
            authority: Arc::new(Mutex::new(None)),
            flight: Arc::new(Mutex::new(BTreeMap::new())),
            worker: false,
            closing: Arc::new(AtomicBool::new(false)),
            idle_notice: Arc::new(tokio::sync::Notify::new()),
            reset_gate: Arc::default(),
            gates: Arc::new(Mutex::new(BTreeMap::new())),
            interaction_allowed: true,
            #[cfg(test)]
            isolated_files: false,
            #[cfg(all(test, target_os = "macos"))]
            legacy_fixture_key: None,
            #[cfg(test)]
            locked: std::cell::Cell::new(false),
            #[cfg(test)]
            read_failure: std::cell::Cell::new(None),
            #[cfg(test)]
            read_failure_after: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            read_failure_once: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            #[cfg(test)]
            write_failure: None,
            #[cfg(test)]
            before_write: None,
            #[cfg(test)]
            backend_reads: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            interactive_reads: Default::default(),
            #[cfg(test)]
            authorized: Default::default(),
        }
    }
    #[cfg(test)]
    pub(crate) fn backend_read_count(&self) -> usize {
        self.backend_reads.load(Ordering::Relaxed)
    }
    #[cfg(test)]
    pub fn isolated_files(home: &Path) -> Self {
        Self {
            provider_reads: Arc::new(Mutex::new(BTreeMap::new())),
            home: home.to_owned(),
            owner: Arc::new(Mutex::new(None)),
            #[cfg(target_os = "macos")]
            authority: Arc::new(Mutex::new(None)),
            flight: Arc::new(Mutex::new(BTreeMap::new())),
            worker: false,
            closing: Arc::new(AtomicBool::new(false)),
            idle_notice: Arc::new(tokio::sync::Notify::new()),
            reset_gate: Arc::default(),
            gates: Arc::new(Mutex::new(BTreeMap::new())),
            interaction_allowed: true,
            isolated_files: true,
            #[cfg(all(test, target_os = "macos"))]
            legacy_fixture_key: None,
            locked: std::cell::Cell::new(false),
            #[cfg(test)]
            read_failure: std::cell::Cell::new(None),
            #[cfg(test)]
            read_failure_after: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            read_failure_once: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            #[cfg(test)]
            write_failure: None,
            #[cfg(test)]
            before_write: None,
            backend_reads: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
            #[cfg(test)]
            interactive_reads: Default::default(),
            #[cfg(test)]
            authorized: Default::default(),
        }
    }
    pub fn write(&self, entry: &str, value: &Value) -> Result<()> {
        self.idle()?;
        crate::wire::request_id(entry)?;
        if let Some(current) = self.read(entry)? {
            if current != *value {
                return Err(error(
                    "requestConflict",
                    "vault entry already contains a different value",
                ));
            }
            return Ok(());
        }
        #[cfg(test)]
        if let Some(before_write) = &self.before_write {
            before_write();
        }
        #[cfg(test)]
        if self.isolated_files {
            if let Some((code, applied)) = self.write_failure {
                if applied {
                    self.write_file(entry, value)?;
                }
                return Err(error(code, "private storage diagnostic"));
            }
            return self.write_file(entry, value);
        }
        #[cfg(target_os = "macos")]
        {
            let owner = self.owner.lock().unwrap().clone();
            let authority = self.authority.lock().unwrap().clone();
            crate::credential_io::execute_with_cancel(
                owner.as_deref(),
                authority.as_ref(),
                crate::credential_io::Request::Write {
                    entry: entry.to_owned(),
                    value: value.clone(),
                },
                Some(&self.closing),
            )?;
        }
        #[cfg(not(target_os = "macos"))]
        {
            self.write_file(entry, value)?;
        }
        ensure!(
            self.read(entry)?.as_ref() == Some(value),
            "vault read-back verification failed"
        );
        Ok(())
    }
    pub(crate) fn read_without_interaction(&self, entry: &str) -> Result<Option<Value>> {
        self.without_interaction(|vault| vault.read(entry))
    }
    fn without_interaction<T>(&self, read: impl FnOnce(&Self) -> Result<T>) -> Result<T> {
        self.idle()?;
        let mut noninteractive = self.clone();
        noninteractive.interaction_allowed = false;
        read(&noninteractive)
    }
    pub fn read(&self, entry: &str) -> Result<Option<Value>> {
        self.idle()?;
        crate::wire::request_id(entry)?;
        #[cfg(test)]
        self.backend_reads.fetch_add(1, Ordering::Relaxed);
        #[cfg(test)]
        if let Some(code) = self.read_failure.get() {
            let remaining = self.read_failure_after.load(Ordering::SeqCst);
            if remaining == 0 {
                if self.read_failure_once.swap(false, Ordering::SeqCst) {
                    // 单次故障注入后转为永不再次触发，确保测试能精确检出中间层是否误吞错误。
                    self.read_failure_after.store(usize::MAX, Ordering::SeqCst);
                }
                return Err(error(code, "isolated credential failure"));
            }
            if remaining != usize::MAX {
                self.read_failure_after
                    .store(remaining - 1, Ordering::SeqCst);
            }
        }
        #[cfg(test)]
        if self.locked.get() {
            return Err(error("storageLocked", "isolated vault is locked"));
        }
        #[cfg(test)]
        if self.isolated_files {
            if self.interaction_allowed {
                self.interactive_reads.fetch_add(1, Ordering::Relaxed);
            }
            return self.read_file(entry);
        }
        #[cfg(target_os = "macos")]
        {
            let owner = self.owner.lock().unwrap().clone();
            let authority = self.authority.lock().unwrap().clone();
            crate::credential_io::execute_with_cancel(
                owner.as_deref(),
                authority.as_ref(),
                crate::credential_io::Request::Read {
                    entry: entry.to_owned(),
                    interaction_allowed: self.interaction_allowed,
                },
                Some(&self.closing),
            )
        }
        #[cfg(not(target_os = "macos"))]
        self.read_file(entry)
    }

    fn read_entries_batch(
        &self,
        entries: &[String],
        _inspect_only: bool,
    ) -> Result<BTreeMap<String, Result<Option<Value>>>> {
        self.idle()?;
        for entry in entries {
            crate::wire::request_id(entry)?;
        }
        #[cfg(test)]
        if self.isolated_files {
            let mut results = BTreeMap::new();
            for entry in entries {
                results.insert(entry.clone(), self.read(entry));
            }
            return Ok(results);
        }
        #[cfg(all(test, target_os = "macos"))]
        if let Some(key) = self.legacy_fixture_key {
            self.backend_reads.fetch_add(1, Ordering::Relaxed);
            if self.interaction_allowed {
                self.interactive_reads.fetch_add(1, Ordering::Relaxed);
            }
            let raw = crate::credential_io::read_batch_with_key(
                &self.home,
                "fixture",
                entries,
                _inspect_only,
                || {
                    ensure!(
                        !self.locked.get() || self.interaction_allowed,
                        error("storageAuthorizationRequired", "fixture is locked")
                    );
                    Ok(key)
                },
            )?;
            return crate::credential_io::parse_batch_reply(Some(raw));
        }
        #[cfg(target_os = "macos")]
        {
            let owner = self.owner.lock().unwrap().clone();
            let authority = self.authority.lock().unwrap().clone();
            let raw = crate::credential_io::execute_with_cancel(
                owner.as_deref(),
                authority.as_ref(),
                crate::credential_io::Request::ReadBatch {
                    inspect_only: _inspect_only,
                    entries: entries.to_vec(),
                    interaction_allowed: self.interaction_allowed,
                },
                Some(&self.closing),
            )?;
            crate::credential_io::parse_batch_reply(raw)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let mut results = BTreeMap::new();
            for entry in entries {
                results.insert(entry.clone(), self.read(entry));
            }
            Ok(results)
        }
    }

    fn authorize_entries(&self, entries: &[String]) -> Result<()> {
        self.idle()?;
        for entry in entries {
            crate::wire::request_id(entry)?;
        }
        #[cfg(test)]
        if self.isolated_files {
            *self.authorized.lock().unwrap() = entries.to_vec();
            if self.locked.get() {
                return Err(error("storageLocked", "isolated vault is locked"));
            }
            return Ok(());
        }
        #[cfg(target_os = "macos")]
        {
            let owner = self.owner.lock().unwrap().clone();
            let authority = self.authority.lock().unwrap().clone();
            let _ = crate::credential_io::execute_with_cancel(
                owner.as_deref(),
                authority.as_ref(),
                crate::credential_io::Request::Authorize {
                    entries: entries.to_vec(),
                },
                Some(&self.closing),
            )?;
            Ok(())
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = entries;
            Ok(())
        }
    }

    #[cfg(all(test, target_os = "macos"))]
    fn service(&self) -> String {
        format!(
            "org.areal.host.v1.{}",
            storage::digest(self.home.as_os_str().as_encoded_bytes())
        )
    }
    #[cfg(any(test, not(target_os = "macos")))]
    fn path(&self, entry: &str) -> PathBuf {
        self.home.join("host/vault").join(format!("{entry}.json"))
    }
    #[cfg(any(test, not(target_os = "macos")))]
    fn read_file(&self, entry: &str) -> Result<Option<Value>> {
        storage::read_json(&self.path(entry)).map_err(Self::stored_read_error)
    }
    fn stored_read_error(cause: anyhow::Error) -> anyhow::Error {
        if cause.is::<serde_json::Error>() {
            error("envelopeCorrupted", "invalid stored credential data")
        } else {
            error("storageLocked", "credential file cannot be read")
        }
    }
    #[cfg(any(test, not(target_os = "macos")))]
    fn write_file(&self, entry: &str, value: &Value) -> Result<()> {
        storage::private_dir(&self.home.join("host/vault"))?;
        std::fs::File::open(self.home.join("host"))?.sync_all()?;
        storage::write(&self.path(entry), value)?;
        ensure!(
            storage::read_json::<Value>(&self.path(entry))?.as_ref() == Some(value),
            "vault read-back verification failed"
        );
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workbench_owner::Source;

    #[test]
    fn upgrade_v17_remote_backup_allows_absent_sealed_directory() {
        let root = tempfile::tempdir().unwrap();
        let vault = Vault::isolated_files(root.path());
        vault
            .backup_remote_entry(&uuid::Uuid::new_v4().to_string())
            .unwrap();
        assert!(!root.path().join("host").exists());
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "creates and removes one synthetic login Keychain item"]
    fn noninteractive_retirement_read_preserves_keychain_interaction_state() {
        use fs2::FileExt;
        use security_framework::os::macos::keychain::SecKeychain;
        let root = tempfile::tempdir().unwrap();
        let home = storage::prepare_host_home(root.path()).unwrap();
        storage::private_dir(&home.join("host/vault-operations")).unwrap();
        let owner = Arc::new(storage::open_private(&home.join("host.lock"), true).unwrap());
        owner.try_lock_exclusive().unwrap();
        let identity = crate::HostIdentity {
            version: crate::VERSION,
            host_id: uuid::Uuid::new_v4().to_string(),
            generation: uuid::Uuid::new_v4().to_string(),
            socket_path: storage::control_socket(&home.join("host")).unwrap(),
            auth_file: home.join("host/auth.json"),
            pid: std::process::id(),
            executable_version: "fixture".into(),
            executable_digest: None,
        };
        storage::write(
            &home.join("host/auth-binding.json"),
            &crate::auth_binding::Binding::new(&identity, &owner, "synthetic-auth").unwrap(),
        )
        .unwrap();
        storage::write(&identity.auth_file, &"synthetic-auth").unwrap();
        let mut vault = Vault::new(&home);
        vault.hold_owner(owner, &identity, "synthetic-auth");
        let service = vault.service();
        let entry = uuid::Uuid::new_v4().to_string();
        storage::write(
            &home.join("host/vault-operations/fixture.json"),
            &json!({"entryId":entry,"state":"acceptedPending"}),
        )
        .unwrap();
        let before = SecKeychain::user_interaction_allowed().unwrap();
        let created = std::process::Command::new("/usr/bin/security")
            .args([
                "add-generic-password",
                "-s",
                &service,
                "-a",
                &entry,
                "-w",
                r#"{"synthetic":true}"#,
                "-T",
                "/usr/bin/security",
            ])
            .output()
            .unwrap();
        assert!(created.status.success(), "synthetic entry creation failed");
        let started = std::time::Instant::now();
        let result = vault.read_without_interaction(&entry);
        let elapsed = started.elapsed();
        let after = SecKeychain::user_interaction_allowed();
        let deleted = std::process::Command::new("/usr/bin/security")
            .args(["delete-generic-password", "-s", &service, "-a", &entry])
            .output()
            .unwrap();
        assert!(deleted.status.success(), "synthetic entry cleanup failed");
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "read waited: {elapsed:?}"
        );
        assert!(result.unwrap_err().to_string().contains("storageLocked"));
        assert_eq!(after.unwrap(), before);
        assert!(vault.read_without_interaction(&entry).unwrap().is_none());
        assert_eq!(SecKeychain::user_interaction_allowed().unwrap(), before);
    }

    struct Fixture {
        _root: tempfile::TempDir,
        registry: WorkbenchOwner,
        slot: Slot,
    }
    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let home = root.path().join("home");
            storage::private_dir(&home.join("host")).unwrap();
            let core = root.path().join("core");
            storage::private_dir(&core).unwrap();
            let profile = root.path().join("profile");
            storage::private_dir(&profile).unwrap();
            let source = Source {
                profile,
                core_home: core,
                legacy_service_home: root.path().join("legacy"),
            };
            let mut registry = WorkbenchOwner::new(&home).unwrap();
            registry.vault = Vault::isolated_files(&home);
            let registered = registry.register_fixture(&source);
            let slot = Slot::SubscriptionAccount {
                source_id: registered,
                provider_id: "chatgpt".into(),
            };
            Self {
                _root: root,
                registry,
                slot,
            }
        }
        fn replace(&self, id: &str, revision: u64, value: Value) -> Result<Value> {
            self.registry.vault.dispatch("vault.replace",json!({"requestId":id,"expectedGeneration":"generation","slot":self.slot,"expectedRevision":revision,"value":value}),"generation",&self.registry)
        }
        fn read(&self) -> Result<Value> {
            self.registry.vault.dispatch(
                "vault.read",
                json!({"slot":self.slot}),
                "generation",
                &self.registry,
            )
        }
    }

    fn provider_targets(references: &[String]) -> ProviderStorage {
        ProviderStorage {
            references: references.iter().cloned().collect(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn provider_storage_recovery_preserves_other_slots_and_declines_temporary_failures() {
        let fixture = Fixture::new();
        let vault = &fixture.registry.vault;
        let source = fixture.slot.source_id().unwrap();
        fixture
            .replace(
                &uuid::Uuid::new_v4().to_string(),
                0,
                json!({"token":"subscription"}),
            )
            .unwrap();
        let remote = uuid::Uuid::new_v4().to_string();
        vault.write(&remote, &json!("pairing")).unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            vault
                .reset_provider_storage(
                    source,
                    Default::default(),
                    "local",
                    &command,
                    &fixture.registry
                )
                .await
                .unwrap(),
            0
        );
        assert_eq!(fixture.read().unwrap()["value"]["token"], "subscription");
        assert_eq!(vault.read(&remote).unwrap(), Some(json!("pairing")));
        let reference = "AREAL_CREDENTIAL_fixture".to_string();
        let slot = Slot::ProviderCredential {
            source_id: source.into(),
            reference: reference.clone(),
        };
        let id = uuid::Uuid::new_v4().to_string();
        vault.write(&id, &json!("provider")).unwrap();
        vault
            .save_state(&SlotState {
                version: None,
                slot: slot.clone(),
                revision: 1,
                entry_id: Some(id.clone()),
                receipt: None,
            })
            .unwrap();
        for code in [
            "storageLocked",
            "storageTimeout",
            "storageAuthorizationRequired",
            "credentialHostRestartRequired",
        ] {
            vault.read_failure.set(Some(code));
            let cause = vault
                .reset_provider_storage(
                    source,
                    provider_targets(std::slice::from_ref(&reference)),
                    "local",
                    &command,
                    &fixture.registry,
                )
                .await
                .unwrap_err();
            assert_eq!(cause.downcast_ref::<wire::Error>().unwrap().code, code);
            assert!(!vault.reset_plan_path("local", &command).exists());
        }
        vault.read_failure.set(None);
        let pending = json!({"state":"acceptedPending","requestId":uuid::Uuid::new_v4().to_string(),"slot":slot,"previousRevision":1,"entryId":uuid::Uuid::new_v4().to_string()});
        vault.save_operation(&pending).unwrap();
        let cause = vault
            .reset_provider_storage(
                source,
                provider_targets(&[reference]),
                "local",
                &command,
                &fixture.registry,
            )
            .await
            .unwrap_err();
        assert_eq!(
            cause.downcast_ref::<wire::Error>().unwrap().code,
            "operationPending"
        );
        assert_eq!(vault.read(&id).unwrap(), Some(json!("provider")));
        assert_eq!(
            storage::read::<SlotState>(&vault.state_path(&slot).unwrap())
                .unwrap()
                .revision,
            1
        );
        assert_eq!(
            storage::read::<Value>(&vault.operation_path(pending["requestId"].as_str().unwrap()))
                .unwrap(),
            pending
        );
    }

    #[tokio::test]
    async fn vault_reset_rejects_competing_commands_and_replays_original_after_first_rename() {
        let f = Fixture::new();
        let vault = &f.registry.vault;
        let source = f.slot.source_id().unwrap();
        let mut ids = [
            uuid::Uuid::new_v4().to_string(),
            uuid::Uuid::new_v4().to_string(),
        ];
        ids.sort();
        let mut references = Vec::new();
        let mut slots = Vec::new();
        for id in &ids {
            let reference = format!("AREAL_CREDENTIAL_{}", id.replace('-', ""));
            let slot = Slot::ProviderCredential {
                source_id: source.into(),
                reference: reference.clone(),
            };
            vault.write(id, &json!("value")).unwrap();
            storage::write_bytes(&vault.path(id), b"{").unwrap();
            vault
                .save_state(&SlotState {
                    version: None,
                    slot: slot.clone(),
                    revision: 1,
                    entry_id: Some(id.clone()),
                    receipt: None,
                })
                .unwrap();
            slots.push(slot);
            references.push(reference);
        }
        let command = uuid::Uuid::new_v4().to_string();
        let archive = vault.home.join("host/vault-archived/local").join(&command);
        let conflict = archive.join(format!("{}.json", ids[1]));
        storage::private_dir(&conflict).unwrap();
        let failure = vault
            .reset_provider_storage(
                source,
                provider_targets(&references),
                "local",
                &command,
                &f.registry,
            )
            .await
            .unwrap_err();
        assert_eq!(failure.to_string(), "SUBMISSION_UNKNOWN");
        assert!(archive.join(format!("{}.json", ids[0])).is_file());
        assert!(vault.path(&ids[1]).is_file());
        std::fs::remove_dir(conflict).unwrap();
        let competing = uuid::Uuid::new_v4().to_string();
        for scope in ["local", "another-principal"] {
            let error = vault
                .reset_provider_storage(
                    source,
                    provider_targets(&references),
                    scope,
                    &competing,
                    &f.registry,
                )
                .await
                .unwrap_err();
            assert_eq!(
                error.downcast_ref::<wire::Error>().unwrap().code,
                "storageBusy"
            );
            assert!(!vault.reset_plan_path(scope, &competing).exists());
            assert!(
                !vault
                    .home
                    .join("host/vault-archived")
                    .join(scope)
                    .join(&competing)
                    .exists()
            );
            assert!(vault.path(&ids[1]).is_file());
        }
        let replacement = uuid::Uuid::new_v4().to_string();
        vault.write(&replacement, &json!("replacement")).unwrap();
        vault
            .save_state(&SlotState {
                version: None,
                slot: slots[0].clone(),
                revision: 2,
                entry_id: Some(replacement.clone()),
                receipt: None,
            })
            .unwrap();
        let restarted = Vault::isolated_files(&vault.home);
        for _ in 0..2 {
            assert_eq!(
                restarted
                    .reset_provider_storage(
                        source,
                        Default::default(),
                        "local",
                        &command,
                        &f.registry
                    )
                    .await
                    .unwrap(),
                2
            );
            assert!(
                ids.iter()
                    .all(|id| archive.join(format!("{id}.json")).is_file()
                        && !vault.path(id).exists())
            );
            let first: SlotState = storage::read(&vault.state_path(&slots[0]).unwrap()).unwrap();
            assert_eq!(first.entry_id.as_ref(), Some(&replacement));
            let second: SlotState = storage::read(&vault.state_path(&slots[1]).unwrap()).unwrap();
            assert_eq!((second.entry_id, second.revision), (None, 2));
        }
        assert_eq!(
            restarted
                .reset_provider_storage(
                    source,
                    provider_targets(&references),
                    "local",
                    &competing,
                    &f.registry
                )
                .await
                .unwrap(),
            0
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn noninteractive_provider_reads_reuse_only_current_generation_and_revision() {
        let f = Fixture::new();
        let vault = &f.registry.vault;
        let slot = Slot::ProviderCredential {
            source_id: f.slot.source_id().unwrap().into(),
            reference: "AREAL_CREDENTIAL_cache_fixture".into(),
        };
        let replace = |revision, value| {
            vault.dispatch("vault.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":"generation","slot":slot,"expectedRevision":revision,"value":value}), "generation", &f.registry).unwrap();
        };
        replace(0, json!("synthetic-first"));
        let params = json!({"slot":slot,"interactionAllowed":false});
        let read = |generation| {
            vault.dispatch_async("vault.read", params.clone(), generation, &f.registry)
        };
        vault.locked.set(true);
        for _ in 0..2 {
            assert!(
                read("generation")
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("storageLocked")
            );
        }
        vault.locked.set(false);
        let before = vault.backend_reads.load(Ordering::Relaxed);
        let (first, second) = tokio::join!(read("generation"), read("generation"));
        assert_eq!(first.unwrap(), second.unwrap());
        assert_eq!(vault.backend_reads.load(Ordering::Relaxed) - before, 1);
        vault
            .dispatch_async(
                "vault.read",
                json!({"slot":slot}),
                "generation",
                &f.registry,
            )
            .await
            .unwrap();
        assert_eq!(vault.backend_reads.load(Ordering::Relaxed) - before, 2);
        read("next-generation").await.unwrap();
        assert_eq!(vault.backend_reads.load(Ordering::Relaxed) - before, 3);
        replace(1, json!("synthetic-second"));
        let before = vault.backend_reads.load(Ordering::Relaxed);
        assert_eq!(
            read("generation").await.unwrap()["value"],
            "synthetic-second"
        );
        assert_eq!(vault.backend_reads.load(Ordering::Relaxed) - before, 1);
        replace(2, Value::Null);
        assert!(read("generation").await.unwrap()["value"].is_null());
        let restarted = Vault::isolated_files(&vault.home);
        restarted
            .dispatch_async("vault.read", params, "generation", &f.registry)
            .await
            .unwrap();
        assert_eq!(restarted.backend_reads.load(Ordering::Relaxed), 1);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn blocked_subscription_write_does_not_block_another_provider_slot() {
        use std::time::Duration;
        let mut f = Fixture::new();
        let provider = Slot::ProviderCredential {
            source_id: f.slot.source_id().unwrap().into(),
            reference: "AREAL_CREDENTIAL_synthetic".into(),
        };
        f.registry.vault.dispatch("vault.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":"generation","slot":provider,"expectedRevision":0,"value":"synthetic"}), "generation", &f.registry).unwrap();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let barrier = Mutex::new(Some((entered_tx, release_rx)));
        f.registry.vault.before_write = Some(Arc::new(move || {
            if let Some((entered, release)) = barrier.lock().unwrap().take() {
                let _ = entered.send(());
                let _ = release.recv();
            }
        }));
        let id = uuid::Uuid::new_v4().to_string();
        let mut writing = Box::pin(f.registry.vault.dispatch_async("vault.replace", json!({"requestId":id,"expectedGeneration":"generation","slot":f.slot,"expectedRevision":0,"value":{"synthetic":true}}), "generation", &f.registry));
        tokio::select! {
            result=entered_rx=>result.unwrap(),
            result=&mut writing=>panic!("write ended before barrier: {result:?}"),
        }
        let other = tokio::time::timeout(
            Duration::from_secs(1),
            f.registry.vault.dispatch_async(
                "vault.read",
                json!({"slot":provider,"interactionAllowed":false}),
                "generation",
                &f.registry,
            ),
        )
        .await;
        let pending = f
            .registry
            .vault
            .operation_async(&id, &f.registry)
            .await
            .unwrap()
            .unwrap();
        release_tx.send(()).unwrap();
        let done = writing.await.unwrap();
        assert_eq!(pending["state"], "acceptedPending");
        assert_eq!(done["revision"], 1);
        assert_eq!(
            other
                .expect("subscription credential blocked an unrelated provider slot")
                .unwrap()["value"],
            "synthetic"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn remote_initialization_does_not_conflict_with_subscription_io() {
        let f = Fixture::new();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let vault = f.registry.vault.clone();
        let source = f.slot.source_id().unwrap().to_owned();
        let mut writing = Box::pin(vault.run(
            json!({"slot":{"kind":"subscriptionTransport","sourceId":source}}),
            move |_| {
                let _ = entered_tx.send(());
                release_rx.recv()?;
                Ok(())
            },
        ));
        tokio::select! {
            result = entered_rx => result.unwrap(),
            result = &mut writing => panic!("subscription ended before barrier: {result:?}"),
        }
        let remote = crate::remote_state::RemoteState::new(&f.registry.vault.home);
        let request = uuid::Uuid::new_v4().to_string();
        use base64::Engine;
        let noise = base64::engine::general_purpose::STANDARD.encode(
            libp2p_identity::Keypair::ed25519_from_bytes([7u8; 32])
                .unwrap()
                .to_protobuf_encoding()
                .unwrap(),
        );
        let identity = crate::HostIdentity {
            version: crate::VERSION,
            host_id: uuid::Uuid::new_v4().to_string(),
            generation: "generation".into(),
            pid: std::process::id(),
            socket_path: f.registry.vault.home.join("socket"),
            auth_file: f.registry.vault.home.join("auth"),
            executable_version: "fixture".into(),
            executable_digest: None,
        };
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let receipt = remote.dispatch_async("remote.replace", json!({"requestId":request,"expectedGeneration":"generation","expectedRevision":0,"sourceId":f.slot.source_id().unwrap(),"config":{"identity":noise,"devices":[]}}), "fixture", "generation", &f.registry, &[]).await?;
            let snapshot = remote.snapshot_async(&f.registry).await?;
            ensure!(snapshot["revision"] == 1 && receipt["state"] == "completed", "Remote write did not settle");
            remote.handoff_async(json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":"generation","sourceId":f.slot.source_id().unwrap(),"expectedRevision":1}), &identity, &f.registry).await
        }).await;
        release_tx.send(()).unwrap();
        writing.await.unwrap();
        assert_eq!(
            result.unwrap().unwrap()["owner"],
            "native",
            "订阅 I/O 不能阻止 Remote 初始化与 handoff"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn remote_write_survives_waiter_cancel_without_premature_recovery() {
        let mut f = Fixture::new();
        let provider_slot = Slot::ProviderCredential {
            source_id: f.slot.source_id().unwrap().into(),
            reference: "AREAL_CREDENTIAL_synthetic".into(),
        };
        f.registry.vault.dispatch("vault.replace", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":"generation","slot":provider_slot,"expectedRevision":0,"value":"synthetic-provider"}), "generation", &f.registry).unwrap();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entered_tx = Mutex::new(Some(entered_tx));
        let release_rx = Mutex::new(release_rx);
        f.registry.vault.before_write = Some(Arc::new(move || {
            if let Some(entered) = entered_tx.lock().unwrap().take() {
                let _ = entered.send(());
                release_rx.lock().unwrap().recv().unwrap();
            }
        }));
        let remote = crate::remote_state::RemoteState::new(&f.registry.vault.home);
        let request = uuid::Uuid::new_v4().to_string();
        let params = json!({"requestId":request,"expectedGeneration":"generation","expectedRevision":0,"sourceId":f.slot.source_id().unwrap(),"config":{"identity":"synthetic-noise","devices":[]}});
        let mut writing = Box::pin(remote.dispatch_async(
            "remote.replace",
            params.clone(),
            "fixture",
            "generation",
            &f.registry,
            &[],
        ));
        tokio::select! {
            result = entered_rx => result.unwrap(),
            result = &mut writing => panic!("Remote write ended before barrier: {result:?}"),
        }
        drop(writing);
        let pending = remote.operation_async(&request, &f.registry).await;
        let sync_pending = remote.operation(&request, &f.registry);
        let provider = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            f.registry.vault.dispatch_async(
                "vault.read",
                json!({"slot":provider_slot}),
                "generation",
                &f.registry,
            ),
        )
        .await;
        release_tx.send(()).unwrap();
        while f.registry.vault.slot_in_flight(&Slot::RemoteIdentity) {
            f.registry.vault.idle_notice.notified().await;
        }
        let done = remote
            .operation_async(&request, &f.registry)
            .await
            .unwrap()
            .unwrap();
        let repeated = remote
            .dispatch_async(
                "remote.replace",
                params,
                "fixture",
                "generation",
                &f.registry,
                &[],
            )
            .await
            .unwrap();
        assert_eq!(pending.unwrap().unwrap()["state"], "acceptedPending");
        assert_eq!(sync_pending.unwrap().unwrap()["state"], "acceptedPending");
        assert_eq!(provider.unwrap().unwrap()["value"], "synthetic-provider");
        assert_eq!(done["state"], "completed");
        assert_eq!(done["revision"], 1);
        assert_eq!(repeated, done);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn cancelled_waiter_keeps_host_lock_and_close_waits_for_credential_io() {
        use fs2::FileExt;
        use std::{future::Future, task::Poll, time::Duration};
        let root = tempfile::tempdir().unwrap();
        let owner_path = root.path().join("host.lock");
        let owner = Arc::new(storage::open_private(&owner_path, true).unwrap());
        owner.try_lock_exclusive().unwrap();
        let mut vault = Vault::isolated_files(root.path());
        vault.hold_owner(
            owner.clone(),
            &crate::HostIdentity {
                version: crate::VERSION,
                host_id: uuid::Uuid::new_v4().to_string(),
                generation: uuid::Uuid::new_v4().to_string(),
                socket_path: root.path().join("socket"),
                auth_file: root.path().join("auth"),
                pid: std::process::id(),
                executable_version: "fixture".into(),
                executable_digest: None,
            },
            "fixture",
        );
        let idle_notice = vault.idle_notice.clone();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let entry = uuid::Uuid::new_v4().to_string();
        let entry_path = vault.path(&entry);
        let mut work = Box::pin(vault.run(Value::Null, move |worker| {
            let _ = entered_tx.send(());
            release_rx.recv()?;
            worker.write(&entry, &json!({"synthetic":true}))
        }));
        tokio::time::timeout(Duration::from_secs(5), async {
            tokio::select! {
                result=entered_rx=>result.unwrap(),
                result=&mut work=>panic!("worker ended before its barrier: {result:?}"),
            }
        })
        .await
        .unwrap();
        let mut closing = Box::pin(vault.close());
        let pending = std::future::poll_fn(|context| {
            Poll::Ready(closing.as_mut().poll(context).is_pending())
        })
        .await;
        assert!(pending, "关闭不能提前释放仍在执行的凭据事务");
        drop(closing);
        assert!(vault.idle().is_err(), "关闭开始后不能准入另一写者");
        drop(work);
        drop(vault);
        drop(owner);
        let contender = storage::open_private(&owner_path, false).unwrap();
        assert_eq!(
            contender.try_lock_exclusive().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        release_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), idle_notice.notified())
            .await
            .unwrap();
        // 其他并行测试的 fork→exec 窗口会短暂保留 CLOEXEC fd，等待实际释放。
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match contender.try_lock_exclusive() {
                    Ok(()) => break,
                    Err(cause) if cause.kind() == std::io::ErrorKind::WouldBlock => {
                        tokio::task::yield_now().await;
                    }
                    Err(cause) => panic!("owner lock probe failed: {cause}"),
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(
            storage::read::<Value>(&entry_path).unwrap(),
            json!({"synthetic":true})
        );
    }

    #[test]
    fn completed_slot_read_does_not_rewrite_receipt() {
        use std::os::unix::fs::MetadataExt;
        let f = Fixture::new();
        let id = uuid::Uuid::new_v4().to_string();
        f.replace(&id, 0, json!({"token":"test"})).unwrap();
        let path = f.registry.vault.operation_path(&id);
        let before = std::fs::metadata(&path).unwrap();
        f.read().unwrap();
        let after = std::fs::metadata(&path).unwrap();
        assert_eq!(
            (before.ino(), before.mtime(), before.mtime_nsec()),
            (after.ino(), after.mtime(), after.mtime_nsec())
        );
    }

    #[test]
    fn noninteractive_slot_read_preserves_revision_across_lock_and_unlock() {
        let f = Fixture::new();
        let request = uuid::Uuid::new_v4().to_string();
        let completed = f
            .replace(&request, 0, json!({"token":"synthetic"}))
            .unwrap();
        f.registry.vault.locked.set(true);
        let error = f
            .registry
            .vault
            .dispatch(
                "vault.read",
                json!({"slot":f.slot,"interactionAllowed":false}),
                "generation",
                &f.registry,
            )
            .unwrap_err();
        assert!(error.to_string().contains("storageLocked"));
        f.registry.vault.locked.set(false);
        let current = f
            .registry
            .vault
            .dispatch(
                "vault.read",
                json!({"slot":f.slot,"interactionAllowed":false}),
                "generation",
                &f.registry,
            )
            .unwrap();
        assert_eq!(current["revision"], completed["revision"]);
        assert_eq!(current["value"], json!({"token":"synthetic"}));
    }

    #[test]
    fn account_refresh_logout_cas_and_restart_preserve_revocation() {
        let f = Fixture::new();
        assert_eq!(f.read().unwrap(), json!({"revision":0,"value":null}));
        let id = uuid::Uuid::new_v4().to_string();
        let account = json!({"accessToken":"secret-access","refreshToken":"secret-refresh","account":{"id":"account"}});
        let receipt = f.replace(&id, 0, account.clone()).unwrap();
        assert_eq!(receipt["revision"], 1);
        assert_eq!(f.replace(&id, 0, account.clone()).unwrap(), receipt);
        assert!(
            f.replace(&id, 0, json!({"accessToken":"different"}))
                .unwrap_err()
                .to_string()
                .contains("requestConflict")
        );
        let logout = f
            .replace(&uuid::Uuid::new_v4().to_string(), 1, Value::Null)
            .unwrap();
        assert_eq!(logout["revision"], 2);
        let refresh_id = uuid::Uuid::new_v4().to_string();
        assert!(
            f.replace(&refresh_id, 1, account)
                .unwrap_err()
                .to_string()
                .contains("revisionConflict")
        );
        assert!(
            f.registry
                .vault
                .operation(&refresh_id, &f.registry)
                .unwrap()
                .is_none()
        );
        let restarted = Vault::isolated_files(&f.registry.vault.home);
        assert_eq!(
            restarted
                .dispatch(
                    "vault.read",
                    json!({"slot":f.slot}),
                    "new-generation",
                    &f.registry
                )
                .unwrap(),
            json!({"revision":2,"value":null})
        );
        assert_eq!(
            restarted.operation(&id, &f.registry).unwrap().unwrap(),
            receipt
        );
        assert_ne!(receipt["entryId"], logout["entryId"]);
        for directory in ["vault-slots", "vault-operations"] {
            for file in std::fs::read_dir(restarted.home.join("host").join(directory)).unwrap() {
                let text = std::fs::read_to_string(file.unwrap().path()).unwrap();
                assert!(
                    !text.contains("secret-access")
                        && !text.contains("secret-refresh")
                        && !text.contains("accessToken")
                );
                assert!(
                    !text.contains(&storage::digest(b"secret-access"))
                        && !text.contains(&storage::digest(b"secret-refresh"))
                );
            }
        }
    }

    #[test]
    fn interrupted_replacement_queries_original_evidence_without_reexecution() {
        for window in ["beforeVault", "afterVault", "afterState", "afterLogout"] {
            let f = Fixture::new();
            let mut state = f.registry.vault.state(&f.slot, &f.registry).unwrap();
            let id = uuid::Uuid::new_v4().to_string();
            let entry = uuid::Uuid::new_v4().to_string();
            let pending = json!({"requestId":id,"method":"vault.replace","slot":f.slot,"previousRevision":0,"entryId":entry,"state":"acceptedPending"});
            f.registry.vault.save_operation(&pending).unwrap();
            let proposed = json!({"refreshToken":"isolated-secret"});
            if window != "beforeVault" {
                f.registry.vault.write(&entry, &proposed).unwrap();
            }
            if window == "afterState" {
                state.revision = 1;
                state.entry_id = Some(entry.clone());
                let mut completed = pending.clone();
                completed["state"] = json!("completed");
                completed["revision"] = json!(1);
                state.receipt = Some(completed);
            }
            if window == "afterLogout" {
                state.revision = 2;
                let revoked = uuid::Uuid::new_v4().to_string();
                f.registry.vault.write(&revoked, &Value::Null).unwrap();
                state.entry_id = Some(revoked);
            }
            f.registry.vault.save_state(&state).unwrap();
            let offline = crate::operation_offline(&f.registry.vault.home, &id)
                .unwrap()
                .unwrap();
            assert_eq!(
                offline["state"],
                if window == "afterState" {
                    "completed"
                } else {
                    "acceptedPending"
                },
                "offline lookup uses metadata only at {window}"
            );
            assert_eq!(
                storage::read::<Value>(&f.registry.vault.operation_path(&id)).unwrap(),
                pending
            );
            let restarted = Vault::isolated_files(&f.registry.vault.home);
            let receipt = restarted.operation(&id, &f.registry).unwrap().unwrap();
            let applied = matches!(window, "afterVault" | "afterState");
            assert_eq!(
                receipt["state"],
                if applied { "completed" } else { "blocked" },
                "{window}"
            );
            assert_eq!(
                f.read().unwrap()["revision"],
                if applied { 1 } else { state.revision }
            );
            assert_eq!(f.replace(&id, 0, proposed).unwrap(), receipt);
            assert_eq!(
                restarted.read(&entry).unwrap().is_some(),
                window != "beforeVault",
                "query must not write an absent entry"
            );
            assert_eq!(f.read().unwrap()["value"].is_null(), !applied);
        }
    }

    #[test]
    fn locked_pending_entry_stays_unknown_and_missing_entry_is_distinct() {
        let f = Fixture::new();
        let id = uuid::Uuid::new_v4().to_string();
        let entry = uuid::Uuid::new_v4().to_string();
        let pending = json!({"requestId":id,"method":"vault.replace","slot":f.slot,"previousRevision":0,"entryId":entry,"state":"acceptedPending"});
        f.registry.vault.save_operation(&pending).unwrap();
        f.registry.vault.locked.set(true);
        assert_eq!(
            crate::operation_offline(&f.registry.vault.home, &id).unwrap(),
            Some(pending.clone())
        );
        assert!(
            f.registry
                .vault
                .operation(&id, &f.registry)
                .unwrap_err()
                .to_string()
                .contains("storageLocked")
        );
        assert_eq!(
            storage::read::<Value>(&f.registry.vault.operation_path(&id)).unwrap(),
            pending
        );
        f.registry.vault.locked.set(false);
        let receipt = f
            .registry
            .vault
            .operation(&id, &f.registry)
            .unwrap()
            .unwrap();
        assert_eq!(receipt["error"]["code"], "storageWriteNotApplied");
        assert_eq!(
            f.replace(&id, 0, json!({"new":"payload"})).unwrap(),
            receipt
        );
        assert!(f.registry.vault.read(&entry).unwrap().is_none());
        let completed_id = uuid::Uuid::new_v4().to_string();
        let completed = f
            .replace(&completed_id, 0, json!({"refreshToken":"other"}))
            .unwrap();
        std::fs::remove_file(
            f.registry
                .vault
                .path(completed["entryId"].as_str().unwrap()),
        )
        .unwrap();
        assert!(f.read().unwrap_err().to_string().contains("storageMissing"));
        assert!(
            f.replace(&completed_id, 0, json!({"refreshToken":"other"}))
                .unwrap_err()
                .to_string()
                .contains("storageMissing")
        );
    }

    #[test]
    fn source_gate_remote_owner_request_conflicts_and_lost_receipt() {
        let f = Fixture::new();
        let unknown = Slot::SubscriptionTransport {
            source_id: uuid::Uuid::new_v4().to_string(),
        };
        assert!(
            f.registry
                .vault
                .dispatch(
                    "vault.read",
                    json!({"slot":unknown}),
                    "generation",
                    &f.registry
                )
                .unwrap_err()
                .to_string()
                .contains("sourceNotFound")
        );
        assert!(
            f.registry
                .vault
                .dispatch(
                    "vault.read",
                    json!({"slot":Slot::RemoteIdentity}),
                    "generation",
                    &f.registry
                )
                .unwrap_err()
                .to_string()
                .contains("remoteStateRequired")
        );
        let id = uuid::Uuid::new_v4().to_string();
        let receipt = f.replace(&id, 0, json!({"refreshToken":"dummy"})).unwrap();
        std::fs::remove_file(f.registry.vault.operation_path(&id)).unwrap();
        assert_eq!(
            f.registry
                .vault
                .operation(&id, &f.registry)
                .unwrap()
                .unwrap(),
            receipt
        );
        let other_slot = Slot::SubscriptionTransport {
            source_id: f.slot.source_id().unwrap().to_owned(),
        };
        assert!(f.registry.vault.dispatch("vault.replace",json!({"requestId":id,"expectedGeneration":"generation","slot":other_slot,"expectedRevision":0,"value":{}}),"generation",&f.registry).unwrap_err().to_string().contains("requestConflict"));
        assert!(
            f.replace(&id, 1, json!({"refreshToken":"dummy"}))
                .unwrap_err()
                .to_string()
                .contains("requestConflict")
        );
    }

    #[test]
    fn corrupted_vault_slot_in_another_source_does_not_block_healthy_source_references() {
        let f = Fixture::new();
        let source_a = f.slot.source_id().unwrap().to_owned();
        let provider_a = Slot::ProviderCredential {
            source_id: source_a.clone(),
            reference: "AREAL_CREDENTIAL_HEALTHY".into(),
        };
        f.registry
            .vault
            .dispatch(
                "vault.replace",
                json!({
                    "requestId": uuid::Uuid::new_v4().to_string(),
                    "expectedGeneration": "generation",
                    "slot": provider_a,
                    "expectedRevision": 0,
                    "value": "synthetic-secret"
                }),
                "generation",
                &f.registry,
            )
            .unwrap();
        // 在 vault-slots 目录注入属于另一来源的损坏槽位元数据。
        let corrupt_path = f
            .registry
            .vault
            .home
            .join("host/vault-slots/corrupt-source-b.json");
        std::fs::write(&corrupt_path, b"{not-valid-slot-json").unwrap();

        let refs = f.registry.vault.provider_references(&source_a).unwrap();
        assert!(refs.contains("AREAL_CREDENTIAL_HEALTHY"));
        let stamp = f.registry.vault.provider_stamp(&source_a).unwrap();
        assert!(stamp.get("AREAL_CREDENTIAL_HEALTHY").is_some());
        assert_eq!(
            std::fs::read(&corrupt_path).unwrap(),
            b"{not-valid-slot-json"
        );
    }

    #[test]
    fn corrupt_vault_operation_allows_safe_reads_but_blocks_conflicting_replace() {
        let f = Fixture::new();
        let id1 = uuid::Uuid::new_v4().to_string();
        let receipt = f.replace(&id1, 0, json!({"refreshToken": "v1"})).unwrap();
        assert_eq!(receipt["revision"], 1);

        // 写入一条不可读的 vault-operations 文件（可能是未恢复的 acceptedPending 写入）。
        let bad = f
            .registry
            .vault
            .home
            .join("host/vault-operations/corrupt-pending.json");
        std::fs::write(&bad, b"{corrupt-vault-op").unwrap();

        // 安全读取仍可正常工作。
        let read = f
            .registry
            .vault
            .dispatch(
                "vault.read",
                json!({"slot": f.slot}),
                "generation",
                &f.registry,
            )
            .unwrap();
        assert_eq!(read["revision"], 1);

        // 新写入必须按 UNKNOWN 保守返回 operationPending，绝不越过不可读回执提交。
        let id2 = uuid::Uuid::new_v4().to_string();
        let err = f
            .replace(&id2, 1, json!({"refreshToken": "v2"}))
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<crate::wire::Error>().unwrap().code,
            "operationPending"
        );
        assert_eq!(std::fs::read(&bad).unwrap(), b"{corrupt-vault-op");

        // 场景 2：合法 JSON 但状态损坏为 "acceptedPendin" 或匹配当前 slot 的 pending 回执缺少 requestId；
        // 安全读取不得因 save_operation() 报错而失败，同时写入必须继续冻结。
        std::fs::remove_file(&bad).unwrap();
        let typo_state = f
            .registry
            .vault
            .home
            .join("host/vault-operations/typo-state.json");
        storage::write(
            &typo_state,
            &json!({"requestId": uuid::Uuid::new_v4().to_string(), "state": "acceptedPendin", "slot": f.slot}),
        )
        .unwrap();
        assert_eq!(
            f.registry
                .vault
                .dispatch(
                    "vault.read",
                    json!({"slot": f.slot}),
                    "generation",
                    &f.registry
                )
                .unwrap()["revision"],
            1
        );
        assert_eq!(
            f.replace(&id2, 1, json!({"refreshToken": "v2"}))
                .unwrap_err()
                .downcast_ref::<crate::wire::Error>()
                .unwrap()
                .code,
            "operationPending"
        );
        std::fs::remove_file(&typo_state).unwrap();

        let missing_id = f
            .registry
            .vault
            .home
            .join("host/vault-operations/missing-id.json");
        storage::write(
            &missing_id,
            &json!({"state": "acceptedPending", "slot": f.slot, "previousRevision": 1, "entryId": uuid::Uuid::new_v4().to_string()}),
        )
        .unwrap();
        assert_eq!(
            f.registry
                .vault
                .dispatch(
                    "vault.read",
                    json!({"slot": f.slot}),
                    "generation",
                    &f.registry
                )
                .unwrap()["revision"],
            1
        );
        assert_eq!(
            f.replace(&id2, 1, json!({"refreshToken": "v2"}))
                .unwrap_err()
                .downcast_ref::<crate::wire::Error>()
                .unwrap()
                .code,
            "operationPending"
        );
        std::fs::remove_file(&missing_id).unwrap();

        // 场景 3：acceptedPending 回执带有合法 requestId 与 previousRevision，但 slot 损坏为 `{}`；
        // 绝不可被误当成"属于其他 slot"而跳过，必须触发写冻结同时保持安全读取可用。
        let bad_slot = f
            .registry
            .vault
            .home
            .join("host/vault-operations/bad-slot.json");
        storage::write(
            &bad_slot,
            &json!({
                "requestId": uuid::Uuid::new_v4().to_string(),
                "state": "acceptedPending",
                "slot": {},
                "previousRevision": 1,
                "entryId": uuid::Uuid::new_v4().to_string()
            }),
        )
        .unwrap();
        assert_eq!(
            f.registry
                .vault
                .dispatch(
                    "vault.read",
                    json!({"slot": f.slot}),
                    "generation",
                    &f.registry
                )
                .unwrap()["revision"],
            1
        );
        assert_eq!(
            f.replace(&id2, 1, json!({"refreshToken": "v2"}))
                .unwrap_err()
                .downcast_ref::<crate::wire::Error>()
                .unwrap()
                .code,
            "operationPending"
        );
        std::fs::remove_file(&bad_slot).unwrap();

        // 场景 3b：能反序列化为 Slot 但身份非法（如 subscriptionAccount 的 providerId 为空字符串）时，
        // 绝不可被当成其他 slot 跳过；已有凭据仍可读，新写入必须返回 operationPending。
        let invalid_slot_identity = f
            .registry
            .vault
            .home
            .join("host/vault-operations/invalid-slot-identity.json");
        storage::write(
            &invalid_slot_identity,
            &json!({
                "requestId": uuid::Uuid::new_v4().to_string(),
                "state": "acceptedPending",
                "slot": {
                    "kind": "subscriptionAccount",
                    "sourceId": uuid::Uuid::new_v4().to_string(),
                    "providerId": ""
                },
                "previousRevision": 1,
                "entryId": uuid::Uuid::new_v4().to_string()
            }),
        )
        .unwrap();
        assert_eq!(
            f.registry
                .vault
                .dispatch(
                    "vault.read",
                    json!({"slot": f.slot}),
                    "generation",
                    &f.registry
                )
                .unwrap()["revision"],
            1
        );
        assert_eq!(
            f.replace(&id2, 1, json!({"refreshToken": "v2"}))
                .unwrap_err()
                .downcast_ref::<crate::wire::Error>()
                .unwrap()
                .code,
            "operationPending"
        );
        std::fs::remove_file(&invalid_slot_identity).unwrap();

        // 场景 4：slot 已保存上次成功回执时，若 host/vault-operations 变成普通文件，
        // vault.read 仍必须能安全读取已有凭据，而 vault.replace 必须冻结返回 operationPending。
        let ops_dir = f.registry.vault.home.join("host/vault-operations");
        std::fs::remove_dir_all(&ops_dir).unwrap();
        std::fs::write(&ops_dir, b"not-a-directory").unwrap();
        let read_after_dir_fault = f
            .registry
            .vault
            .dispatch(
                "vault.read",
                json!({"slot": f.slot}),
                "generation",
                &f.registry,
            )
            .unwrap();
        assert_eq!(read_after_dir_fault["revision"], 1);
        assert_eq!(
            f.replace(&id2, 1, json!({"refreshToken": "v2"}))
                .unwrap_err()
                .downcast_ref::<crate::wire::Error>()
                .unwrap()
                .code,
            "operationPending"
        );
    }
}
