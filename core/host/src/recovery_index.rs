//! 只缓存定位信息。候选记录在做决定前必须重读，冷却只作用于后台调度。
use super::*;
use std::path::Path;
use std::time::{Duration, Instant, SystemTime};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Resource {
    Project(String),
    Service(String),
    Worktree(PathBuf),
    DataDir(PathBuf),
    Global,
}

fn data_keys(set: &mut BTreeSet<Resource>, path: &Path) -> PathBuf {
    let canonical = storage::canonical_pending(path).unwrap_or_else(|_| path.to_owned());
    for p in [path, &canonical] {
        set.insert(Resource::DataDir(p.to_owned()));
        set.insert(Resource::Service(Host::data_service_id(p)));
    }
    canonical
}

fn target(set: &mut BTreeSet<Resource>, value: &Value) {
    if let Some(id) = value["projectId"].as_str().filter(|id| !id.is_empty()) {
        set.insert(Resource::Project(id.into()));
    }
    if let Some(id) = value["serviceId"].as_str().filter(|id| !id.is_empty()) {
        set.insert(Resource::Service(id.into()));
    }
    if let Some(path) = value["dataDir"].as_str().filter(|p| !p.is_empty()) {
        data_keys(set, Path::new(path));
    }
    if let Some(path) = value["workspace"].as_str().filter(|p| !p.is_empty()) {
        set.insert(Resource::Worktree(PathBuf::from(path)));
        if let Ok(real) = std::fs::canonicalize(path) {
            set.insert(Resource::Worktree(real));
        }
    }
}

fn resources(op: &Operation, identity: Option<&HostIdentity>) -> BTreeSet<Resource> {
    let mut keys = BTreeSet::new();
    // 持有 host.lock 的新 Host 已排除旧代写者。保留原回执和未决结果，
    // 但旧停机不再占用本代资源，即使原项目已迁移或删除。离线核对不作此推断。
    if op.settled()
        || (op.evidence["schedulingIntentPending"] != true
            && identity.is_some_and(|host| host.previous_generation_stop(&op.receipt)))
    {
        return keys;
    }
    let r = &op.receipt;
    if let Some(projects) = r["projects"].as_array() {
        for child in projects {
            if !ReceiptState::settled(ReceiptState::of(&child["receipt"])) {
                target(&mut keys, child);
                if child["projectId"].as_str().is_none_or(str::is_empty) {
                    keys.insert(Resource::Global);
                }
            }
        }
        // 空的停止准备记录由 stop.json 与 stop_admission 处理，不能把它当成项目写入。
        if r["method"] != "host.stop"
            && !matches!(r["strategy"].as_str(), Some("ifIdle" | "cancel"))
        {
            keys.insert(Resource::Global);
        }
        return keys;
    }
    target(&mut keys, r);
    target(&mut keys, &r["migration"]);
    target(&mut keys, &op.evidence);
    target(&mut keys, &op.evidence["registration"]);
    if !keys.iter().any(|k| matches!(k, Resource::Project(_)))
        && !matches!(r["method"].as_str(), Some("host.update"))
    {
        keys.insert(Resource::Global);
    }
    keys
}

#[derive(PartialEq, Eq, Debug)]
struct Stamp(i64, i64);
fn stamp(dir: &Path) -> Result<Stamp> {
    let (count, last) = crate::records::revision(dir)?;
    Ok(Stamp(count, last))
}
struct Locator {
    settled: bool,
    path: PathBuf,
    keys: BTreeSet<Resource>,
    modified: SystemTime,
    next: Option<(Instant, u32)>,
}
#[derive(Default)]
pub(super) struct Recovery {
    pub(super) lease: std::sync::Weak<std::fs::File>,
    index: RefCell<Index>,
}
#[derive(Default)]
struct Index {
    revision: Option<Stamp>,
    entries: BTreeMap<String, Locator>,
    count: usize,
    pending: BTreeMap<Resource, BTreeSet<String>>,
}
impl Index {
    fn load(home: &Path, identity: Option<&HostIdentity>) -> Result<Self> {
        let dir = home.join("host/operations");
        let before = stamp(&dir)?;
        let mut index = Index::default();
        for path in crate::records::list(&dir)? {
            let op: Operation =
                crate::records::read(&path).context("readError: unreadable operation")?;
            lifecycle_v2::validate(&op)?;
            let id = op.receipt["requestId"]
                .as_str()
                .context("readError: missing identity")?;
            ensure!(
                wire::operation_path(home, id) == path,
                "readError: foreign operation"
            );
            let modified = crate::records::time(
                crate::records::modified(&path)?.context("missing operation")?,
            );
            index.put(path, &op, modified, identity)?;
        }
        ensure!(stamp(&dir)? == before, "readError: operations changed");
        index.revision = Some(before);
        Ok(index)
    }

    fn put(
        &mut self,
        path: PathBuf,
        op: &Operation,
        modified: SystemTime,
        identity: Option<&HostIdentity>,
    ) -> Result<()> {
        let id = op.receipt["requestId"]
            .as_str()
            .context("readError: missing requestId")?;
        if let Some(old) = self.entries.remove(id) {
            for key in old.keys {
                let ids = self
                    .pending
                    .get_mut(&key)
                    .context("readError: missing resource")?;
                ensure!(ids.remove(id), "readError: inconsistent recovery index");
                if ids.is_empty() {
                    self.pending.remove(&key);
                }
            }
        }
        let keys = resources(op, identity);
        for key in &keys {
            self.pending
                .entry(key.clone())
                .or_default()
                .insert(id.into());
        }
        self.entries.insert(
            id.into(),
            Locator {
                settled: op.settled(),
                path,
                keys,
                modified,
                next: None,
            },
        );
        self.count = self.entries.len();
        Ok(())
    }
    fn consistent(&self, home: &Path) -> bool {
        self.count == self.entries.len()
            && self
                .entries
                .iter()
                .filter(|(_, loc)| !loc.settled)
                .all(|(id, loc)| {
                    loc.path == wire::operation_path(home, id)
                        && loc
                            .keys
                            .iter()
                            .all(|k| self.pending.get(k).is_some_and(|ids| ids.contains(id)))
                })
            && self.pending.iter().all(|(k, ids)| {
                ids.iter()
                    .all(|id| self.entries.get(id).is_some_and(|loc| loc.keys.contains(k)))
            })
    }
}

impl Recovery {
    pub(super) fn new(lease: &Arc<std::fs::File>) -> Self {
        Self {
            lease: Arc::downgrade(lease),
            ..Default::default()
        }
    }
}
// 仅在持有 Host 锁时使用。缺失回执、未结算子项和没有资源键的全局操作都不能当成空账本。
pub(super) fn stop_pointer(home: &Path, allow_quarantine: bool) -> Result<Option<Value>> {
    if areal_local_service::inventory::tracked(home)? {
        return Ok(None);
    }
    let path = home.join("host/stop.json");
    match storage::read_optional::<Value>(&path) {
        Ok(None) => return Ok(None),
        Ok(Some(pointer)) if valid_stop_pointer(&pointer) => return Ok(Some(pointer)),
        Ok(Some(pointer)) => {
            ensure!(
                pointer["requestId"].as_str().is_none_or(str::is_empty)
                    && pointer["projects"].as_array().is_none_or(Vec::is_empty)
                    && ReceiptState::of(&pointer).is_none(),
                error("readError", "incomplete stop evidence")
            );
        }
        Err(err) if err.is::<serde_json::Error>() => {}
        Err(_) => return Err(error("readError", "unreadable stop pointer")),
    }
    ensure!(
        allow_quarantine,
        error("readError", "cannot verify managed stop intent")
    );
    let index =
        Index::load(home, None).map_err(|_| error("readError", "unreadable operation ledger"))?;
    ensure!(
        index.entries.values().all(|entry| entry.settled)
            && updates::protected_update_operation_ids(home).complete,
        error(
            "readError",
            "cannot discard stop evidence with unresolved operations"
        )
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
    pub(super) fn related_target(&self, project: &str, child: &Value) -> bool {
        let mut set = BTreeSet::new();
        target(&mut set, child);
        child["projectId"].as_str().is_none_or(str::is_empty)
            || !self.resource_keys(project).is_disjoint(&set)
    }
    pub(crate) async fn check_send_recovery(&self, id: &str) -> Result<()> {
        self.check_pending(id, "", PendingIntent::Activate).await
    }
    pub(crate) fn check_command_miss(&self, id: &str) -> Result<()> {
        self.pending_operations(id).map(|_| ())
    }

    // 无法归属本 Host 的未决派发不能套用本代清单的排他证明。
    pub(super) fn check_foreign_stops(&self) -> Result<()> {
        if self.stop_admission.app_run_id.is_some() || self.stop.borrow().is_some() {
            return Ok(());
        }
        for entry in self
            .recovery
            .index
            .borrow()
            .entries
            .values()
            .filter(|v| !v.settled)
        {
            let op: Operation = crate::records::read(&entry.path)?;
            if valid_stop_pointer(&op.receipt)
                && op.receipt["hostId"] != self.identity.host_id
                && !settled_refusal(&op.receipt)
                && !completed_stop(&op.receipt)
            {
                *self.stop.borrow_mut() = Some(op.receipt);
                break;
            }
        }
        Ok(())
    }
    pub(super) fn rebuild_recovery(&self) -> Result<()> {
        let index = Index::load(&self.home, Some(&self.identity))?;
        // 正常裁剪只删除已结算项。运行中消失的未决记录不得在第二次查询时变成 notFound。
        let mut prior = self.recovery.index.borrow_mut();
        ensure!(
            prior
                .entries
                .iter()
                .all(|(id, loc)| loc.settled || index.entries.contains_key(id)),
            "readError: lost pending operation"
        );
        *prior = index;
        Ok(())
    }
    fn refresh_recovery(&self) -> Result<()> {
        let current = stamp(&self.home.join("host/operations"))?;
        let valid = {
            let index = self.recovery.index.borrow();
            index.revision.as_ref() == Some(&current) && index.consistent(&self.home)
        };
        if !valid {
            self.rebuild_recovery()?;
        }
        Ok(())
    }
    pub(super) fn write_operation(&self, id: &str, op: &Operation) -> Result<()> {
        let path = wire::operation_path(&self.home, id);
        let dir = path.parent().unwrap();
        let mut index = self.recovery.index.borrow_mut();
        let continuous = index
            .revision
            .take()
            .is_some_and(|v| stamp(dir).is_ok_and(|s| s == v));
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
        let time = crate::records::time(crate::records::put(&path, op)?);
        // 落盘已完成，派生索引异常只能使其失效，不能把本次写入报告为未发生。
        if continuous
            && op.receipt["requestId"] == id
            && index
                .put(path.clone(), op, time, Some(&self.identity))
                .is_ok()
        {
            index.revision = stamp(dir).ok();
        }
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
            if self.recovery.index.borrow().revision.is_some()
                && self
                    .recovery
                    .index
                    .borrow()
                    .entries
                    .get(id)
                    .is_none_or(|loc| {
                        loc.path != path
                            || loc.settled != record.settled()
                            || loc.keys != resources(record, Some(&self.identity))
                    })
                && self.rebuild_recovery().is_err()
            {
                // 原路径和 ID 已核验，允许读取健康回执。损坏的旁记录仍阻断缺失判定与资源准入。
                self.recovery.index.borrow_mut().revision = None;
            }
        } else {
            let known = self.recovery.index.borrow().entries.contains_key(id);
            self.refresh_recovery()
                .map_err(|_| error("readError", "cannot verify operation ledger"))?;
            ensure!(
                !known && !self.recovery.index.borrow().entries.contains_key(id),
                "readError: lost operation"
            );
        }
        Ok(op)
    }
    fn resource_keys(&self, project: &str) -> BTreeSet<Resource> {
        let mut keys = BTreeSet::from([Resource::Project(project.into()), Resource::Global]);
        if let Some(slot) = self.slots.borrow().get(project) {
            let reg = &slot.registration;
            let data = data_keys(&mut keys, &reg.data_dir);
            keys.insert(Resource::Worktree(reg.workspace.clone()));
            let real = reg
                .workspace
                .canonicalize()
                .unwrap_or_else(|_| reg.workspace.clone());
            keys.insert(Resource::Worktree(real.clone()));
            for (id, other) in self.slots.borrow().iter() {
                let r = &other.registration;
                if r.data_dir == reg.data_dir
                    || storage::canonical_pending(&r.data_dir).is_ok_and(|p| p == data)
                    || r.workspace == reg.workspace
                    || r.workspace.canonicalize().ok().as_ref() == Some(&real)
                {
                    keys.insert(Resource::Project(id.clone()));
                }
            }
        }
        keys
    }
    pub(super) fn pending_operations(&self, project: &str) -> Result<Vec<(PathBuf, Operation)>> {
        self.refresh_recovery()
            .map_err(|_| error("readError", "cannot verify operation ledger"))?;
        self.read_candidates(project, true)
    }
    fn read_candidates(&self, project: &str, retry: bool) -> Result<Vec<(PathBuf, Operation)>> {
        let keys = self.resource_keys(project);
        let index = self.recovery.index.borrow();
        let ids = keys
            .iter()
            .filter_map(|key| index.pending.get(key))
            .flatten()
            .cloned()
            .collect::<BTreeSet<_>>();
        let mut out = Vec::new();
        for id in &ids {
            let loc = &index.entries[id];
            let Ok(record) = crate::records::read::<Operation>(&loc.path) else {
                drop(index);
                let _ = self.rebuild_recovery();
                return Err(error("readError", "cannot read pending operation"));
            };
            lifecycle_v2::validate(&record)?;
            if record.receipt["requestId"] != *id
                || record.settled() != loc.settled
                || resources(&record, Some(&self.identity)) != loc.keys
            {
                drop(index);
                self.rebuild_recovery()?;
                // 挂载恢复可能改变规范路径，重建后重新选取候选；连续变化仍拒绝准入。
                if retry {
                    return self.read_candidates(project, false);
                }
                return Err(error("readError", "operation changed during recovery"));
            }
            out.push((loc.path.clone(), record));
        }
        out.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(out)
    }
    pub(super) fn verify_stop_coverage(&self) -> Result<()> {
        self.inventory()?;
        self.verify_epoch()?;
        self.refresh_recovery()
            .map_err(|_| error("readError", "cannot verify stop resources"))?;
        let index = self.recovery.index.borrow();
        let slots = self.slots.borrow();
        for key in index.pending.keys() {
            match key {
                Resource::Global => {
                    for id in &index.pending[key] {
                        let record: Operation = crate::records::read(&index.entries[id].path)?;
                        ensure!(
                            record.receipt["requestId"] == *id && self.retired_global(&record),
                            error("stopInProgress", "global operation owner is unknown")
                        );
                    }
                }
                Resource::Project(id) if !slots.contains_key(id) => {
                    return Err(error(
                        "stopInProgress",
                        "pending project has no registration",
                    ));
                }
                _ => {}
            }
        }
        if let Some(pointer) = stop_pointer(&self.home, true)? {
            ensure!(
                pointer["hostId"] == self.identity.host_id
                    && pointer["generation"]
                        .as_str()
                        .is_some_and(|v| uuid::Uuid::parse_str(v).is_ok())
                    && pointer["requestId"]
                        .as_str()
                        .is_some_and(|v| uuid::Uuid::parse_str(v).is_ok()),
                error("readError", "invalid stop pointer")
            );
        }
        Ok(())
    }
    pub(super) fn schedule_recovery_due(&self, project: &str, now: Instant) -> Result<bool> {
        self.refresh_recovery()?;
        let keys = self.resource_keys(project);
        let mut index = self.recovery.index.borrow_mut();
        let ids = keys
            .iter()
            .filter_map(|k| index.pending.get(k))
            .flatten()
            .cloned()
            .collect::<BTreeSet<_>>();
        let cold = ids
            .iter()
            .filter(|id| {
                index.entries[*id]
                    .modified
                    .elapsed()
                    .is_ok_and(|age| age >= storage::SETTLED_RECEIPT_RETENTION)
            })
            .collect::<Vec<_>>();
        let mut ready = true;
        for id in cold {
            let entry = index.entries.get_mut(id).unwrap();
            if entry.next.is_some_and(|(at, _)| now < at) {
                ready = false;
                continue;
            }
            let step = entry.next.map_or(0, |(_, n)| n);
            let op: Operation =
                crate::records::read(&entry.path).context("readError: cold operation")?;
            ensure!(
                op.receipt["requestId"] == *id
                    && resources(&op, Some(&self.identity)) == entry.keys,
                "readError: stale cold operation"
            );
            entry.next = Some((
                now + Duration::from_secs((60 << step.min(4)).min(900)),
                step.saturating_add(1),
            ));
        }
        Ok(ready)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "current_thread")]
    async fn upgrade_v17_stop_pointer_recovers_only_with_settled_ledger() {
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
            let result = host.stop_host(input).await;
            assert_eq!(
                host.read_operation(&original).unwrap().unwrap().receipt,
                record.receipt
            );
            if pending {
                assert!(result.is_err());
                assert!(host.read_operation(&request).unwrap().is_none());
                assert_eq!(std::fs::read(path).unwrap(), b"{broken");
            } else {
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
    }

    #[test]
    fn upgrade_v17_stop_evidence_refusals_preserve_read_error() {
        for case in [
            "request",
            "projects",
            "state",
            "unreadable",
            "update",
            "global",
        ] {
            let root = tempfile::tempdir().unwrap();
            let host = schedules::tests::fixture(root.path());
            let id = uuid::Uuid::new_v4().to_string();
            let path = host.home.join("host/stop.json");
            let pointer = match case {
                "request" => json!({"requestId":id}),
                "projects" => json!({"projects":[{}]}),
                "state" => json!({"state":"completed"}),
                _ => json!({}),
            };
            storage::write(&path, &pointer).unwrap();
            match case {
                "unreadable" => crate::records::fixture::seed(
                    &wire::operation_path(&host.home, &id),
                    b"{broken",
                    0,
                ),
                "update" => {
                    storage::write_bytes(&host.home.join("host/update.json"), b"{broken").unwrap()
                }
                "global" => {
                    let record = Operation {
                        digest: "fixture".into(),
                        evidence: Value::Null,
                        receipt: json!({
                            "method":"host.update","requestId":id,"state":"admissionUnknown"
                        }),
                    };
                    host.write_operation(&id, &record).unwrap();
                }
                _ => {}
            }
            let cause = stop_pointer(&host.home, true).unwrap_err();
            assert_eq!(
                cause.downcast_ref::<wire::Error>().map(|e| e.code),
                Some("readError"),
                "{case}: {cause}"
            );
            assert_eq!(storage::read::<Value>(&path).unwrap(), pointer);
        }
    }

    #[test]
    fn lost_unsettled_global_record_survives_failed_rebuild_as_read_error() {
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
            host.rebuild_recovery().unwrap();
            let path = wire::operation_path(&host.home, "lost");
            {
                let mut index = host.recovery.index.borrow_mut();
                let loc = index.entries.get_mut("lost").unwrap();
                assert!(loc.keys.is_empty() && !loc.settled);
                loc.path.clear();
                assert!(!index.consistent(&host.home));
            }
            host.refresh_recovery().unwrap();
            crate::records::fixture::remove(&path);
            for _ in 0..2 {
                assert!(
                    host.rebuild_recovery()
                        .unwrap_err()
                        .to_string()
                        .contains("readError")
                );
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

    #[test]
    fn pending_registration_matches_data_alias_and_restored_workspace_without_ledger_write() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let alias = host.home.join("alias");
        std::os::unix::fs::symlink(&host.home, &alias).unwrap();
        let link = host.home.join("link");
        let real = host.home.join("restored");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        host.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration
            .workspace = link.clone();
        for (id, registration) in [
            ("a", json!({"dataDir":alias.join("data")})),
            ("b", json!({"workspace":link})),
        ] {
            host.write_operation(id,&Operation {
                receipt:json!({"requestId":id,"projectId":id,"method":"projects.register","state":"admissionUnknown"}),
                evidence:json!({"registration":registration,"stage":"preparing"}), digest:"fixture".into()
            }).unwrap();
        }
        host.rebuild_recovery().unwrap();
        let dir = host.home.join("host/operations");
        let prior = stamp(&dir).unwrap();
        storage::private_dir(&real).unwrap();
        assert_eq!(stamp(&dir).unwrap(), prior);
        let pending = host.pending_operations("project").unwrap();
        assert_eq!(pending.len(), 2);
        assert!(host.check_command_miss("project").is_ok());
        let keys = host.resource_keys("project");
        assert!(keys.contains(&Resource::Worktree(link)));
        assert!(keys.contains(&Resource::Worktree(real)));
        assert!(keys.contains(&Resource::Service(Host::data_service_id(
            &host.home.join("data")
        ))));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn preparing_slot_matches_canonical_data_dir_without_service_id() {
        let root = tempfile::tempdir_in("/tmp").unwrap();
        let host = schedules::tests::fixture(root.path());
        let mut other = host.slots.borrow()["project"].registration.clone();
        other.project_id = "other".into();
        other.workspace = host.home.join("other");
        other.data_dir = root.path().join("home/data");
        host.slots
            .borrow_mut()
            .insert("other".into(), Slot::imported(other));
        host.write_operation("other-ensure",&Operation{
            receipt:json!({"requestId":"other-ensure","projectId":"other","method":"project.ensure","state":"acceptedPending"}),
            digest:"fixture".into(),evidence:json!({"stage":"preparing"})
        }).unwrap();
        let error = host.check_send_recovery("project").await.unwrap_err();
        assert!(error.to_string().contains("other-ensure"), "{error}");
    }

    #[test]
    fn cold_backoff_caps_at_fifteen_minutes() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        host.write_operation("cold",&Operation {
            receipt:json!({"requestId":"cold","projectId":"project","state":"admissionUnknown"}),
            evidence:Value::Null,digest:"fixture".into()
        }).unwrap();
        host.rebuild_recovery().unwrap();
        host.recovery
            .index
            .borrow_mut()
            .entries
            .get_mut("cold")
            .unwrap()
            .modified = SystemTime::UNIX_EPOCH;
        let mut now = Instant::now();
        assert!(host.schedule_recovery_due("project", now).unwrap());
        for delay in [60, 120, 240, 480, 900, 900] {
            now += Duration::from_secs(delay);
            assert!(
                !host
                    .schedule_recovery_due("project", now - Duration::from_secs(1))
                    .unwrap()
            );
            assert!(host.schedule_recovery_due("project", now).unwrap());
        }
    }

    #[test]
    fn shadow_scan_rebuilds_on_mismatch_and_does_not_hide_read_errors() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let reg = host.slots.borrow()["project"].registration.clone();
        let service = Host::service_id(&reg);
        let rows = [
            (
                json!({"projectId":"project","state":"acceptedPending"}),
                Value::Null,
            ),
            (
                json!({"projectId":"project","state":"completed"}),
                Value::Null,
            ),
            (
                json!({"method":"host.stop","state":"partial","projects":[{"projectId":"other","serviceId":service,"receipt":{"state":"admissionUnknown"}},{"projectId":"project","receipt":{"state":"completed"}}]}),
                Value::Null,
            ),
            (
                json!({"projectId":"project","state":"blocked","migration":{"phase":"draining"}}),
                Value::Null,
            ),
            (
                json!({"projectId":"project","state":"completed"}),
                json!({"schedulingIntentPending":true}),
            ),
            (json!({"state":"admissionUnknown"}), Value::Null),
            (
                json!({"projectId":"other","state":"admissionUnknown"}),
                Value::Null,
            ),
            (
                json!({"projectId":"alias","state":"admissionUnknown"}),
                json!({"registration":reg}),
            ),
        ];
        host.rebuild_recovery().unwrap();
        for (i, (mut receipt, evidence)) in rows.into_iter().enumerate() {
            let id = i.to_string();
            receipt["requestId"] = json!(id);
            host.write_operation(
                &id,
                &Operation {
                    receipt,
                    evidence,
                    digest: "fixture".into(),
                },
            )
            .unwrap();
        }
        let full = crate::records::list(&host.home.join("host/operations"))
            .unwrap()
            .into_iter()
            .filter_map(|path| {
                let r: Operation = crate::records::read(&path).unwrap();
                (!r.settled()
                    && (r.receipt["projectId"] == "project"
                        || r.receipt["projectId"].is_null()
                        || r.evidence["registration"]["workspace"] == json!(reg.workspace)))
                .then_some(path)
            })
            .collect::<Vec<_>>();
        assert_eq!(full.len(), 6);
        for fault in 0..4 {
            match fault {
                1 => host.recovery.index.borrow_mut().pending.clear(),
                2 => {
                    host.recovery
                        .index
                        .borrow_mut()
                        .entries
                        .get_mut("0")
                        .unwrap()
                        .path = PathBuf::new()
                }
                3 => host.recovery.index.borrow_mut().revision = None,
                _ => {}
            }
            assert_eq!(
                host.pending_operations("project")
                    .unwrap()
                    .into_iter()
                    .map(|(p, _)| p)
                    .collect::<Vec<_>>(),
                full
            );
        }
        crate::records::write(
            &wire::operation_path(&host.home, "0"),
            &json!({"invalid":true}),
        )
        .unwrap();
        host.recovery.index.borrow_mut().pending.clear();
        assert!(host.read_operation("0").is_err());
        assert!(host.read_operation("absent").is_err());
        assert!(host.pending_operations("project").is_err());
    }
}
