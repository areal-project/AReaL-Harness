use super::*;
use std::sync::{Arc, Mutex};
use tokio::sync::Mutex as AsyncMutex;

/// 队列持有整个事务。调用者断线只丢弃响应，不能提前释放写权限或 Host 锁。
#[derive(Clone)]
pub(crate) struct Journal {
    pub(super) demand: deferred::Demand,
    store: Arc<AsyncMutex<Store>>,
    root: PathBuf,
    corrupt: Arc<Mutex<BTreeMap<PathBuf, String>>>,
    reservations: Arc<Mutex<std::collections::BTreeSet<String>>>,
    lease: Option<std::sync::Weak<File>>,
}
struct Reservation(Arc<Mutex<std::collections::BTreeSet<String>>>, String);
impl Drop for Reservation {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(&self.1);
    }
}
impl Journal {
    pub(crate) fn new(home: &Path) -> Result<Self> {
        let store = Store::new(home)?;
        Ok(Self {
            demand: store.demand.clone(),
            root: store.root.clone(),
            corrupt: store.corrupt_paths.clone(),
            store: Arc::new(AsyncMutex::new(store)),
            reservations: Default::default(),
            lease: None,
        })
    }
    pub(crate) async fn open(home: PathBuf, lease: Arc<File>) -> Result<Self> {
        tokio::task::spawn_blocking(move || {
            Ok(Self {
                lease: Some(Arc::downgrade(&lease)),
                ..Self::new(&home)?
            })
        })
        .await?
    }
    pub(crate) fn operation_offline(home: &Path, id: &str) -> Result<Option<Value>> {
        Store::operation_offline(home, id)
    }
    pub(crate) fn is_project_corrupt(&self, id: &str) -> bool {
        self.corrupt.lock().unwrap().contains_key(
            &self
                .root
                .join("records")
                .join(format!("{}.json", storage::digest(id.as_bytes()))),
        )
    }
    // 生命周期准入同步核对跨域 ID，不在此处执行回执恢复。
    pub(crate) fn reserved(&self, id: &str) -> Result<Option<Value>> {
        request_id(id)?;
        if self.reservations.lock().unwrap().contains(id) {
            return Err(error("requestConflict", "journal request in progress"));
        }
        let path = self
            .root
            .join("operations")
            .join(format!("{}.json", storage::digest(id.as_bytes())));
        Ok(storage::read_optional::<Prepared>(&path)?.map(|op| op.receipt))
    }
    // 退出或换代必须等写者完成，后到的断连清理不能再修改下一代的日志。
    pub(crate) async fn close(&self) {
        self.store.lock().await.epoch.clear();
    }
    pub(super) async fn run<T: Send + 'static>(
        &self,
        op: impl FnOnce(&Store) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let guard = self.store.clone().lock_owned().await;
        ensure!(!guard.epoch.is_empty(), "Host journal closed");
        let lease = self
            .lease
            .as_ref()
            .map(|l| l.upgrade().context("Host lease lost"))
            .transpose()?;
        #[cfg(test)]
        let (fail, pause) = (FAIL_RECORD_WRITES.get(), PAUSE.take());
        tokio::task::spawn_blocking(move || {
            let _lease = lease;
            #[cfg(test)]
            {
                FAIL_RECORD_WRITES.set(fail);
                PAUSE.set(pause);
            }
            let result = op(&guard);
            #[cfg(test)]
            {
                FAIL_RECORD_WRITES.set(false);
                PAUSE.set(None);
            }
            result
        })
        .await?
    }
    pub(crate) fn disconnect(&self, connection: &str) {
        let journal = self.clone();
        let id = connection.to_owned();
        tokio::spawn(async move {
            let _ = journal.run(move |store| store.disconnect(&id)).await;
        });
    }
    pub(crate) async fn dispatch(
        &self,
        method: &str,
        params: Value,
        connection: &str,
    ) -> Result<Value> {
        let reservation = if let Some(id) = params["requestId"].as_str() {
            ensure!(
                self.reservations.lock().unwrap().insert(id.into()),
                error("requestConflict", "journal request in progress")
            );
            Some(Reservation(self.reservations.clone(), id.into()))
        } else {
            None
        };
        let method = method.to_owned();
        let connection = connection.to_owned();
        self.run(move |store| {
            let _reservation = reservation;
            store.dispatch(&method, params, &connection)
        })
        .await
    }
    #[cfg(test)]
    pub(crate) async fn initialize(&self, project_id: &str, snapshot: Value) -> Result<()> {
        let project_id = project_id.to_owned();
        self.run(move |store| store.initialize(&project_id, snapshot))
            .await
    }
    pub(crate) async fn native_revision(&self, project: &str) -> Result<u64> {
        let project = project.to_owned();
        self.run(move |store| store.native_revision(&project)).await
    }
    pub(crate) async fn native_snapshot(&self, project_id: &str) -> Result<(u64, Value)> {
        let project_id = project_id.to_owned();
        self.run(move |store| store.native_snapshot(&project_id))
            .await
    }
    // command.read 在延迟和普通命令之间回退时也不能创建空的项目或建会日志。
    pub(crate) async fn existing_snapshot(&self, project: &str) -> Result<Option<Value>> {
        let project = project.to_owned();
        self.run(move |store| {
            let path = store.record_path(&project)?;
            store.assert_not_corrupt(&path)?;
            match std::fs::symlink_metadata(&path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error.into()),
                Ok(_) => Ok(Some(store.with_record(&project, |record| {
                    serde_json::to_value(&record.snapshot)
                })??)),
            }
        })
        .await
    }
    pub(crate) async fn native_receipt(
        &self,
        project: &str,
        command: &str,
    ) -> Result<Option<Value>> {
        let project = project.to_owned();
        let command = command.to_owned();
        self.run(move |store| store.native_receipt(&project, &command))
            .await
    }
    pub(crate) async fn pending_read(&self, project_id: &str) -> Result<Vec<Value>> {
        let project_id = project_id.to_owned();
        self.run(move |store| store.pending_read(&project_id)).await
    }
    #[cfg(test)]
    pub(crate) async fn native_replace(
        &self,
        project_id: &str,
        expected_revision: u64,
        snapshot: Value,
    ) -> Result<()> {
        let project_id = project_id.to_owned();
        self.run(move |store| store.native_replace(&project_id, expected_revision, snapshot))
            .await
    }
    pub(crate) async fn native_admit_workbench(
        &self,
        project_id: &str,
        command: &str,
        method: &str,
        unknown_result: Value,
    ) -> Result<Option<Value>> {
        let project_id = project_id.to_owned();
        let command = command.to_owned();
        let method = method.to_owned();
        self.run(move |store| {
            store.native_admit_workbench(&project_id, &command, &method, unknown_result)
        })
        .await
    }
    pub(crate) async fn native_settle_workbench(
        &self,
        project_id: &str,
        command: &str,
        method: &str,
        digest: &str,
        receipt: Value,
    ) -> Result<Value> {
        let project_id = project_id.to_owned();
        let command = command.to_owned();
        let method = method.to_owned();
        let digest = digest.to_owned();
        self.run(move |store| {
            store.native_settle_workbench(&project_id, &command, &method, &digest, receipt)
        })
        .await
    }
    pub(crate) async fn admit_domain_entry(
        &self,
        scope_record_key: &str,
        request_id: &str,
        pending_entry: Value,
    ) -> Result<Option<Value>> {
        let scope_record_key = scope_record_key.to_owned();
        let request_id = request_id.to_owned();
        self.run(move |store| {
            store.admit_domain_entry(&scope_record_key, &request_id, pending_entry)
        })
        .await
    }
    pub(crate) async fn settle_domain_entry(
        &self,
        scope_record_key: &str,
        request_id: &str,
        method: &str,
        payload_sha256: &str,
        settled_entry: Value,
    ) -> Result<Value> {
        let scope_record_key = scope_record_key.to_owned();
        let request_id = request_id.to_owned();
        let method = method.to_owned();
        let payload_sha256 = payload_sha256.to_owned();
        self.run(move |store| {
            store.settle_domain_entry(
                &scope_record_key,
                &request_id,
                &method,
                &payload_sha256,
                settled_entry,
            )
        })
        .await
    }
    pub(crate) async fn read_domain_entry(
        &self,
        scope_record_key: &str,
        request_id: &str,
    ) -> Result<super::DomainJournalLookup> {
        let scope_record_key = scope_record_key.to_owned();
        let request_id = request_id.to_owned();
        self.run(move |store| store.read_domain_entry(&scope_record_key, &request_id))
            .await
    }
    pub(crate) async fn native_preflight(
        &self,
        project: &str,
        entry: &Value,
        block_target: bool,
    ) -> Result<()> {
        let project = project.to_owned();
        let entry = entry.to_owned();
        self.run(move |store| store.native_preflight(&project, &entry, block_target))
            .await
    }
    pub(crate) async fn native_admit(
        &self,
        project: &str,
        entry: Value,
        block_target: bool,
    ) -> Result<()> {
        self.native_admit_checked(project, entry, block_target, |_, _| Ok(None))
            .await?;
        Ok(())
    }
    // 查重、业务前置条件和写入共享同一份快照，已结算的重试直接返回原回执。
    pub(crate) async fn native_admit_checked(
        &self,
        project: &str,
        entry: Value,
        block_target: bool,
        check: impl FnOnce(&Value, &Value) -> Result<Option<Value>> + Send + 'static,
    ) -> Result<Option<Value>> {
        let project = project.to_owned();
        self.run(move |store| {
            let (revision, snapshot) = store.native_snapshot(&project)?;
            if let Some(original) = check(&snapshot, &entry)? {
                return Ok(Some(original));
            }
            store.native_admit(&project, revision, snapshot, entry, block_target)?;
            Ok(None)
        })
        .await
    }
    pub(crate) async fn native_record_intent(
        &self,
        project: &str,
        command: &str,
        params: Value,
    ) -> Result<bool> {
        let project = project.to_owned();
        let command = command.to_owned();
        self.run(move |store| {
            let (revision, mut snapshot) = store.native_snapshot(&project)?;
            if let Some(original) = snapshot["outcomes"].get(&command) {
                ensure!(
                    original["method"] == "host/modelConfiguration/intent"
                        && original["params"] == params,
                    "COMMAND_CONFLICT"
                );
                return Ok(false);
            }
            let next = revision
                .checked_add(1)
                .context("journal revision exhausted")?;
            let entry = json!({
                "method":"host/modelConfiguration/intent","params":params,"operationId":command,
                "rustOwner":true,"status":"completed","intentRevision":next
            });
            check_admission(&snapshot, &entry, false)?;
            snapshot["outcomes"][&command] = entry;
            store.native_replace(&project, revision, snapshot)?;
            Ok(true)
        })
        .await
    }
    pub(crate) async fn native_finish(
        &self,
        project: &str,
        entry: &Value,
        outcome: Option<Value>,
    ) -> Result<Value> {
        let project = project.to_owned();
        let entry = entry.to_owned();
        self.run(move |store| store.native_finish(&project, &entry, outcome))
            .await
    }
    pub(crate) async fn native_dismiss(&self, project: &str, id: &str) -> Result<()> {
        let project = project.to_owned();
        let id = id.to_owned();
        self.run(move |store| store.native_dismiss(&project, &id))
            .await
    }
    pub(crate) async fn operation(&self, id: &str) -> Result<Option<Value>> {
        let id = id.to_owned();
        self.run(move |store| store.operation(&id)).await
    }
    pub(crate) async fn project_for_slot(&self, id: &str, slot_id: &str) -> Result<Option<String>> {
        let id = id.to_owned();
        let slot_id = slot_id.to_owned();
        self.run(move |store| store.project_for_slot(&id, &slot_id))
            .await
    }
}
