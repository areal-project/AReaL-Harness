use super::*;
use crate::schedule_store::{Attempt, Observation};
use areal_engine::{
    Engine, Limits,
    dispatch::{DispatchKey, DispatchState, ReclaimOutcome},
    model::{HttpModel, ModelProtocol},
};
use futures_util::{StreamExt, stream};
use std::{os::unix::fs::MetadataExt, sync::Arc};

pub(super) struct InternalGlobal {
    source: crate::ProjectSource,
    engine: Arc<Engine>,
    dispatch: Option<DispatchKey>,
    locks: Vec<(PathBuf, std::fs::File)>,
}
impl InternalGlobal {
    fn verify(&self) -> Result<()> {
        for (p, f) in &self.locks {
            storage::check_lock_identity(f, p)?;
        }
        Ok(())
    }
}

impl Host {
    pub(super) fn sandbox(&self, task: &str) -> Result<PathBuf> {
        ensure!(Uuid::parse_str(task)?.to_string() == task);
        let base = self.home.join("host/global-schedule-sandbox");
        let root = base.join(task);
        let mut pins = vec![];
        for path in [&base, &root, &root.join("data"), &root.join("work")] {
            if !path.try_exists()? {
                storage::private_dir(path)?;
            }
            storage::check_private_dir(path)?;
            ensure!(path.canonicalize()? == *path);
            let meta = path.symlink_metadata()?;
            ensure!(meta.is_dir() && meta.mode() & 0o777 == 0o700);
            pins.push((meta.dev(), meta.ino()));
        }
        let pin = serde_json::to_string(&pins)?;
        let key = format!("sandbox:{task}");
        let store = self.schedules.store()?.borrow();
        let old = store
            .db
            .query_row("SELECT value FROM meta WHERE key=?", [&key], |r| {
                r.get::<_, String>(0)
            })
            .optional()?;
        if let Some(old) = old {
            ensure!(old == pin, "sandbox identity changed")
        } else {
            store
                .db
                .execute("INSERT INTO meta VALUES(?,?)", params![key, pin])?;
        }
        Ok(root)
    }
    fn global_engine(&self, id: &str, root: &Path) -> Result<Arc<Engine>> {
        if let Some(e) = self.schedules.engines.borrow().get(id) {
            ensure!(
                matches!(&e.source, crate::ProjectSource::InternalGlobal {task_id} if task_id == id)
            );
            e.verify()?;
            return Ok(e.engine.clone());
        }
        let mut locks = Vec::new();
        for path in [root.join("start.lock"), root.join("data/service.lock")] {
            let f = storage::open_private(&path, true)?;
            fs2::FileExt::try_lock_exclusive(&f)?;
            storage::check_lock_identity(&f, &path)?;
            locks.push((path, f));
        }
        let inputs = areal_config::ConfigInputs {
            cwd: root.join("work"),
            homedir: std::env::var_os("HOME").map(Into::into),
            env: std::env::vars_os().collect(),
            config_file: std::env::var_os("AREAL_CORE_CONFIG").map(Into::into),
            overrides: Default::default(),
        };
        let config = areal_config::load_config(&inputs)?;
        let key = config.credential(&inputs)?;
        let m = config.model;
        let protocol = match m.protocol {
            areal_config::ModelProtocolConfig::Responses => ModelProtocol::Responses,
            areal_config::ModelProtocolConfig::ChatCompletions => ModelProtocol::ChatCompletions,
        };
        let model = HttpModel::with_protocol(m.endpoint, m.name, key, protocol)?
            .with_provider_api(m.api_key_header, m.api_version.as_deref())?;
        // 内置 Core 不装配 Runtime、浏览器、MCP 或外部工具宿主。
        let data = root.join("data");
        areal_engine::bind_task_host(&data, &self.home);
        let engine = Engine::open(&data, Arc::new(model), Limits::default())?;
        self.schedules.engines.borrow_mut().insert(
            id.into(),
            InternalGlobal {
                source: crate::ProjectSource::InternalGlobal { task_id: id.into() },
                engine: engine.clone(),
                dispatch: None,
                locks,
            },
        );
        Ok(engine)
    }
}

impl Host {
    // 注册身份只在内存中比较。原所有者保留查看和停止权，漂移的新注册不能取得执行或历史权限。
    pub(super) fn refresh_schedule_registrations(&self) -> Result<()> {
        let mut store = self.schedules.store()?.borrow_mut();
        let bindings=store.db.prepare("SELECT DISTINCT logical_project_id,execution_registration_id FROM scheduled_tasks WHERE deleted_at_ms IS NULL AND logical_project_id IS NOT NULL AND health_state NOT IN ('orphan','unknown_quarantined')")?.query_map([],|row|Ok((row.get::<_,String>(0)?,row.get::<_,String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (project, binding) in bindings {
            let current = self
                .slots
                .borrow()
                .get(&project)
                .map(|s| cutover::execution(&store.db, &s.registration))
                .transpose()?;
            if current.as_ref() != Some(&binding) {
                let tx = store.db.transaction()?;
                tx.execute("UPDATE scheduled_tasks SET health_state='orphan',health_reason='registrationChanged',health_checked_at_ms=? WHERE logical_project_id=? AND execution_registration_id=? AND deleted_at_ms IS NULL AND health_state NOT IN ('orphan','unknown_quarantined')",params![now(),project,binding])?;
                tx.execute("UPDATE scheduled_task_runs SET status='failed',reason='registrationChanged',completed_at_ms=? WHERE status IN ('pending','held') AND task_id IN (SELECT task_id FROM scheduled_tasks WHERE logical_project_id=? AND execution_registration_id=?)",params![now(),project,binding])?;
                commit(tx)?;
                self.changed();
            }
        }
        Ok(())
    }

    pub(in crate::server) fn global_schedule_busy(&self) -> Result<bool> {
        // Preserve the degraded-domain fence when scheduling is unavailable.
        // A readable store's historical rows, however, are not live leases.
        if self.schedules.store.is_none() {
            return Ok(true);
        }
        Ok(self
            .schedules
            .engines
            .borrow()
            .values()
            .any(|e| e.dispatch.is_some()))
    }

    async fn release_idle_global(&self, task: &str) -> Result<()> {
        let pending = self
            .schedules
            .engines
            .borrow()
            .get(task)
            .and_then(|e| e.dispatch.clone().map(|key| (e.engine.clone(), key)));
        // Even an error response can follow a successful launch. Keep this
        // Engine's locks until its own exact dispatch can be ruled out.
        if let Some((engine, key)) = pending
            && matches!(
                engine.dispatch_receipt(&key).await?,
                DispatchState::Running | DispatchState::Accepted
            )
        {
            return Ok(());
        }
        let removed = self.schedules.engines.borrow_mut().remove(task);
        if let Some(slot) = removed {
            slot.engine.shutdown().await;
        }
        Ok(())
    }

    pub(in crate::server) async fn drain_global_engines(&self) {
        // 关闭准入后才移走所有权。三把锁贯穿整个 shutdown，避免继任者提前进入。
        let engines = std::mem::take(&mut *self.schedules.engines.borrow_mut());
        for (_, slot) in engines {
            slot.engine.shutdown().await;
        }
    }

    fn mark_unavailable(&self, task: &str, reason: &str) -> Result<()> {
        let mut store = self.schedules.store()?.borrow_mut();
        let tx = store.db.transaction()?;
        let state = if matches!(reason, "workspaceUnavailable" | "probeTimeout") {
            "degraded"
        } else {
            "orphan"
        };
        let n=tx.execute("UPDATE scheduled_tasks SET health_state=?,health_reason=?,health_checked_at_ms=? WHERE task_id=? AND deleted_at_ms IS NULL AND health_state NOT IN ('unknown_quarantined','orphan') AND health_reason IS NOT ?",params![state,reason,now(),task,reason])?;
        let runs=tx.execute("UPDATE scheduled_task_runs SET status='failed',reason=?,completed_at_ms=? WHERE task_id=? AND status IN ('pending','held')",params![reason,now(),task])?;
        if n + runs > 0 {
            commit(tx)?;
            self.changed();
        }
        Ok(())
    }

    async fn check_bound_threads(&self) -> Result<()> {
        let tasks=self.schedules.store()?.borrow().db.prepare("SELECT task_id,logical_project_id,execution_registration_id,bound_thread_id FROM scheduled_tasks WHERE bound_thread_id IS NOT NULL AND logical_project_id IS NOT NULL AND deleted_at_ms IS NULL AND health_state NOT IN ('unknown_quarantined','orphan')")?.query_map([],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for (task, project, binding, thread) in tasks {
            let r = self
                .slots
                .borrow()
                .get(&project)
                .map(|s| s.registration.clone());
            let same = r
                .as_ref()
                .map(|reg| cutover::execution(&self.schedules.store()?.borrow().db, reg))
                .transpose()?
                .as_ref()
                == Some(&binding);
            if let Some(r) = r
                && same
                && Uuid::parse_str(&thread).is_ok()
            {
                let path = r.data_dir.join(format!("{thread}.json"));
                if let Some(reason) = self
                    .probe(move || match path.symlink_metadata() {
                        Ok(m) if m.is_file() => None,
                        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                            Some("workspaceUnavailable")
                        }
                        _ => Some("threadMissing"),
                    })
                    .await?
                    && self.admission().is_ok()
                {
                    self.mark_unavailable(&task, reason)?;
                }
            }
        }
        Ok(())
    }

    async fn probe(
        &self,
        f: impl FnOnce() -> Option<&'static str> + Send + 'static,
    ) -> Result<Option<&'static str>> {
        let Ok(Ok(permit)) = tokio::time::timeout(
            Duration::from_secs(2),
            self.schedules.probes.clone().acquire_owned(),
        )
        .await
        else {
            return Ok(Some("probeTimeout"));
        };
        let work = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            f()
        });
        Ok(
            match tokio::time::timeout(Duration::from_secs(2), work).await {
                Ok(result) => result?,
                Err(_) => Some("probeTimeout"),
            },
        )
    }
}

fn workspace_error(result: std::io::Result<std::fs::Metadata>) -> Option<&'static str> {
    match result {
        Ok(m) if m.is_dir() => None,
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Some("workspaceUnavailable"),
        _ => Some("workspaceMissing"),
    }
}

// Reclamation must not wake a stopped project or borrow a successor's identity.
async fn reap_checks(host: &Host, only_run: Option<&str>) -> Result<()> {
    let store = host.schedules.store()?;
    let refs = store
        .borrow()
        .db
        .prepare(
            "SELECT ref_id,c.task_id,run_id,registration_id,thread_id,logical_project_id
        FROM cleanup_refs c JOIN scheduled_tasks t ON t.task_id=c.task_id
        WHERE c.status='pending' AND eligible_after_ms<=?1 AND (?2 IS NULL OR run_id=?2)
        ORDER BY last_checked_at_ms,eligible_after_ms LIMIT 16",
        )?
        .query_map(params![now(), only_run], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, Option<String>>(5)?,
            ))
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (id, task, run, binding, thread, project) in refs {
        host.admission()?;
        let outcome = if let Some(project) = project {
            let target = host.slots.borrow().get(&project).and_then(|s| {
                s.service
                    .clone()
                    .map(|service| (s.registration.clone(), service))
            });
            match target {
                Some((reg, service))
                    if cutover::execution(&store.borrow().db, &reg)? == binding =>
                {
                    if let Ok(port) = areal_local_service::engine(&service) {
                        port.reclaim_schedule_session(&binding, &run, &thread).await
                    } else {
                        ReclaimOutcome::RetryLater
                    }
                }
                Some(_) => ReclaimOutcome::RetainedUnsafe,
                None => ReclaimOutcome::RetryLater,
            }
        } else {
            let engine = host
                .schedules
                .engines
                .borrow()
                .get(&task)
                .map(|g| g.engine.clone());
            if let Some(engine) = engine {
                engine
                    .reclaim_schedule_session(&binding, &run, &thread)
                    .await
            } else {
                ReclaimOutcome::RetryLater
            }
        };
        host.admission()?;
        let status = match outcome {
            ReclaimOutcome::Cleaned => "cleaned",
            ReclaimOutcome::RetainedUnsafe => "retained_unsafe",
            ReclaimOutcome::RetryLater => "pending",
        };
        store.borrow().db.execute("UPDATE cleanup_refs SET status=?,last_checked_at_ms=? WHERE ref_id=? AND status='pending'",params![status,now(),id])?;
    }
    Ok(())
}

async fn sweep_checks(host: &Host) {
    loop {
        if host.admission().is_ok() && reap_checks(host, None).await.is_err() {
            eprintln!("schedule cleanup pending");
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}

async fn watch_bindings(host: &Host) {
    let mut changes = host.changes.subscribe();
    loop {
        if host.admission().is_ok() && host.check_bound_threads().await.is_err() {
            eprintln!("schedule binding check failed");
        }
        host.refresh_schedule_watches();
        tokio::select! {_=changes.changed()=>{},_=host.schedules.audit.notified()=>{}}
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

pub(in crate::server) fn cycle(host: &Host) -> Result<(Vec<String>, Option<i64>)> {
    host.refresh_schedule_registrations()?;
    let mut store = host.schedules.store()?.borrow_mut();
    let ms = now();
    let due=store.db.prepare("SELECT task_id FROM eligible_tasks WHERE paused=0 AND next_run_at_s<=? ORDER BY next_run_at_s LIMIT 64")?.query_map([ms/1000],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for id in due {
        if store
            .claim(&id, ms, host.schedules.recovered_at.get())
            .is_err()
        {
            // 单条计划的解析或时隙冲突只隔离自身，不中断其他任务和已受理取消。
            let tx = store.db.transaction()?;
            tx.execute("UPDATE scheduled_tasks SET health_state='unknown_quarantined',health_reason='claimFailed',health_checked_at_ms=? WHERE task_id=?",params![ms,id])?;
            commit(tx)?;
        }
    }
    let next = store.db.query_row(
        "SELECT min(next_run_at_s) FROM eligible_tasks WHERE paused=0",
        [],
        |r| r.get(0),
    )?;
    let runs = store
        .db
        .prepare("SELECT run_id FROM active_runs ORDER BY cancel_requested DESC, status IN ('held','pending'),created_at_ms")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    host.schedules
        .held_retry
        .borrow_mut()
        .retain(|id, _| runs.contains(id));
    Ok((runs, next))
}

pub(in crate::server) async fn run(host: Rc<Host>) {
    if host.schedules.store.is_none() {
        std::future::pending::<()>().await;
    }
    tokio::join!(
        clock(host.clone()),
        watch_bindings(&host),
        sweep_checks(&host)
    );
}
async fn clock(host: Rc<Host>) {
    let mut pending_ticks = stream::FuturesUnordered::new();
    let mut last_poll = BTreeMap::new();
    let mut busy = BTreeSet::new();
    loop {
        let mut delay = None;
        if host.admission().is_ok() {
            let before = host.schedules.demand().ok();
            match cycle(&host) {
                Ok((mut runs, next)) => {
                    last_poll.retain(|id, _| runs.contains(id));
                    runs.sort_by_key(|run| last_poll.get(run).copied());
                    if !runs.is_empty() {
                        for run in runs {
                            if busy.contains(&run)
                                || host
                                    .schedules
                                    .held_retry
                                    .borrow()
                                    .get(&run)
                                    .is_some_and(|t| *t > now())
                            {
                                continue;
                            }
                            if busy.len() >= 8 {
                                break;
                            }
                            busy.insert(run.clone());
                            let owner = host.clone();
                            last_poll.insert(run.clone(), now());
                            pending_ticks.push(async move {
                                let before = owner.schedules.demand().ok();
                                if tick(&owner, &run).await.is_err() && owner.admission().is_ok() {
                                    eprintln!("schedule reconciliation pending");
                                }
                                if before != owner.schedules.demand().ok() {
                                    owner.changed();
                                }
                                run
                            });
                        }
                        delay = Some(1000);
                    }
                    if let Some(t) = next {
                        delay = Some(
                            delay
                                .unwrap_or(i64::MAX)
                                .min(t.saturating_mul(1000).saturating_sub(now()).max(1)),
                        );
                    }
                }
                Err(_) => {
                    delay = Some(5000);
                    eprintln!("schedule clock unavailable");
                }
            }
            if before != host.schedules.demand().ok() {
                host.changed();
            }
        }
        let timer = async {
            if let Some(ms) = delay {
                tokio::time::sleep(Duration::from_millis(ms as u64)).await
            } else {
                std::future::pending::<()>().await
            }
        };
        tokio::pin!(timer);
        loop {
            tokio::select! {
                _=host.schedules.wake.notified()=>break,
                _=&mut timer=>break,
                Some(result)=pending_ticks.next(),if !pending_ticks.is_empty()=>{busy.remove(&result);}
            }
        }
    }
}

fn current_attempt(s: &mut ScheduleStore, run: &str) -> Result<(Attempt, Option<String>)> {
    let current=s.db.query_row("SELECT attempt_token,frozen_params_json,frozen_dispatch_digest,cancel_request_id FROM active_runs WHERE run_id=? AND host_generation=?",params![run,s.generation],|r|Ok((Attempt{run:run.into(),token:r.get(0)?,frozen:r.get(1)?,digest:r.get(2)?},r.get::<_,Option<String>>(3)?))).optional()?;
    Ok(match current {
        Some(a) => a,
        None => s.reconcile(run)?,
    })
}

fn previous_core_exited(
    store: &ScheduleStore,
    run: &str,
    service: &str,
    generation: &str,
) -> Result<bool> {
    Ok(store.db.query_row("SELECT (core_service_id=? AND core_generation<>?) OR EXISTS(SELECT 1 FROM meta WHERE key='retired:'||active_runs.run_id AND json_extract(value,'$[0]')=core_service_id AND json_extract(value,'$[1]')=core_generation AND json_extract(value,'$[2]')=?1) OR (core_service_id IS NULL AND core_generation IS NULL AND session_ref_json IS NULL AND status='dispatching') FROM active_runs WHERE run_id=?",params![service,generation,run],|r|r.get::<_,Option<bool>>(0)).optional()?.flatten().unwrap_or(false))
}
fn attempt_state(store: &ScheduleStore, attempt: &Attempt) -> Result<Option<(String, bool)>> {
    Ok(store.db.query_row("SELECT status,cancel_requested FROM active_runs WHERE run_id=? AND attempt_token=? AND host_generation=?",params![attempt.run,attempt.token,store.generation],|r|Ok((r.get(0)?,r.get(1)?))).optional()?)
}
fn held_retry_at(ms: i64, deadline: i64) -> i64 {
    let elapsed = ms.saturating_sub(deadline.saturating_sub(900_000)).max(0);
    (ms + (5000 + elapsed).min(60_000)).min(deadline)
}
async fn tick(host: &Host, run: &str) -> Result<()> {
    let global = host
        .schedules
        .store()?
        .borrow()
        .db
        .query_row(
            "SELECT task_id FROM scheduled_task_runs JOIN scheduled_tasks USING(task_id)
         WHERE run_id=? AND scope_kind='global_internal'",
            [run],
            |r| r.get::<_, String>(0),
        )
        .optional()?;
    let Some(task) = global else {
        return tick_run(host, run).await;
    };
    let _execution = host.execution()?;
    let result = tick_run(host, run).await;
    host.release_idle_global(&task).await?;
    result
}

async fn tick_run(host: &Host, run: &str) -> Result<()> {
    let store = host.schedules.store()?;
    if host.admission().is_err() {
        return Ok(());
    }
    let Some((task,project,binding,status,thread))=store.borrow().db.query_row("SELECT task_id,logical_project_id,execution_registration_id,status,bound_thread_id FROM active_runs JOIN scheduled_tasks USING(task_id) WHERE run_id=?",[run],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?,r.get::<_,String>(2)?,r.get::<_,String>(3)?,r.get::<_,Option<String>>(4)?))).optional()? else{return Ok(())};
    let fresh = matches!(status.as_str(), "pending" | "held");
    if fresh && store.borrow_mut().expire_window(run, now())? {
        return Ok(());
    }
    let previous_exited;
    let mut global = None;
    let mut connection = None;
    if let Some(id) = &project {
        let Some(r) = host.slots.borrow().get(id).map(|s| s.registration.clone()) else {
            return host.mark_unavailable(&task, "registrationChanged");
        };
        if cutover::execution(&store.borrow().db, &r)? != binding {
            return host.mark_unavailable(&task, "registrationChanged");
        }
        let blocked = host.schedules.suppressed(id) || host.schedules.import_blocked(id);
        if fresh {
            if blocked {
                let mut s = store.borrow_mut();
                let tx = s.db.transaction()?;
                tx.execute("UPDATE scheduled_task_runs SET status='missed',reason='blocked',completed_at_ms=? WHERE run_id=? AND status IN ('pending','held')",params![now(),run])?;
                return commit(tx);
            }
            let target = r.clone();
            let reason = host
                .probe(move || {
                    if let Some(e) = workspace_error(target.workspace.metadata()) {
                        return Some(e);
                    }
                    if let Some(thread) = thread
                        && !areal_engine::PersistedConversation::read(
                            &target.data_dir,
                            &target.workspace,
                            &thread,
                        )
                        .is_ok_and(|t| t.thread().cwd == target.workspace.to_string_lossy())
                    {
                        return Some("threadMissing");
                    }
                    None
                })
                .await?;
            if host.admission().is_err() || !store.borrow().db.query_row("SELECT EXISTS(SELECT 1 FROM active_runs WHERE run_id=? AND status IN ('pending','held'))",[run],|r|r.get::<_,bool>(0))? {return Ok(())}
            if let Some(reason) = reason {
                return host.mark_unavailable(&task, reason);
            }
            if host.schedules.suppressed(id)
                || host.schedules.import_blocked(id)
                || host.schedules.has_request(id)
            {
                return Ok(());
            }
        }
        let c = &host.schedules.connections;
        if c.shared_identity(host, id).is_err() {
            if blocked {
                let dir = storage::registry(&host.home, &Host::service_id(&r))?;
                // 仅在源已封停且三锁均可持有时结束未知运行。可恢复的回执优先由继任 Core 查询。
                if !host.schedules.has_request(id)
                    && let Ok(locks) =
                        areal_local_service::retirement::RetirementLocks::acquire_for_schedule(
                            &dir,
                            &r.data_dir,
                            &r.workspace,
                            &Host::service_id(&r),
                        )
                {
                    locks.verify()?;
                    let mut s = store.borrow_mut();
                    let (attempt, _) = current_attempt(&mut s, run)?;
                    if status != "unknown_live" {
                        s.observe(&attempt, Observation::UnknownLive, now())?;
                    }
                    return s.observe(&attempt, Observation::LeasesExitedWithoutResult, now());
                }
                return Ok(());
            }
            if fresh && store.borrow_mut().expire_window(run, now())? {
                return Ok(());
            }
            let result = activate(host, id).await;
            if host.admission().is_err()
                || !store.borrow().db.query_row(
                    "SELECT EXISTS(SELECT 1 FROM active_runs WHERE run_id=?)",
                    [run],
                    |r| r.get::<_, bool>(0),
                )?
            {
                return Ok(());
            }
            if result.is_ok() && host.schedules.error(id).is_some() {
                host.schedules.result(id, Ok(()))?;
            }
            if let Err(e) = result {
                if fresh && !host.schedules.has_request(id) {
                    let mut s = store.borrow_mut();
                    let tx = s.db.transaction()?;
                    tx.execute("UPDATE scheduled_task_runs SET status='failed',reason='activationFailed',completed_at_ms=? WHERE run_id=? AND status IN ('pending','held')",params![now(),run])?;
                    commit(tx)?;
                }
                return Err(e);
            }
            let service = host
                .project_status(id)
                .await
                .service
                .context("service unavailable")?;
            c.ready(host, id, &service.identity.generation).await?;
        }
        let identity = c.shared_identity(host, id)?;
        // 后继 Core 已取得同一数据目录的 owner.lock，旧代 Runtime 租约必已退出。
        previous_exited = !host.schedules.has_request(id)
            && previous_core_exited(&store.borrow(), run, &identity.0, &identity.1)?;
        connection = Some(identity);
    } else {
        ensure!(binding == format!("internal-global:{task}"));
        previous_exited = host
            .schedules
            .engines
            .borrow()
            .get(&task)
            .is_none_or(|e| e.dispatch.is_none());
        let result = host
            .sandbox(&task)
            .and_then(|root| Ok((host.global_engine(&task, &root)?, root.join("work"))));
        match result {
            Ok(pair) => global = Some(pair),
            Err(e) if fresh => {
                let mut s = store.borrow_mut();
                let tx = s.db.transaction()?;
                tx.execute("UPDATE scheduled_task_runs SET status='failed',reason='sandboxUnavailable',completed_at_ms=? WHERE run_id=? AND status IN ('pending','held')",params![now(),run])?;
                commit(tx)?;
                return Err(e);
            }
            Err(e) => return Err(e),
        }
    }
    if host.admission().is_err() {
        return Ok(());
    }
    let (attempt, cancel) = {
        let mut s = store.borrow_mut();
        if fresh {
            let Some(a) = s.dispatch_to(
                run,
                now(),
                connection
                    .as_ref()
                    .map(|(s, g, _)| (s.as_str(), g.as_str())),
            )?
            else {
                return Ok(());
            };
            (a, None)
        } else {
            current_attempt(&mut s, run)?
        }
    };
    let method = if cancel.is_some() {
        "areal/task/dispatch/cancel"
    } else if fresh {
        "areal/task/dispatch"
    } else {
        "areal/task/dispatch/receipt"
    };
    let key = DispatchKey {
        owner: "desktop-owner".into(),
        registration: binding,
        run_id: run.into(),
        digest: attempt.digest.clone(),
    };
    let payload =
        json!({"key":key,"attempt":attempt.token,"frozen":attempt.frozen,"cancel":cancel});
    let result = if let Some((engine, root)) = global {
        // Only this process's dispatch can start work. Historical receipt
        // reads never acquire a background lease, even if their store fails.
        if fresh {
            host.schedules
                .engines
                .borrow_mut()
                .get_mut(&task)
                .context("global engine unavailable")?
                .dispatch = Some(key);
        }
        engine
            .schedule_command(method, payload, Some(&root))
            .await
            .map_err(Into::into)
    } else {
        let (service, generation, session) = connection.context("missing connection")?;
        host.schedules
            .connections
            .remote_request(
                host,
                project.as_deref().unwrap(),
                (&service, &generation, &session),
                method,
                payload,
            )
            .await
    };
    if host.admission().is_err() {
        return Ok(());
    }
    let Some((status, cancelled)) = attempt_state(&store.borrow(), &attempt)? else {
        return Ok(());
    };
    let value = match result {
        Ok(v) => v,
        Err(e) => {
            if status != "unknown_live" {
                store
                    .borrow_mut()
                    .observe(&attempt, Observation::UnknownLive, now())?;
            }
            return Err(e);
        }
    };
    let usage = serde_json::from_value(value["usage"].clone())?;
    let state: DispatchState = serde_json::from_value(value["state"].clone())?;
    if value["threadId"].is_string() {
        store.borrow_mut().attach_session(&attempt, &value)?;
    }
    let event = match state {
        DispatchState::WindowClosed => Observation::WindowClosed,
        DispatchState::ThreadBusy if cancelled => return Ok(()),
        DispatchState::ThreadBusy => Observation::ThreadBusy,
        DispatchState::Running | DispatchState::Accepted if status == "running" || cancelled => {
            return Ok(());
        }
        DispatchState::Running | DispatchState::Accepted => Observation::Running,
        DispatchState::Completed => Observation::Completed(&usage),
        DispatchState::Failed => Observation::Failed(&usage),
        DispatchState::Cancelled => Observation::CancelledAfterDrain(&usage),
        // 已经回传过执行会话时，即使后继 Core 查无记录，也不得按未受理重派。
        DispatchState::NotFound
            if previous_exited
                && status != "running"
                && store.borrow().db.query_row(
                    "SELECT session_ref_json IS NULL FROM active_runs WHERE run_id=?",
                    [run],
                    |r| r.get::<_, bool>(0),
                )? =>
        {
            Observation::NotAcceptedAfterExit
        }
        DispatchState::NotFound if previous_exited => {
            store
                .borrow_mut()
                .observe(&attempt, Observation::UnknownLive, now())?;
            Observation::LeasesExitedWithoutResult
        }
        DispatchState::NotFound if status == "unknown_live" => return Ok(()),
        DispatchState::NotFound => Observation::UnknownLive,
    };
    store.borrow_mut().observe(&attempt, event, now())?;
    if state == DispatchState::ThreadBusy {
        let deadline = store.borrow().db.query_row(
            "SELECT hold_expires_at_ms FROM scheduled_task_runs WHERE run_id=?",
            [run],
            |r| r.get(0),
        )?;
        host.schedules
            .held_retry
            .borrow_mut()
            .insert(run.into(), held_retry_at(now(), deadline));
    }
    if state == DispatchState::Completed && reap_checks(host, Some(run)).await.is_err() {
        eprintln!("schedule cleanup pending");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::tests::fixture;
    use super::*;

    pub(super) fn create() -> Value {
        json!({"scopeKind":"global_internal","requestId":Uuid::new_v4(),"expectedRevision":0,"title":"Greeting","objective":"hello","schedule":{"version":1,"rule":{"kind":"once","at":now()/1000+3600},"misfire":{"kind":"coalesce"},"overlap":"skip"}})
    }
    pub(super) fn add(host: &Host) -> Result<String> {
        Ok(
            host.schedule_rpc("local", "schedules.create", &create())?["taskId"]
                .as_str()
                .unwrap()
                .into(),
        )
    }

    #[tokio::test]
    async fn schedule_desktop_session_reaches_authoritative_store() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = Rc::new(fixture(dir.path()));
        let mut local = gateway_owner::LocalSession::new(host.clone(), "desktop".into())?;
        let rpc = |method: &str, params: Value| json!({"id":"d","method":format!("schedules.{method}"),"params":params});
        let sub = local.request(&rpc("subscribe", json!({}))).await?;
        let request = create();
        let result = local.request(&rpc("create", request.clone())).await?;
        let id = result["taskId"].as_str().context("missing task")?;
        assert_eq!(
            local.request(&rpc("list", json!({}))).await?["tasks"][0]["taskId"],
            id
        );
        assert_eq!(
            local.request(&rpc("read", json!({"taskId":id}))).await?["task"]["title"],
            "Greeting"
        );
        assert_eq!(
            local
                .request(&rpc(
                    "receipt",
                    json!({"method":"create","requestId":request["requestId"]})
                ))
                .await?,
            result
        );
        let mut revision = result["revision"].clone();
        let mut run = Value::Null;
        for m in ["edit", "pause", "resume", "runNow", "stop", "delete"] {
            let mut input =
                json!({"taskId":id,"requestId":Uuid::new_v4(),"expectedRevision":revision});
            if m == "edit" {
                input["title"] = json!("Edited");
                input["objective"] = json!("Hi");
            }
            if m == "stop" {
                input["expectedRunId"] = run.clone();
            }
            let receipt = local.request(&rpc(m, input)).await?;
            assert_eq!(receipt["status"], "completed", "{m}: {receipt}");
            revision = receipt["revision"].clone();
            run = receipt["runId"].clone();
        }
        assert_eq!(
            local
                .request(&rpc(
                    "unsubscribe",
                    json!({"subscriptionId":sub["subscriptionId"]})
                ))
                .await?["closed"],
            true
        );
        Ok(())
    }

    #[test]
    fn internal_global_hidden_and_reserved() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = fixture(dir.path());
        let id = add(&host)?;
        let root = host.sandbox(&id)?;
        assert_eq!(host.registrations().len(), 1);
        let mut r = host.registrations().remove(0);
        let mut internal = r.clone();
        internal.source = crate::ProjectSource::InternalGlobal {
            task_id: id.clone(),
        };
        assert!(serde_json::to_value(&internal).is_err());
        assert!(host.commit_registration(internal, false).is_err());
        assert!(
            serde_json::from_value::<crate::ProjectSource>(
                json!({"kind":"internalGlobal","taskId":id})
            )
            .is_err()
        );
        r.project_id = format!("internal-global:{id}");
        assert!(host.commit_registration(r.clone(), false).is_err());
        r.project_id = "other".into();
        r.workspace = root.join("work");
        assert!(host.commit_registration(r, false).is_err());
        let value = host.schedule_rpc("owner", "schedules.list", &json!({}))?;
        assert!(value["tasks"][0]["projectId"].is_null());
        assert_eq!(value["tasks"][0]["scopeKind"], "global_internal");
        Ok(())
    }
    #[test]
    fn internal_global_rejects_escape_and_escalation() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = fixture(dir.path());
        for policy in [
            "workspace_write",
            "full_access",
            "ask",
            "WorkspaceWrite",
            "FullAccess",
            "Ask",
        ] {
            let mut input = create();
            input["executionPolicy"] = json!(policy);
            assert!(
                host.schedule_rpc("local", "schedules.create", &input)
                    .is_err()
            );
        }
        for field in [
            "cwd",
            "threadId",
            "projectId",
            "permissionPreset",
            "precheck_cmd",
        ] {
            let mut input = create();
            input[field] = json!("../../outside");
            assert!(
                host.schedule_rpc("local", "schedules.create", &input)
                    .is_err()
            );
        }
        let a = add(&host)?;
        let b = add(&host)?;
        let root = host.sandbox(&a)?;
        let other = host.sandbox(&b)?;
        assert_ne!(root, other);
        std::fs::remove_dir(root.join("work"))?;
        std::os::unix::fs::symlink(other.join("work"), root.join("work"))?;
        assert!(host.sandbox(&a).is_err());
        assert!(host.sandbox("../outside").is_err());
        Ok(())
    }
    #[tokio::test]
    async fn internal_global_denies_remote_and_cross_principal() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = Rc::new(fixture(dir.path()));
        let id = add(&host)?;
        let mut remote = gateway_owner::LocalSession::browser_with_key(
            host.clone(),
            "other".into(),
            "device".into(),
            [1; 32],
        )?;
        for m in ["create", "read", "list", "subscribe", "edit", "runNow"] {
            let mut params = create();
            if m != "create" {
                params = json!({"taskId":id});
            }
            let frame = json!({"id":"x","method":format!("schedules.{m}"),"params":params});
            assert!(remote.request(&frame).await.is_err());
        }
        let scope = crate::schedule_store::Scope {
            principal: "other",
            project: "",
            registration: &format!("internal-global:{id}"),
            source: "local",
            source_thread: None,
        };
        assert!(
            host.schedules
                .store()?
                .borrow_mut()
                .write(
                    &scope,
                    &id,
                    "id",
                    1,
                    crate::schedule_store::Change::RunNow,
                    now()
                )
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn internal_global_cancel_budget_and_idle_release() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = fixture(dir.path());
        let id = add(&host)?;
        let call = |m: &str, rev: i64, run: Option<&str>| {
            let mut input = json!({"requestId":Uuid::new_v4(),"expectedRevision":rev,"taskId":id});
            if let Some(run) = run {
                input["expectedRunId"] = json!(run);
            }
            host.schedule_rpc("local", &format!("schedules.{m}"), &input)
        };
        assert!(host.schedules.has_unsettled_work());
        call("pause", 1, None)?;
        assert!(!host.schedules.has_unsettled_work());
        let result = call("runNow", 2, None)?;
        let run = result["runId"].as_str().unwrap();
        let attempt = host
            .schedules
            .store()?
            .borrow_mut()
            .dispatch(run, now())?
            .unwrap();
        let frozen: Value = serde_json::from_str(&attempt.frozen)?;
        assert_eq!(frozen["policy"], "read_only");
        call("stop", 3, Some(run))?;
        assert!(host.schedules.has_unsettled_work());
        let mut store = host.schedules.store()?.borrow_mut();
        assert!(
            store
                .db
                .execute("UPDATE scheduled_task_runs SET cancel_requested=0", [])
                .is_err()
        );
        store.observe(
            &attempt,
            Observation::CancelledAfterDrain(&Default::default()),
            now(),
        )?;
        assert!(!store.demand()?.1);
        // 过渡：到 0.2.0 删，验证累计预算与项目路径共用同一扣减。
        store.db.execute(
            "UPDATE scheduled_tasks SET budget_scope='cumulative_legacy',token_budget=1",
            [],
        )?;
        store
            .db
            .execute("UPDATE task_usage_totals SET tokens_used=1", [])?;
        drop(store);
        assert_eq!(call("runNow", 4, None)?["error"], "budgetExhausted");
        Ok(())
    }

    #[test]
    fn schedule_clock_claim_and_stream_cas() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = fixture(dir.path());
        let sub = host.schedule_rpc("a", "schedules.subscribe", &json!({}))?;
        let mut p = create();
        p["schedule"]["rule"]["at"] = json!(now() / 1000);
        let value = host.schedule_rpc("a", "schedules.create", &p)?;
        assert_eq!(value, host.schedule_rpc("a", "schedules.create", &p)?);
        let id = &value["taskId"];
        let (runs, next) = cycle(&host)?;
        assert_eq!(runs.len(), 1);
        assert_eq!(next, None);
        let events = host.schedule_events("a")?;
        assert_eq!(events[0]["streamSeq"], 1);
        assert!(host.schedule_events("b")?.is_empty());
        let read = host.schedule_rpc("a", "schedules.read", &json!({"taskId":id}))?;
        assert_eq!(read["task"]["runs"][0]["runId"], runs[0]);
        host.schedule_rpc(
            "a",
            "schedules.unsubscribe",
            &json!({"subscriptionId":sub["subscriptionId"]}),
        )?;
        assert!(host.schedule_events("a")?.is_empty());
        Ok(())
    }
    #[tokio::test]
    async fn post_cutover_schedule_requires_deleted_workspace_dead_pids_and_free_locks()
    -> Result<()> {
        use fs2::FileExt;
        let dir = tempfile::tempdir()?;
        let host = fixture(dir.path());
        let r = host.registrations().remove(0);
        storage::private_dir(&r.data_dir)?;
        storage::write(
            &host.home.join("host/cutover-v2.json"),
            &json!({"version":2,"phase":"committed"}),
        )?;
        let id = Host::service_id(&r);
        let registry = storage::registry(&host.home, &id)?;
        storage::private_dir(&registry)?;
        let generation = Uuid::new_v4();
        storage::private_dir(&registry.join(generation.to_string()))?;
        let path = registry.join("service.json");
        let mut service = json!({"protocolVersion":1,"serviceId":id,"generation":generation,"workspace":r.workspace,"dataDir":r.data_dir,"configFingerprint":"test","endpoint":"","webUrl":"","authFile":registry.join("auth.json"),"logFile":registry.join("log"),"hostPid":i32::MAX,"corePid":i32::MAX,"state":"ready"});
        storage::write(&path, &service)?;
        let import = async || -> Result<Option<String>> {
            host.import_schedules(std::slice::from_ref(&r))?;
            Ok(host
                .project_status(&r.project_id)
                .await
                .schedule_activation_error)
        };
        let blocked = Some("scheduleShutdownUnconfirmed".to_owned());
        assert_eq!(import().await?, blocked);
        std::fs::remove_dir(&r.workspace)?;
        let lock = storage::open_private(&r.data_dir.join("service.lock"), false)?;
        lock.try_lock_exclusive()?;
        assert_eq!(import().await?, blocked);
        drop(lock);
        service["corePid"] = json!(std::process::id());
        storage::write(&path, &service)?;
        assert_eq!(import().await?, blocked);
        service["corePid"] = json!(i32::MAX);
        storage::write(&path, &service)?;
        assert_eq!(import().await?, None);
        assert_eq!(storage::read::<Value>(&path)?, service);
        Ok(())
    }

    #[tokio::test]
    async fn schedule_cutover_locked_once() -> Result<()> {
        use fs2::FileExt;
        let dir = tempfile::tempdir()?;
        let host = fixture(dir.path());
        let r = host.registrations().remove(0);
        storage::private_dir(&r.data_dir)?;
        storage::write(&r.data_dir.join("service-workspace"), &r.workspace)?;
        crate::server::task_catalog::tests::publish_daily(&r.data_dir).await;
        let lock = storage::open_private(&r.data_dir.join("service.lock"), true)?;
        lock.try_lock_exclusive()?;
        host.import_schedules(std::slice::from_ref(&r))?;
        assert!(host.schedules.import_blocked(&r.project_id));
        assert_eq!(
            host.schedule_rpc("a", "schedules.list", &json!({}))?["warnings"][0]["reason"],
            "scheduleShutdownUnconfirmed"
        );
        drop(lock);
        host.import_schedules(std::slice::from_ref(&r))?;
        assert!(!host.schedules.import_blocked(&r.project_id));
        assert_eq!(
            host.schedule_rpc("a", "schedules.list", &json!({}))?["tasks"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        crate::host_db::open(&host.home.join("host"))?.execute(
            "UPDATE task_ledger SET payload=x'00' WHERE digest='head'",
            [],
        )?;
        let lock = storage::open_private(&r.data_dir.join("service.lock"), true)?;
        lock.try_lock_exclusive()?;
        host.cutover(&r)?;
        assert_eq!(
            host.schedule_rpc("a", "schedules.list", &json!({}))?["tasks"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        Ok(())
    }
}

#[cfg(test)]
#[path = "schedule_regression_tests.rs"]
mod regressions;
