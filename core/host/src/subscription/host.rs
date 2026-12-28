use super::*;
use crate::subscription::{
    SourceSubscription,
    network::{Failure, Network, NetworkInput},
};
use areal_protocol::desktop::Provider;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug)]
struct UnavailableSubscription {
    storage_degradable: bool,
}

#[derive(Debug)]
pub(crate) enum SubscriptionCatalog {
    Ready(Value),
    None,
    StorageUnavailable(anyhow::Error),
}

struct ProjectSources {
    revision: u64,
    registrations: Vec<crate::ProjectRegistration>,
    projects: BTreeMap<String, Vec<String>>,
}
struct Reconciled {
    source: std::rc::Weak<SourceSubscription>,
    account: Option<crate::file_inputs::Stamp>,
    inputs: Value,
}
#[derive(Default)]
pub(super) struct Subscriptions {
    pub(super) sources: RefCell<BTreeMap<String, Rc<SourceSubscription>>>,
    projects: RefCell<Option<ProjectSources>>,
    reconciled: RefCell<BTreeMap<String, Reconciled>>,
    unavailable: RefCell<BTreeMap<String, UnavailableSubscription>>,
    applied: RefCell<BTreeMap<String, Value>>,
    handoff_gate: Mutex<()>,
    restore_gate: tokio::sync::Mutex<()>,
    pub(super) restoring: std::cell::Cell<bool>,
    /// 恢复期检测到可确定归属的损坏订阅回执时，仅冻结对应来源的写入；
    /// 若损坏回执无法辨认来源，则仅冻结全局订阅写入（不阻断健康来源的只读查询）。
    frozen_sources: RefCell<std::collections::BTreeSet<String>>,
    writes_frozen: std::cell::Cell<bool>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    source_id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Handoff {
    request_id: String,
    expected_generation: String,
    source_id: String,
    migration_id: String,
    expected_account_revision: u64,
    expected_transport_revision: u64,
    network: NetworkInput,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HandoffContext {
    source_id: String,
    migration_id: String,
    generation: String,
    transport_request_id: String,
    port_request_id: String,
    expected_account_revision: u64,
    expected_transport_revision: u64,
}

struct TransportProof {
    revision: u64,
    entry: String,
    record: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    request_id: String,
    expected_generation: String,
    source_id: String,
    expected_account_epoch: u64,
    action: Value,
}

fn blocked_command(request: &str, failure: anyhow::Error) -> Value {
    // 初始化和后续凭据写入都可能已生效，原回执必须保留未知结果。
    let code = failure
        .downcast_ref::<wire::Error>()
        .map(|e| e.code)
        .or_else(|| failure.downcast_ref::<Failure>().map(Failure::code));
    let error = if code == Some("outcomeUnknown") {
        json!({"code":"outcomeUnknown","message":"Credential write outcome unknown. Check the current state before retrying."})
    } else {
        json!({"code":"subscriptionUnavailable","message":failure.to_string()})
    };
    json!({"requestId":request,"method":"subscription.command","state":"blocked","error":error})
}

impl Host {
    fn subscription_path(&self, id: &str) -> Result<PathBuf> {
        wire::request_id(id)?;
        Ok(self
            .home
            .join("host/subscription-operations")
            .join(format!("{id}.json")))
    }
    pub(super) fn subscription_operation(&self, id: &str) -> Result<Option<Value>> {
        Ok(
            storage::read_optional::<Value>(&self.subscription_path(id)?)?
                .map(|record| record["receipt"].clone()),
        )
    }
    fn subscription_save_operation(&self, id: &str, digest: &str, receipt: Value) -> Result<Value> {
        storage::private_dir(&self.home.join("host/subscription-operations"))?;
        let path = self.subscription_path(id)?;
        let mut record = storage::read_optional::<Value>(&path)?.unwrap_or_else(|| json!({}));
        let mut stored = receipt.clone();
        if stored["result"]["login"].is_object() {
            stored["result"]["login"] = Value::Null;
        }
        record["digest"] = json!(digest);
        record["receipt"] = stored;
        storage::write(&path, &record)?;
        Ok(receipt)
    }
    fn subscription_accept_operation(
        &self,
        id: &str,
        digest: &str,
        method: &str,
        context: Value,
    ) -> Result<Value> {
        let receipt = json!({"requestId":id,"method":method,"state":"acceptedPending"});
        storage::private_dir(&self.home.join("host/subscription-operations"))?;
        storage::write(
            &self.subscription_path(id)?,
            &json!({"digest":digest,"receipt":receipt,"acceptedReceipt":receipt,"context":context}),
        )?;
        Ok(receipt)
    }
    fn subscription_original(&self, id: &str, digest: &str) -> Result<Option<Value>> {
        let Some(record) = storage::read_optional::<Value>(&self.subscription_path(id)?)? else {
            return Ok(None);
        };
        ensure!(
            record["digest"] == digest,
            error("requestConflict", "subscription request parameters changed")
        );
        Ok(Some(record["receipt"].clone()))
    }
    fn native_subscription(&self, id: &str) -> Result<Rc<SourceSubscription>> {
        self.subscriptions
            .sources
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(|| {
                error(
                    "subscriptionUnavailable",
                    "native subscription source is unavailable",
                )
            })
    }
    pub(super) async fn subscription_model_catalog(&self, id: &str) -> Result<SubscriptionCatalog> {
        let mut source = self.subscriptions.sources.borrow().get(id).cloned();
        let unavailable = self.subscriptions.unavailable.borrow().get(id).copied();
        if source.is_none()
            && let Some(entry) = unavailable
        {
            if !entry.storage_degradable {
                return Err(error(
                    "subscriptionUnavailable",
                    "native subscription source is unavailable",
                ));
            }
            // 用户解锁钥匙串后点击 Retry 会重读目录；此处重试恢复该来源，避免永久卡在冷启动缓存失败。
            match self.restore_subscription_source(id).await {
                Ok(restored) => {
                    source = Some(restored);
                }
                Err(restore_error) => {
                    if Self::is_storage_degradable_error(&restore_error) {
                        return Ok(SubscriptionCatalog::StorageUnavailable(error(
                            "subscriptionUnavailable",
                            restore_error.to_string(),
                        )));
                    }
                    return Err(error(
                        "subscriptionUnavailable",
                        "native subscription source is unavailable",
                    ));
                }
            }
        }
        let Some(source) = source else {
            return Ok(SubscriptionCatalog::None);
        };
        // 走异步 Vault 队列，避免并发凭据操作在途时因同步 idle() 检查误报 storage_locked；
        // 仅真正的存储锁定/缺失/授权/忙故障返回 StorageUnavailable，账号换代返回 RESYNC_REQUIRED。
        let snapshot = match source.snapshot_async().await {
            Ok(snapshot) => snapshot,
            Err(failure) if failure.is_storage_unavailable() => {
                return Ok(SubscriptionCatalog::StorageUnavailable(failure.into()));
            }
            Err(failure) if failure.code() == "account_changed" => {
                return Err(anyhow::anyhow!("RESYNC_REQUIRED"));
            }
            Err(failure) => return Err(failure.into()),
        };
        Ok(SubscriptionCatalog::Ready(
            json!({"accountEpoch":snapshot["accountEpoch"],"authenticated":snapshot["authenticated"],"availability":snapshot["availability"],"models":snapshot["models"]}),
        ))
    }
    async fn subscription_snapshot(&self, id: &str) -> Result<Value> {
        wire::request_id(id)?;
        let (account_revision, _) = self
            .registry
            .vault
            .subscription_slot_async(
                crate::vault::Slot::SubscriptionAccount {
                    source_id: id.to_owned(),
                    provider_id: "openai".into(),
                },
                &self.registry,
            )
            .await?;
        let (transport_revision, _) = self
            .registry
            .vault
            .subscription_slot_async(
                crate::vault::Slot::SubscriptionTransport {
                    source_id: id.to_owned(),
                },
                &self.registry,
            )
            .await?;
        let owner = self.registry.vault.subscription_owner(id)?;
        let source = self.subscriptions.sources.borrow().get(id).cloned();
        let mut snapshot = if let Some(source) = source {
            source.snapshot_async().await?
        } else {
            let mut value = SourceSubscription::stored_accounts_async(&self.registry, id).await?;
            let state = if owner.is_none() && account_revision == 0 && transport_revision == 0 {
                "signed_out"
            } else {
                "storage_locked"
            };
            value.as_object_mut().unwrap().extend(json!({"accountEpoch":0,"authenticated":false,"state":state,"availability":"unavailable","refreshing":false,"email":null,"planType":null,"models":[],"modelError":null,"diagnostic":null,"login":null,"error":null,"billing":"subscription","catalog":null,"endpoint":null}).as_object().unwrap().clone());
            value
        };
        snapshot["owner"] = json!(if owner.is_some() {
            "nativeV1"
        } else {
            "legacy"
        });
        snapshot["generation"] = json!(self.identity.generation);
        snapshot["sourceId"] = json!(id);
        snapshot["accountRevision"] = json!(account_revision);
        snapshot["transportRevision"] = json!(transport_revision);
        snapshot["applied"] = json!(*self.subscriptions.applied.borrow());
        Ok(snapshot)
    }
    pub(super) async fn subscription_dispatch(
        &self,
        method: &str,
        params: Value,
        connection: &ConnectionGuard,
    ) -> Result<Value> {
        self.admission()?;
        ensure!(
            !self.subscriptions.restoring.get(),
            error(
                "subscriptionUnavailable",
                "Host subscription recovery is still in progress"
            )
        );
        match method {
            "subscription.read" => {
                let input: Read = serde_json::from_value(params)?;
                self.subscription_snapshot(&input.source_id).await
            }
            "subscription.handoff" => {
                let input: Handoff = serde_json::from_value(params.clone())?;
                wire::request_id(&input.request_id)?;
                self.generation(&input.expected_generation)?;
                if self.subscriptions.writes_frozen.get()
                    || self
                        .subscriptions
                        .frozen_sources
                        .borrow()
                        .contains(&input.source_id)
                {
                    return Err(error(
                        "operationPending",
                        "an earlier subscription operation receipt is unreadable; inspect before mutating",
                    ));
                }
                let digest =
                    self.intent_digest(method, &input.source_id, &input.request_id, &params)?;
                if let Some(receipt) = self.subscription_original(&input.request_id, &digest)? {
                    return Ok(receipt);
                }
                let _handoff = self.subscriptions.handoff_gate.lock().await;
                if let Some(receipt) = self.subscription_original(&input.request_id, &digest)? {
                    return Ok(receipt);
                }
                self.registry
                    .subscription_retired(&input.source_id, &input.migration_id)?;
                ensure!(
                    self.registry
                        .vault
                        .subscription_owner(&input.source_id)?
                        .is_none(),
                    error(
                        "subscriptionOwnerRequired",
                        "source already belongs to the native owner"
                    )
                );
                let (account_revision, _) = self
                    .registry
                    .vault
                    .subscription_slot_async(
                        crate::vault::Slot::SubscriptionAccount {
                            source_id: input.source_id.clone(),
                            provider_id: "openai".into(),
                        },
                        &self.registry,
                    )
                    .await?;
                let (transport_revision, mut transport) = self
                    .registry
                    .vault
                    .subscription_slot_async(
                        crate::vault::Slot::SubscriptionTransport {
                            source_id: input.source_id.clone(),
                        },
                        &self.registry,
                    )
                    .await?;
                ensure!(
                    account_revision == input.expected_account_revision
                        && transport_revision == input.expected_transport_revision,
                    error("revisionConflict", "subscription changed before handoff")
                );
                let network = Network::new(input.network.clone())?;
                if transport.is_null() {
                    transport = json!({"token":format!("{}{}",uuid::Uuid::new_v4().simple(),uuid::Uuid::new_v4().simple()),"port":0});
                }
                transport["network"] = serde_json::to_value(input.network)?;
                let context = HandoffContext {
                    source_id: input.source_id.clone(),
                    migration_id: input.migration_id,
                    generation: self.identity.generation.clone(),
                    transport_request_id: uuid::Uuid::new_v4().to_string(),
                    port_request_id: uuid::Uuid::new_v4().to_string(),
                    expected_account_revision: account_revision,
                    expected_transport_revision: transport_revision,
                };
                self.subscription_accept_operation(
                    &input.request_id,
                    &digest,
                    method,
                    serde_json::to_value(&context)?,
                )?;
                let saved = self
                    .registry
                    .vault
                    .replace_subscription_transport_async(
                        &input.source_id,
                        &context.transport_request_id,
                        transport_revision,
                        transport,
                        &self.registry,
                    )
                    .await?;
                ensure!(
                    saved["state"] == "completed",
                    error("storageLocked", "transport handoff write is not confirmed")
                );
                let source = SourceSubscription::load_async(
                    self.registry.clone(),
                    input.source_id.clone(),
                    network,
                )
                .await?;
                if let Err(error) = source
                    .start_with_port_request(Some(&context.port_request_id))
                    .await
                {
                    source.close().await;
                    return self.subscription_save_operation(&input.request_id,&digest,json!({"requestId":input.request_id,"method":method,"state":"blocked","error":{"code":"subscriptionUnavailable","message":error.to_string()}}));
                }
                if let Err(error) = self
                    .subscription_claim_handoff(&input.request_id, &context, &source)
                    .await
                {
                    source.close().await;
                    return Err(error);
                }
                self.subscriptions
                    .sources
                    .borrow_mut()
                    .insert(input.source_id.clone(), source.clone());
                let work = source.clone();
                tokio::task::spawn_local(async move {
                    let _ = work.refresh_catalog(false).await;
                });
                self.subscription_save_operation(&input.request_id,&digest,json!({"requestId":input.request_id,"method":method,"state":"completed","result":self.subscription_snapshot(&input.source_id).await?}))
            }
            "subscription.command" => {
                let input: Command = serde_json::from_value(params.clone())?;
                wire::request_id(&input.request_id)?;
                self.generation(&input.expected_generation)?;
                if self.subscriptions.writes_frozen.get()
                    || self
                        .subscriptions
                        .frozen_sources
                        .borrow()
                        .contains(&input.source_id)
                {
                    return Err(error(
                        "operationPending",
                        "an earlier subscription operation receipt is unreadable; inspect before mutating",
                    ));
                }
                let digest =
                    self.intent_digest(method, &input.source_id, &input.request_id, &params)?;
                if let Some(receipt) = self.subscription_original(&input.request_id, &digest)? {
                    return Ok(receipt);
                }
                wire::request_id(&input.source_id)?;
                let source = match self.native_subscription(&input.source_id) {
                    Ok(source) => {
                        ensure!(
                            source.account_epoch() == input.expected_account_epoch,
                            error("accountChanged", "subscription account changed")
                        );
                        Some(source)
                    }
                    Err(_)
                        if input.expected_account_epoch == 0
                            && input.action["kind"] == "begin"
                            && input.action["target"].is_null() =>
                    {
                        None
                    }
                    Err(failure) => return Err(failure),
                };
                let first_login = source.is_none();
                let receipt = self.subscription_accept_operation(
                    &input.request_id,
                    &digest,
                    method,
                    json!({"sourceId":input.source_id,"generation":self.identity.generation,"expectedAccountEpoch":input.expected_account_epoch,"action":input.action["kind"]}),
                )?;
                // 先持久准入，初始化与授权不随调用连接断开而取消。首登界面收到回执后立即读登录链接。
                let host = connection.host.clone();
                let (started, ready) = tokio::sync::oneshot::channel();
                let request = input.request_id.clone();
                tokio::task::spawn_local(async move {
                    let source = match source {
                        Some(source) => source,
                        None => match host.load_subscription(&input.source_id, true).await {
                            Ok(source) => source,
                            Err(failure) => {
                                let _ = host.subscription_save_operation(
                                    &input.request_id,
                                    &digest,
                                    blocked_command(&input.request_id, failure),
                                );
                                return;
                            }
                        },
                    };
                    let result = if input.action["kind"] == "begin" {
                        let command = source.command_gate.lock().await;
                        let authorization = source.begin_login(&input.action["target"]).await;
                        drop(command);
                        if authorization.is_ok() {
                            let _ = started.send(());
                        }
                        match authorization {
                            Ok(authorization) => match authorization.completion.await {
                                Ok(record) => {
                                    let _command = source.command_gate.lock().await;
                                    let ids = host
                                        .subscription_projects(&input.source_id)
                                        .unwrap_or_default();
                                    let gates = ids
                                        .iter()
                                        .filter_map(|id| {
                                            host.slots
                                                .borrow()
                                                .get(id)
                                                .map(|slot| slot.gate.clone())
                                        })
                                        .collect::<Vec<_>>();
                                    let mut locks = Vec::new();
                                    for gate in gates {
                                        locks.push(gate.write_owned().await);
                                    }
                                    let idle = host
                                        .subscription_idle(&input.source_id)
                                        .await
                                        .unwrap_or(false);
                                    let before = source.account_epoch();
                                    match source.finish_login(&authorization.id, record, idle) {
                                        Ok(()) => {
                                            drop(locks);
                                            if source.account_epoch() != before {
                                                let _ = source.refresh_catalog(false).await;
                                            }
                                            host.subscription_snapshot(&input.source_id).await
                                        }
                                        Err(error) => Err(error.into()),
                                    }
                                }
                                Err(failure) => {
                                    source.login_failed(&authorization.id, &failure);
                                    Err(failure.into())
                                }
                            },
                            Err(failure) => Err(failure.into()),
                        }
                    } else {
                        let _command = source.command_gate.lock().await;
                        host.subscription_action(
                            &input.source_id,
                            &source,
                            input.expected_account_epoch,
                            input.action,
                        )
                        .await
                    };
                    let receipt = match result {
                        Ok(value) => {
                            json!({"requestId":input.request_id,"method":"subscription.command","state":"completed","result":value})
                        }
                        Err(failure) => blocked_command(&input.request_id, failure),
                    };
                    let _ = host.subscription_save_operation(&input.request_id, &digest, receipt);
                });
                if first_login && ready.await.is_err() {
                    return Ok(self.subscription_operation(&request)?.unwrap_or(receipt));
                }
                Ok(receipt)
            }
            _ => Err(error("methodNotFound", "unknown subscription method")),
        }
    }
    async fn subscription_action(
        &self,
        id: &str,
        source: &Rc<SourceSubscription>,
        epoch: u64,
        action: Value,
    ) -> Result<Value> {
        ensure!(
            source.account_epoch() == epoch,
            error("accountChanged", "subscription account changed")
        );
        match action["kind"].as_str() {
            Some("refreshCatalog") => {
                source.refresh_catalog(action["force"] == true).await?;
            }
            Some("cancel") => {
                source
                    .cancel_attempt(action["loginId"].as_str().context("loginId is required")?)?;
            }
            Some("probe") => {
                return Ok(source
                    .probe(action["model"].as_str().context("model is required")?)
                    .await?);
            }
            Some("logout" | "select" | "forget") => {
                let ids = self.subscription_projects(id)?;
                let gates = ids
                    .iter()
                    .map(|id| self.slots.borrow().get(id).unwrap().gate.clone())
                    .collect::<Vec<_>>();
                let mut locks = Vec::new();
                for gate in gates {
                    locks.push(gate.write_owned().await);
                }
                for project in &ids {
                    let live = self
                        .slots
                        .borrow()
                        .get(project)
                        .is_some_and(|slot| slot.service.is_some());
                    if !live {
                        continue;
                    }
                    let (service, generation, connection) =
                        self.schedules.connections.shared_identity(self, project)?;
                    let status = self
                        .schedules
                        .connections
                        .remote_request(
                            self,
                            project,
                            (&service, &generation, &connection),
                            "areal/server/status",
                            json!({}),
                        )
                        .await?;
                    ensure!(
                        status["restartSafe"] == true,
                        error(
                            "projectBusy",
                            "stop active tasks before changing the subscription account"
                        )
                    );
                }
                if action["kind"] == "logout" {
                    source.sign_out().await?;
                } else if action["kind"] == "forget" {
                    source.forget_registration()?;
                } else {
                    source
                        .select_account(
                            action["accountId"]
                                .as_str()
                                .context("accountId is required")?,
                        )
                        .await?;
                    source.refresh_catalog(false).await?;
                }
            }
            Some("configureNetwork") => {
                let input: NetworkInput = serde_json::from_value(action["network"].clone())?;
                Network::new(input.clone())?;
                let (revision, mut record) = self
                    .registry
                    .vault
                    .subscription_slot_async(
                        crate::vault::Slot::SubscriptionTransport {
                            source_id: id.to_owned(),
                        },
                        &self.registry,
                    )
                    .await?;
                ensure!(
                    action["expectedTransportRevision"] == revision,
                    error("revisionConflict", "subscription transport changed")
                );
                record["network"] = serde_json::to_value(input.clone())?;
                self.registry
                    .vault
                    .replace_subscription_transport_async(
                        id,
                        &uuid::Uuid::new_v4().to_string(),
                        revision,
                        record,
                        &self.registry,
                    )
                    .await?;
                source.network_input(input)?;
            }
            _ => {
                return Err(error(
                    "unsupportedCapability",
                    "subscription action is not available",
                ));
            }
        }
        self.subscription_snapshot(id).await
    }
    async fn subscription_idle(&self, source: &str) -> Result<bool> {
        for project in self.subscription_projects(source)? {
            let live = self
                .slots
                .borrow()
                .get(&project)
                .is_some_and(|slot| slot.service.is_some());
            if !live {
                continue;
            }
            let (service, generation, connection) =
                self.schedules.connections.shared_identity(self, &project)?;
            let status = self
                .schedules
                .connections
                .remote_request(
                    self,
                    &project,
                    (&service, &generation, &connection),
                    "areal/server/status",
                    json!({}),
                )
                .await?;
            if status["restartSafe"] != true {
                return Ok(false);
            }
        }
        Ok(true)
    }
    fn subscription_projects(&self, source: &str) -> Result<Vec<String>> {
        let revision = self.registry.source_revision();
        let registrations: Vec<_> = self
            .slots
            .borrow()
            .values()
            .map(|s| s.registration.clone())
            .collect();
        if let Some(last) = &*self.subscriptions.projects.borrow()
            && last.revision == revision
            && last.registrations == registrations
        {
            return Ok(last.projects.get(source).cloned().unwrap_or_default());
        }
        let mut projects = BTreeMap::<_, Vec<_>>::new();
        for registration in &registrations {
            if let Some(owner) = self.registry.credential_source(registration)? {
                projects
                    .entry(owner)
                    .or_default()
                    .push(registration.project_id.clone());
            }
        }
        let selected = projects.get(source).cloned().unwrap_or_default();
        self.subscriptions.reconciled.borrow_mut().clear();
        *self.subscriptions.projects.borrow_mut() = Some(ProjectSources {
            revision,
            registrations,
            projects,
        });
        Ok(selected)
    }
    async fn subscription_transport_proof(
        &self,
        context: &HandoffContext,
    ) -> Result<TransportProof> {
        let read = async |request: &str, previous: u64| -> Result<TransportProof> {
            let receipt = self
                .registry
                .vault
                .operation_async(request, &self.registry)
                .await?
                .context("original subscription transport outcome is unknown")?;
            let revision = previous
                .checked_add(1)
                .context("vault revision exhausted")?;
            ensure!(
                receipt["requestId"] == request
                    && receipt["method"] == "vault.replace"
                    && receipt["state"] == "completed"
                    && receipt["slot"]
                        == json!({"kind":"subscriptionTransport","sourceId":context.source_id})
                    && receipt["previousRevision"] == previous
                    && receipt["revision"] == revision,
                "original subscription transport receipt does not prove the expected write"
            );
            let entry = receipt["entryId"]
                .as_str()
                .context("missing transport entry")?;
            let record = self
                .registry
                .vault
                .read_async(entry)
                .await?
                .context("missing transport entry")?;
            Ok(TransportProof {
                revision,
                entry: entry.into(),
                record,
            })
        };
        let first = read(
            &context.transport_request_id,
            context.expected_transport_revision,
        )
        .await?;
        if first.record["port"] != 0 {
            ensure!(
                first.record["port"]
                    .as_u64()
                    .is_some_and(|port| port > 0 && port <= u16::MAX as u64),
                "invalid original subscription port"
            );
            return Ok(first);
        }
        let bound = read(&context.port_request_id, first.revision).await?;
        let mut expected = first.record;
        expected["port"] = bound.record["port"].clone();
        ensure!(
            expected == bound.record
                && bound.record["port"]
                    .as_u64()
                    .is_some_and(|port| port > 0 && port <= u16::MAX as u64),
            "original port write changed the subscription transport"
        );
        Ok(bound)
    }
    async fn subscription_handoff_current(
        &self,
        context: &HandoffContext,
        proof: &TransportProof,
    ) -> Result<()> {
        self.registry
            .subscription_retired(&context.source_id, &context.migration_id)?;
        ensure!(
            self.registry
                .vault
                .subscription_owner(&context.source_id)?
                .is_none(),
            "subscription source already has an owner"
        );
        let (account, _) = self
            .registry
            .vault
            .subscription_slot_async(
                crate::vault::Slot::SubscriptionAccount {
                    source_id: context.source_id.clone(),
                    provider_id: "openai".into(),
                },
                &self.registry,
            )
            .await?;
        ensure!(
            account == context.expected_account_revision
                && self
                    .registry
                    .vault
                    .subscription_transport_is_current_async(
                        &context.source_id,
                        proof.revision,
                        &proof.entry,
                        &self.registry
                    )
                    .await?,
            "original subscription revisions or immutable entry changed"
        );
        Ok(())
    }
    async fn subscription_claim_handoff(
        &self,
        request: &str,
        context: &HandoffContext,
        source: &SourceSubscription,
    ) -> Result<()> {
        let proof = self.subscription_transport_proof(context).await?;
        self.subscription_handoff_current(context, &proof).await?;
        ensure!(
            source.bound_port().map(u64::from) == proof.record["port"].as_u64(),
            "bound subscription port differs from the original receipt"
        );
        // 凭据事务在同一个 worker 所有权下重新核验并认领，旧 writer 不能夹入新版本。
        self.registry
            .vault
            .claim_subscription_async(
                &context.source_id,
                request,
                context.expected_account_revision,
                proof.revision,
                &proof.entry,
                &self.registry,
            )
            .await
    }
    async fn resume_subscription_handoff(
        &self,
        request: &str,
        context: &HandoffContext,
    ) -> Result<Value> {
        let proof = self.subscription_transport_proof(context).await?;
        self.subscription_handoff_current(context, &proof).await?;
        let network = Network::new(serde_json::from_value(proof.record["network"].clone())?)?;
        let source = SourceSubscription::load_async(
            self.registry.clone(),
            context.source_id.clone(),
            network,
        )
        .await?;
        let restored = async {
            source.start().await?;
            self.subscription_claim_handoff(request, context, &source)
                .await?;
            Ok::<_, anyhow::Error>(())
        }
        .await;
        if let Err(error) = restored {
            source.close().await;
            return Err(error);
        }
        self.subscriptions
            .sources
            .borrow_mut()
            .insert(context.source_id.clone(), source);
        self.subscription_snapshot(&context.source_id).await
    }
    fn is_storage_degradable_error(error: &anyhow::Error) -> bool {
        error.chain().any(|cause| {
            cause
                .downcast_ref::<crate::wire::Error>()
                .is_some_and(|err| {
                    matches!(
                        err.code,
                        "storageLocked"
                            | "storageMissing"
                            | "storageAuthorizationRequired"
                            | "storageBusy"
                    )
                })
                || cause
                    .downcast_ref::<crate::subscription::network::Failure>()
                    .is_some_and(|failure| failure.is_storage_unavailable())
        })
    }
    async fn restore_subscription_source(&self, id: &str) -> Result<Rc<SourceSubscription>> {
        if let Some(existing) = self.subscriptions.sources.borrow().get(id).cloned() {
            return Ok(existing);
        }
        // 串行化按源恢复，防止解锁后的并发重试同时绑定已保存端口并误报 network_error。
        let _restore = self.subscriptions.restore_gate.lock().await;
        if let Some(existing) = self.subscriptions.sources.borrow().get(id).cloned() {
            return Ok(existing);
        }
        let restored = async {
            let (_, record) = self
                .registry
                .vault
                .subscription_slot_async(
                    crate::vault::Slot::SubscriptionTransport {
                        source_id: id.to_owned(),
                    },
                    &self.registry,
                )
                .await?;
            let network = Network::new(serde_json::from_value(record["network"].clone())?)?;
            let source =
                SourceSubscription::load_async(self.registry.clone(), id.into(), network).await?;
            source.start().await?;
            Ok::<_, anyhow::Error>(source)
        }
        .await;
        match restored {
            Ok(source) => {
                // 先克隆并释放 RefCell 借用再 await，避免并发任务重入 borrow_mut 触发 panic。
                let existing = self.subscriptions.sources.borrow().get(id).cloned();
                if let Some(existing) = existing {
                    source.close().await;
                    return Ok(existing);
                }
                self.subscriptions.unavailable.borrow_mut().remove(id);
                self.subscriptions
                    .sources
                    .borrow_mut()
                    .insert(id.into(), source.clone());
                let refresh = source.clone();
                tokio::task::spawn_local(async move {
                    let _ = refresh.refresh_catalog(false).await;
                });
                Ok(source)
            }
            Err(error) => {
                let storage_degradable = Self::is_storage_degradable_error(&error);
                self.subscriptions
                    .unavailable
                    .borrow_mut()
                    .insert(id.into(), UnavailableSubscription { storage_degradable });
                Err(error)
            }
        }
    }
    pub(super) async fn restore_subscriptions(&self) -> Result<()> {
        let directory = self.home.join("host/subscription-owners");
        let mut owners = BTreeMap::new();
        if directory.exists() {
            for path in storage::json_records(&directory, false)? {
                let marker: Value = match storage::read(&path) {
                    Ok(marker) => marker,
                    Err(_) => {
                        let name = path
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("unknown");
                        crate::fault_events::record_and_log(
                            "subscriptionOwnerCorrupt",
                            "host.subscriptions",
                            "subscriptionOwner",
                            name,
                            true,
                        );
                        continue;
                    }
                };
                let Some(id) = marker["sourceId"].as_str() else {
                    let name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("unknown");
                    crate::fault_events::record(
                        "subscriptionOwnerCorrupt",
                        "host.subscriptions",
                        "subscriptionOwner",
                        name,
                        true,
                    );
                    continue;
                };
                if wire::request_id(id).is_err() {
                    let name = path
                        .file_name()
                        .and_then(|n| n.to_str())
                        .unwrap_or("unknown");
                    crate::fault_events::record(
                        "subscriptionOwnerCorrupt",
                        "host.subscriptions",
                        "subscriptionOwner",
                        name,
                        true,
                    );
                    continue;
                }
                if let Some(request) = marker["requestId"].as_str() {
                    owners.insert(request.to_owned(), id.to_owned());
                }
                let _ = self.restore_subscription_source(id).await;
            }
        }
        self.recover_subscription_operations(&owners).await?;
        Ok(())
    }
    async fn recover_subscription_operations(
        &self,
        owners: &BTreeMap<String, String>,
    ) -> Result<()> {
        let directory = self.home.join("host/subscription-operations");
        if !directory.exists() {
            return Ok(());
        }
        for path in storage::json_records(&directory, false)? {
            if let Err(corrupt_source) =
                self.recover_one_subscription_operation(&path, owners).await
            {
                // 单条结构/JSON 损坏的订阅回执必须局部隔离，绝不阻断其余健康来源恢复或卡死 restoring=true。
                let name = path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("unknown");
                crate::fault_events::record_and_log(
                    "subscriptionOperationCorrupt",
                    "host.subscriptions",
                    "subscriptionOperation",
                    name,
                    true,
                );
                if let Some(source_id) = corrupt_source {
                    self.subscriptions
                        .frozen_sources
                        .borrow_mut()
                        .insert(source_id);
                } else {
                    self.subscriptions.writes_frozen.set(true);
                }
            }
        }
        Ok(())
    }

    async fn recover_one_subscription_operation(
        &self,
        path: &std::path::Path,
        owners: &BTreeMap<String, String>,
    ) -> std::result::Result<(), Option<String>> {
        let mut record: Value = storage::read(path).map_err(|_| None)?;
        let known_source = record["context"]["sourceId"]
            .as_str()
            .filter(|s| wire::request_id(s).is_ok())
            .map(str::to_owned);
        let valid_state = matches!(
            record["receipt"]["state"].as_str(),
            Some("acceptedPending" | "completed" | "blocked")
        );
        let valid_method = matches!(
            record["receipt"]["method"].as_str(),
            Some("subscription.handoff" | "subscription.command")
        );
        let valid_id = record["receipt"]["requestId"]
            .as_str()
            .is_some_and(|id| wire::request_id(id).is_ok());
        // 必须在提前返回前校验状态枚举与必需字段，防止 `"acceptedPendin"` 等损坏状态绕过写冻结。
        if !record.is_object()
            || !record["receipt"].is_object()
            || !valid_state
            || !valid_method
            || !valid_id
        {
            return Err(known_source);
        }
        if record["receipt"]["state"] != "acceptedPending"
            && !(record["receipt"]["method"] == "subscription.handoff"
                && record["receipt"]["error"]["code"] == "outcomeUnknown")
        {
            return Ok(());
        }
        let original = record
            .get("acceptedReceipt")
            .unwrap_or(&record["receipt"])
            .clone();
        let id = original["requestId"]
            .as_str()
            .ok_or_else(|| known_source.clone())?;
        let expected_path = self
            .subscription_path(id)
            .map_err(|_| known_source.clone())?;
        if path != expected_path {
            return Err(known_source);
        }
        let method = original["method"]
            .as_str()
            .ok_or_else(|| known_source.clone())?;
        let source = record["context"]["sourceId"]
            .as_str()
            .or_else(|| owners.get(id).map(String::as_str));
        let resolved_source = source
            .filter(|s| wire::request_id(s).is_ok())
            .map(str::to_owned)
            .or(known_source);
        let mut evidence = json!({"generation":self.identity.generation});
        let result = if method == "subscription.handoff" {
            if let Some(source) = source.filter(|source| {
                owners.get(id).map(String::as_str) == Some(*source)
                    && self.subscriptions.sources.borrow().contains_key(*source)
            }) {
                evidence["ownerRequestId"] = json!(id);
                Some(
                    self.subscription_snapshot(source)
                        .await
                        .map_err(|_| resolved_source.clone())?,
                )
            } else {
                if let Ok(context) =
                    serde_json::from_value::<HandoffContext>(record["context"].clone())
                {
                    match self.resume_subscription_handoff(id, &context).await {
                        Ok(snapshot) => {
                            evidence["transportRequestId"] = json!(context.transport_request_id);
                            evidence["portRequestId"] = json!(context.port_request_id);
                            evidence["outcome"] = json!("originalHandoffResumed");
                            record["acceptedReceipt"] = original.clone();
                            record["recovery"] = evidence;
                            record["receipt"] = json!({"requestId":id,"method":method,"state":"completed","result":snapshot});
                            storage::write(path, &record).map_err(|_| resolved_source.clone())?;
                        }
                        Err(_) => {
                            evidence["outcome"] = json!("unknown");
                            record["recovery"] = evidence;
                            storage::write(path, &record).map_err(|_| resolved_source.clone())?;
                        }
                    }
                    return Ok(());
                }
                if let Some(request) = record["context"]["transportRequestId"].as_str() {
                    let receipt = self.registry.vault.operation(request, &self.registry);
                    match receipt {
                        Ok(Some(receipt)) if receipt["state"] != "acceptedPending" => {
                            evidence["transportReceipt"] = receipt;
                        }
                        _ => {
                            evidence["outcome"] = json!("unknown");
                            record["recovery"] = evidence;
                            storage::write(path, &record).map_err(|_| resolved_source.clone())?;
                            return Ok(());
                        }
                    }
                } else {
                    evidence["outcome"] = json!("unknown");
                    record["recovery"] = evidence;
                    storage::write(path, &record).map_err(|_| resolved_source.clone())?;
                    return Ok(());
                }
                None
            }
        } else {
            if method != "subscription.command" {
                return Err(resolved_source);
            }
            None
        };
        // 重启只能确认已落盘的交接；当前快照不能证明旧命令是否产生过效果。
        record["acceptedReceipt"] = original.clone();
        record["recovery"] = evidence;
        record["receipt"] = match result {
            Some(result) => {
                json!({"requestId":id,"method":method,"state":"completed","result":result})
            }
            None => {
                json!({"requestId":id,"method":method,"state":"blocked","error":{"code":"outcomeUnknown","message":"Host restarted before the original subscription outcome was confirmed; inspect the current state without replaying the request"}})
            }
        };
        storage::write(path, &record).map_err(|_| resolved_source)?;
        Ok(())
    }
    pub(super) async fn close_subscriptions(&self) {
        let sources = self
            .subscriptions
            .sources
            .borrow()
            .values()
            .cloned()
            .collect::<Vec<_>>();
        for source in sources {
            source.close().await;
        }
    }
    pub(super) async fn run_subscriptions(&self) {
        let mut tick = tokio::time::interval(Duration::from_millis(250));
        loop {
            tick.tick().await;
            let sources = self
                .subscriptions
                .sources
                .borrow()
                .iter()
                .map(|(id, source)| (id.clone(), source.clone()))
                .collect::<Vec<_>>();
            for (id, source) in sources {
                for project in self.subscription_projects(&id).unwrap_or_default() {
                    let _ = self.subscription_reconcile(&project, &source).await;
                }
            }
        }
    }
    async fn subscription_reconcile(
        &self,
        project: &str,
        source: &Rc<SourceSubscription>,
    ) -> Result<()> {
        // 先检查项目连接身份并在无锁状态下异步读取快照，避免每 250ms 在事件循环上同步阻塞钥匙串。
        let journal_revision = self.journal.native_revision(project).await?;
        let initial_identity = self.schedules.connections.shared_identity(self, project)?;
        let epoch = source.account_epoch();
        let account = self
            .registry
            .vault
            .slot_stamp(&crate::vault::Slot::SubscriptionAccount {
                source_id: source.source_id().into(),
                provider_id: "openai".into(),
            })?;
        let inputs = json!([
            initial_identity,
            self.slots
                .borrow()
                .get(project)
                .map(|slot| &slot.registration),
            self.registry.source_revision(),
            source.provider_inputs(),
            self.schedules
                .connections
                .model_catalog_revision(self, project)?,
            journal_revision
        ]);
        let proof = Reconciled {
            source: Rc::downgrade(source),
            account,
            inputs,
        };
        if self
            .subscriptions
            .reconciled
            .borrow()
            .get(project)
            .is_some_and(|last| {
                last.source.ptr_eq(&proof.source)
                    && last.account == proof.account
                    && last.inputs == proof.inputs
            })
        {
            return Ok(());
        }
        self.subscriptions.reconciled.borrow_mut().remove(project);
        let snapshot = source.snapshot_async().await?;
        if !matches!(snapshot["state"].as_str(), Some("ready" | "signed_out"))
            || !snapshot["modelError"].is_null()
        {
            return Ok(());
        }
        let Some(gate) = self
            .slots
            .borrow()
            .get(project)
            .map(|slot| slot.gate.clone())
        else {
            return Ok(());
        };
        let _lock = gate.write().await;
        // 持锁后复核连接身份与账号代际，若异步读取期间发生重连或切号则放弃本轮写入。
        if source.account_epoch() != epoch {
            return Ok(());
        }
        let (service, generation, connection) =
            self.schedules.connections.shared_identity(self, project)?;
        if (service.as_str(), generation.as_str(), connection.as_str())
            != (
                initial_identity.0.as_str(),
                initial_identity.1.as_str(),
                initial_identity.2.as_str(),
            )
        {
            return Ok(());
        }
        self.subscription_pending(project, &service, &generation, &connection)
            .await?;
        let list = self
            .schedules
            .connections
            .remote_request(
                self,
                project,
                (&service, &generation, &connection),
                "areal/provider/list",
                json!({}),
            )
            .await?;
        let existing = list["data"]
            .as_array()
            .context("invalid Core provider list")?
            .iter()
            .find(|provider| provider["id"] == "areal_openai")
            .cloned();
        let models = snapshot["models"]
            .as_array()
            .context("invalid subscription models")?;
        let (method, mut params) = if !snapshot["authenticated"].as_bool().unwrap_or(false)
            || models.is_empty()
        {
            let Some(existing) = existing else {
                self.subscriptions
                    .reconciled
                    .borrow_mut()
                    .insert(project.into(), proof);
                return Ok(());
            };
            (
                "areal/provider/remove",
                json!({"id":"areal_openai","expectedRevision":existing["revision"]}),
            )
        } else {
            let mut contexts = serde_json::Map::new();
            let mut capabilities = serde_json::Map::new();
            for model in models {
                let id = model["id"].as_str().context("invalid model id")?;
                if model["parameters"]["contextWindowTokens"].is_u64() {
                    contexts.insert(id.into(), model["parameters"].clone());
                }
                if model["reasoningEffortOptions"].is_array() {
                    capabilities.insert(id.into(),json!({"tools":true,"vision":true,"reasoning":true,"reasoningEffortOptions":model["reasoningEffortOptions"]}));
                }
            }
            let revision = existing
                .as_ref()
                .map(|provider| provider["revision"].clone())
                .unwrap_or(json!(0));
            let desired: Provider = serde_json::from_value(
                json!({"id":"areal_openai","revision":revision,"contextSource":"account","protocol":"responses","endpoint":snapshot["endpoint"],"credentialRef":"areal_openai","models":models.iter().map(|model|model["id"].clone()).collect::<Vec<_>>(),"modelParameters":contexts,"modelCapabilities":capabilities,"parameters":{}}),
            )?;
            let current = existing
                .map(|mut value| {
                    let fields = value.as_object_mut().context("invalid Core provider")?;
                    fields.remove("credentialState");
                    fields.remove("connectionState");
                    Ok::<Provider, anyhow::Error>(serde_json::from_value(value)?)
                })
                .transpose()?;
            let identical = current.as_ref() == Some(&desired);
            if identical {
                self.subscriptions
                    .reconciled
                    .borrow_mut()
                    .insert(project.into(), proof);
                self.subscriptions.applied.borrow_mut().insert(project.into(),json!({"accountEpoch":epoch,"serviceId":service,"generation":generation,"connectionId":connection,"providerRevision":revision}));
                return Ok(());
            }
            (
                "areal/provider/upsert",
                json!({"provider":desired,"expectedRevision":revision}),
            )
        };
        let request = uuid::Uuid::new_v4().to_string();
        params["requestId"] = json!(request);
        let entry = json!({"method":method,"operationId":request,"params":params,"subscription":{"sourceId":source.source_id(),"accountEpoch":epoch,"serviceId":service,"generation":generation,"connectionId":connection}});
        self.admit_subscription(project, &entry, || source.account_epoch())
            .await?;
        let _ = self
            .schedules
            .connections
            .remote_request(
                self,
                project,
                (&service, &generation, &connection),
                method,
                params,
            )
            .await;
        self.subscription_pending(project, &service, &generation, &connection)
            .await
    }
    async fn admit_subscription(
        &self,
        project: &str,
        entry: &Value,
        account_epoch: impl Fn() -> u64,
    ) -> Result<()> {
        let epoch = &entry["subscription"]["accountEpoch"];
        ensure!(
            *epoch == account_epoch(),
            error(
                "accountChanged",
                "subscription changed during reconciliation"
            )
        );
        self.journal
            .native_admit_checked(project, entry.clone(), false, Self::check_subscription)
            .await?;
        if *epoch != account_epoch() {
            self.journal.native_finish(project, entry, None).await?;
            return Err(error(
                "accountChanged",
                "subscription changed during admission",
            ));
        }
        Ok(())
    }

    fn check_subscription(journal: &Value, entry: &Value) -> Result<Option<Value>> {
        let service = &entry["subscription"]["serviceId"];
        let generation = &entry["subscription"]["generation"];
        let method = &entry["method"];
        let mut params = entry["params"].clone();
        params
            .as_object_mut()
            .context("invalid provider parameters")?
            .remove("requestId");
        let failed = journal["outcomes"]
            .as_object()
            .context("invalid provider outcome journal")?
            .values()
            .any(|record| {
                if record["subscription"]["serviceId"] != *service
                    || record["subscription"]["generation"] != *generation
                    || record["method"] != *method
                    || record["response"].get("error").is_none()
                {
                    return false;
                }
                let mut previous = record["params"].clone();
                if let Some(previous) = previous.as_object_mut() {
                    previous.remove("requestId");
                }
                previous == params
            });
        ensure!(
            !failed,
            error(
                "subscriptionProviderRejected",
                "the current Core has already rejected this subscription provider configuration"
            )
        );
        Ok(None)
    }

    async fn subscription_pending(
        &self,
        project: &str,
        service: &str,
        generation: &str,
        connection: &str,
    ) -> Result<()> {
        let (_, snapshot) = self.journal.native_snapshot(project).await?;
        let pending = snapshot["pending"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|record| {
                (record["method"] == "areal/provider/upsert"
                    && record["params"]["provider"]["id"] == "areal_openai")
                    || (record["method"] == "areal/provider/remove"
                        && record["params"]["id"] == "areal_openai")
            })
            .cloned()
            .collect::<Vec<_>>();
        for record in pending {
            let request = record["params"]["requestId"]
                .as_str()
                .context("original provider requestId is required")?;
            let receipt = self
                .schedules
                .connections
                .remote_request(
                    self,
                    project,
                    (service, generation, connection),
                    "areal/request/read",
                    json!({"requestId":request}),
                )
                .await?;
            let mut parameters = record["params"].clone();
            parameters
                .as_object_mut()
                .context("invalid original provider params")?
                .remove("requestId");
            let digest = storage::digest(&serde_json::to_vec(&parameters)?);
            let matches = receipt["data"]
                .as_array()
                .context("invalid original Core receipt response")?
                .iter()
                .filter(|receipt| {
                    receipt["requestId"] == request
                        && receipt["method"] == record["method"]
                        && receipt["digest"] == digest
                        && receipt["operation"]["target"]["kind"] == "project"
                })
                .collect::<Vec<_>>();
            ensure!(
                matches.len() == 1
                    && matches[0]["state"] == "completed"
                    && matches[0]["response"].is_object(),
                error(
                    "submissionUnknown",
                    "original subscription provider receipt is unresolved"
                )
            );
            let original = matches[0].clone();
            let mut settled = record.clone();
            settled["receipt"] = original.clone();
            settled["receiptLookup"] = receipt;
            settled["admissionState"] = json!("accepted");
            settled["response"] = original["response"].clone();
            self.journal
                .native_finish(project, &record, Some(settled))
                .await?;
            if original["response"].get("error").is_some() {
                return Err(error(
                    "subscriptionProviderRejected",
                    "original subscription provider request completed with an error",
                ));
            }
        }
        Ok(())
    }

    pub(super) async fn ensure_subscription_for_project(
        &self,
        source_id: &str,
        project_id: &str,
    ) -> Result<()> {
        let sub =
            if let Some(existing) = self.subscriptions.sources.borrow().get(source_id).cloned() {
                existing
            } else {
                let snapshot = self.subscription_snapshot(source_id).await?;
                if snapshot["state"] == "signed_out" && snapshot["owner"] != "nativeV1" {
                    return Ok(());
                }
                self.ensure_native_subscription(source_id).await?
            };
        self.subscription_reconcile(project_id, &sub).await
    }

    async fn ensure_native_subscription(&self, source_id: &str) -> Result<Rc<SourceSubscription>> {
        self.load_subscription(source_id, false).await
    }

    async fn load_subscription(
        &self,
        source_id: &str,
        fresh_only: bool,
    ) -> Result<Rc<SourceSubscription>> {
        let settings = super::library_store::read_source(self, source_id)?;
        let env: BTreeMap<String, String> = std::env::vars_os()
            .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
            .collect();
        let net_input = crate::network::desktop(&settings["settings"], &env).await?;
        if !fresh_only
            && let Some(existing) = self.subscriptions.sources.borrow().get(source_id).cloned()
        {
            existing.network_input(net_input)?;
            return Ok(existing);
        }
        let _handoff = self.subscriptions.handoff_gate.lock().await;
        if let Some(existing) = self.subscriptions.sources.borrow().get(source_id).cloned() {
            ensure!(!fresh_only, "accountChanged");
            existing.network_input(net_input)?;
            return Ok(existing);
        }
        if self.registry.vault.subscription_owner(source_id)?.is_some() {
            ensure!(!fresh_only, "accountChanged");
            let network = Network::new(net_input)?;
            let source =
                SourceSubscription::load_async(self.registry.clone(), source_id.into(), network)
                    .await?;
            source.start().await?;
            self.subscriptions
                .sources
                .borrow_mut()
                .insert(source_id.to_owned(), source.clone());
            let work = source.clone();
            tokio::task::spawn_local(async move {
                let _ = work.refresh_catalog(false).await;
            });
            return Ok(source);
        }
        let migration_id = self.registry.source_migration_id(source_id)?;
        self.registry
            .subscription_retired(source_id, &migration_id)?;
        let (account_revision, _) = self
            .registry
            .vault
            .subscription_slot_async(
                crate::vault::Slot::SubscriptionAccount {
                    source_id: source_id.to_owned(),
                    provider_id: "openai".into(),
                },
                &self.registry,
            )
            .await?;
        let (transport_revision, mut transport) = self
            .registry
            .vault
            .subscription_slot_async(
                crate::vault::Slot::SubscriptionTransport {
                    source_id: source_id.to_owned(),
                },
                &self.registry,
            )
            .await?;
        ensure!(
            !fresh_only || (account_revision == 0 && transport_revision == 0),
            "subscriptionOwnerRequired"
        );
        let network = Network::new(net_input.clone())?;
        if transport.is_null() {
            transport = json!({
                "token": format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()),
                "port": 0,
            });
        }
        transport["network"] = serde_json::to_value(net_input)?;
        let context = HandoffContext {
            source_id: source_id.to_owned(),
            migration_id,
            generation: self.identity.generation.clone(),
            transport_request_id: uuid::Uuid::new_v4().to_string(),
            port_request_id: uuid::Uuid::new_v4().to_string(),
            expected_account_revision: account_revision,
            expected_transport_revision: transport_revision,
        };
        let saved = self
            .registry
            .vault
            .replace_subscription_transport_async(
                source_id,
                &context.transport_request_id,
                transport_revision,
                transport,
                &self.registry,
            )
            .await?;
        ensure!(
            saved["state"] == "completed",
            error("storageLocked", "transport handoff write is not confirmed")
        );
        let source =
            SourceSubscription::load_async(self.registry.clone(), source_id.into(), network)
                .await?;
        if let Err(error) = source
            .start_with_port_request(Some(&context.port_request_id))
            .await
        {
            source.close().await;
            return Err(error.into());
        }
        if let Err(error) = self
            .subscription_claim_handoff(&uuid::Uuid::new_v4().to_string(), &context, &source)
            .await
        {
            source.close().await;
            return Err(error);
        }
        self.subscriptions
            .sources
            .borrow_mut()
            .insert(source_id.to_owned(), source.clone());
        let work = source.clone();
        tokio::task::spawn_local(async move {
            let _ = work.refresh_catalog(false).await;
        });
        Ok(source)
    }

    pub(super) async fn chatgpt_desktop_command(
        self: &Rc<Self>,
        source_id: &str,
        request: &Value,
    ) -> Result<Value> {
        let obj = request.as_object().context("INVALID_PARAMS")?;
        if let Some(provider) = obj.get("provider")
            && !provider.is_null()
        {
            ensure!(provider.as_str() == Some("openai"), "INVALID_PARAMS");
        }
        let operation = obj
            .get("operation")
            .and_then(Value::as_str)
            .context("INVALID_PARAMS")?;
        match operation {
            "status" => {
                let snapshot = self.subscription_snapshot(source_id).await?;
                if self.subscriptions.sources.borrow().get(source_id).is_none()
                    && snapshot["authenticated"] == false
                    && snapshot["activeAccountId"].is_null()
                    && snapshot["accounts"]
                        .as_array()
                        .is_some_and(|accounts| accounts.is_empty())
                    && snapshot["state"] == "signed_out"
                {
                    return Ok(snapshot);
                }
                if self.subscriptions.sources.borrow().get(source_id).is_none()
                    && snapshot["owner"] == "nativeV1"
                    && snapshot["state"] != "storage_locked"
                {
                    let _ = self.ensure_native_subscription(source_id).await;
                }
                if let Some(sub) = self.subscriptions.sources.borrow().get(source_id).cloned()
                    && snapshot["authenticated"] == true
                {
                    tokio::task::spawn_local(async move {
                        let _ = sub.refresh_catalog(false).await;
                    });
                }
                self.subscription_snapshot(source_id).await
            }
            "login" => {
                let new_account = match obj.get("newAccount") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(v.as_bool().context("INVALID_PARAMS")?),
                };
                let account_id = match obj.get("accountId") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        v.as_str()
                            .filter(|s| !s.is_empty())
                            .context("INVALID_PARAMS")?
                            .to_owned(),
                    ),
                };
                let sub = self.ensure_native_subscription(source_id).await?;
                let command = sub.command_gate.lock().await;
                let current = sub.snapshot_async().await?;
                if current["authenticated"] == true
                    && (new_account == Some(true)
                        || account_id
                            .as_deref()
                            .is_some_and(|id| Some(id) != current["activeAccountId"].as_str()))
                {
                    ensure!(
                        self.subscription_idle(source_id).await?,
                        crate::wire::error(
                            "RESOURCE_UNAVAILABLE",
                            "请先停止运行中的任务后再切换 ChatGPT 账号",
                        )
                    );
                }
                let target = if new_account == Some(true) {
                    json!({"kind": "newAccount"})
                } else if let Some(id) = account_id {
                    json!({"kind": "saved", "accountId": id})
                } else {
                    json!({"kind": "active"})
                };
                let authorization = sub.begin_login(&target).await?;
                let login_view = sub.login_public();
                drop(command);
                let host = Rc::clone(self);
                let source_key = source_id.to_owned();
                let sub_ref = Rc::clone(&sub);
                tokio::task::spawn_local(async move {
                    match authorization.completion.await {
                        Ok(record) => {
                            let _command = sub_ref.command_gate.lock().await;
                            let ids = host.subscription_projects(&source_key).unwrap_or_default();
                            let gates = ids
                                .iter()
                                .filter_map(|id| {
                                    host.slots.borrow().get(id).map(|slot| slot.gate.clone())
                                })
                                .collect::<Vec<_>>();
                            let mut locks = Vec::new();
                            for gate in gates {
                                locks.push(gate.write_owned().await);
                            }
                            let idle = host.subscription_idle(&source_key).await.unwrap_or(false);
                            let before = sub_ref.account_epoch();
                            if sub_ref
                                .finish_login(&authorization.id, record, idle)
                                .is_ok()
                            {
                                drop(locks);
                                if sub_ref.account_epoch() != before {
                                    let _ = sub_ref.refresh_catalog(false).await;
                                }
                            }
                            host.changed();
                        }
                        Err(failure) => {
                            sub_ref.login_failed(&authorization.id, &failure);
                            host.changed();
                        }
                    }
                });
                self.changed();
                Ok(login_view)
            }
            "cancel" => {
                if let Some(sub) = self.subscriptions.sources.borrow().get(source_id).cloned() {
                    if let Some(id) = obj.get("loginId").and_then(Value::as_str) {
                        let _ = sub.cancel_attempt(id);
                    } else {
                        sub.cancel_login();
                    }
                    self.changed();
                }
                self.subscription_snapshot(source_id).await
            }
            "logout" | "forget" | "selectAccount" => {
                let action = match operation {
                    "logout" => json!({"kind": "logout"}),
                    "forget" => json!({"kind": "forget"}),
                    "selectAccount" => {
                        let account_id = obj
                            .get("accountId")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .context("INVALID_PARAMS")?;
                        json!({"kind": "select", "accountId": account_id})
                    }
                    _ => unreachable!(),
                };
                let sub = self.ensure_native_subscription(source_id).await?;
                let _command = sub.command_gate.lock().await;
                let epoch = sub.account_epoch();
                self.subscription_action(source_id, &sub, epoch, action)
                    .await?;
                self.changed();
                self.subscription_snapshot(source_id).await
            }
            "probe" => {
                let requested = match obj.get("model") {
                    None | Some(Value::Null) => None,
                    Some(v) => Some(
                        v.as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .context("INVALID_PARAMS")?
                            .to_owned(),
                    ),
                };
                let sub = self.ensure_native_subscription(source_id).await?;
                let model = match requested {
                    Some(model) => model,
                    None => {
                        let snap = sub.snapshot_async().await?;
                        snap["models"]
                            .as_array()
                            .and_then(|items| items.iter().find_map(|item| item["id"].as_str()))
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                crate::wire::error(
                                    "RESOURCE_UNAVAILABLE",
                                    "当前订阅账户没有可用于测试的模型",
                                )
                            })?
                            .to_owned()
                    }
                };
                Ok(sub.probe(&model).await?)
            }
            _ => anyhow::bail!("INVALID_PARAMS"),
        }
    }
}

#[cfg(test)]
mod chatgpt_tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn blocked_command_preserves_unknown_storage_writes() {
        let unknown = || wire::error("outcomeUnknown", "timeout");
        for failure in [unknown(), Failure::storage(unknown()).into()] {
            assert_eq!(
                blocked_command("login", failure)["error"]["code"],
                "outcomeUnknown"
            );
        }
    }

    fn host_with_registered_source(base: &Path) -> (Rc<Host>, String) {
        let mut host = crate::server::schedules::tests::fixture(base);
        let mut registry = crate::workbench_owner::WorkbenchOwner::new(&host.home).unwrap();
        registry.vault = crate::vault::Vault::isolated_files(&host.home);
        let core = base.join("core");
        let profile = base.join("profile");
        storage::private_dir(&core).unwrap();
        storage::private_dir(&profile).unwrap();

        let source_desc = crate::workbench_owner::Source {
            profile,
            core_home: core,
            // 过渡：到 0.2.0 删；登记夹具保留来源身份字段。
            legacy_service_home: base.join("legacy"),
        };
        let source_id = registry.register_fixture(&source_desc);
        host.registry = Rc::new(registry);
        (Rc::new(host), source_id)
    }

    #[test]
    fn steady_subscription_projects_skip_import_reads_and_follow_profile_changes() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let (host, source) = host_with_registered_source(&base);
        let profile = base.join("profile");
        host.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration
            .source = crate::ProjectSource::Gui {
            profile: profile.clone(),
            // 过渡：到 0.2.0 删；测试沿用旧项目别名来源字段。
            legacy_project_id: "alias".into(),
        };
        assert_eq!(host.subscription_projects(&source).unwrap(), ["project"]);
        host.registry.record_scans.set(0);
        for _ in 0..4 {
            assert_eq!(host.subscription_projects(&source).unwrap(), ["project"]);
        }
        assert_eq!(host.registry.record_scans.get(), 0);
        host.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration
            .source = crate::ProjectSource::Cli;
        assert!(host.subscription_projects(&source).unwrap().is_empty());
        let record = std::fs::read_dir(host.home.join("host/imports"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path()
            .join("record.json");
        std::fs::write(record, b"{").unwrap();
        assert!(host.subscription_projects(&source).is_err());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn signed_out_chatgpt_status_is_passive_and_creates_no_owner_or_vault_slots() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let root = tempfile::tempdir().unwrap();
                let base = root.path().canonicalize().unwrap();
                let (host, source_id) = host_with_registered_source(&base);
                let status = host
                    .chatgpt_desktop_command(
                        &source_id,
                        &json!({"operation": "status", "provider": "openai"}),
                    )
                    .await
                    .unwrap();
                assert_eq!(status["state"], "signed_out");
                assert_eq!(status["authenticated"], false);
                assert!(status["activeAccountId"].is_null());
                assert_eq!(status["accounts"], json!([]));
                assert!(
                    host.registry
                        .vault
                        .subscription_owner(&source_id)
                        .unwrap()
                        .is_none()
                );
                assert!(
                    host.subscriptions
                        .sources
                        .borrow()
                        .get(&source_id)
                        .is_none()
                );
                assert!(status["endpoint"].is_null());
                let vault_ops = host.home.join("host/vault-operations");
                assert!(!vault_ops.exists() || std::fs::read_dir(vault_ops).unwrap().count() == 0);
                let vault_slots = host.home.join("host/vault-slots");
                if vault_slots.exists() {
                    for entry in std::fs::read_dir(vault_slots).unwrap() {
                        let slot: Value = storage::read(&entry.unwrap().path()).unwrap();
                        assert_eq!(slot["revision"], 0);
                        assert!(slot["entryId"].is_null());
                    }
                }
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn first_subscription_begin_returns_only_after_login_is_readable() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let root = tempfile::tempdir().unwrap();
                let (host, id) = host_with_registered_source(&root.path().canonicalize().unwrap());
                let connection = ConnectionGuard {
                    host: host.clone(),
                    id: "sign-in".into(),
                };
                let begin = json!({"requestId":uuid::Uuid::new_v4().to_string(),"sourceId":id,
                    "expectedGeneration":host.identity.generation,"expectedAccountEpoch":0,
                    "action":{"kind":"begin"}});
                let dispatch = || {
                    host.subscription_dispatch("subscription.command", begin.clone(), &connection)
                };
                assert_eq!(dispatch().await.unwrap()["state"], "acceptedPending");
                let status = host.subscription_snapshot(&id).await.unwrap();
                assert_eq!(status["owner"], "nativeV1");
                assert!(
                    status["login"]["authUrl"]
                        .as_str()
                        .unwrap()
                        .starts_with("https://")
                );
                assert_eq!(dispatch().await.unwrap()["state"], "acceptedPending");
                let again = host.subscription_snapshot(&id).await.unwrap();
                assert_eq!(again["login"]["loginId"], status["login"]["loginId"]);
                host.close_subscriptions().await;
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn first_subscription_begin_cannot_claim_an_imported_transport() {
        let root = tempfile::tempdir().unwrap();
        let (host, id) = host_with_registered_source(&root.path().canonicalize().unwrap());
        let vault = &host.registry.vault;
        let request = uuid::Uuid::new_v4().to_string();
        let value = json!({"token":"fixture","port":0});
        let saved = vault
            .replace_subscription_transport_async(&id, &request, 0, value, &host.registry)
            .await
            .unwrap();
        assert_eq!(saved["state"], "completed");
        assert!(host.load_subscription(&id, true).await.is_err());
        assert!(vault.subscription_owner(&id).unwrap().is_none());
        assert_eq!(
            host.subscription_snapshot(&id).await.unwrap()["transportRevision"],
            1
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn chatgpt_login_and_cancel_work_without_node_workbench() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let root = tempfile::tempdir().unwrap();
                let base = root.path().canonicalize().unwrap();
                let (host, source_id) = host_with_registered_source(&base);
                let login = host
                    .chatgpt_desktop_command(
                        &source_id,
                        &json!({"operation": "login", "provider": "openai"}),
                    )
                    .await
                    .unwrap();
                let login_id = login["loginId"].as_str().unwrap().to_owned();
                assert!(!login_id.is_empty());
                assert!(login["authUrl"].as_str().unwrap().starts_with("https://"));
                assert!(
                    host.registry
                        .vault
                        .subscription_owner(&source_id)
                        .unwrap()
                        .is_some()
                );

                let after_cancel = host
                    .chatgpt_desktop_command(
                        &source_id,
                        &json!({"operation": "cancel", "provider": "openai", "loginId": login_id}),
                    )
                    .await
                    .unwrap();
                assert!(after_cancel["login"].is_null());
                assert_eq!(after_cancel["authenticated"], false);
                host.close_subscriptions().await;
            })
            .await;
    }

    #[tokio::test(flavor = "current_thread")]
    async fn storage_degradable_classification_covers_wrapped_account_storage_errors_and_excludes_account_change()
     {
        use crate::subscription::network::Failure;
        for code in [
            "storageLocked",
            "storageMissing",
            "storageAuthorizationRequired",
            "storageBusy",
        ] {
            let wire_err: anyhow::Error = crate::wire::error(code, "storage unavailable");
            assert!(Host::is_storage_degradable_error(&wire_err), "wire {code}");
            let failure_err: anyhow::Error =
                Failure::storage(crate::wire::error(code, "storage unavailable")).into();
            assert!(
                Host::is_storage_degradable_error(&failure_err),
                "wrapped Failure {code}"
            );
        }
        for code in ["credentialInvalid", "permissionMissing", "revisionConflict"] {
            let failure_err: anyhow::Error =
                Failure::storage(crate::wire::error(code, "non-degradable")).into();
            assert!(
                !Host::is_storage_degradable_error(&failure_err),
                "must not degrade {code}"
            );
        }
        // 未知/损坏 JSON 解析错误不能落入 storage_locked 可降级白名单。
        let corrupt_parse = Failure::storage(anyhow::anyhow!("invalid account slot json"));
        assert_eq!(corrupt_parse.code(), "storage_invalid");
        assert!(!corrupt_parse.is_storage_unavailable());
        assert!(!Host::is_storage_degradable_error(&corrupt_parse.into()));
        let account_changed = Failure::storage(crate::wire::error("revisionConflict", "changed"));
        assert_eq!(account_changed.code(), "account_changed");
        assert!(!account_changed.is_storage_unavailable());

        // 启动恢复路径：transport 槽正常、account 槽对应密钥缺失（storageMissing）时，
        // load_async 转换后的 Failure 仍应归类为可降级存储不可用，不拖垮其他健康供应商。
        tokio::task::LocalSet::new()
            .run_until(async {
                let root = tempfile::tempdir().unwrap();
                let base = root.path().canonicalize().unwrap();
                let (host, source_id) = host_with_registered_source(&base);
                let _ = host
                    .chatgpt_desktop_command(
                        &source_id,
                        &json!({"operation": "login", "provider": "openai"}),
                    )
                    .await
                    .unwrap();
                host.close_subscriptions().await;
                let (current_revision, _) = host
                    .registry
                    .vault
                    .subscription_account(&source_id, &host.registry)
                    .unwrap();
                let receipt = host
                    .registry
                    .vault
                    .replace_subscription_account(
                        &source_id,
                        &uuid::Uuid::new_v4().to_string(),
                        current_revision,
                        json!({"kind": "registration", "payload": {"hostId": "urn:uuid:fixture"}}),
                        &host.registry,
                    )
                    .unwrap();
                let entry_id = receipt["entryId"].as_str().unwrap().to_owned();
                // 删除 account 槽对应的孤立密钥文件，使 transport 槽成功而 account 槽在 load_async 中报 storageMissing。
                let mut removed = false;
                for dir_name in ["host/vault-files", "host/vault-entries", "host/vault"] {
                    let candidate = host.home.join(dir_name).join(format!("{entry_id}.json"));
                    if candidate.exists() {
                        std::fs::remove_file(&candidate).unwrap();
                        removed = true;
                    }
                }
                if !removed {
                    for entry in std::fs::read_dir(host.home.join("host/vault-slots")).unwrap() {
                        let path = entry.unwrap().path();
                        let mut slot_state: Value = storage::read(&path).unwrap();
                        if slot_state["entryId"].as_str() == Some(entry_id.as_str()) {
                            slot_state["entryId"] = json!("missing-entry-id");
                            storage::write(&path, &slot_state).unwrap();
                            removed = true;
                        }
                    }
                }
                assert!(removed, "expected account slot entry to be invalidated");

                let mut restarted = crate::server::schedules::tests::fixture(&base);
                let mut registry =
                    crate::workbench_owner::WorkbenchOwner::new(&restarted.home).unwrap();
                registry.vault = crate::vault::Vault::isolated_files(&restarted.home);
                restarted.registry = Rc::new(registry);
                let restarted = Rc::new(restarted);
                restarted.restore_subscriptions().await.unwrap();
                let catalog = restarted
                    .subscription_model_catalog(&source_id)
                    .await
                    .unwrap();
                assert!(
                    matches!(catalog, SubscriptionCatalog::StorageUnavailable(_)),
                    "expected StorageUnavailable, got {catalog:?}"
                );
                restarted.close_subscriptions().await;
            })
            .await;
    }
}

#[cfg(test)]
fn subscription_entry() -> Value {
    json!({"method":"areal/provider/remove","operationId":"provider","params":{"requestId":"provider","expectedRevision":2},"subscription":{"accountEpoch":1,"serviceId":"s","generation":"g"}})
}
#[tokio::test]
async fn r2_subscription_switch_during_admission_rolls_back_only_undispatched() -> Result<()> {
    let root = tempfile::tempdir()?;
    let host = crate::server::schedules::tests::fixture(root.path());
    let entry = subscription_entry();
    host.journal.native_revision("project").await?;
    let epoch = std::cell::Cell::new(1);
    let (entered, release) = crate::journal::pause_next_write();
    let switch = async {
        entered.await.unwrap();
        epoch.set(2);
        release.send(()).unwrap();
    };
    let (result, ()) =
        tokio::join!(biased;host.admit_subscription("project",&entry,||epoch.get()),switch);
    let error = result.unwrap_err();
    assert_eq!(
        error.downcast_ref::<crate::wire::Error>().unwrap().code,
        "accountChanged"
    );
    let (_, snapshot) = host.journal.native_snapshot("project").await?;
    assert_eq!(snapshot["pending"], json!([]));
    assert_eq!(snapshot["outcomes"], json!({}));
    Ok(())
}
#[tokio::test]
async fn r2_subscription_and_unrelated_project_update_are_serial() -> Result<()> {
    let root = tempfile::tempdir()?;
    let host = crate::server::schedules::tests::fixture(root.path());
    host.journal.native_revision("project").await?;
    let entry = subscription_entry();
    let user = json!({"method":"areal/turn/submit","params":{"requestId":"turn"}});
    let (admit, other) = tokio::join!(biased;host.admit_subscription("project",&entry,||1),host.journal.native_admit("project",user.clone(),false));
    other?;
    admit?;
    let pending = host.journal.pending_read("project").await?;
    assert!(pending.contains(&user) && pending.contains(&entry));
    Ok(())
}
