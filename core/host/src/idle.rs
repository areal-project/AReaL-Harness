//! 自动休眠只回收执行实例，不改变用户调度意图。
use super::*;
use std::time::Instant;
use tokio::time::Instant as Deadline;

const RECONNECT_GRACE: Duration = Duration::from_secs(10);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Release {
    request_id: String,
    expected_generation: String,
}

impl Host {
    pub(super) fn has_external_clients(&self) -> bool {
        !self.clients.borrow().is_empty()
    }
    pub(super) fn connect_client(&self, id: String, pid: Option<u32>) {
        self.clients.borrow_mut().insert(id, pid);
        if self.stop_admission.reconnect_until.take().is_some() {
            self.changed();
        }
    }
    pub(super) fn disconnect_client(&self, id: &str) {
        self.clients.borrow_mut().remove(id);
        if !self.has_external_clients() && self.stop_admission.release.borrow().is_some() {
            self.start_reconnect_grace();
        }
        self.changed();
    }
    fn start_reconnect_grace(&self) {
        let grace = RECONNECT_GRACE;
        #[cfg(test)]
        let grace = self.stop_admission.reconnect_grace.unwrap_or(grace);
        self.stop_admission
            .reconnect_until
            .set(Some(Deadline::now() + grace));
    }
    pub(super) fn release_deadline(&self) -> Option<Deadline> {
        self.stop_admission
            .reconnect_until
            .get()
            .filter(|_| !self.has_external_clients())
    }
    fn reconnect_pending(&self) -> Option<Deadline> {
        self.release_deadline()
            .filter(|deadline| *deadline > Deadline::now())
    }
    pub(super) fn retain_for_gui(&self) -> Result<()> {
        self.stop_admission.reconnect_until.set(None);
        self.stop_admission.release.borrow_mut().take();
        Ok(())
    }
    pub(super) fn release_when_unused(&self, input: Release) -> Result<Value> {
        self.generation(&input.expected_generation)?;
        let _execution = self.execution()?;
        self.inventory()?;
        let (digest, previous) = self.accepted(&input.request_id, "host.release", &input, "")?;
        if let Some(receipt) = previous {
            if receipt["state"] == "completed" {
                return Ok(
                    json!({"requestId":input.request_id,"generation":self.identity.generation,"state":"armed"}),
                );
            }
            return Ok(receipt);
        }
        if self.stop_admission.release.borrow().is_none() {
            self.stop_admission
                .release
                .replace(Some(uuid::Uuid::new_v4().to_string()));
            if !self.has_external_clients() {
                self.start_reconnect_grace();
            }
        }
        self.save(&input.request_id, &digest, &json!({"version":VERSION,"requestId":input.request_id,"method":"host.release","hostId":self.identity.host_id,"generation":self.identity.generation,"state":"completed"}))?;
        self.changed();
        Ok(
            json!({"requestId":input.request_id,"generation":self.identity.generation,"state":"armed"}),
        )
    }
}

/// 客户端退出只登记回收意图；最后一个认证客户端断开且后台无需求后才停止共享 Host。
pub(super) async fn release_unused(host: Rc<Host>) {
    let mut changes = host.changes.subscribe();
    let mut reported = String::new();
    let mut transient_retries: u32 = 0;
    loop {
        let reason = match try_release(&host).await {
            Err(error) => {
                transient_retries = 0;
                format!("error: {error}")
            }
            Ok(reason) => {
                if reason == "activityUnknownOrBusy" && transient_retries < 8 {
                    transient_retries += 1;
                } else {
                    transient_retries = 0;
                }
                reason.into()
            }
        };
        if reason != reported {
            if reason != "unarmed" {
                eprintln!("Host release: {reason}");
            }
            reported = reason;
        }
        let delay = if let Some(deadline) = host
            .release_deadline()
            .filter(|_| reported == "reconnectGrace")
        {
            deadline.saturating_duration_since(Deadline::now())
        } else if transient_retries > 0 {
            transient_release_delay(transient_retries - 1)
        } else {
            Duration::from_secs(30)
        };
        tokio::select! {
            _ = changes.changed() => {},
            _ = tokio::time::sleep(delay) => {},
        }
    }
}

fn transient_release_delay(retry: u32) -> Duration {
    Duration::from_millis(200 * (1_u64 << retry.min(3)))
}

async fn try_release(host: &Rc<Host>) -> Result<&'static str> {
    let Some(mut request_id) = host.stop_admission.release.borrow().clone() else {
        return Ok("unarmed");
    };
    if host.stop_admission.app_run_id.is_some() {
        return Ok("desktopOwner");
    }
    if host.has_external_clients() {
        return Ok("externalClients");
    }
    if host.reconnect_pending().is_some() {
        return Ok("reconnectGrace");
    }
    if let Some(receipt) = host.reconcile(&request_id).await? {
        if receipt["state"] == "completed" {
            host.exit.notify_one();
            return Ok("stopped");
        }
        if !settled_refusal(&receipt) {
            return Ok("originalStopPending");
        }
        let mut release = host.stop_admission.release.borrow_mut();
        if release.as_ref() != Some(&request_id) {
            return Ok("policyWithdrawn");
        }
        request_id = uuid::Uuid::new_v4().to_string();
        *release = Some(request_id.clone());
    }
    host.admission()?;
    let epoch = *host.changes.borrow();
    if let Some(reason) = background_demand(host)? {
        return Ok(reason);
    }
    let activity = host.activity().await;
    if !activity.complete || !activity.projects.iter().all(crate::activity::idle_allowed) {
        return Ok("activityUnknownOrBusy");
    }
    let (seq, demand) = host.schedules.demand()?;
    if demand {
        return Ok("enabledSchedule");
    }
    let guard = host.host_stop_gate.lock().await;
    // 本代在整个运行期持有 host.lock。异步扫描期间准入若发生变化，丢弃整轮观察。
    host.admission()?;
    let lock = host.recovery.lease.upgrade().context("Host lease lost")?;
    storage::check_lock_identity(&lock, &host.home.join("host.lock"))?;
    host.inventory()?;
    if seq != host.schedules.demand()?.0
        || epoch != *host.changes.borrow()
        || host.has_external_clients()
        || host.reconnect_pending().is_some()
        || host.stop_admission.release.borrow().as_ref() != Some(&request_id)
    {
        return Ok("policyWithdrawn");
    }
    if let Some(reason) = background_demand(host)? {
        return Ok(reason);
    }
    // 无 await 的同步区间一直延伸到 stop_host_locked 内 begin 关闭新准入。
    let receipt = host
        .stop_host_locked(
            Stop {
                request_id,
                expected_generation: host.identity.generation.clone(),
                strategy: StopStrategy::IfIdle,
                suppress_scheduling: false,
                project_id: None,
                service_generation: None,
            },
            guard,
        )
        .await?;
    if receipt["state"] == "completed" {
        host.exit.notify_one();
    }
    Ok("stopDispatched")
}

fn remote_enabled(config: &Value) -> Result<bool> {
    let enabled = config["enabled"]
        .as_bool()
        .context("unknown Remote demand")?;
    let direct = config["directEnabled"]
        .as_bool()
        .context("unknown Direct demand")?;
    let relay = config
        .get("relayLocal")
        .map(|local| {
            local["enabled"]
                .as_bool()
                .context("unknown local relay demand")
        })
        .transpose()?
        .unwrap_or(false);
    Ok(enabled || direct || relay)
}

fn background_demand(host: &Host) -> Result<Option<&'static str>> {
    if host.stop_admission.busy()
        || super::worktree_catalog::domain::setup_demand(host, None)?
        || host.swarm_demand(None)?
        || host.journal.deferred_demand(None)
        || host.stop_admission.managed
        || crate::ServiceInstallation::status(&host.home)?["installed"] == true
        || host.gateway.has_direct()
        || host.gateway.pending.get() != 0
        || !host.gateway.peers.borrow().is_empty()
        || host.browsers().blocks_idle_stop()
        || host.bots.in_flight_commands() > 0
        || host.schedules.has_unsettled_work()
        || !matches!(
            host.reserved_update_stop()?,
            updates::UpdateStopReservation::None
        )
    {
        return Ok(Some("backgroundConnectionOrService"));
    }
    if host.remote.native_owner()?.is_some()
        || host.home.join("host/remote-state.json").try_exists()?
    {
        let remote = host.remote.snapshot(&host.registry)?;
        if remote_enabled(&remote["config"])? {
            return Ok(Some("remoteEnabled"));
        }
    }
    for path in crate::records::list(&host.home.join("host/projects"))? {
        let registration: ProjectRegistration = crate::records::read(&path)?;
        ensure!(
            host.slots
                .borrow()
                .get(&registration.project_id)
                .is_some_and(|slot| slot.registration == registration),
            "unconfirmed project registration"
        );
    }
    host.registry.vault.idle()?;
    Ok(None)
}

const TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
pub(super) struct IdleWindow {
    since: Option<Instant>,
}

impl IdleWindow {
    #[cfg(test)]
    pub(super) fn observe_idle(&mut self, now: Instant) -> bool {
        self.observe(true, now, TTL)
    }

    pub(super) fn reset(&mut self) {
        self.since = None;
    }

    fn observe(&mut self, idle: bool, now: Instant, ttl: Duration) -> bool {
        if !idle {
            self.reset();
            return false;
        }
        now.duration_since(*self.since.get_or_insert(now)) >= ttl
    }
}

pub(super) async fn run(host: Rc<Host>) {
    let mut interval = tokio::time::interval(Duration::from_secs(30));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut pending = BTreeMap::<String, String>::new();
    let mut changes = host.changes.subscribe();
    loop {
        let grace = host.reconnect_pending();
        let changed = tokio::select! {
            _ = interval.tick() => false,
            _ = changes.changed() => true,
            _ = async { tokio::time::sleep_until(grace.unwrap()).await }, if grace.is_some() => true,
        };
        let release = host.release_deadline();
        if host.reconnect_pending().is_some() || (changed && release.is_none()) {
            continue;
        }
        if host.admission().is_err() {
            continue;
        }
        // 未确认的停止只核查原请求，不为下一次巡检换 ID。
        for (project, request) in pending.clone() {
            match host.reconcile(&request).await {
                Ok(Some(receipt))
                    if receipt["state"] == "completed" || settled_refusal(&receipt) =>
                {
                    pending.remove(&project);
                }
                _ => {}
            }
        }
        let projects = host
            .slots
            .borrow()
            .iter()
            .filter(|(id, slot)| slot.state == "ready" && !pending.contains_key(*id))
            .filter_map(|(id, slot)| {
                slot.service
                    .clone()
                    .map(|service| (id.clone(), slot.registration.clone(), service))
            })
            .collect::<Vec<_>>();
        for (id, registration, service) in projects {
            let observed = crate::activity::observe(
                &host.home,
                &registration,
                &host.owner(),
                true,
                Some(&service),
            )
            .await;
            let idle = !super::worktree_catalog::domain::setup_demand(&host, Some(&id))
                .unwrap_or(true)
                && !host.journal.deferred_demand(Some(&id))
                && observed.as_ref().is_ok_and(crate::activity::idle_allowed);
            let due = {
                let mut slots = host.slots.borrow_mut();
                let Some(slot) = slots.get_mut(&id) else {
                    continue;
                };
                if slot.state != "ready"
                    || slot
                        .service
                        .as_ref()
                        .is_none_or(|current| current.identity != service.identity)
                {
                    slot.idle.reset();
                    continue;
                }
                slot.idle.observe(
                    idle,
                    Instant::now(),
                    if release.is_some() {
                        Duration::ZERO
                    } else {
                        TTL
                    },
                )
            };
            if !due {
                continue;
            }
            // 只为即将到期或尚未结算的任务保活；未来计划由 Host 提前唤醒。
            if host.swarm_demand(Some(&id)).unwrap_or(true)
                || host.schedules.project_demand(&id, true).unwrap_or(true)
            {
                if let Some(slot) = host.slots.borrow_mut().get_mut(&id) {
                    slot.idle.reset();
                }
                continue;
            }
            if release != host.release_deadline() {
                continue;
            }
            let request = uuid::Uuid::new_v4().to_string();
            let result = host
                .stop_project_inner(
                    Stop {
                        request_id: request.clone(),
                        expected_generation: host.identity.generation.clone(),
                        strategy: StopStrategy::IfIdle,
                        suppress_scheduling: false,
                        project_id: Some(id.clone()),
                        service_generation: Some(service.identity.generation),
                    },
                    release,
                )
                .await;
            if host
                .receipt(&request)
                .ok()
                .flatten()
                .is_some_and(|record| !record.settled())
            {
                pending.insert(id.clone(), request);
            }
            if let Some(slot) = host.slots.borrow_mut().get_mut(&id) {
                slot.idle.reset();
            }
            if let Err(error) = result {
                eprintln!("Idle project hibernation deferred: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Client;

    fn locked_fixture(root: &std::path::Path) -> (Host, Arc<std::fs::File>) {
        let mut host = schedules::tests::fixture(root);
        let lease = Arc::new(storage::open_private(&host.home.join("host.lock"), true).unwrap());
        fs2::FileExt::try_lock_exclusive(&*lease).unwrap();
        host.recovery = recovery_index::Recovery::new(&lease);
        host.stop_admission.reconnect_grace = Some(Duration::ZERO);
        (host, lease)
    }

    #[tokio::test(flavor = "current_thread")]
    async fn idle_scan_preserves_pending_writes_and_requires_a_live_lease() {
        let root = tempfile::tempdir().unwrap();
        let (host, lease) = locked_fixture(root.path());
        let host = Rc::new(host);
        host.slots.borrow_mut().clear();
        let directory = host.home.join("host/projects");
        storage::private_dir(&directory).unwrap();
        let writing = directory.join(".tmp-pending");
        std::fs::write(&writing, "pending").unwrap();
        host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
        drop(lease);
        std::fs::remove_file(host.home.join("host.lock")).unwrap();
        assert!(try_release(&host).await.is_err());
        assert_eq!(std::fs::read_to_string(writing).unwrap(), "pending");
        assert!(host.stop.borrow().is_none());
    }

    #[test]
    #[ignore = "internal subprocess entry"]
    fn release_host_entry() {
        let home = PathBuf::from(std::env::var_os("AREAL_RELEASE_TEST_HOME").unwrap());
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(crate::run(RunOptions {
                home,
                bin_dir: std::env::current_exe().unwrap().parent().unwrap().into(),
            }))
            .unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn real_host_release_waits_for_a_subscriber_then_exits_and_releases_its_lock() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().canonicalize().unwrap().join("host");
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "server::idle::tests::release_host_entry",
                "--ignored",
                "--nocapture",
            ])
            .env_clear()
            .env("HOME", root.path())
            .env("AREAL_RELEASE_TEST_HOME", &home)
            .kill_on_drop(true)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit())
            .spawn()
            .unwrap();
        let client = tokio::time::timeout(Duration::from_secs(15), async {
            loop {
                if let Ok(client) = Client::connect_at(home.clone()).await {
                    break client;
                }
                if let Some(status) = child.try_wait().unwrap() {
                    panic!("test Host exited before discovery: {status}");
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("timed out after 15s connecting to test Host");
        let subscriber = client.subscribe().await.unwrap();
        let receipt = client
            .release_when_unused(&uuid::Uuid::new_v4().to_string())
            .await
            .unwrap();
        assert_eq!(receipt["state"], "armed");
        assert!(
            tokio::time::timeout(Duration::from_secs(2), child.wait())
                .await
                .is_err(),
            "another client must keep Host alive"
        );
        drop(subscriber);
        assert!(
            tokio::time::timeout(Duration::from_secs(15), child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        let lock = storage::open_private(&home.join("host.lock"), false).unwrap();
        fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    }

    #[tokio::test(flavor = "current_thread")]
    async fn quit_release_records_an_idempotent_policy_without_claiming_process_exit() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let request = uuid::Uuid::new_v4().to_string();
        let input = json!({"requestId":request,"expectedGeneration":host.identity.generation});
        let armed = host.dispatch("host.release", input.clone()).await.unwrap();
        assert_eq!(armed["state"], "armed");
        assert_eq!(armed["requestId"], request);
        assert!(host.stop.borrow().is_none());
        assert_eq!(
            host.dispatch("host.release", input.clone()).await.unwrap(),
            armed
        );
        assert_eq!(
            host.receipt(&request).unwrap().unwrap().receipt["state"],
            "completed"
        );
        let mut stale = input;
        stale["expectedGeneration"] = json!("previous-generation");
        assert!(host.dispatch("host.release", stale).await.is_err());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn reconnect_grace_keeps_released_host_alive_and_restarts_on_disconnect() {
        let root = tempfile::tempdir().unwrap();
        let (mut host, _lease) = locked_fixture(root.path());
        host.stop_admission.reconnect_grace = None;
        let host = Rc::new(host);
        host.slots.borrow_mut().clear();
        tokio::time::pause();
        host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
        tokio::time::advance(Duration::from_secs(4)).await;
        assert_eq!(try_release(&host).await.unwrap(), "reconnectGrace");
        host.connect_client("gui".into(), None);
        tokio::time::advance(Duration::from_secs(12)).await;
        assert_eq!(try_release(&host).await.unwrap(), "externalClients");
        drop(ConnectionGuard {
            host: host.clone(),
            id: "gui".into(),
        });
        tokio::time::advance(Duration::from_secs(9)).await;
        assert_eq!(try_release(&host).await.unwrap(), "reconnectGrace");
        assert!(host.stop.borrow().is_none());
        tokio::time::advance(Duration::from_secs(1)).await;
        assert_eq!(try_release(&host).await.unwrap(), "stopDispatched");
        assert_eq!(host.stop.borrow().as_ref().unwrap()["state"], "completed");
    }

    #[tokio::test]
    async fn reconnect_grace_preserves_ready_project_until_last_disconnect_expires() {
        let root = tempfile::tempdir().unwrap();
        let host = Rc::new(schedules::tests::fixture(root.path()));
        let service = crate::server::tests::activation_recovery::cleaned_service(&host);
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.state = "ready".into();
            slot.service = Some(service.clone());
            slot.idle.observe_idle(Instant::now() - TTL);
        }
        tokio::time::pause();
        host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
        let worker = run(host.clone());
        tokio::pin!(worker);
        assert!(futures_util::poll!(&mut worker).is_pending());
        tokio::time::advance(Duration::from_secs(4)).await;
        assert!(futures_util::poll!(&mut worker).is_pending());
        host.connect_client("gui".into(), None);
        tokio::time::advance(Duration::from_secs(7)).await;
        assert!(futures_util::poll!(&mut worker).is_pending());
        assert_eq!(
            host.slots.borrow()["project"]
                .service
                .as_ref()
                .unwrap()
                .identity,
            service.identity
        );
        drop(ConnectionGuard {
            host: host.clone(),
            id: "gui".into(),
        });
        assert!(futures_util::poll!(&mut worker).is_pending());
        tokio::time::advance(Duration::from_secs(10)).await;
        tokio::time::resume();
        tokio::select! {
            _ = &mut worker => panic!("idle worker exited"),
            _ = async { while host.slots.borrow()["project"].state != "stopped" { tokio::task::yield_now().await; } } => (),
            _ = tokio::time::sleep(Duration::from_secs(2)) => panic!("idle stop did not settle"),
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn reconnect_invalidates_waiting_release_but_does_not_delay_explicit_project_stop() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let service = crate::server::tests::activation_recovery::cleaned_service(&host);
        let stop = || Stop {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            strategy: StopStrategy::IfIdle,
            suppress_scheduling: false,
            project_id: Some("project".into()),
            service_generation: Some(service.identity.generation.clone()),
        };
        tokio::time::pause();
        host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
        tokio::time::advance(RECONNECT_GRACE).await;
        let gate = host.gate("project").unwrap();
        let guard = gate.read().await;
        let automatic = stop();
        let request_id = automatic.request_id.clone();
        let waiting = host.stop_project_inner(automatic, host.release_deadline());
        tokio::pin!(waiting);
        assert!(futures_util::poll!(&mut waiting).is_pending());
        host.connect_client("gui".into(), None);
        host.disconnect_client("gui");
        drop(guard);
        assert!(waiting.await.is_err());
        assert!(host.receipt(&request_id).unwrap().is_none());
        assert_eq!(
            host.stop_project(stop()).await.unwrap()["state"],
            "completed"
        );
        assert!(host.reconnect_pending().is_some());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn release_preserves_another_client_and_stops_only_after_the_last_disconnect() {
        let root = tempfile::tempdir().unwrap();
        let (host, _lease) = locked_fixture(root.path());
        let host = Rc::new(host);
        host.slots.borrow_mut().clear();
        host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
        host.connect_client("other-client".into(), None);
        try_release(&host).await.unwrap();
        assert!(host.stop.borrow().is_none());
        host.disconnect_client("other-client");
        try_release(&host).await.unwrap();
        assert_eq!(host.stop.borrow().as_ref().unwrap()["state"], "completed");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn release_rechecks_after_scan_and_keeps_unknown_or_managed_demand() {
        let root = tempfile::tempdir().unwrap();
        let (mut h, _lease) = locked_fixture(root.path());
        h.stop_admission.managed = true;
        let mut host = Rc::new(h);
        host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
        assert_eq!(
            try_release(&host).await.unwrap(),
            "backgroundConnectionOrService"
        );
        Rc::get_mut(&mut host).unwrap().stop_admission.managed = false;
        // 调度需求由 Host 库给出。读不到序号时不能把未知需求当作空库。
        host.schedules
            .store()
            .unwrap()
            .borrow()
            .db
            .execute_batch("SAVEPOINT unreadable_demand; DELETE FROM meta WHERE key='global_seq';")
            .unwrap();
        assert!(host.schedules.store().unwrap().borrow().demand().is_err());
        assert_eq!(
            try_release(&host).await.unwrap(),
            "backgroundConnectionOrService"
        );
        assert!(host.stop.borrow().is_none());
        host.schedules
            .store()
            .unwrap()
            .borrow()
            .db
            .execute_batch("ROLLBACK TO unreadable_demand; RELEASE unreadable_demand;")
            .unwrap();
        assert!(!host.schedules.store().unwrap().borrow().demand().unwrap().1);
        host.slots.borrow_mut().clear();
        for withdraw in [true, false] {
            host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
            let guard = host.host_stop_gate.lock().await;
            let releasing = try_release(&host);
            tokio::pin!(releasing);
            assert!(futures_util::poll!(&mut releasing).is_pending());
            if withdraw {
                host.retain_for_gui().unwrap();
            } else {
                host.gateway.pending.set(1);
            }
            drop(guard);
            assert_ne!(releasing.await.unwrap(), "stopDispatched");
            assert!(host.stop.borrow().is_none());
        }
        host.gateway.pending.set(0);
        let path = host.home.join("host/remote-state.json");
        storage::write(&path, &json!({})).unwrap();
        assert!(try_release(&host).await.is_err());
        assert!(host.stop.borrow().is_none());
    }

    #[tokio::test(flavor = "current_thread")]
    async fn zero_peer_remote_direct_and_relay_keep_released_host_alive() {
        for config in [
            json!({"enabled":true,"directEnabled":false}),
            json!({"enabled":false,"directEnabled":true}),
            json!({"enabled":false,"directEnabled":false,"relayLocal":{"enabled":true}}),
        ] {
            let root = tempfile::tempdir().unwrap();
            let (mut h, _lease) = locked_fixture(root.path());
            Rc::get_mut(&mut h.registry).unwrap().vault =
                crate::vault::Vault::isolated_files(&h.home);
            h.remote.dispatch_async("remote.replace",json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":h.identity.generation,"sourceId":"source","expectedRevision":0,"config":config}),"fixture",&h.identity.generation,&h.registry,&[]).await.unwrap();
            let host = Rc::new(h);
            host.slots.borrow_mut().clear();
            host.dispatch("host.release", json!({"requestId":uuid::Uuid::new_v4().to_string(),"expectedGeneration":host.identity.generation})).await.unwrap();
            assert_eq!(try_release(&host).await.unwrap(), "remoteEnabled");
            assert!(host.stop.borrow().is_none());
        }
    }

    #[test]
    fn unknown_remote_demand_is_never_idle() {
        for config in [
            json!({}),
            json!({"enabled":false}),
            json!({"directEnabled":false}),
            json!({"enabled":0,"directEnabled":false}),
            json!({"enabled":false,"directEnabled":"bad"}),
            json!({"enabled":false,"directEnabled":false,"relayLocal":"bad"}),
            json!({"enabled":false,"directEnabled":false,"relayLocal":{}}),
            json!({"enabled":false,"directEnabled":false,"relayLocal":{"enabled":1}}),
        ] {
            assert!(remote_enabled(&config).is_err(), "{config}");
        }
        assert!(!remote_enabled(&json!({"enabled":false,"directEnabled":false})).unwrap());
    }

    #[tokio::test]
    async fn missing_scheduled_workspace_does_not_restart_the_ready_idle_window() {
        let root = tempfile::tempdir().unwrap();
        let host = schedules::tests::fixture(root.path());
        let registration = host.slots.borrow()["project"].registration.clone();
        storage::private_dir(&registration.data_dir).unwrap();
        storage::write(
            &registration.data_dir.join("service-workspace"),
            &registration.workspace,
        )
        .unwrap();
        super::super::task_catalog::tests::publish_daily(&registration.data_dir).await;
        host.cutover(&registration).unwrap();
        assert!(host.schedules.project_demand("project", false).unwrap());
        // 模拟就绪槽位的服务已释放锁，空闲巡检仍需完成原代的停机确认。
        let host = Rc::new(host);
        let id = Host::service_id(&registration);
        let directory = storage::registry(&host.home, &id).unwrap();
        storage::private_dir(&directory).unwrap();
        for name in ["service.lock", "owner.lock"] {
            storage::open_private(&registration.data_dir.join(name), true).unwrap();
        }
        let service: Service = serde_json::from_value(json!({
            "protocolVersion":1, "serviceId":id, "generation":uuid::Uuid::new_v4().to_string(),
            "workspace":registration.workspace, "dataDir":registration.data_dir,
            "configFingerprint":"fixture", "owner":host.owner(), "endpoint":"", "webUrl":"",
            "authFile":directory.join("auth.json"), "logFile":directory.join("host.log"),
            "hostPid":1, "corePid":1, "state":"ready"
        }))
        .unwrap();
        storage::write(&directory.join("service.json"), &service).unwrap();
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.state = "ready".into();
            slot.service = Some(service);
            assert!(!slot.idle.observe_idle(Instant::now() - TTL));
        }
        std::fs::remove_dir(&registration.workspace).unwrap();
        tokio::select! {
            _ = run(host.clone()) => panic!("idle loop exited"),
            _ = async {
                while host.slots.borrow()["project"].state != "stopped" {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            } => (),
            _ = tokio::time::sleep(Duration::from_secs(3)) => panic!("idle stop was not settled"),
        }
        assert!(host.slots.borrow()["project"].service.is_none());
        assert!(!host.schedules.suppressed("project"));
        std::fs::write(registration.data_dir.join("desktop/task-mode.json"), b"bad").unwrap();
        host.cutover(&registration).unwrap();
        assert!(!host.schedules.project_demand("project", true).unwrap());
    }

    #[test]
    fn hibernation_requires_continuous_observed_idle_and_resets_on_activity() {
        let mut window = IdleWindow::default();
        let start = Instant::now();
        assert!(!window.observe(true, start, TTL));
        assert!(!window.observe(true, start + TTL - Duration::from_secs(1), TTL));
        assert!(window.observe(true, start + TTL, TTL));
        assert!(!window.observe(false, start + TTL, TTL));
        assert!(!window.observe(true, start + TTL + Duration::from_secs(1), TTL));
        window.reset();
        assert!(!window.observe(true, start + TTL * 3, TTL));
        assert!(window.observe(true, start + TTL * 4, TTL));
    }

    #[test]
    fn transient_release_backoff_starts_at_200ms_and_caps_at_1600ms() {
        assert_eq!(transient_release_delay(0), Duration::from_millis(200));
        assert_eq!(transient_release_delay(1), Duration::from_millis(400));
        assert_eq!(transient_release_delay(2), Duration::from_millis(800));
        assert_eq!(transient_release_delay(3), Duration::from_millis(1600));
        assert_eq!(transient_release_delay(7), Duration::from_millis(1600));
    }

    #[tokio::test(flavor = "current_thread")]
    async fn release_unused_recovers_within_two_seconds_after_transient_busy_clears() {
        tokio::task::LocalSet::new()
            .run_until(async {
                let root = tempfile::tempdir().unwrap();
                let (host, _lease) = locked_fixture(root.path());
                let host = Rc::new(host);
                {
                    let mut slots = host.slots.borrow_mut();
                    let slot = slots.get_mut("project").unwrap();
                    slot.state = "starting".into();
                    slot.uncertain_start = true;
                }
                host.dispatch(
                    "host.release",
                    json!({
                        "requestId": uuid::Uuid::new_v4().to_string(),
                        "expectedGeneration": host.identity.generation,
                    }),
                )
                .await
                .unwrap();
                let worker = tokio::task::spawn_local(release_unused(host.clone()));
                tokio::time::sleep(Duration::from_millis(50)).await;
                assert!(host.stop.borrow().is_none());
                // Clear the transient blocker without sending host.changed() to verify the 200ms retry timer.
                host.slots.borrow_mut().clear();
                tokio::time::timeout(Duration::from_secs(2), host.exit.notified())
                    .await
                    .expect("release_unused should recover via short backoff without waiting 30s");
                assert_eq!(host.stop.borrow().as_ref().unwrap()["state"], "completed");
                worker.abort();
            })
            .await;
    }
}

#[cfg(test)]
#[tokio::test]
async fn deferred_demand_protects_release_activity_and_stop() -> Result<()> {
    use crate::journal::deferred::{
        Action,
        tests::{key, submit},
    };
    let root = tempfile::tempdir()?;
    let host = Rc::new(schedules::tests::fixture(root.path()));
    let k = key();
    host.journal.deferred(&k, submit("message")).await?;
    assert!(host.journal.deferred_demand(Some("project")));
    assert!(!host.journal.deferred_demand(Some("other")));
    assert!(background_demand(&host)?.is_some());
    assert!(!crate::activity::idle_allowed(
        &host.activity().await.projects[0]
    ));
    for strategy in [StopStrategy::IfIdle, StopStrategy::Cancel] {
        let stop = Stop {
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            strategy,
            suppress_scheduling: false,
            project_id: None,
            service_generation: None,
        };
        let expected = if matches!(strategy, StopStrategy::Cancel) {
            "completed"
        } else {
            "blocked"
        };
        let request = stop.request_id.clone();
        assert_eq!(host.stop_host(stop).await?["state"], expected);
        assert_eq!(host.receipt(&request)?.unwrap().receipt["state"], expected);
    }
    host.journal.deferred(&k, Action::Cancel).await?;
    assert!(!host.journal.deferred_demand(None));
    assert!(crate::activity::idle_allowed(
        &host.activity().await.projects[0]
    ));
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn if_idle_pauses_recovered_unknown_and_its_tail_but_fences_live_dispatch() -> Result<()> {
    use crate::journal::deferred::{
        Action::*,
        tests::{fence, key, submit},
    };
    let root = tempfile::tempdir()?;
    let mut host = schedules::tests::fixture(root.path());
    let k = key();
    let stored = host.journal.deferred(&k, submit("original")).await?;
    let claimed = host
        .journal
        .deferred(&k, Claim(stored.receipt_sequence))
        .await?;
    host.journal
        .deferred(&k, Dispatch(claimed.receipt_sequence, fence()))
        .await?;
    let stop = |strategy| Stop {
        request_id: uuid::Uuid::new_v4().to_string(),
        expected_generation: host.identity.generation.clone(),
        strategy,
        suppress_scheduling: true,
        project_id: None,
        service_generation: None,
    };
    assert_eq!(
        host.stop_host(stop(StopStrategy::Cancel)).await?["state"],
        "blocked"
    );
    assert_eq!(
        host.stop_host(stop(StopStrategy::IfIdle)).await?["state"],
        "blocked"
    );
    let tail = key();
    let seq = host
        .journal
        .deferred(&tail, submit("second"))
        .await?
        .receipt_sequence;
    host.journal = crate::journal::Journal::new(&host.home)?;
    assert!(!host.journal.deferred_demand(None));
    assert_eq!(
        host.stop_host(stop(StopStrategy::IfIdle)).await?["state"],
        "completed"
    );
    drop(host);
    let owner_exit = schedules::tests::fixture(root.path());
    owner_exit.stop_after_owner_exit().await?;
    assert_eq!(
        owner_exit.stop.borrow().as_ref().unwrap()["state"],
        "completed"
    );
    let restarted = &owner_exit.journal;
    assert!(restarted.deferred_heads(None).as_slice() == std::slice::from_ref(&k));
    assert!(restarted.deferred(&tail, Claim(seq)).await.is_err());
    assert!(!restarted.deferred_demand(None));
    let head = restarted.deferred(&k, Read).await?;
    let token = head.fence.unwrap().ownership_token;
    use crate::journal::deferred::{Completion, Phase, Target};
    restarted
        .deferred(
            &k,
            Finish(
                Completion::Dispatched(token),
                Phase::Accepted {
                    target: Target::TurnId("confirmed".into()),
                },
            ),
        )
        .await?;
    assert!(restarted.deferred_heads(None) == [tail]);
    assert!(restarted.deferred_demand(None));
    Ok(())
}

#[cfg(test)]
#[tokio::test]
async fn r2_project_stop_receipts_distinguish_admitting_and_stored() -> Result<()> {
    use crate::journal::deferred::tests::{key, submit};
    let root = tempfile::tempdir()?;
    let host = schedules::tests::fixture(root.path());
    let service = crate::server::tests::activation_recovery::cleaned_service(&host);
    let stop = async |strategy, expected: &str| -> Result<()> {
        let request_id = uuid::Uuid::new_v4().to_string();
        let receipt = host
            .stop_project(Stop {
                request_id: request_id.clone(),
                expected_generation: host.identity.generation.clone(),
                strategy,
                suppress_scheduling: false,
                project_id: Some("project".into()),
                service_generation: Some(service.identity.generation.clone()),
            })
            .await?;
        assert_eq!(receipt["state"], expected);
        assert_eq!(host.receipt(&request_id)?.unwrap().receipt, receipt);
        Ok(())
    };
    let k = key();
    host.journal.native_revision("project").await?;
    let (entered, release) = crate::journal::pause_next_write();
    let admission = host.journal.deferred(&k, submit("original"));
    let concurrent = async {
        entered.await?;
        let result = stop(StopStrategy::Cancel, "blocked").await;
        release.send(())?;
        result
    };
    let (stored, blocked) = tokio::join!(biased; admission, concurrent);
    stored?;
    blocked?;
    stop(StopStrategy::IfIdle, "blocked").await?;
    stop(StopStrategy::Cancel, "completed").await?;
    assert!(host.journal.deferred_demand(Some("project")));
    Ok(())
}
