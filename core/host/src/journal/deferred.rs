//! 仅 Host 持有的待发送请求，客户端导入导出的 Snapshot 无权读取或改写。
use super::*;
use areal_protocol::{
    desktop::CreationAdmission,
    host::{
        RemoteCommandUpdated, RemoteCommandUpdatedFieldEvent, RemoteError,
        RemoteSessionSendDeferredParams as Params,
    },
};
use std::sync::{Arc, Mutex};
use tokio::sync::{Notify, mpsc};

// 只有单写者能登记和唤醒等待者。先在失败的派发事务内登记，再释放队首，
// 因此即使前序恰在二者之间结算，notify_one 也会留下唤醒许可。
#[derive(Default)]
pub(super) struct Waiters(RefCell<BTreeMap<(String, String), std::sync::Weak<Notify>>>);
impl Waiters {
    fn register(&self, key: &Key, pending: &PendingTarget) {
        let mut waiting = self.0.borrow_mut();
        waiting.retain(|_, wake| wake.strong_count() > 0);
        waiting.insert(
            (key.execution_project_id.clone(), key.thread_id.clone()),
            Arc::downgrade(&pending.0),
        );
    }
    pub(super) fn settled(&self, project: &str, thread: &str) {
        if let Some(wake) = self
            .0
            .borrow_mut()
            .remove(&(project.into(), thread.into()))
            .and_then(|wake| wake.upgrade())
        {
            wake.notify_one();
        }
    }
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Key {
    pub principal: String,
    pub execution_project_id: String,
    pub thread_id: String,
    pub command_id: uuid::Uuid,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Input {
    pub logical_project_id: String,
    pub source: String,
    pub grant_revision: u64,
    pub registration_digest: String,
    pub params: Params,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Fence {
    pub request_id: uuid::Uuid,
    pub method: String,
    pub digest: String,
    pub store_binding: CreationAdmission,
    pub service_id: String,
    pub generation: String,
    pub ownership_token: uuid::Uuid,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(
    rename_all = "camelCase",
    tag = "preparationPhase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(crate) enum Phase {
    Stored,
    Preparing,
    Dispatching,
    Accepted { target: Target },
    Rejected { error: Box<RemoteError> },
    Cancelled,
    Unknown,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Target {
    TurnId(String),
    QueueItemId(String),
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Row {
    pub key: Key,
    pub semantic_digest: String,
    pub logical_project_id: String,
    pub original_epoch: String,
    pub owner: String,
    pub receipt_sequence: u64,
    pub stored_at_ms: u64,
    pub expires_at_ms: u64,
    pub input: Option<Input>,
    pub fence: Option<Fence>,
    pub phase: Phase,
    pub cancel_requested: bool,
    settled_at: Option<u64>,
}
// The V1 row is redacted on settlement. Keep the original envelope (including
// attachment URLs and the request fence) only in the same private Host DB.
pub(super) enum Protection {
    Retain(Box<Row>),
    Received(Key, String),
}
pub(super) fn protect(tx: &rusqlite::Connection, changes: &[Protection]) -> Result<()> {
    if changes.is_empty() {
        return Ok(());
    }
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS deferred_protected_inputs(
          project TEXT NOT NULL, principal TEXT NOT NULL, command_id TEXT NOT NULL,
          semantic_digest TEXT NOT NULL, original BLOB NOT NULL, content_verified INTEGER NOT NULL,
          PRIMARY KEY(project,principal,command_id)) STRICT;",
    )?;
    for change in changes {
        match change {
            Protection::Retain(row) => {
                let k = &row.key;
                // An older Host may already have erased the input. Record that
                // gap without ever replacing an existing protected original.
                let inserted = tx.execute(
                    "INSERT INTO deferred_protected_inputs VALUES(?,?,?,?,?,?)
                     ON CONFLICT(project,principal,command_id) DO NOTHING",
                    rusqlite::params![
                        k.execution_project_id,
                        k.principal,
                        k.command_id.to_string(),
                        row.semantic_digest,
                        serde_json::to_vec(row)?,
                        row.input.is_some()
                    ],
                )?;
                ensure!(inserted == 1 || row.input.is_none(), "COMMAND_CONFLICT");
            }
            Protection::Received(k, digest) => {
                tx.execute(
                    "DELETE FROM deferred_protected_inputs
                    WHERE project=? AND principal=? AND command_id=? AND semantic_digest=?",
                    rusqlite::params![
                        k.execution_project_id,
                        k.principal,
                        k.command_id.to_string(),
                        digest
                    ],
                )?;
            }
        }
    }
    Ok(())
}

pub(crate) enum Action {
    Submit(Box<Input>),
    Read,
    Cancel,
    Claim(u64),
    Release(u64),
    ReleaseUnsent(uuid::Uuid),
    Dispatch(u64, Box<Fence>),
    Finish(Completion, Phase),
}
pub(crate) enum Completion {
    BeforeDispatch(u64),
    Dispatched(uuid::Uuid),
}
// 每项目最多 32 份在途输入（合计最多 4 MiB），含终态回执最多 256 条。
const MAX_PENDING: usize = 32;
const MAX_COUNTER: u64 = (1 << 53) - 1;
const EXPIRY_MS: u64 = 86_400_000;
const MAX_ROWS: usize = 256;
type DemandMap = Arc<Mutex<BTreeMap<String, usize>>>;

// 只缓存路由与原始插入顺序。查回执仍通过写者重读精确的 Key。
struct Route {
    key: Key,
    logical: String,
    pending: bool,
}
impl Route {
    fn collect(record: &Record) -> Vec<Self> {
        record
            .deferred_send_v1
            .iter()
            .map(|r| Self {
                key: r.key.clone(),
                logical: r.logical_project_id.clone(),
                pending: r.pending(),
            })
            .collect()
    }
}
pub(crate) struct Update {
    pub logical: String,
    pub event: RemoteCommandUpdated,
}
struct Subscriber {
    principal: String,
    sender: mpsc::Sender<Arc<Update>>,
}
// 在排队前计入需求，调用方中断时由实际写者负责交还。
#[derive(Clone, Default)]
pub(super) struct Demand {
    subscribers: Arc<Mutex<Vec<Subscriber>>>,
    pending: Arc<Mutex<BTreeMap<String, bool>>>,
    admitting: DemandMap,
    routes: Arc<Mutex<BTreeMap<String, Vec<Route>>>>,
}
struct Admission(DemandMap, String);
impl Drop for Admission {
    fn drop(&mut self) {
        let mut counts = self.0.lock().unwrap();
        let n = counts.get_mut(&self.1).unwrap();
        *n -= 1;
        if *n == 0 {
            counts.remove(&self.1);
        }
    }
}
impl Demand {
    // 单写者在落盘后按版本顺序发布。慢连接队列满时断开该订阅，重连后按原命令查回执。
    fn notify(&self, row: &Row) {
        let mut subscribers = self.subscribers.lock().unwrap();
        if subscribers.is_empty() {
            return;
        }
        let Ok(receipt) = row.receipt() else { return };
        let update = Arc::new(Update {
            logical: row.logical_project_id.clone(),
            event: RemoteCommandUpdated {
                event: RemoteCommandUpdatedFieldEvent::Value1,
                receipt,
            },
        });
        subscribers.retain(|sub| {
            if sub.principal == row.key.principal {
                sub.sender.try_send(update.clone()).is_ok()
            } else {
                !sub.sender.is_closed()
            }
        });
    }

    fn summary(record: &Record) -> Option<bool> {
        // Unknown keeps its FIFO position, but neither it nor the tail
        // waiting behind it needs a running Host until reconciliation.
        let mut threads = std::collections::BTreeSet::new();
        let mut ready = false;
        for row in record.deferred_send_v1.iter().filter(|r| r.pending()) {
            if matches!(row.phase, Phase::Dispatching) {
                return Some(true);
            }
            if threads.insert(&row.key.thread_id) && !matches!(row.phase, Phase::Unknown) {
                ready = true;
            }
        }
        ready.then_some(false)
    }
    fn publish(&self, project: &str, demand: Option<bool>, routes: Vec<Route>) {
        if !routes.is_empty() {
            self.routes.lock().unwrap().insert(project.into(), routes);
        }
        let mut map = self.pending.lock().unwrap();
        if let Some(dispatching) = demand {
            map.insert(project.into(), dispatching);
        } else {
            map.remove(project);
        }
    }
}
impl Journal {
    pub(crate) fn subscribe_deferred(&self, principal: String) -> mpsc::Receiver<Arc<Update>> {
        let (sender, receiver) = mpsc::channel(128);
        let mut subscribers = self.demand.subscribers.lock().unwrap();
        subscribers.retain(|sub| !sub.sender.is_closed());
        subscribers.push(Subscriber { principal, sender });
        receiver
    }

    pub(crate) fn deferred_heads(&self, project: Option<&str>) -> Vec<Key> {
        let routes = self.demand.routes.lock().unwrap();
        let mut heads = BTreeMap::new();
        for (id, rows) in routes
            .iter()
            .filter(|(id, _)| project.is_none_or(|p| p == *id))
        {
            for row in rows.iter().filter(|row| row.pending) {
                heads
                    .entry((id, &row.key.thread_id))
                    .or_insert_with(|| row.key.clone());
            }
        }
        heads.into_values().collect()
    }
    pub(crate) async fn deferred_find(
        &self,
        principal: &str,
        logical: &str,
        command: uuid::Uuid,
    ) -> Result<Option<Row>> {
        let principal = principal.to_owned();
        let logical = logical.to_owned();
        self.run(move |store| {
            let key = {
                let routes = store.demand.routes.lock().unwrap();
                let mut owned = routes.values().flatten().filter(|r| {
                    r.key.command_id == command
                        && r.logical == logical
                        && r.key.principal == principal
                });
                let Some(first) = owned.next() else {
                    return Ok(None);
                };
                ensure!(owned.next().is_none(), "COMMAND_CONFLICT");
                first.key.clone()
            };
            store.apply(&key, Action::Read).map(Some)
        })
        .await
    }
    // 只有首次在已受理行写入取消意图的调用方负责通知 Core。
    // 若派发尚未结算，通知责任属于持有派发令牌的结算者。
    pub(crate) async fn cancel_deferred(&self, key: &Key) -> Result<(Row, bool)> {
        let key = key.clone();
        self.run(move |store| {
            let previous = store.apply(&key, Action::Read)?;
            let forward =
                matches!(previous.phase, Phase::Accepted { .. }) && !previous.cancel_requested;
            Ok((store.apply(&key, Action::Cancel)?, forward))
        })
        .await
    }
    pub(crate) async fn deferred(&self, key: &Key, action: Action) -> Result<Row> {
        let key = key.clone();
        let guard = matches!(action, Action::Submit(_) | Action::Dispatch(..)).then(|| {
            let id = key.execution_project_id.clone();
            *self
                .demand
                .admitting
                .lock()
                .unwrap()
                .entry(id.clone())
                .or_default() += 1;
            Admission(self.demand.admitting.clone(), id)
        });
        self.run(move |store| {
            let _guard = guard;
            store.apply(&key, action)
        })
        .await
    }
    pub(crate) fn deferred_demand(&self, project: Option<&str>) -> bool {
        self.deferred_blocks_stop(project, false)
    }
    // 强制停机可以保留待恢复记录，但不能越过尚在写入的准入或正在派发的请求。
    pub(crate) fn deferred_blocks_stop(&self, project: Option<&str>, cancel: bool) -> bool {
        let admitting = self.demand.admitting.lock().unwrap();
        if project.map_or(!admitting.is_empty(), |id| admitting.contains_key(id)) {
            return true;
        }
        let pending = self.demand.pending.lock().unwrap();
        pending
            .iter()
            .any(|(id, dispatching)| project.is_none_or(|p| p == id) && (!cancel || *dispatching))
    }
}

fn bounded(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 128
}
fn sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit())
}
impl Input {
    fn validate(&self, key: &Key) -> Result<()> {
        let params = &self.params;
        ensure!(
            params.thread_id == key.thread_id
                && params.execution_project_id == key.execution_project_id
                && bounded(&key.principal)
                && !key.command_id.is_nil()
                && bounded(&key.execution_project_id)
                && params.draft_revision <= MAX_COUNTER
                && params
                    .expected_config_revision
                    .is_none_or(|r| r <= MAX_COUNTER)
                && bounded(&key.thread_id)
                && bounded(&self.logical_project_id)
                && self.grant_revision <= MAX_COUNTER
                && params
                    .model
                    .as_ref()
                    .is_none_or(|m| bounded(&m.provider_id) && bounded(&m.model_id))
                && bounded(&self.source)
                && sha256(&self.registration_digest),
            "INVALID_PARAMS"
        );
        let attachments = params.attachments.as_deref().unwrap_or_default();
        ensure!(
            params.text.len() <= 65536 && attachments.len() <= 16,
            "LIMIT_EXCEEDED"
        );
        ensure!(
            !params.text.trim().is_empty() || !attachments.is_empty(),
            "INVALID_PARAMS"
        );
        for a in attachments {
            ensure!(
                a.url.len() <= 256
                    && a.url
                        .strip_prefix("areal://blob/")
                        .is_some_and(|id| !id.is_empty()
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')))
                    && a.name
                        .as_ref()
                        .is_none_or(|name| name.chars().count() <= 255)
                    && a.mime_type
                        .as_ref()
                        .is_none_or(|mime| (1..=128).contains(&mime.len())
                            && mime.bytes().all(|b| (32..=126).contains(&b))),
                "INVALID_PARAMS"
            );
        }
        let bytes = serde_json::to_vec(self)?;
        ensure!(bytes.len() <= 128 * 1024, "LIMIT_EXCEEDED");
        Ok(())
    }
    fn digest(&self, key: &Key) -> Result<String> {
        self.validate(key)?;
        Ok(storage::digest(&serde_json::to_vec(&(
            &self.logical_project_id,
            &self.params,
        ))?))
    }
}
impl Fence {
    fn validate(&self) -> Result<()> {
        ensure!(
            matches!(
                self.method.as_str(),
                "areal/turn/submit" | "areal/turn/start" | "areal/turn/enqueue"
            ) && sha256(&self.digest)
                && !self.request_id.is_nil()
                && !self.ownership_token.is_nil()
                && [
                    &self.service_id,
                    &self.generation,
                    &self.store_binding.identity,
                    &self.store_binding.journal_epoch,
                    &self.store_binding.core_instance_id
                ]
                .into_iter()
                .all(|s| bounded(s)),
            "INVALID_PARAMS"
        );
        Ok(())
    }
}
impl Phase {
    pub(crate) fn rejected(code: &str) -> Self {
        Self::Rejected {
            error: serde_json::from_value(json!({"code":code,"message":"消息未发送"}))
                .expect("valid public rejection"),
        }
    }
}
impl Row {
    // 对外只投影协议回执，不暴露正文、授权绑定或派发凭据。
    pub(crate) fn receipt(&self) -> Result<areal_protocol::host::RemoteDeferredReceipt> {
        let mut value = serde_json::to_value(&self.phase)?;
        if let Some(target) = value.as_object_mut().unwrap().remove("target") {
            value
                .as_object_mut()
                .unwrap()
                .extend(target.as_object().unwrap().clone());
        }
        value["commandId"] = json!(self.key.command_id);
        value["threadId"] = json!(self.key.thread_id);
        value["executionProjectId"] = json!(self.key.execution_project_id);
        value["storedAtMs"] = json!(self.stored_at_ms);
        value["receiptSequence"] = json!(self.receipt_sequence);
        if self.cancel_requested {
            value["cancelRequested"] = json!(true);
        }
        Ok(serde_json::from_value(value)?)
    }

    fn pending(&self) -> bool {
        matches!(
            self.phase,
            Phase::Stored | Phase::Preparing | Phase::Dispatching | Phase::Unknown
        )
    }
    fn advance(&mut self, action: Action, now: u64) -> Result<bool> {
        use Phase::*;
        match action {
            Action::Cancel => match self.phase {
                Stored | Preparing => self.phase = Cancelled,
                Dispatching | Unknown | Accepted { .. } if !self.cancel_requested => {
                    self.cancel_requested = true
                }
                _ => return Ok(false),
            },
            Action::Release(seq)
                if seq == self.receipt_sequence && matches!(self.phase, Preparing) =>
            {
                self.phase = Stored
            }
            // 只有原派发者能证明请求没有进入发送队列。崩溃恢复后的 Unknown 不得回退。
            Action::ReleaseUnsent(token)
                if matches!(self.phase, Dispatching)
                    && self
                        .fence
                        .as_ref()
                        .is_some_and(|f| f.ownership_token == token) =>
            {
                self.fence = None;
                self.phase = if self.cancel_requested {
                    Cancelled
                } else {
                    Stored
                };
            }
            Action::Claim(seq) if seq == self.receipt_sequence && matches!(self.phase, Stored) => {
                // 入队与写者领取之间也可能跨过截止时间，过期队首必须原子结算并释放后续消息。
                self.phase = if now >= self.expires_at_ms {
                    Phase::rejected("EXPIRED")
                } else {
                    Preparing
                };
            }
            Action::Dispatch(seq, fence)
                if seq == self.receipt_sequence
                    && matches!(self.phase, Preparing)
                    && now < self.expires_at_ms =>
            {
                fence.validate()?;
                self.fence = Some(*fence);
                self.phase = Dispatching;
            }
            Action::Finish(proof, phase) if self.pending() => {
                // 派发后的取消只更新回执，不能撤销派发者持有的结算权。
                match (proof, &self.fence) {
                    (Completion::BeforeDispatch(seq), None) if seq == self.receipt_sequence => {}
                    (Completion::Dispatched(token), Some(fence))
                        if token == fence.ownership_token => {}
                    _ => anyhow::bail!("COMMAND_CONFLICT"),
                }
                match &phase {
                    Rejected { error } => {
                        ensure!(
                            bounded(&error.code)
                                && !error.message.is_empty()
                                && serde_json::to_vec(error)?.len() <= 8192,
                            "INVALID_PARAMS"
                        );
                    }
                    Accepted {
                        target: Target::TurnId(id) | Target::QueueItemId(id),
                    } if self.fence.is_some() && bounded(id) => {}
                    Unknown if matches!(self.phase, Dispatching) => {}
                    _ => anyhow::bail!("COMMAND_CONFLICT"),
                }
                self.phase = phase;
            }
            _ => anyhow::bail!("COMMAND_CONFLICT"),
        }
        if !self.pending() || matches!(self.phase, Unknown) {
            self.input = None;
        }
        if !self.pending() && self.settled_at.is_none() {
            self.settled_at = Some(now / 1000);
        }
        Ok(true)
    }
}
impl Store {
    pub(super) fn recover_deferred(&self, path: &Path, mut record: Record) -> Result<()> {
        ensure!(
            self.record_path(&record.project_id)? == path,
            "journal project identity mismatch"
        );
        self.recover(&record)?;
        let mut changed = false;
        let mut changes = Vec::new();
        for row in &mut record.deferred_send_v1 {
            ensure!(
                row.key.execution_project_id == record.project_id
                    && row.receipt_sequence <= record.revision,
                "invalid deferred identity"
            );
            if let Some(fence) = &row.fence {
                fence.validate()?;
            }
            let before_fence = matches!(row.phase, Phase::Stored | Phase::Preparing);
            ensure!(
                (!before_fence || row.fence.is_none())
                    && (!matches!(
                        row.phase,
                        Phase::Dispatching | Phase::Unknown | Phase::Accepted { .. }
                    ) || row.fence.is_some())
                    && (before_fence || matches!(row.phase, Phase::Dispatching))
                        == row.input.is_some()
                    && row.pending() == row.settled_at.is_none(),
                "invalid deferred state"
            );
            if let Some(input) = &row.input {
                ensure!(
                    input.digest(&row.key)? == row.semantic_digest,
                    "invalid deferred digest"
                );
            }
            if !row.pending() {
                continue;
            }
            if matches!(row.phase, Phase::Dispatching | Phase::Unknown) {
                changes.push(Protection::Retain(Box::new(row.clone())));
            }
            row.owner = self.epoch.clone();
            changed = true;
            match row.phase {
                Phase::Preparing => row.phase = Phase::Stored,
                Phase::Dispatching => {
                    row.phase = Phase::Unknown;
                    row.input = None;
                }
                _ => continue,
            }
            record.revision = record
                .revision
                .checked_add(1)
                .context("journal revision exhausted")?;
            row.receipt_sequence = record.revision;
        }
        if changed {
            record.revision = record
                .revision
                .checked_add(1)
                .context("journal revision exhausted")?;
            write_record_with_stamp(path, &record, &changes)?;
        }
        self.demand.publish(
            &record.project_id,
            Demand::summary(&record),
            Route::collect(&record),
        );
        Ok(())
    }
    fn apply(&self, key: &Key, action: Action) -> Result<Row> {
        let project = &key.execution_project_id;
        let submit = matches!(action, Action::Submit(_));
        if let Action::Submit(input) = &action {
            input.validate(key)?;
            ensure!(
                !self
                    .demand
                    .routes
                    .lock()
                    .unwrap()
                    .values()
                    .flatten()
                    .any(|r| r.key.principal == key.principal
                        && r.key.command_id == key.command_id
                        && r.logical == input.logical_project_id
                        && r.key.execution_project_id != *project),
                "COMMAND_CONFLICT"
            );
            self.ensure_empty(project)?;
        } else {
            let path = self.record_path(project)?;
            self.assert_not_corrupt(&path)?;
            ensure!(crate::records::modified(&path)?.is_some(), "NOT_FOUND");
        }
        let (stamp, mut record) = self.take_record(project)?;
        // 队首缓存只负责调度。领取和越过派发栅栏都在持久化顺序上复核。
        if matches!(action, Action::Claim(_) | Action::Dispatch(..)) {
            ensure!(
                record.deferred_send_v1.iter().any(|r| r.key == *key),
                "NOT_FOUND"
            );
            let head = record
                .deferred_send_v1
                .iter()
                .find(|r| r.key.thread_id == key.thread_id && r.pending());
            ensure!(head.is_some_and(|r| r.key == *key), "COMMAND_CONFLICT");
        }
        if let Action::Dispatch(_, fence) = &action {
            let entry = json!({"operationId":fence.request_id,"method":fence.method,"params":{"threadId":key.thread_id}});
            check_target_admission(
                &serde_json::to_value(&record.snapshot)?,
                &record.deferred_send_v1,
                &entry,
                true,
            )
            .inspect_err(|error| {
                if let Some(pending) = error.downcast_ref::<PendingTarget>() {
                    self.deferred_waiters.register(key, pending);
                }
            })?;
        }
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_millis() as u64;
        let revision = record
            .revision
            .checked_add(1)
            .context("journal revision exhausted")?;
        ensure!(revision <= MAX_COUNTER, "journal revision exhausted");
        let mut changes = Vec::new();
        let row = if let Some(row) = record.deferred_send_v1.iter_mut().find(|r| {
            r.key.principal == key.principal
                && r.key.execution_project_id == *project
                && r.key.command_id == key.command_id
        }) {
            if row.key.thread_id != key.thread_id {
                anyhow::bail!(if submit {
                    "COMMAND_CONFLICT"
                } else {
                    "NOT_FOUND"
                })
            }
            let changed = match action {
                Action::Submit(input) => {
                    ensure!(
                        input.digest(key)? == row.semantic_digest,
                        "COMMAND_CONFLICT"
                    );
                    false
                }
                Action::Read => false,
                _ => {
                    ensure!(
                        self.epoch == row.owner || !row.pending(),
                        "COMMAND_CONFLICT"
                    );
                    let original = row.clone();
                    let changed = row.advance(action, now)?;
                    match row.phase {
                        Phase::Unknown | Phase::Rejected { .. } if original.input.is_some() => {
                            changes.push(Protection::Retain(Box::new(original)))
                        }
                        Phase::Accepted { .. } if matches!(original.phase, Phase::Unknown) => {
                            changes.push(Protection::Received(
                                key.clone(),
                                row.semantic_digest.clone(),
                            ))
                        }
                        _ => {}
                    }
                    changed
                }
            };
            if !changed {
                let result = row.clone();
                if let Some(stamp) = stamp {
                    self.records
                        .borrow_mut()
                        .insert(project.clone(), (stamp, record));
                }
                return Ok(result);
            }
            row.receipt_sequence = revision;
            row.clone()
        } else {
            let Action::Submit(input) = action else {
                anyhow::bail!("NOT_FOUND")
            };
            let semantic_digest = input.digest(key)?;
            let rows = &mut record.deferred_send_v1;
            // V1 回执是封闭结构。用不可变的 Unix 毫秒逻辑时钟作为线程序号，
            // 同毫秒和时钟回拨时递增。取回收前的项目高水位，跨重启也不复用。
            // 过期仍按真实时间计算，状态变化只推进 receiptSequence。
            let stored_at_ms = rows
                .iter()
                .map(|row| row.stored_at_ms)
                .max()
                .map_or(now, |last| now.max(last.saturating_add(1)));
            ensure!(stored_at_ms <= MAX_COUNTER, "journal sequence exhausted");
            if rows.len() >= MAX_ROWS {
                rows.retain(|row| {
                    row.settled_at
                        .is_none_or(|at| (now / 1000).saturating_sub(at) < RECLAIM_MIN_AGE_SECS)
                });
            }
            ensure!(
                rows.len() < MAX_ROWS && rows.iter().filter(|r| r.pending()).count() < MAX_PENDING,
                "CAPACITY_EXCEEDED"
            );
            let row = Row {
                key: key.clone(),
                logical_project_id: input.logical_project_id.clone(),
                semantic_digest,
                original_epoch: self.epoch.clone(),
                owner: self.epoch.clone(),
                receipt_sequence: revision,
                stored_at_ms,
                expires_at_ms: now + EXPIRY_MS,
                input: Some(*input),
                fence: None,
                phase: Phase::Stored,
                cancel_requested: false,
                settled_at: None,
            };
            rows.push(row.clone());
            row
        };
        record.revision = revision;
        let demand = Demand::summary(&record);
        let routes = Route::collect(&record);
        self.store_record_with(&self.record_path(project)?, record, &changes)?;
        self.demand.publish(project, demand, routes);
        self.demand.notify(&row);
        Ok(row)
    }
}
#[cfg(test)]
pub(crate) mod tests;
