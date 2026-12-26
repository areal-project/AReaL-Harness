//! 退役只影响持有原项目门的本次停止。审计记录不能作为下次放行的输入。
use super::*;
use areal_local_service::retirement::{RetirementLocks, snapshot};
use areal_protocol::service::Identity;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) enum Retirement {
    Verified,
    Blocked,
    Unconfirmed,
}
#[derive(Default)]
pub(super) struct Guards {
    pub(super) locks: RefCell<BTreeMap<String, RetirementLocks>>,
    audits: RefCell<Vec<Value>>,
}

impl Guards {
    pub(super) fn first(&self) -> Option<Value> {
        self.audits.borrow().first().cloned()
    }

    pub(super) fn references(&self) -> Value {
        Value::Array(
            self.audits
                .borrow()
                .iter()
                .map(|a| {
                    json!([
                        a["registration"]["projectId"],
                        a["requestId"],
                        a["operationDigest"]
                    ])
                })
                .collect(),
        )
    }

    pub(super) fn commit(&self, host: &Host) -> Result<()> {
        let records = self.audits.borrow();
        if records.is_empty() {
            return Ok(());
        }
        host.check_retirement_owner()?;
        for held in self.locks.borrow().values() {
            held.verify()?;
        }
        // 其他服务的停止可能耗时，提交前再次绑定原始派发，不能只依赖最初的内存副本。
        for audit in records.iter() {
            let id = audit["requestId"]
                .as_str()
                .context("missing retirement request")?;
            let op = host
                .receipt(id)?
                .ok_or_else(|| error("readError", "missing retirement request"))?;
            ensure!(
                storage::digest(&serde_json::to_vec(&op)?) == audit["operationDigest"],
                error("readError", "retirement request changed")
            );
        }
        ensure!(host.inventory()?.is_none(), "unexpected offline retirement");
        let dir = host.home.join("host/retirements");
        storage::private_dir(&dir)?;
        std::fs::File::open(host.home.join("host"))?.sync_all()?;
        // 多个判定以同一个 stopId 原子落盘，不暴露只写入部分目标的审计。
        let first = &records[0];
        let path = dir.join(format!(
            "{}.json",
            storage::digest(&serde_json::to_vec(&(
                &first["stopId"],
                &first["requestId"]
            ))?)
        ));
        if records.len() == 1 {
            storage::write(&path, first)?;
        } else {
            storage::write(
                &path,
                &json!({"stopId":first["stopId"],"retirements":*records}),
            )?;
        }
        for held in self.locks.borrow().values() {
            held.verify()?;
        }
        Ok(())
    }
}

impl Operation {
    pub(super) fn verify_new_service(&self, service: &Service) -> Result<()> {
        let previous: Option<Service> = serde_json::from_value(
            self.evidence
                .get("previousService")
                .context("missing previous service")?
                .clone(),
        )?;
        if let Some(old) = previous {
            ensure!(
                uuid::Uuid::parse_str(&old.identity.generation)?
                    != uuid::Uuid::parse_str(&service.identity.generation)?,
                "predecessor does not prove successor cleanup"
            );
        }
        Ok(())
    }

    fn launch_generation(&self, reg: &ProjectRegistration, pins: &Value) -> Result<&str> {
        let original = self.receipt["requestId"]
            .as_str()
            .context("missing dispatch ID")?;
        let e = &self.evidence;
        let handoff = &e["launchHandoff"];
        let generation = handoff["serviceGeneration"]
            .as_str()
            .context("missing generation")?;
        uuid::Uuid::parse_str(generation)?;
        let mut components: BTreeMap<String, String> =
            serde_json::from_value(e["components"].clone())?;
        ensure!(
            components.remove("model").is_some()
                && components.contains_key("runtime")
                && components.get("workspace")
                    == Some(&storage::digest(&serde_json::to_vec(&reg.workspace)?))
                && storage::digest(&serde_json::to_vec(&components)?) == e["fingerprint"]
                && handoff["requestId"] == original
                && handoff["owner"] == e["owner"]
                && handoff["serviceId"] == e["serviceId"]
                && handoff["fingerprint"] == e["fingerprint"]
                && handoff["pins"] == *pins,
            "unverified launch binding"
        );
        Ok(generation)
    }

    pub(super) fn historical_owner(
        &self,
        id: &HostIdentity,
        reg: &ProjectRegistration,
    ) -> Option<Owner> {
        let r = &self.receipt;
        let e = &self.evidence;
        let generation = r["generation"].as_str()?;
        let owner = Owner::Host {
            host_id: id.host_id.clone(),
            generation: generation.to_owned(),
        };
        (r["method"] == "project.ensure"
            && r["hostId"] == id.host_id
            && uuid::Uuid::parse_str(generation).ok()?
                != uuid::Uuid::parse_str(&id.generation).ok()?
            && r["version"] == VERSION
            && r["projectId"] == reg.project_id
            && ReceiptState::is(r, ReceiptState::AdmissionUnknown)
            && r.get("migration").is_none()
            && e.get("stage")
                .is_none_or(|stage| stage == "dispatchStarted")
            && e.get("previousService").is_some()
            && e["fingerprint"].as_str().is_some_and(|s| !s.is_empty())
            && e["schedulingIntentPending"] != true
            && e["owner"] == json!(owner)
            && e["serviceId"] == Host::service_id(reg)
            && e["registration"] == json!(reg))
        .then_some(owner)
    }
}

// 调用方在原项目的三把锁下核验。派发前的停止证明无法证明随后获准的启动已清理。
fn stopped_successor(
    id: &HostIdentity,
    op: &Operation,
    reg: &ProjectRegistration,
    dir: &std::path::Path,
) -> Result<Service> {
    let service: Service = storage::read(&dir.join("service.json"))?;
    op.verify_new_service(&service)?;
    storage::validate_service_directory(&service, &Host::service_id(reg))?;
    let Some(Owner::Host {
        host_id,
        generation,
    }) = &service.owner
    else {
        anyhow::bail!("unconfirmed successor owner");
    };
    let proof: storage::CleanupReceipt = storage::read(&dir.join("cleanup.json"))?;
    ensure!(
        host_id == &id.host_id
            && uuid::Uuid::parse_str(generation)?
                != uuid::Uuid::parse_str(
                    op.receipt["generation"]
                        .as_str()
                        .context("missing dispatch generation")?
                )?
            && service.identity.workspace == reg.workspace
            && service.identity.data_dir == reg.data_dir
            && service.state == State::Stopped
            && proof.version == VERSION
            && proof.identity == service.identity
            && proof.owner == service.owner
            && proof.cleanup_confirmed,
        "unconfirmed successor cleanup"
    );
    Ok(service)
}

// 只供已独占默认 Host 和全部项目锁的离线切换调用。拒绝回执只指出首个阻断项，
// 必须扫描整个操作目录，防止另一条本代派发或未结算的操作被遗漏。
pub(crate) fn verify_offline_dispatches(
    home: &std::path::Path,
    id: &HostIdentity,
    stop: &Value,
) -> Result<Vec<Value>> {
    let host = home.join("host");
    for name in ["operations", "projects", "imports"] {
        storage::check_private_dir(&host.join(name))?;
    }
    schedules::Schedules::verify_offline_idle(&host, &id.executable_version)?;
    let mut dispatches = Vec::new();
    let mut matched = false;
    let mut refused = false;
    for path in storage::json_records(&host.join("operations"), false)? {
        let op: Operation = storage::read(&path)?;
        let r = &op.receipt;
        let request = r["requestId"]
            .as_str()
            .context("missing operation identity")?;
        ensure!(
            wire::operation_path(home, request) == path,
            "foreign operation"
        );
        if r["requestId"] == stop["requestId"] {
            ensure!(
                r == stop && op.settled() && op.evidence["activeWork"] != true,
                "stop refusal changed"
            );
            refused = true;
        }
        if op.settled() {
            continue;
        }
        wire::request_id(request)?;
        let project = r["projectId"]
            .as_str()
            .context("unresolved Host operation")?;
        let reg: ProjectRegistration = storage::read(
            &host
                .join("projects")
                .join(format!("{}.json", storage::digest(project.as_bytes()))),
        )?;
        ensure!(
            op.historical_owner(id, &reg).is_some()
                && op.evidence["stage"] == "dispatchStarted"
                && !crate::workbench_cutover::unpublished_reserved(home, project)?,
            "unresolved project operation"
        );
        let instance = Host::service_id(&reg);
        let dir = storage::registry(home, &instance)?;
        storage::check_private_dir(&reg.data_dir)?;
        let pins = snapshot(&dir, &reg.data_dir, &reg.workspace)?;
        areal_local_service::retirement::verify_registry(
            &dir,
            Some((&instance, &reg.data_dir, &reg.workspace)),
        )?;
        let service = stopped_successor(id, &op, &reg, &dir)?;
        matched |= stop["blocker"]
            == json!({"projectId":project,"method":"project.ensure",
            "blockerRequestId":request,"generation":r["generation"],"stage":"dispatchStarted"});
        dispatches.push(
            json!({"requestId":request,"generation":r["generation"],"projectId":project,
            "operationDigest":storage::digest(&serde_json::to_vec(&op)?),"pins":pins,
            "serviceGeneration":service.identity.generation,"serviceOwner":service.owner}),
        );
    }
    ensure!(refused && matched, "unverified stop blocker");
    Ok(dispatches)
}

impl Host {
    pub(super) fn launch_handoff(&self, id: &str, generation: &str, grant: bool) -> Result<()> {
        let mut op = self.receipt(id)?.context("missing launch receipt")?;
        let evidence = &mut op.evidence;
        let reg: ProjectRegistration = serde_json::from_value(evidence["registration"].clone())?;
        let dir = storage::registry(&self.home, &Self::service_id(&reg))?;
        ensure!(
            op.receipt["generation"] == self.identity.generation
                && op.receipt["projectId"] == reg.project_id
                && evidence["stage"] == "dispatchStarted"
                && evidence["owner"] == json!(self.owner()),
            "launch owner changed"
        );
        // 不支持审计的旧目录仍允许正常启动，但缺少原 inode 永远不能据此退役。
        let pins = snapshot(&dir, &reg.data_dir, &reg.workspace).ok();
        let mut handoff = json!({"requestId":id,"serviceGeneration":generation,"owner":evidence["owner"],
            "serviceId":evidence["serviceId"],"fingerprint":evidence["fingerprint"],"pins":pins,"state":"ungranted"});
        if grant {
            ensure!(
                evidence["launchHandoff"] == handoff,
                "launch handoff changed"
            );
            handoff["state"] = json!("granted");
        } else {
            ensure!(
                evidence.get("launchHandoff").is_none(),
                "duplicate launch handoff"
            );
        }
        evidence["launchHandoff"] = handoff;
        self.write_operation(id, &op)
    }

    fn check_retirement_owner(&self) -> Result<()> {
        self.verify_retirement_owner()
            .map_err(|_| error("readError", "cannot verify Host lease or project registry"))
    }

    fn verify_retirement_owner(&self) -> Result<()> {
        let lease = self
            .recovery
            .lease
            .upgrade()
            .context("missing Host lease")?;
        storage::check_lock_identity(&lease, &self.home.join("host.lock"))?;
        // 启动曾隔离的损坏登记也可能指向同一数据目录，不能因其未进入 slots 就忽略。
        let projects = self.home.join("host/projects");
        storage::check_private_dir(&projects)?;
        for path in storage::json_records(&projects, false)? {
            let stored: ProjectRegistration = storage::read(&path)?;
            ensure!(
                self.record_path(&stored.project_id) == path
                    && self
                        .slots
                        .borrow()
                        .get(&stored.project_id)
                        .is_some_and(|s| s.registration == stored),
                "unverified project registration"
            );
        }
        Ok(())
    }

    // 派发后只允许原代、同一停止操作重新核验，且不能重放已提交的项目停止。
    pub(super) async fn resume_retirements_locked(
        &self,
        record: &Operation,
        stop: &str,
        strategy: StopStrategy,
        plan: &Guards,
    ) -> Result<bool> {
        if record.receipt["generation"] != self.identity.generation
            || record.receipt["hostId"] != self.identity.host_id
            || !self
                .stop
                .borrow()
                .as_ref()
                .is_some_and(|s| s["requestId"] == stop)
            || !all_projects_completed(&record.receipt)
        {
            return Ok(false);
        }
        let _active = self.stop_admission.begin();
        self.verify_stop_coverage()?;
        let ids: Vec<_> = self.slots.borrow().keys().cloned().collect();
        for id in ids {
            if self
                .find_pending_blocker(
                    &id,
                    stop,
                    PendingIntent::HostStopLocked(strategy, Some(plan)),
                )
                .await?
                .is_some()
            {
                return Ok(false);
            }
        }
        ensure!(
            plan.first().is_some() && plan.references() == record.evidence["retirementPending"],
            error("readError", "retirement targets changed")
        );
        plan.commit(self)?;
        Ok(true)
    }

    // 已发布的后续服务完成清理后，旧派发不再是本次停止目标。原操作仍为 UNKNOWN。
    pub(super) fn verify_superseded(
        &self,
        op: &Operation,
        reg: &ProjectRegistration,
        stop: &str,
        guards: Option<&Guards>,
    ) -> Result<Retirement> {
        if !self.retirement_allowed(op, reg, guards)? {
            return Ok(Retirement::Blocked);
        }
        Ok(self
            .verify_successor_locked(op, reg, stop, guards)
            .unwrap_or(Retirement::Blocked))
    }

    fn verify_successor_locked(
        &self,
        op: &Operation,
        reg: &ProjectRegistration,
        stop: &str,
        guards: Option<&Guards>,
    ) -> Result<Retirement> {
        let project = &reg.project_id;
        let r = &op.receipt;
        let e = &op.evidence;
        ensure!(
            self.stop_admission.stopping.get()
                && self.host_stop_gate.try_lock().is_err()
                && self.gate(project)?.try_write().is_err()
                && e["stage"] == "dispatchStarted"
                && !self.schedules.has_request(project)
                && !self.schedules.import_blocked(project),
            "unconfirmed superseded dispatch"
        );
        let instance = Self::service_id(reg);
        let dir = storage::registry(&self.home, &instance)?;
        let temporary = Guards::default();
        let mut held = guards.unwrap_or(&temporary).locks.borrow_mut();
        let locks = match held.entry(project.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(RetirementLocks::acquire_for_schedule(
                    &dir,
                    &reg.data_dir,
                    &reg.workspace,
                    &instance,
                )?)
            }
        };
        locks.verify()?;
        let service = stopped_successor(&self.identity, op, reg, &dir)?;
        if let Some(guards) = guards {
            guards.audits.borrow_mut().push(json!({
                "decision":"retiredForHostStop","stopId":stop,"hostId":self.identity.host_id,
                "requestId":r["requestId"],"digest":op.digest,"operationDigest":storage::digest(&serde_json::to_vec(op)?),
                "method":r["method"],"state":r["state"],"stage":e["stage"],"oldGeneration":r["generation"],
                "generation":self.identity.generation,"registration":reg,"serviceId":instance,
                "serviceGeneration":service.identity.generation,"serviceOwner":service.owner,"pins":locks.pins,
                "locks":{"start":"exclusive","service":"exclusive","owner":"exclusive"},"proof":"cleanup.json",
                "reason":"supersededHostGeneration","timestamp":SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis()
            }));
        }
        Ok(Retirement::Verified)
    }

    // 旧启动已获准，但清理发生在发布描述符之前。前任的停止记录只用于排除活进程，
    // 本次退出还须在清单三锁下核对获准代际自己的清理证明，不能据此结算原操作。
    pub(super) fn verify_unpublished_grant(
        &self,
        op: &Operation,
        reg: &ProjectRegistration,
    ) -> Result<()> {
        use areal_local_service::retirement::{process_gone, verify_registry};
        let e = &op.evidence;
        let project = &reg.project_id;
        ensure!(
            op.historical_owner(&self.identity, reg).is_some()
                && e["stage"] == "dispatchStarted"
                && e["launchHandoff"]["state"] == "granted"
                && e.get("continuousLaunch").is_none()
                && e.get("restartRequestId").is_none()
                && !self.schedules.has_request(project)
                && !self.schedules.import_blocked(project)
        );
        wire::request_id(
            op.receipt["requestId"]
                .as_str()
                .context("missing dispatch ID")?,
        )?;
        let _locks = self
            .offline_project(project)
            .context("project still owned")?;
        let instance = Self::service_id(reg);
        let dir = storage::registry(&self.home, &instance)?;
        let pins = snapshot(&dir, &reg.data_dir, &reg.workspace)?;
        let generation = op.launch_generation(reg, &pins)?;
        let previous: Service = storage::read(&dir.join("service.json"))?;
        storage::validate_service_directory(&previous, &instance)?;
        ensure!(
            json!(previous) == e["previousService"]
                && previous.state == State::Stopped
                && matches!(&previous.owner, Some(Owner::Host{host_id, ..}) if host_id == &self.identity.host_id)
                && previous.identity.generation != generation
                && process_gone(previous.host_pid)
                && process_gone(previous.core_pid)
        );
        verify_registry(&dir, Some((&instance, &reg.data_dir, &reg.workspace)))?;
        let proof: storage::CleanupReceipt = storage::read(&dir.join("cleanup.json"))?;
        ensure!(
            proof.version == VERSION
                && proof.cleanup_confirmed
                && proof.identity.protocol_version == VERSION
                && proof.identity.generation == generation
                && proof.identity.service_id == instance
                && proof.identity.data_dir == reg.data_dir
                && proof.identity.workspace == reg.workspace
                && e["fingerprint"] == proof.identity.config_fingerprint
                && e["owner"] == json!(proof.owner)
                && e["components"] == json!(proof.components)
                && pins == snapshot(&dir, &reg.data_dir, &reg.workspace)?
        );
        Ok(())
    }

    pub(super) fn verify_missing(
        &self,
        op: &Operation,
        reg: &ProjectRegistration,
        stop: &str,
        guards: Option<&Guards>,
    ) -> Result<Retirement> {
        if !self.retirement_allowed(op, reg, guards)? {
            return Ok(Retirement::Blocked);
        }
        Ok(self
            .verify_launch_proof(op, reg, stop, guards)
            .unwrap_or(Retirement::Blocked))
    }

    // 全局所有权和登记异常须透传，只有项目自身的证明不足才按该项目阻断。
    fn retirement_allowed(
        &self,
        op: &Operation,
        reg: &ProjectRegistration,
        guards: Option<&Guards>,
    ) -> Result<bool> {
        self.check_retirement_owner()?;
        if self
            .registry
            .unpublished_reserved(&reg.project_id)
            .map_err(|_| error("readError", "cannot verify registry reservation"))?
        {
            return Ok(false);
        }
        if guards.is_some() {
            let id = op.receipt["requestId"]
                .as_str()
                .context("missing dispatch ID")?;
            let latest = self
                .receipt(id)?
                .ok_or_else(|| error("readError", "missing original dispatch"))?;
            ensure!(
                latest.digest == op.digest
                    && latest.receipt == op.receipt
                    && latest.evidence == op.evidence,
                error("readError", "dispatch changed")
            );
        }
        Ok(true)
    }

    fn verify_launch_proof(
        &self,
        op: &Operation,
        reg: &ProjectRegistration,
        stop: &str,
        guards: Option<&Guards>,
    ) -> Result<Retirement> {
        let r = &op.receipt;
        let e = &op.evidence;
        let project = &reg.project_id;
        let original = r["requestId"].as_str().context("missing dispatch ID")?;
        wire::request_id(original)?;
        let dir = storage::registry(&self.home, &Self::service_id(reg))?;
        ensure!(
            self.stop_admission.stopping.get()
                && self.host_stop_gate.try_lock().is_err()
                && self.gate(project)?.try_write().is_err()
                && self.identity.generation != r["generation"]
                && e["stage"] == "dispatchStarted"
                && e["previousService"].is_null()
                && e.get("restartRequestId").is_none()
                && !self.schedules.has_request(project)
                && !self.schedules.import_blocked(project),
            "launch still pending"
        );
        {
            let slots = self.slots.borrow();
            let slot = &slots[project];
            ensure!(
                slot.lifetime.is_none()
                    && slot.live_idle_stop.is_none()
                    && slot.migration.is_none()
                    && slot.service.is_none()
                    && !matches!(slot.state.as_str(), "running" | "draining"),
                "project still owned"
            );
            for (_, other) in slots.iter().filter(|(id, _)| *id != project) {
                ensure!(
                    other.registration.data_dir != reg.data_dir
                        && other.registration.workspace != reg.workspace
                        && other.registration.workspace.canonicalize().ok().as_ref()
                            != Some(&reg.workspace)
                        && storage::canonical_pending(&other.registration.data_dir)
                            .is_ok_and(|p| p != reg.data_dir),
                    "ambiguous project alias"
                );
            }
        }
        let temporary = Guards::default();
        let plan = guards.unwrap_or(&temporary);
        let mut held = plan.locks.borrow_mut();
        let locks = match held.entry(project.clone()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => entry.insert(
                RetirementLocks::acquire(&dir, &reg.data_dir, &reg.workspace)?,
            ),
        };
        locks.verify()?;
        let handoff = &e["launchHandoff"];
        if handoff.is_null() {
            return Ok(Retirement::Unconfirmed);
        }
        let generation = op.launch_generation(reg, &locks.pins)?;
        let proof = match handoff["state"].as_str() {
            Some("ungranted") => {
                ensure!(
                    storage::read_optional::<Value>(&dir.join("cleanup.json"))?.is_none()
                        && storage::read_optional::<Value>(&dir.join("crash.json"))?.is_none()
                        && storage::read_optional::<Value>(&dir.join("components.json"))?.is_none(),
                    "unexpected service publication"
                );
                ensure!(
                    storage::read_optional::<Value>(&dir.join("startup-cleanup.json"))?.is_none(),
                    "unexpected service publication"
                );
                "launchHandoff.ungranted".to_owned()
            }
            Some("granted") => {
                let identity = Identity {
                    protocol_version: VERSION,
                    service_id: Self::service_id(reg),
                    generation: generation.into(),
                    data_dir: reg.data_dir.clone(),
                    workspace: reg.workspace.clone(),
                    config_fingerprint: e["fingerprint"].as_str().unwrap().into(),
                };
                let matches = |proof: &storage::CleanupReceipt| {
                    proof.version == VERSION
                        && proof.cleanup_confirmed
                        && proof.identity == identity
                        && json!(proof.owner) == e["owner"]
                        && json!(proof.components) == e["components"]
                };
                let cleanup =
                    storage::read_optional::<storage::CleanupReceipt>(&dir.join("cleanup.json"))?;
                let crash =
                    storage::read_optional::<storage::CrashReceipt>(&dir.join("crash.json"))?;
                let startup = storage::read_optional::<storage::StartupCleanup>(
                    &dir.join("startup-cleanup.json"),
                )?;
                let cleanup_valid = cleanup.as_ref().is_some_and(matches);
                let crash_valid = crash.as_ref().is_some_and(|p| {
                    p.unexpected_core_exit
                        && matches(&storage::CleanupReceipt {
                            version: p.version,
                            identity: p.identity.clone(),
                            owner: p.owner.clone(),
                            components: p.components.clone(),
                            cleanup_confirmed: p.cleanup_confirmed,
                        })
                });
                if cleanup.as_ref().is_some_and(|p| !matches(p))
                    || crash.as_ref().is_some_and(|p| {
                        !p.unexpected_core_exit
                            || !matches(&storage::CleanupReceipt {
                                version: p.version,
                                identity: p.identity.clone(),
                                owner: p.owner.clone(),
                                components: p.components.clone(),
                                cleanup_confirmed: p.cleanup_confirmed,
                            })
                    })
                    || (!cleanup_valid
                        && !crash_valid
                        && startup.as_ref().is_some_and(|p| {
                            p.version != VERSION
                                || p.request_id != original
                                || !p.child_exit_confirmed
                                || !p.cleanup_confirmed
                                || p.identity != identity
                                || json!(p.owner) != e["owner"]
                                || json!(p.components) != e["components"]
                        }))
                {
                    return Ok(Retirement::Unconfirmed);
                }
                if let Some(published) =
                    storage::read_optional::<Value>(&dir.join("components.json"))?
                {
                    ensure!(published == e["components"], "published components changed");
                }
                if cleanup.is_some() {
                    "cleanup.json".to_owned()
                } else if crash.is_some() {
                    "crash.json".to_owned()
                } else if startup.is_some() {
                    "startup-cleanup.json".to_owned()
                } else if let Some(path) = confirmed_stop(&dir, &identity, e)? {
                    path
                } else {
                    return Ok(Retirement::Unconfirmed);
                }
            }
            _ => return Ok(Retirement::Unconfirmed),
        };
        if let Some(guards) = guards {
            let audit = json!({"decision":"retiredForHostStop","stopId":stop,"hostId":self.identity.host_id,
                "requestId":original,"digest":op.digest,"operationDigest":storage::digest(&serde_json::to_vec(op)?),"method":r["method"],"state":r["state"],"stage":e["stage"],
                "oldGeneration":r["generation"],"generation":self.identity.generation,"registration":reg,"serviceId":e["serviceId"],
                "serviceGeneration":generation,"fingerprint":e["fingerprint"],"pins":locks.pins,
                "locks":{"start":"exclusive","service":"exclusive","owner":"exclusive"},"proof":proof,
                "reason":"missingServiceDescriptor","timestamp":SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis()});
            locks.verify()?;
            guards.audits.borrow_mut().push(audit);
        }
        Ok(Retirement::Verified)
    }
}

// 旧停止回执没有组件表。只有同目录组件和原始派发完全一致时，才可使用对应代际的完整回执。
fn confirmed_stop(
    dir: &std::path::Path,
    identity: &Identity,
    evidence: &Value,
) -> Result<Option<String>> {
    let operations = dir.join("operations");
    if !operations.try_exists()?
        || storage::read_optional::<Value>(&dir.join("components.json"))?.as_ref()
            != Some(&evidence["components"])
    {
        return Ok(None);
    }
    storage::check_private_dir(&operations)?;
    let mut proof = None;
    for path in storage::json_records(&operations, false)? {
        let record: storage::StopReceipt = storage::read(&path)?;
        let stop = record.operation;
        ensure!(
            stop.version == VERSION
                && stop.service_id == record.service.identity.service_id
                && stop.generation == record.service.identity.generation
                && storage::stop_receipt_path(dir, &stop.request_id)? == path,
            "invalid stop evidence"
        );
        if record.service.identity == *identity
            && json!(record.service.owner) == evidence["owner"]
            && stop.state == StopOperationState::Completed
            && record.cleanup_confirmed
        {
            ensure!(proof.is_none(), "ambiguous cleanup");
            proof = Some(format!(
                "operations/{}",
                path.file_name().unwrap().to_string_lossy()
            ));
        }
    }
    Ok(proof)
}
