use super::*;
use crate::schedule_store::{Attempt, Observation};
use areal_engine::{
    Engine, Limits,
    dispatch::DispatchState,
    model::{HttpModel, ModelProtocol},
};
use futures_util::{StreamExt, stream};
use std::{os::unix::fs::MetadataExt, sync::Arc};

pub(super) struct InternalGlobal {
    source: crate::ProjectSource,
    engine: Arc<Engine>,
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
        let store = self.schedules.store.borrow();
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
        let model = HttpModel::with_protocol(m.endpoint, m.name, key, protocol)?;
        // 内置 Core 不装配 Runtime、浏览器、MCP 或外部工具宿主。
        let engine = Engine::open(&root.join("data"), Arc::new(model), Limits::default())?;
        self.schedules.engines.borrow_mut().insert(
            id.into(),
            InternalGlobal {
                source: crate::ProjectSource::InternalGlobal { task_id: id.into() },
                engine: engine.clone(),
                locks,
            },
        );
        Ok(engine)
    }
}

fn cycle(host: &Host) -> Result<(Vec<String>, Option<i64>)> {
    let mut store = host.schedules.store.borrow_mut();
    let ms = now();
    let due=store.db.prepare("SELECT task_id FROM eligible_tasks WHERE paused=0 AND next_run_at_s<=? ORDER BY next_run_at_s LIMIT 64")?.query_map([ms/1000],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for id in due {
        store.claim(&id, ms, host.schedules.recovered_at.get())?;
    }
    let next = store.db.query_row(
        "SELECT min(next_run_at_s) FROM eligible_tasks WHERE paused=0",
        [],
        |r| r.get(0),
    )?;
    let runs = store
        .db
        .prepare("SELECT run_id FROM active_runs ORDER BY created_at_ms")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<String>>>()?;
    Ok((runs, next))
}

pub(in crate::server) async fn run(host: Rc<Host>) {
    loop {
        let mut delay = None;
        if host.admission().is_ok() {
            let before = host.schedules.store.borrow().demand().ok();
            let pending: Vec<_> = host
                .schedules
                .state
                .borrow()
                .projects
                .iter()
                .filter_map(|(id, p)| p.request_id.clone().map(|req| (id.clone(), req)))
                .collect();
            for (id, req) in pending {
                delay = Some(1000);
                if let Ok(Some(receipt)) = host.reconcile(&req).await
                    && matches!(receipt["state"].as_str(), Some("completed" | "blocked"))
                    && host.schedules.pending_request(&id, &req)
                    && host.schedules.settled(&id).is_err()
                {
                    eprintln!("schedule activation settlement pending");
                }
            }
            match cycle(&host) {
                Ok((runs, next)) => {
                    if !runs.is_empty() {
                        let owner = &host;
                        stream::iter(runs)
                            .for_each_concurrent(4, |run| async move {
                                if tick(owner, &run).await.is_err() {
                                    eprintln!("schedule reconciliation pending");
                                }
                            })
                            .await;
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
            if before != host.schedules.store.borrow().demand().ok() {
                host.changed();
            }
        }
        tokio::select! {_=host.schedules.wake.notified()=>{},_=async{if let Some(ms)=delay{tokio::time::sleep(Duration::from_millis(ms as u64)).await}else{std::future::pending::<()>().await}}=>{}}
    }
}

fn current_attempt(s: &mut ScheduleStore, run: &str) -> Result<(Attempt, Option<String>)> {
    let current=s.db.query_row("SELECT attempt_token,frozen_params_json,frozen_dispatch_digest,cancel_request_id FROM active_runs WHERE run_id=? AND host_generation=?",params![run,s.generation],|r|Ok((Attempt{run:run.into(),token:r.get(0)?,frozen:r.get(1)?,digest:r.get(2)?},r.get::<_,Option<String>>(3)?))).optional()?;
    Ok(match current {
        Some(a) => a,
        None => s.reconcile(run)?,
    })
}

async fn tick(host: &Host, run: &str) -> Result<()> {
    let store = &host.schedules.store;
    let (task,project,binding,status):(String,Option<String>,String,String)=store.borrow().db.query_row("SELECT task_id,logical_project_id,execution_registration_id,status FROM active_runs JOIN scheduled_tasks USING(task_id) WHERE run_id=?",[run],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?)))?;
    let fresh = matches!(status.as_str(), "pending" | "held");
    let previous_exited;
    let mut global = None;
    let mut connection = None;
    if let Some(id) = &project {
        let r = host
            .slots
            .borrow()
            .get(id)
            .context("missing registration")?
            .registration
            .clone();
        ensure!(cutover::binding(&r)? == binding);
        let blocked = host.schedules.suppressed(id) || host.schedules.import_blocked(id);
        if fresh {
            if blocked {
                let mut s = store.borrow_mut();
                let tx = s.db.transaction()?;
                tx.execute("UPDATE scheduled_task_runs SET status='missed',reason='blocked',completed_at_ms=? WHERE run_id=? AND status IN ('pending','held')",params![now(),run])?;
                return commit(tx);
            }
            if !tokio::fs::try_exists(&r.workspace).await? {
                let mut s = store.borrow_mut();
                let tx = s.db.transaction()?;
                tx.execute("UPDATE scheduled_tasks SET health_state='orphan',health_reason='workspaceMissing' WHERE task_id=?",[&task])?;
                tx.execute("UPDATE scheduled_task_runs SET status='failed',reason='workspaceMissing',completed_at_ms=? WHERE run_id=? AND status IN ('pending','held')",params![now(),run])?;
                return commit(tx);
            }
        }
        let c = &host.schedules.connections;
        if c.shared_identity(host, id).is_err() {
            if blocked {
                let dir = storage::registry(&host.home, &Host::service_id(&r))?;
                // 仅在源已封停且三锁均可持有时结束未知运行。可恢复的回执优先由继任 Core 查询。
                if !host.schedules.has_request(id)
                    && let Ok(locks) = areal_local_service::retirement::RetirementLocks::acquire(
                        &dir,
                        &r.data_dir,
                        &r.workspace,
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
            if !host.schedule_recovery_due(id, std::time::Instant::now())? {
                return Ok(());
            }
            let result = activate(host, id).await;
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
        previous_exited=!host.schedules.has_request(id)&&store.borrow().db.query_row("SELECT core_service_id=? AND core_generation<>? FROM active_runs WHERE run_id=?",params![identity.0,identity.1,run],|r|r.get::<_,Option<bool>>(0))?.unwrap_or(false);
        connection = Some(identity);
    } else {
        ensure!(binding == format!("internal-global:{task}"));
        previous_exited = !host.schedules.engines.borrow().contains_key(&task);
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
    host.admission()?;
    let (attempt, cancel) = {
        let mut s = store.borrow_mut();
        if fresh {
            let Some(a) = s.dispatch(run, now())? else {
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
    let payload = json!({"key":{"owner":"desktop-owner","registration":binding,"run_id":run,"digest":attempt.digest},"attempt":attempt.token,"frozen":attempt.frozen,"cancel":cancel});
    let result = if let Some((engine, root)) = global {
        engine
            .schedule_command(method, payload, Some(&root))
            .await
            .map_err(Into::into)
    } else {
        let (service, generation, session) = connection.context("missing connection")?;
        store.borrow().db.execute("UPDATE scheduled_task_runs SET core_service_id=?,core_generation=? WHERE run_id=? AND attempt_token=? AND core_generation IS NULL",params![service,generation,run,attempt.token])?;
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
        store.borrow().db.execute("UPDATE scheduled_task_runs SET session_ref_json=? WHERE run_id=? AND attempt_token=? AND session_ref_json IS NULL",params![json!({"threadId":value["threadId"],"goalId":value["goalId"]}).to_string(),run,attempt.token])?;
    }
    if let Some(thread) = value["threadId"].as_str()
        && matches!(
            state,
            DispatchState::Completed | DispatchState::Failed | DispatchState::Cancelled
        )
        && serde_json::from_str::<Value>(&attempt.frozen)?["thread"].is_null()
    {
        store.borrow().db.execute("INSERT INTO cleanup_refs(ref_id,task_id,run_id,registration_id,thread_id,eligible_after_ms,status) VALUES(?,?,?,?,?,?,'pending') ON CONFLICT(ref_id) DO NOTHING",params![run,task,run,binding,thread,now()+30*86400000])?;
    }
    let event = match state {
        DispatchState::ThreadBusy => Observation::ThreadBusy,
        DispatchState::Running | DispatchState::Accepted
            if status == "running" || cancel.is_some() =>
        {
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
    if project.is_none()
        && matches!(
            state,
            DispatchState::Completed | DispatchState::Failed | DispatchState::Cancelled
        )
    {
        let engine = host.schedules.engines.borrow_mut().remove(&task);
        if let Some(e) = engine {
            e.engine.shutdown().await;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::tests::fixture;
    use super::*;
    fn create() -> Value {
        json!({"scopeKind":"global_internal","requestId":Uuid::new_v4(),"expectedRevision":0,"title":"Greeting","objective":"hello","schedule":{"version":1,"rule":{"kind":"once","at":now()/1000+3600},"misfire":{"kind":"coalesce"},"overlap":"skip"}})
    }
    fn add(host: &Host) -> Result<String> {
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
                .store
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
            .store
            .borrow_mut()
            .dispatch(run, now())?
            .unwrap();
        let frozen: Value = serde_json::from_str(&attempt.frozen)?;
        assert_eq!(frozen["policy"], "read_only");
        call("stop", 3, Some(run))?;
        assert!(host.schedules.has_unsettled_work());
        let mut store = host.schedules.store.borrow_mut();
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
        std::fs::write(r.data_dir.join("desktop/task-mode.json"), b"changed")?;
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
