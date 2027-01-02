use super::*;
use std::{collections::BTreeSet, path::Path};

use crate::schedule_store::{ScheduleStore, commit};
use rusqlite::{OptionalExtension, params};
use uuid::Uuid;
#[path = "schedule_cutover.rs"]
mod cutover;
#[path = "schedule_runtime.rs"]
mod runtime;
#[cfg(test)]
pub(super) use runtime::cycle;
pub(super) use runtime::run;
#[path = "schedule_rpc.rs"]
mod rpc;
pub(super) struct Stream {
    id: String,
    seq: i64,
    revision: i64,
}
fn now() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Project {
    // 尚无显式意图的扫描结果不能挡住随后导入的旧停止意图。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    suppressed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    import_blocked: bool,
    #[serde(default)]
    cutover_blocked: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cutover_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preparation_error: Option<String>,
}
#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct State {
    projects: BTreeMap<String, Project>,
    imported_sources: BTreeSet<String>,
}
type DomainStreams = BTreeMap<Option<String>, (u32, [u8; 32], i64, Option<String>)>;
pub(super) struct Schedules {
    domain_streams: RefCell<DomainStreams>,
    pub recovered_at: Cell<i64>,
    store: Option<RefCell<ScheduleStore>>,
    pub(super) streams: RefCell<BTreeMap<String, Vec<Stream>>>,
    engines: RefCell<BTreeMap<String, runtime::InternalGlobal>>,
    state: RefCell<State>,
    pub wake: Notify,
    audit: Notify,
    probes: std::sync::Arc<tokio::sync::Semaphore>,
    held_retry: RefCell<BTreeMap<String, i64>>,
    pub connections: super::schedule_connection::Connections,
    pub(super) task_connections: RefCell<BTreeMap<String, (String, u64)>>,
    pub(super) task_watches: RefCell<BTreeMap<String, (String, Value)>>,
    pub(super) task_views: RefCell<BTreeMap<(String, String), (String, String)>>,
    pub(super) task_views_gate: tokio::sync::Mutex<()>,
    pub(super) task_rows: RefCell<BTreeMap<String, (ProjectRegistration, Vec<Value>)>>,
}
impl Schedules {
    pub(super) fn verify_offline_idle(host: &Path, version: &str) -> Result<()> {
        // 0.1.36 起调度状态由数据库持有。已初始化的库缺失时不能回退到旧快照。
        let state: State = match host.join("host.db").symlink_metadata() {
            Ok(_) => serde_json::from_str(&ScheduleStore::offline_controls(host)?)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                ensure!(
                    semver::Version::parse(version)? < semver::Version::new(0, 1, 36),
                    "missing schedule database"
                );
                for name in [
                    "schedules.init.lock",
                    "host.db-wal",
                    "host.db-shm",
                    "host.db-journal",
                ] {
                    ensure!(
                        matches!(host.join(name).symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound),
                        "incomplete schedule database"
                    );
                }
                storage::read(&host.join("scheduling.json"))?
            }
            Err(e) => return Err(e.into()),
        };
        ensure!(
            state
                .projects
                .values()
                .all(|p| p.request_id.is_none() && !p.import_blocked && !p.cutover_blocked),
            "unresolved schedule intent"
        );
        Ok(())
    }

    #[cfg(test)]
    pub fn load(home: &Path) -> Result<Self> {
        Self::load_store(home, true)
    }
    pub(super) fn after_cutover(home: &Path) -> Result<Self> {
        let result = Self::load_store(home, false);

        Ok(result.unwrap_or_else(|_| {
            crate::fault_events::record_and_log(
                "scheduleHostUnavailable",
                "host.startup",
                "scheduleStore",
                "host.db",
                false,
            );
            Self::new(None, State::default())
        }))
    }
    fn load_store(home: &Path, create: bool) -> Result<Self> {
        let path = home.join("host/scheduling.json");
        let store =
            ScheduleStore::open_mode(&home.join("host"), Uuid::new_v4().to_string(), create)?;
        store.demand()?;
        let saved: Option<String> = store
            .db
            .query_row("SELECT value FROM meta WHERE key='controls'", [], |r| {
                r.get(0)
            })
            .optional()?;
        let state = match &saved {
            Some(v) => serde_json::from_str(v)?,
            None if create => storage::read_optional(&path)?.unwrap_or_default(),
            None => State::default(),
        };
        let value = Self::new(Some(store), state);
        if saved.is_none() {
            value.update(|_| {})?;
        }
        Ok(value)
    }
    fn new(store: Option<ScheduleStore>, state: State) -> Self {
        Self {
            recovered_at: Cell::new(0),
            state: RefCell::new(state),
            store: store.map(RefCell::new),
            streams: Default::default(),
            domain_streams: Default::default(),
            engines: Default::default(),
            wake: Notify::new(),
            audit: Notify::new(),
            probes: std::sync::Arc::new(tokio::sync::Semaphore::new(4)),
            held_retry: Default::default(),
            connections: super::schedule_connection::Connections::default(),
            task_connections: RefCell::default(),
            task_watches: RefCell::default(),
            task_views: RefCell::default(),
            task_views_gate: tokio::sync::Mutex::new(()),
            task_rows: RefCell::default(),
        }
    }
    pub(super) fn store(&self) -> Result<&RefCell<ScheduleStore>> {
        self.store
            .as_ref()
            .ok_or_else(|| error("scheduleHostUnavailable", "schedule store unavailable"))
    }
    fn update(&self, change: impl FnOnce(&mut State)) -> Result<()> {
        self.update_with(change, |_| Ok(()))
    }
    fn update_with(
        &self,
        change: impl FnOnce(&mut State),
        persist: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<()>,
    ) -> Result<()> {
        let mut state = self.state.borrow().clone();
        change(&mut state);
        let mut store = self.store()?.borrow_mut();
        let tx = store.db.transaction()?;
        tx.execute("INSERT INTO meta VALUES('controls',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[serde_json::to_string(&state)?])?;
        for (id, p) in &state.projects {
            tx.execute("INSERT INTO project_schedule_controls VALUES(?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET suppressed=excluded.suppressed,import_blocked=excluded.import_blocked,pending_request_id=excluded.pending_request_id,updated_at_ms=excluded.updated_at_ms",params![id,p.suppressed,p.import_blocked||p.cutover_blocked,p.request_id,now()])?;
        }
        for source in &state.imported_sources {
            tx.execute("INSERT INTO imported_suppression_sources VALUES(?,?) ON CONFLICT(source_id) DO NOTHING",params![source,now()])?;
        }
        persist(&tx)?;
        commit(tx)?;
        self.wake.notify_one();
        *self.state.borrow_mut() = state;
        Ok(())
    }
    pub fn suppressed(&self, id: &str) -> bool {
        if self.store.is_none() {
            return true;
        }
        self.state
            .borrow()
            .projects
            .get(id)
            .is_some_and(|p| p.suppressed == Some(true))
    }
    pub fn import_blocked(&self, id: &str) -> bool {
        self.store.is_none() || self.known_import_blocked(id)
    }
    pub(super) fn known_import_blocked(&self, id: &str) -> bool {
        self.state
            .borrow()
            .projects
            .get(id)
            .is_some_and(|project| project.import_blocked || project.cutover_blocked)
    }
    pub(super) fn preparation_error(&self, id: &str) -> Option<String> {
        self.state
            .borrow()
            .projects
            .get(id)
            .and_then(|p| p.preparation_error.clone())
    }
    pub fn error(&self, id: &str) -> Option<String> {
        if self.store.is_none() {
            return Some("scheduleHostUnavailable".into());
        }
        self.state.borrow().projects.get(id).and_then(|p| {
            if p.suppressed == Some(true) {
                return None;
            }
            if p.cutover_blocked {
                return Some(
                    p.cutover_reason
                        .clone()
                        .unwrap_or_else(|| "scheduleCutoverBlocked".into()),
                );
            }
            p.preparation_error.clone().or_else(|| p.error.clone())
        })
    }
    pub fn suppress(&self, id: &str, suppressed: bool) -> Result<()> {
        self.control(id, suppressed, |_| Ok(()))
    }
    fn control(
        &self,
        id: &str,
        suppressed: bool,
        persist: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<()>,
    ) -> Result<()> {
        self.update_with(
            |state| {
                let project = state.projects.entry(id.into()).or_default();
                project.suppressed = Some(suppressed);
                project.import_blocked = false;
                project.error = None;
            },
            persist,
        )
    }
    pub(super) fn accept_control(
        &self,
        path: &Path,
        project: &str,
        suppressed: bool,
        op: &Operation,
    ) -> Result<()> {
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .context("invalid operation path")?;
        self.control(project, suppressed, |tx| {
            crate::records::store(
                tx,
                "operations",
                name,
                &serde_json::to_vec(op)?,
                crate::records::now(),
            )?;
            Ok(())
        })
    }
    // Legacy two-commit intents have no ordering token relative to controls. Fence
    // this project once, retaining the raw receipt. A later explicit resume wins.
    pub(super) fn recover_control(&self, project: &str, request: &str) -> Result<()> {
        let key = format!("legacySchedulingIntent/{request}");
        if self.store()?.borrow().db.query_row(
            "SELECT EXISTS(SELECT 1 FROM meta WHERE key=? AND value=?)",
            params![key, project],
            |r| r.get::<_, bool>(0),
        )? {
            return Ok(());
        }
        self.update_with(
            |state| state.projects.entry(project.into()).or_default().suppressed = Some(true),
            |tx| {
                tx.execute("INSERT INTO meta VALUES(?,?)", params![key, project])?;
                Ok(())
            },
        )
    }
    pub fn import(
        &self,
        registry: &crate::workbench_owner::WorkbenchOwner,
        projects: &[ProjectRegistration],
    ) -> Result<()> {
        let imported = self.state.borrow().imported_sources.clone();
        for source in registry.scheduling_suppressed(&imported, projects)? {
            self.update(|state| match source.suppressed {
                Ok(suppressed) => {
                    for id in source.projects {
                        let project = state.projects.entry(id.clone()).or_default();
                        project.import_blocked = false;
                        if project.error.as_deref() == Some("scheduleImportUnavailable") {
                            project.error = None;
                        }
                        if suppressed.contains(&id) {
                            project.suppressed.get_or_insert(true);
                            if project.suppressed == Some(true) {
                                project.error = None;
                            }
                        }
                    }
                    state.imported_sources.insert(source.source_id);
                }
                Err(_) => {
                    eprintln!(
                        "Host scheduling import is unavailable for source {}",
                        source.source_id
                    );
                    for id in source.projects {
                        let project = state.projects.entry(id).or_default();
                        if project.suppressed.is_none() {
                            project.import_blocked = true;
                            project.error = Some("scheduleImportUnavailable".into());
                        }
                    }
                }
            })?;
        }
        Ok(())
    }
    pub(super) fn has_request(&self, project: &str) -> bool {
        self.store.is_none()
            || self
                .state
                .borrow()
                .projects
                .get(project)
                .is_some_and(|p| p.request_id.is_some())
    }
    pub(super) fn pending_request(&self, project: &str, id: &str) -> bool {
        self.state
            .borrow()
            .projects
            .get(project)
            .and_then(|p| p.request_id.as_deref())
            == Some(id)
    }
    fn request(&self, id: &str) -> Result<String> {
        if let Some(request) = self
            .state
            .borrow()
            .projects
            .get(id)
            .and_then(|p| p.request_id.clone())
        {
            return Ok(request);
        }
        let request = uuid::Uuid::new_v4().to_string();
        self.update(|state| {
            state.projects.entry(id.into()).or_default().request_id = Some(request.clone())
        })?;
        Ok(request)
    }
    fn settled(&self, id: &str) -> Result<()> {
        self.update(|state| state.projects.entry(id.into()).or_default().request_id = None)
    }
    pub(super) fn result(&self, id: &str, result: Result<()>) -> Result<()> {
        // CLI stderr、配置路径和供应商错误可能含秘密，状态只公开固定的领域错误码。
        let code = result.err().map(|e| {
            e.downcast_ref::<wire::Error>()
                .map(|e| e.code)
                .unwrap_or("scheduleActivationFailed")
                .to_owned()
        });
        self.update(|state| {
            let project = state.projects.entry(id.into()).or_default();
            project.error = if project.suppressed == Some(true) {
                None
            } else {
                code
            };
        })
    }
    pub(super) fn preparation_result(&self, id: &str, result: Result<()>) -> Result<()> {
        let code = result.err().map(|cause| {
            cause
                .downcast_ref::<wire::Error>()
                .map(|cause| cause.code)
                .unwrap_or("schedulePreparationFailed")
                .to_owned()
        });
        self.update(|state| {
            let project = state.projects.entry(id.into()).or_default();
            // 当前代完成准备握手也确认了项目已激活，两条旧错误在同一事务清除。
            if code.is_none() {
                project.error = None;
            }
            project.preparation_error = code;
        })
    }
    pub(super) fn demand(&self) -> Result<(i64, bool)> {
        self.store()?.borrow().demand()
    }
    pub(super) fn has_unsettled_work(&self) -> bool {
        self.demand().map_or(true, |v| v.1)
    }
    pub(super) fn project_demand(&self, id: &str, active_only: bool) -> Result<bool> {
        Ok(self.store()?.borrow().db.query_row("SELECT EXISTS(SELECT 1 FROM scheduled_tasks t JOIN active_runs USING(task_id) WHERE logical_project_id=?1) OR (?2=0 AND EXISTS(SELECT 1 FROM eligible_tasks WHERE logical_project_id=?1 AND paused=0 AND next_run_at_s IS NOT NULL))",params![id,active_only],|r|r.get(0))?)
    }
}
async fn activate(host: &Host, id: &str) -> Result<()> {
    host.admission()?;
    if host.registry.unpublished_reserved(id)? {
        return Err(error("migrationBlocked", "unpublished schedule owner"));
    }
    let registration = host.slots.borrow()[id].registration.clone();
    host.registry.assert_scheduling_available(&registration)?;
    let pending = host
        .schedules
        .state
        .borrow()
        .projects
        .get(id)
        .and_then(|p| p.request_id.clone());
    if let Some(request) = pending
        && let Some(receipt) = host.reconcile(&request).await?
    {
        match receipt["state"].as_str() {
            Some("completed") => {
                host.schedules.settled(id)?;
            }
            Some("blocked") => {
                host.schedules.settled(id)?;
                return Err(error(
                    "scheduleActivationBlocked",
                    "original activation was blocked",
                ));
            }
            _ => {
                return Err(error(
                    "scheduleAdmissionUnknown",
                    "reconcile original scheduled activation",
                ));
            }
        }
    }
    let status = host.project_status(id).await;
    if status.state == "ready" && status.service.is_some() {
        return Ok(());
    }

    let inputs = host
        .home
        .join("host/launch")
        .join(storage::digest(id.as_bytes()))
        .join("inputs.json");
    if !inputs.try_exists()? {
        return Err(error(
            "configurationConflict",
            "scheduled activation requires saved launch inputs",
        ));
    }
    let request = {
        let _gate = host.gate(id)?.write_owned().await;
        host.admission()?;
        host.reconcile_pending_blockers_locked(id, "").await?;
        host.check_pending(id, "", PendingIntent::Activate).await?;
        host.schedules.request(id)?
    };
    let result = host
        .ensure_cause(
            Ensure {
                request_id: request.clone(),
                expected_generation: host.identity.generation.clone(),
                project_id: id.into(),
                no_auto_restart: false,
                resume_scheduling: false,
                launch_inputs: None,
                credentials: BTreeMap::new(),
            },
            true,
        )
        .await;
    match host.receipt(&request)? {
        Some(record)
            if matches!(
                record.receipt["state"].as_str(),
                Some("completed" | "blocked")
            ) =>
        {
            host.schedules.settled(id)?;
        }
        None => {
            host.schedules.settled(id)?;
        }
        _ => {}
    }
    result?;
    Ok(())
}
#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::ProjectSource;

    #[test]
    fn unavailable_schedules_block_retirement_and_cold_import() {
        let schedules = Schedules::new(None, State::default());
        assert_eq!(
            (
                schedules.has_request("project"),
                schedules.import_blocked("project")
            ),
            (true, true)
        );
    }

    #[test]
    fn offline_schedule_check_never_recreates_or_downgrades_the_store() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let check = |version| Schedules::verify_offline_idle(dir, version);
        let path = dir.join("scheduling.json");
        storage::write(
            &path,
            &json!({"projects":{"p":{"requestId":"pending"}},"importedSources":[]}),
        )?;
        assert!(check("0.1.35").is_err());
        storage::write(&path, &State::default())?;
        check("0.1.35")?;
        assert!(check("0.1.36").is_err());
        assert!(!dir.join("host.db").exists());
        storage::open_private(&dir.join("schedules.init.lock"), true)?;
        assert!(check("0.1.35").is_err());
        Ok(())
    }

    pub(in crate::server) fn fixture(root: &Path) -> Host {
        fixture_with_schedules(root, Schedules::load)
    }

    pub(super) fn fixture_with_schedules(
        root: &Path,
        load: fn(&Path) -> Result<Schedules>,
    ) -> Host {
        let root = root.canonicalize().unwrap();
        let home = root.join("home");
        for path in [
            &home,
            &home.join("host/operations"),
            &root.join("workspace"),
        ] {
            storage::private_dir(path).unwrap();
        }
        let registration = ProjectRegistration {
            project_id: "project".into(),
            workspace: root.join("workspace"),
            data_dir: home.join("data"),
            source: ProjectSource::Cli,
            default_binding: false,
        };
        let (changes, _) = watch::channel(0);
        Host {
            home: home.clone(),
            bin: root.join("bin"),
            identity: HostIdentity {
                version: VERSION,
                host_id: uuid::Uuid::new_v4().to_string(),
                generation: uuid::Uuid::new_v4().to_string(),
                socket_path: home.join("socket"),
                auth_file: home.join("auth"),
                pid: std::process::id(),
                executable_version: "fixture".into(),
                executable_digest: None,
            },
            token: "fixture".into(),
            slots: RefCell::new(BTreeMap::from([(
                "project".into(),
                Slot::imported(registration),
            )])),
            stop: RefCell::new(None),
            recovery: Default::default(),
            host_stop_gate: Mutex::new(()),
            stop_admission: Default::default(),
            clients: Default::default(),
            changes,
            exit: Notify::new(),
            registry: crate::workbench_owner::WorkbenchOwner::new(&home)
                .unwrap()
                .into(),
            gateway: super::gateway_owner::Gateway::default(),
            subscriptions: super::subscriptions::Subscriptions::default(),
            power: super::power::Power::default(),
            read_models: Default::default(),
            loopback: super::loopback::Loopback::default(),
            journal: crate::journal::Journal::new(&home).unwrap(),
            remote: crate::remote_state::RemoteState::new(&home),
            schedules: load(&home).unwrap(),
            bots: super::bots::Bots::load(&home).unwrap(),
        }
    }
    fn input(host: &Host, resume: bool) -> Ensure {
        Ensure {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            project_id: "project".into(),
            no_auto_restart: false,
            resume_scheduling: resume,
            launch_inputs: None,
            credentials: BTreeMap::new(),
        }
    }
    #[tokio::test(flavor = "current_thread")]
    async fn suppression_survives_passive_status_and_only_explicit_resume_clears_it() {
        let directory = tempfile::tempdir().unwrap();
        let host = fixture(directory.path());
        host.schedules.suppress("project", true).unwrap();
        assert!(host.status().await.projects[0].schedule_activation_suppressed);
        assert!(Schedules::load(&host.home).unwrap().suppressed("project"));
        assert!(host.ensure(input(&host, false)).await.is_err());
        assert!(host.schedules.suppressed("project"));
        let resume = input(&host, true);
        let request = resume.request_id.clone();
        assert!(host.ensure(resume).await.is_err());
        assert!(!Schedules::load(&host.home).unwrap().suppressed("project"));
        assert_eq!(
            host.receipt(&request).unwrap().unwrap().receipt["state"],
            "blocked"
        );
    }
    #[tokio::test(flavor = "current_thread")]
    async fn schedule_guard_waits_for_project_gate_and_does_not_admit_after_stop() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let directory = tempfile::tempdir().unwrap();
                let host = Rc::new(fixture(directory.path()));
                let gate = host.gate("project").unwrap();
                let guard = gate.write().await;
                let request = input(&host, false);
                let id = request.request_id.clone();
                let worker = host.clone();
                let task =
                    tokio::task::spawn_local(
                        async move { worker.ensure_cause(request, true).await },
                    );
                tokio::task::yield_now().await;
                host.schedules.suppress("project", true).unwrap();
                drop(guard);
                assert_eq!(
                    task.await
                        .unwrap()
                        .unwrap_err()
                        .downcast_ref::<wire::Error>()
                        .unwrap()
                        .code,
                    "schedulingSuppressed"
                );
                assert!(host.receipt(&id).unwrap().is_none());
            })
            .await;
    }
    #[tokio::test(flavor = "current_thread")]
    async fn schedule_reconciles_late_cleanup_of_interactive_dispatch_before_admission() {
        let root = tempfile::tempdir().unwrap();
        let host = fixture(root.path());
        let reg = host.slots.borrow()["project"].registration.clone();
        let service = crate::server::tests::activation_recovery::cleaned_service(&host);
        let dir = storage::registry(&host.home, &service.identity.service_id).unwrap();
        let proof: storage::CleanupReceipt = storage::read(&dir.join("cleanup.json")).unwrap();
        std::fs::remove_file(dir.join("cleanup.json")).unwrap();
        std::fs::remove_file(dir.join("service.json")).unwrap();
        let original = uuid::Uuid::new_v4().to_string();
        let owner = json!(service.owner);
        host.write_operation(&original,&Operation{
            digest:"fixture".into(),
            receipt:json!({"version":VERSION,"requestId":original,"hostId":host.identity.host_id,
                "generation":owner["generation"],"projectId":"project","method":"project.ensure","state":"admissionUnknown"}),
            evidence:json!({"stage":"dispatchStarted","origin":"local","registration":reg,"owner":owner,
                "serviceId":service.identity.service_id,"fingerprint":service.identity.config_fingerprint,"previousService":null})
        }).unwrap();
        storage::private_dir(&reg.data_dir).unwrap();
        storage::write(&reg.data_dir.join("service-workspace"), &reg.workspace).unwrap();
        let imminent = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64
            + 30;
        // 发布用的 Engine 持有独立的 Store 锁，不能污染被核验的旧代清理证据。
        let seed = root.path().join("seed");
        storage::private_dir(&seed).unwrap();
        super::super::task_catalog::tests::publish_at(&seed, imminent).await;
        let db = crate::host_db::open(&root.path().join("host")).unwrap();
        db.execute(
            "UPDATE task_ledger SET project=? WHERE project=?",
            rusqlite::params![
                reg.data_dir.as_os_str().as_encoded_bytes(),
                seed.as_os_str().as_encoded_bytes()
            ],
        )
        .unwrap();
        areal_engine::bind_task_host(&reg.data_dir, root.path());
        assert!(storage::available(&reg.data_dir.join("service.lock")).unwrap());
        assert!(storage::store_available(&reg.data_dir).unwrap());
        storage::validate_service_directory(&service, &service.identity.service_id).unwrap();
        assert!(areal_engine::has_task_catalog(&reg.data_dir).unwrap());
        let launch = host
            .home
            .join("host/launch")
            .join(storage::digest(b"project"));
        storage::private_dir(&launch).unwrap();
        // 刻意不给出可执行的启动配置，以调度准入记录为观察点，不拉起子树。
        storage::write(&launch.join("inputs.json"), &json!({"invalid":true})).unwrap();
        assert!(activate(&host, "project").await.is_err());
        assert!(!host.schedules.has_request("project"));
        assert_eq!(
            host.receipt(&original).unwrap().unwrap().receipt["state"],
            "admissionUnknown"
        );
        storage::write(&dir.join("service.json"), &service).unwrap();
        storage::write(&dir.join("cleanup.json"), &proof).unwrap();
        let result = activate(&host, "project").await;
        assert_eq!(
            host.receipt(&original).unwrap().unwrap().receipt["state"],
            "blocked",
            "{result:?}"
        );
        let rows = crate::records::list(&host.home.join("host/operations")).unwrap();
        assert!(
            rows.iter().any(
                |path| crate::records::read::<Operation>(path).unwrap().evidence["origin"]
                    == "schedule"
            ),
            "{result:?}"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn unknown_scheduled_admission_keeps_original_request_across_restart() {
        let directory = tempfile::tempdir().unwrap();
        let host = fixture(directory.path());
        let request = host.schedules.request("project").unwrap();
        crate::records::write(&wire::operation_path(&host.home,&request),&Operation {digest:"fixture".into(),receipt:json!({"requestId":request,"projectId":"project","method":"project.ensure","state":"admissionUnknown"}),evidence:Value::Null}).unwrap();
        let before = crate::records::fixture::read(&wire::operation_path(&host.home, &request));
        let error = activate(&host, "project").await.unwrap_err();
        assert_eq!(
            error.downcast_ref::<wire::Error>().unwrap().code,
            "scheduleAdmissionUnknown"
        );
        assert_eq!(
            Schedules::load(&host.home)
                .unwrap()
                .request("project")
                .unwrap(),
            request
        );
        assert_eq!(
            crate::records::fixture::read(&wire::operation_path(&host.home, &request)),
            before
        );
        assert_eq!(
            crate::records::list(&host.home.join("host/operations"))
                .unwrap()
                .len(),
            1
        );
    }
    #[test]
    fn legacy_import_failure_is_source_local_and_resume_wins_when_import_recovers() {
        let directory = tempfile::tempdir().unwrap();
        let host = fixture(directory.path());
        let core = directory.path().join("legacy-core");
        storage::private_dir(&core).unwrap();
        let source = crate::workbench_owner::Source {
            profile: directory.path().join("profile"),
            core_home: core.clone(),
            legacy_service_home: directory.path().join("legacy-services"),
        };
        let ids = ["a".repeat(24), "b".repeat(24)];
        storage::write(&core.join("projects.json"),&json!([{"id":ids[0],"root":directory.path().join("workspace")},{"id":ids[1],"root":directory.path().join("workspace")}])).unwrap();
        host.registry.publication_fixture(
            &source,
            &ids.each_ref().map(|id| {
                crate::workbench_owner::tests::gui_registration(
                    &source,
                    id,
                    &directory.path().join("workspace"),
                )
            }),
            false,
        );
        let projects = host.registry.published().unwrap();
        let lifecycle = core.join("lifecycle-operations");
        storage::private_dir(&lifecycle).unwrap();
        let path = lifecycle.join(format!("{}.json", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"{").unwrap();
        host.schedules
            .result(
                &ids[1],
                Err(error("scheduleCatalogUnavailable", "before import")),
            )
            .unwrap();
        host.schedules.import(&host.registry, &projects).unwrap();
        assert!(!host.schedules.import_blocked("project"));
        for id in &ids {
            assert!(host.schedules.import_blocked(id));
            assert_eq!(
                host.schedules.error(id).as_deref(),
                Some("scheduleImportUnavailable")
            );
        }
        assert!(host.schedules.state.borrow().imported_sources.is_empty());
        host.schedules.suppress(&ids[0], false).unwrap();
        host.schedules.import(&host.registry, &projects).unwrap();
        assert!(!host.schedules.import_blocked(&ids[0]));
        storage::write(&path,&json!({"version":1,"targets":[{"projectId":ids[0],"scheduleActivationSuppressed":true},{"projectId":ids[1],"scheduleActivationSuppressed":true}]})).unwrap();
        host.schedules.import(&host.registry, &projects).unwrap();
        assert!(!host.schedules.suppressed(&ids[0]));
        assert!(host.schedules.suppressed(&ids[1]));
        assert!(!host.schedules.import_blocked(&ids[1]));
        assert_eq!(host.schedules.state.borrow().imported_sources.len(), 1);
        host.schedules.suppress(&ids[1], false).unwrap();
        let restarted = Schedules::load(&host.home).unwrap();
        restarted.import(&host.registry, &projects).unwrap();
        assert!(!restarted.suppressed(&ids[1]));
    }

    #[test]
    fn maintenance_project_stop_preserves_existing_scheduling_intent() {
        let directory = tempfile::tempdir().unwrap();
        let host = fixture(directory.path());
        for suppressed in [false, true] {
            host.schedules.suppress("project", suppressed).unwrap();
            let stop = Stop {
                request_id: uuid::Uuid::new_v4().to_string(),
                expected_generation: host.identity.generation.clone(),
                strategy: StopStrategy::Cancel,
                suppress_scheduling: false,
                project_id: Some("project".into()),
                service_generation: Some("original".into()),
            };
            host.accepted(&stop.request_id, "project.stop", &stop, "project")
                .unwrap();
            assert_eq!(
                Schedules::load(&host.home).unwrap().suppressed("project"),
                suppressed
            );
        }
    }

    #[test]
    fn scheduling_control_commits_with_receipt_and_legacy_resume_cannot_override_pause() {
        let directory = tempfile::tempdir().unwrap();
        let host = fixture(directory.path());
        let stop = Stop {
            suppress_scheduling: true,
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            strategy: StopStrategy::Cancel,
            project_id: Some("project".into()),
            service_generation: Some("original".into()),
        };
        host.accepted(&stop.request_id, "project.stop", &stop, "project")
            .unwrap();
        assert!(host.schedules.suppressed("project"));
        assert!(Schedules::load(&host.home).unwrap().suppressed("project"));
        let resume = input(&host, true);
        let db = host.schedules.store().unwrap();
        db.borrow().db.execute_batch("CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON host_journal BEGIN SELECT RAISE(ABORT,'test'); END").unwrap();
        assert!(
            host.accepted(&resume.request_id, "project.ensure", &resume, "project")
                .is_err()
        );
        assert!(host.receipt(&resume.request_id).unwrap().is_none());
        assert!(host.schedules.suppressed("project"));
        assert!(Schedules::load(&host.home).unwrap().suppressed("project"));
        db.borrow()
            .db
            .execute_batch("DROP TRIGGER fail_receipt")
            .unwrap();
        let old = input(&host, true);
        let old_id = &old.request_id;
        let op = Operation {
            digest: "legacy".into(),
            receipt: json!({"requestId":old_id,"method":"project.ensure","projectId":"project","hostId":host.identity.host_id,"state":"acceptedPending"}),
            evidence: json!({"scheduleActivationSuppressed":false,"schedulingIntentPending":true}),
        };
        host.write_operation(old_id, &op).unwrap();
        host.recover_scheduling_intent(&wire::operation_path(&host.home, old_id), &op)
            .unwrap();
        assert!(Schedules::load(&host.home).unwrap().suppressed("project"));
        host.accepted(&resume.request_id, "project.ensure", &resume, "project")
            .unwrap();
        let restarted = Schedules::load(&host.home).unwrap();
        restarted.recover_control("project", old_id).unwrap();
        assert!(!restarted.suppressed("project"));
        assert_eq!(host.receipt(old_id).unwrap().unwrap().evidence, op.evidence);
        let ordinary = input(&host, false);
        assert!(
            serde_json::to_value(ordinary)
                .unwrap()
                .get("resumeScheduling")
                .is_none()
        );
    }
    #[tokio::test(flavor = "current_thread")]
    async fn successful_activation_scan_does_not_clear_preparation_failure() {
        let directory = tempfile::tempdir().unwrap();
        let host = fixture(directory.path());
        let gate = host.gate("project").unwrap();
        let _guard = gate.write().await;
        let registration = host.slots.borrow()["project"].registration.clone();
        let (writer, lifetime) = OwnerLifetime::pair().unwrap();
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.writer = Some(writer);
            slot.lifetime = Some(Rc::new(lifetime));
            slot.state = "ready".into();
            slot.service = Some(serde_json::from_value(json!({"protocolVersion":1,"serviceId":"fixture","generation":"fixture","workspace":registration.workspace,"dataDir":registration.data_dir,"configFingerprint":"fixture","owner":host.owner(),"endpoint":"ws://127.0.0.1:1/","webUrl":"","authFile":"/tmp/auth","logFile":"/tmp/log","hostPid":1,"corePid":2,"state":"ready"})).unwrap());
        }
        host.schedules
            .preparation_result(
                "project",
                Err(error(
                    "scheduleAdmissionUnknown",
                    "original refresh blocked",
                )),
            )
            .unwrap();
        host.schedules.result("project", Ok(())).unwrap();
        assert_eq!(
            host.schedules.error("project").as_deref(),
            Some("scheduleAdmissionUnknown")
        );
        let loaded = Schedules::load(&host.home).unwrap();
        assert_eq!(
            loaded.error("project").as_deref(),
            Some("scheduleAdmissionUnknown")
        );
        loaded.suppress("project", true).unwrap();
        assert!(loaded.error("project").is_none());
        loaded.suppress("project", false).unwrap();
        assert_eq!(
            loaded.error("project").as_deref(),
            Some("scheduleAdmissionUnknown")
        );
        loaded.preparation_result("project", Ok(())).unwrap();
        assert!(loaded.error("project").is_none());
    }
    #[tokio::test(flavor = "current_thread")]
    async fn ordinary_ensure_after_stop_keeps_suppression_without_waiting_for_scheduler() {
        let directory = tempfile::tempdir().unwrap();
        let host = fixture(directory.path());
        host.schedules.suppress("project", true).unwrap();
        let request = input(&host, false);
        let (digest, _) = host
            .accepted(&request.request_id, "project.ensure", &request, "project")
            .unwrap();
        let expected = json!({"service":{"generation":"ordinary-core"}});
        host.finish_mutation(&request.request_id, &digest, Ok(expected.clone()))
            .unwrap();
        let result = tokio::time::timeout(Duration::from_millis(100), host.ensure(request))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, expected);
        assert!(host.schedules.suppressed("project"));
    }
}

#[cfg(test)]
#[path = "upgrade_capsule_tests.rs"]
mod upgrade_capsule_tests;
