//! Launch evidence for exact receipt reconciliation and offline legacy archives.
use super::*;
use areal_local_service::retirement::snapshot;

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
    storage::check_private_dir(&host.join("imports"))?;
    schedules::Schedules::verify_offline_idle(&host, &id.executable_version)?;
    let mut dispatches = Vec::new();
    let mut matched = false;
    let mut refused = false;
    for path in crate::records::list(&host.join("operations"))? {
        let op: Operation = crate::records::read(&path)?;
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
        let reg: ProjectRegistration = crate::records::read(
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
}
