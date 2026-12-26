//! 受理只绑定原请求。只有写入派发证据后，服务端才可能收到有副作用的操作。
use super::retirement::{Guards, Retirement};
use super::*;

pub(super) fn stop_projection(
    method: &str,
    negotiated: bool,
    result: Result<Value>,
) -> Result<Value> {
    let value = result?;
    if !negotiated {
        // 老客户端把预检拒绝当作本次未受理。只兼容这个投影，磁盘仍保留拒绝，禁止换参复用。
        if method == "host.stop" && value["blocker"].is_object() {
            return Err(error(
                "admissionUnknown",
                value["message"]
                    .as_str()
                    .unwrap_or("unresolved project operation"),
            ));
        }
        if method == "host.operation" && value["operation"]["blocker"].is_object() {
            return Ok(json!({"operation":null}));
        }
    }
    Ok(value)
}

impl Host {
    pub(super) fn mark_ensure_dispatch(&self, input: &Ensure, target: Value) -> Result<()> {
        let mut op = self
            .receipt(&input.request_id)?
            .context("missing activation receipt")?;
        ensure!(
            op.receipt["requestId"] == input.request_id
                && op.receipt["projectId"] == input.project_id
                && op.receipt["generation"] == self.identity.generation
                && op.receipt["hostId"] == self.identity.host_id
                && op.receipt["method"] == "project.ensure"
                && ReceiptState::is(&op.receipt, ReceiptState::AcceptedPending),
            "activation owner changed before dispatch"
        );
        if op.evidence["stage"] == "dispatchStarted" {
            ensure!(
                op.evidence["serviceId"] == target["serviceId"]
                    && op.evidence["owner"] == target["owner"],
                "activation target changed"
            );
            return Ok(());
        }
        ensure!(
            op.evidence["stage"] == "preparing" && op.evidence["schedulingIntentPending"] != true,
            "activation preparation incomplete"
        );
        ensure!(
            target["owner"] == json!(self.owner())
                && target["registration"]["projectId"] == input.project_id
                && target["serviceId"].is_string()
                && target["fingerprint"].is_string()
                && target.get("previousService").is_some(),
            "missing activation target identity"
        );
        op.evidence
            .as_object_mut()
            .context("invalid activation evidence")?
            .extend(
                target
                    .as_object()
                    .context("invalid activation target")?
                    .clone(),
            );
        op.evidence["stage"] = json!("dispatchStarted");
        self.write_operation(&input.request_id, &op)
    }

    // 自动重启的 ifIdle 排空也可能得到明确拒绝。只有原停机子请求的权威回执能证明未进入新代启动。
    pub(super) fn restart_refused(&self, receipt: &Value, evidence: &Value) -> bool {
        let Some(request) = evidence["restartRequestId"].as_str() else {
            return false;
        };
        let Ok(previous) = serde_json::from_value::<Service>(evidence["previousService"].clone())
        else {
            return false;
        };
        let Some(Owner::Host {
            host_id,
            generation,
        }) = &previous.owner
        else {
            return false;
        };
        let Some(project) = receipt["projectId"].as_str() else {
            return false;
        };
        let slots = self.slots.borrow();
        let Some(slot) = slots.get(project) else {
            return false;
        };
        let identity = &previous.identity;
        if receipt["method"] != "project.ensure"
            || evidence["stage"] != "dispatchStarted"
            || receipt["generation"] != *generation
            || receipt["hostId"] != *host_id
            || host_id != &self.identity.host_id
            || evidence["owner"] != json!(previous.owner)
            || evidence["serviceId"] != identity.service_id
            || slot.registration.workspace != identity.workspace
            || slot.registration.data_dir != identity.data_dir
            || Self::service_id(&slot.registration) != identity.service_id
            || evidence["registration"] != json!(slot.registration)
        {
            return false;
        }
        let Ok(directory) = storage::registry(&self.home, &identity.service_id) else {
            return false;
        };
        // read_stop_receipt 同时核对原停机子请求 ID。缺失、损坏、迟到的其他代或未决回执均不能放行。
        let Ok(Some(proof)) = storage::read_stop_receipt(&directory, request) else {
            return false;
        };
        proof.operation.version == areal_protocol::service::VERSION
            && !proof.cleanup_confirmed
            && !proof.operation.cancel
            && proof.operation.state == StopOperationState::Blocked
            && proof.operation.service_id == identity.service_id
            && proof.operation.generation == identity.generation
            && proof.service.identity == previous.identity
            && proof.service.owner == previous.owner
    }

    fn inactive_registration(&self, project: &str) -> Option<ProjectRegistration> {
        let registration = {
            let slots = self.slots.borrow();
            let slot = slots.get(project)?;
            if slot.writer.is_some()
                || slot.uncertain_start
                || slot.live_ensure.is_some()
                || matches!(slot.state.as_str(), "starting" | "stopping" | "ready")
                || slot
                    .service
                    .as_ref()
                    .is_some_and(|s| s.state != State::Stopped)
                || slot
                    .migration
                    .as_ref()
                    .is_some_and(|m| m["phase"] == "draining")
            {
                return None;
            }
            slot.registration.clone()
        };
        Some(registration)
    }

    async fn retired_service(&self, project: &str) -> Option<Service> {
        let registration = self.inactive_registration(project)?;
        let instance = Self::service_id(&registration);
        let directory = storage::registry(&self.home, &instance).ok()?;
        let start = directory.join("start.lock");
        let guard = storage::open_private(&start, true).ok()?;
        fs2::FileExt::try_lock_shared(&guard).ok()?;
        storage::check_lock_identity(&guard, &start).ok()?;
        let stored: Service = storage::read(&directory.join("service.json")).ok()?;
        let Some(Owner::Host {
            host_id,
            generation,
        }) = &stored.owner
        else {
            return None;
        };
        if stored.state != State::Stopped
            || stored.identity.workspace != registration.workspace
            || stored.identity.data_dir != registration.data_dir
            || host_id != &self.identity.host_id
            || uuid::Uuid::parse_str(generation).is_err()
            || stored.identity.service_id != instance
            || storage::project_locks(&registration.data_dir).ok()? != storage::ProjectLocks::Free
        {
            return None;
        }
        let service = areal_local_service::status(&self.home, &instance)
            .await
            .ok()?;
        if stored.identity != service.identity
            || stored.owner != service.owner
            || service.state != State::Stopped
        {
            return None;
        }
        self.cleanup_proof(&service).await.ok()?;
        Some(service)
    }

    async fn prior_workspace_rejection(&self, op: &Operation, project: &str, id: &str) -> bool {
        let r = &op.receipt;
        // v1 的普通无输入启动，在迁移、重配和拉起前必先写 serviceId。缺字段、
        // 其他参数形状或仅目录消失均不足以否定原派发。
        if op.evidence != Value::Null
            || r["version"] != VERSION
            || r["hostId"] != self.identity.host_id
            || r["generation"] == self.identity.generation
            || !ReceiptState::is(r, ReceiptState::AdmissionUnknown)
            || self.schedules.pending_request(project, id)
            || r.as_object().is_none_or(|fields| {
                fields.keys().any(|key| {
                    !matches!(
                        key.as_str(),
                        "version"
                            | "requestId"
                            | "projectId"
                            | "method"
                            | "hostId"
                            | "generation"
                            | "state"
                            | "error"
                    )
                })
            })
            || r["error"]["code"] != "internalError"
            || r["error"]["message"] != std::io::Error::from_raw_os_error(libc::ENOENT).to_string()
            || r["generation"]
                .as_str()
                .is_none_or(|g| uuid::Uuid::parse_str(g).is_err())
        {
            return false;
        }
        let params = json!({"requestId":id,"expectedGeneration":r["generation"],"projectId":project,"launchInputs":null,"noAutoRestart":false});
        let bound = json!({"method":"project.ensure","params":params});
        // serde 对缺失的 evidence 也会填 null，只有旧写入器显式写入的 null 才能作为证据。
        if op.digest != storage::digest(bound.to_string().as_bytes())
            || !storage::read::<Value>(&wire::operation_path(&self.home, id))
                .is_ok_and(|disk| disk.get("evidence") == Some(&Value::Null))
        {
            return false;
        }
        let Some(service) = self.retired_service(project).await else {
            return false;
        };
        let Some(Owner::Host { generation, .. }) = &service.owner else {
            return false;
        };
        generation != &r["generation"]
            && generation != &self.identity.generation
            && matches!(service.identity.workspace.canonicalize(), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
    }

    // 外层查询持有读锁，激活和停止直接复用写锁。锁内不再尝试获取项目门。
    pub(super) fn verified_startup_cleanup(
        &self,
        record: &Operation,
        project: &str,
    ) -> Result<bool> {
        // 证明文件属于本地不可信边界。损坏、替换、权限错误或工作区消失时
        // 只能保持 admissionUnknown，不能把本地错误升级成 Host 内部失败。
        self.verified_startup_cleanup_inner(record, project)
            .or(Ok(false))
    }

    fn verified_startup_cleanup_inner(&self, record: &Operation, project: &str) -> Result<bool> {
        if record.receipt["method"] != "project.ensure"
            || record.receipt["projectId"] != project
            || record.receipt["hostId"] != self.identity.host_id
            || record.evidence["stage"] != "dispatchStarted"
            || record.evidence["launchHandoff"]["state"] != "granted"
        {
            return Ok(false);
        }
        let Some(Owner::Host {
            host_id,
            generation,
        }) = serde_json::from_value(record.evidence["owner"].clone()).ok()
        else {
            return Ok(false);
        };
        if host_id != self.identity.host_id
            || record.receipt["generation"] != generation
            || record.receipt["hostId"] != host_id
        {
            return Ok(false);
        }
        let registration: ProjectRegistration =
            serde_json::from_value(record.evidence["registration"].clone())?;
        if registration.project_id != project
            || self
                .slots
                .borrow()
                .get(project)
                .is_none_or(|slot| slot.registration != registration)
            || record.evidence["serviceId"] != Self::service_id(&registration)
        {
            return Ok(false);
        }
        let instance = Self::service_id(&registration);
        let dir = storage::registry(&self.home, &instance)?;
        let Some(proof) =
            storage::read_optional::<storage::StartupCleanup>(&dir.join("startup-cleanup.json"))?
        else {
            return Ok(false);
        };
        let Some(generation) = record.evidence["launchHandoff"]["serviceGeneration"].as_str()
        else {
            return Ok(false);
        };
        if uuid::Uuid::parse_str(generation).is_err()
            || record.evidence["launchHandoff"]["requestId"] != record.receipt["requestId"]
            || record.evidence["launchHandoff"]["serviceId"] != instance
            || record.evidence["launchHandoff"]["owner"] != record.evidence["owner"]
            || record.evidence["launchHandoff"]["fingerprint"] != record.evidence["fingerprint"]
            || record.evidence["launchHandoff"]["pins"]
                != areal_local_service::retirement::snapshot(
                    &dir,
                    &registration.data_dir,
                    &registration.workspace,
                )?
        {
            return Ok(false);
        }
        if dir.join("service.json").try_exists()? {
            let previous: Option<Service> =
                serde_json::from_value(record.evidence["previousService"].clone()).ok();
            let Some(previous) = previous.filter(|service| service.state == State::Stopped) else {
                return Ok(false);
            };
            let stored: Service = storage::read(&dir.join("service.json"))?;
            if stored.identity != previous.identity
                || stored.owner != previous.owner
                || stored.state != State::Stopped
                || !storage::available(&dir.join("start.lock"))?
            {
                return Ok(false);
            }
        } else if dir.join("components.json").try_exists()?
            || dir.join("cleanup.json").try_exists()?
            || dir.join("crash.json").try_exists()?
        {
            return Ok(false);
        }
        Ok(proof.version == VERSION
            && record.receipt["requestId"]
                .as_str()
                .is_some_and(|request| proof.request_id == request)
            && proof.identity.protocol_version == VERSION
            && proof.identity.service_id == instance
            && proof.identity.generation == generation
            && proof.identity.workspace == registration.workspace
            && proof.identity.data_dir == registration.data_dir
            && record.evidence["fingerprint"]
                .as_str()
                .is_some_and(|fingerprint| proof.identity.config_fingerprint == fingerprint)
            && proof
                .owner
                .as_ref()
                .is_some_and(|owner| json!(owner) == record.evidence["owner"])
            && json!(proof.components) == record.evidence["components"]
            && proof.child_exit_confirmed
            && proof.cleanup_confirmed
            && storage::available(&registration.data_dir.join("service.lock"))?
            && storage::store_available(&registration.data_dir)?
            && storage::available(&dir.join("start.lock"))?)
    }

    pub(super) async fn reconcile_ensure_locked(
        &self,
        id: &str,
        record: &mut Operation,
    ) -> Result<()> {
        let Some(project) = record.receipt["projectId"].as_str().map(str::to_owned) else {
            return Ok(());
        };
        if record.receipt["requestId"] != id
            || record.receipt["method"] != "project.ensure"
            || !self.slots.borrow().contains_key(&project)
            || record.evidence["schedulingIntentPending"] == true
        {
            return Ok(());
        }
        if matches!(
            ReceiptState::of(&record.receipt),
            Some(ReceiptState::AcceptedPending | ReceiptState::AdmissionUnknown)
        ) {
            if self.verified_startup_cleanup(record, &project)? {
                record.receipt["state"] = json!(ReceiptState::Blocked);
                record.receipt["error"] = json!({
                    "code":"activationInterrupted",
                    "message":"launcher failed before service publication; child cleanup is confirmed"
                });
                self.save(id, &record.digest, &record.receipt)?;
                return Ok(());
            }
            let preparing = record.evidence["stage"] == "preparing"
                && record.receipt["hostId"] == self.identity.host_id
                && record.receipt["version"] == VERSION
                && record.receipt.get("migration").is_none()
                && record.evidence.get("serviceId").is_none()
                && record.evidence.get("owner").is_none()
                && record.evidence.get("previousService").is_none();
            let missing = self.prior_workspace_rejection(record, &project, id).await;
            if preparing || missing {
                record.receipt["state"] = json!(ReceiptState::Blocked);
                record.receipt["error"] = if missing {
                    json!({"code":"workspaceMissing","message":"registered workspace is missing"})
                } else {
                    json!({"code":"activationInterrupted","message":"activation ended before service dispatch"})
                };
                self.save(id, &record.digest, &record.receipt)?;
                return Ok(());
            }
            if record.evidence["stage"] == "dispatchStarted" {
                if self.restart_refused(&record.receipt, &record.evidence) {
                    record.receipt["state"] = json!(ReceiptState::Blocked);
                    record.receipt["error"] = json!({"code":"activationInterrupted","message":"Original service rejected the automatic restart"});
                    self.save(id, &record.digest, &record.receipt)?;
                    return Ok(());
                }
                if ReceiptState::is(&record.receipt, ReceiptState::AcceptedPending) {
                    record.receipt["state"] = json!(ReceiptState::AdmissionUnknown);
                    self.save(id, &record.digest, &record.receipt)?;
                }
                if record.evidence["owner"]
                    != json!({"kind":"host","hostId":record.receipt["hostId"],"generation":record.receipt["generation"]})
                    || record.receipt["hostId"] != self.identity.host_id
                {
                    return Ok(());
                }
            }
            if record
                .evidence
                .get("stage")
                .is_none_or(|stage| stage == "dispatchStarted")
                && let Some(instance) = record.evidence["serviceId"].as_str()
                && let Ok(directory) = storage::registry(&self.home, instance)
                && directory.join("service.json").try_exists()?
                && storage::available(&directory.join("start.lock"))?
                && let Ok(service) = areal_local_service::status(&self.home, instance).await
            {
                let expected_owner: Owner =
                    serde_json::from_value(record.evidence["owner"].clone())?;
                let registration: ProjectRegistration =
                    serde_json::from_value(record.evidence["registration"].clone())?;
                if registration.project_id == project
                    && Self::service_id(&registration) == instance
                    && self
                        .slots
                        .borrow()
                        .get(&project)
                        .is_some_and(|s| s.registration == registration)
                    && service.owner.as_ref() == Some(&expected_owner)
                    && service.identity.workspace == registration.workspace
                    && service.identity.data_dir == registration.data_dir
                {
                    let previous: Option<Service> = record
                        .evidence
                        .get("previousService")
                        .cloned()
                        .map(serde_json::from_value)
                        .transpose()?
                        .flatten();
                    let fingerprint_matches = service.identity.config_fingerprint
                        == record.evidence["fingerprint"].as_str().unwrap_or("");
                    let new_generation = fingerprint_matches
                        && record.evidence.get("previousService").is_some()
                        && previous.as_ref().is_none_or(|old| {
                            old.identity.generation != service.identity.generation
                        });
                    let previous_ready = previous.as_ref().is_some_and(|old| {
                        old.state == State::Ready
                            && old.identity == service.identity
                            && old.owner == service.owner
                    });
                    let configuration_matches = record.evidence.get("components").is_some()
                        && storage::read_optional::<Value>(
                            &storage::registry(&self.home, instance)?.join("components.json"),
                        )?
                        .as_ref()
                            == record.evidence.get("components");
                    if service.state == State::Ready
                        && fingerprint_matches
                        && configuration_matches
                        && (new_generation || previous_ready)
                    {
                        record.receipt["state"] = json!(ReceiptState::Completed);
                        record.receipt["result"] = serde_json::to_value(OpenResult {
                            project: ProjectStatus {
                                uses_shared_model_config: self
                                    .project_uses_shared_config(&registration),
                                schedule_activation_suppressed: self
                                    .schedules
                                    .suppressed(&registration.project_id),
                                schedule_activation_error: self
                                    .schedules
                                    .error(&registration.project_id),
                                registration,
                                state: "ready".into(),
                                service: Some(service.clone()),
                                migration: None,
                            },
                            service: Some(service),
                        })?;
                        self.save(id, &record.digest, &record.receipt)?;
                    } else if service.state == State::Stopped
                        // 旧代按原描述符（含原配置）核实清理。重配未完成时它不会带上新配置摘要。
                        && (new_generation || previous_ready)
                        && self.cleanup_proof(&service).await.is_ok()
                    {
                        record.receipt["state"] = json!(ReceiptState::Blocked);
                        record.receipt["error"] = json!({"code":"activationInterrupted","message":"Original generation cleanup is confirmed; explicit activation may start a new request"});
                        self.save(id, &record.digest, &record.receipt)?;
                    }
                }
            }
        }
        self.reconcile_migration_locked(id, record).await
    }

    // 跳过的是本次退出目标，不给历史请求补造成功或拒绝。无目标证据的未知启动不能走这条路径。
    pub(super) async fn inactive_ensure(
        &self,
        project: &str,
        op: &Operation,
        stop: &str,
        guards: Option<&Guards>,
    ) -> Result<Retirement> {
        let r = &op.receipt;
        if r["method"] != "project.ensure"
            || r["hostId"] != self.identity.host_id
            || r["generation"] == self.identity.generation
            || r["version"] != VERSION
            || r["projectId"] != project
            || !ReceiptState::is(r, ReceiptState::AdmissionUnknown)
            || r.get("migration").is_some()
            || op
                .evidence
                .get("stage")
                .is_some_and(|stage| stage != "dispatchStarted")
            || op.evidence.get("previousService").is_none()
            || op.evidence["fingerprint"]
                .as_str()
                .is_none_or(str::is_empty)
            || op.evidence["schedulingIntentPending"] == true
            || !op.evidence["serviceId"].is_string()
        {
            return Ok(Retirement::Blocked);
        }
        let Some(registration) = self.inactive_registration(project) else {
            return Ok(Retirement::Blocked);
        };
        let instance = Self::service_id(&registration);
        let Some(generation) = r["generation"].as_str() else {
            return Ok(Retirement::Blocked);
        };
        let expected = Owner::Host {
            host_id: self.identity.host_id.clone(),
            generation: generation.into(),
        };
        if uuid::Uuid::parse_str(generation).is_err()
            || op.evidence["owner"] != json!(expected)
            || op.evidence["serviceId"] != instance
            || op.evidence["registration"] != json!(registration)
        {
            return Ok(Retirement::Blocked);
        }
        let Ok(directory) = storage::registry(&self.home, &instance) else {
            return Ok(Retirement::Blocked);
        };
        match std::fs::symlink_metadata(directory.join("service.json")) {
            Ok(meta) if meta.is_file() => {
                // 同一项目的第二条旧派发不能重入本次停止已独占的 start.lock。
                if !guards.is_some_and(|plan| plan.locks.borrow().contains_key(project)) {
                    let Some(service) = self.retired_service(project).await else {
                        return Ok(Retirement::Blocked);
                    };
                    if service.owner == Some(expected) {
                        return Ok(Retirement::Verified);
                    }
                }
                Ok(self
                    .verify_superseded(op, &registration, stop, guards)
                    .unwrap_or(Retirement::Blocked))
            }
            Err(cause) if cause.kind() == std::io::ErrorKind::NotFound => {
                self.verify_missing(op, &registration, stop, guards)
            }
            _ => Ok(Retirement::Blocked),
        }
    }

    pub(super) async fn reject_unsafe_stop_locked(
        &self,
        project: &str,
        input: &Stop,
        guards: Option<&Guards>,
    ) -> Result<Option<Value>> {
        self.reconcile_pending_blockers_locked(project, &input.request_id)
            .await?;
        let Some(reason) = self
            .find_pending_blocker(
                project,
                &input.request_id,
                PendingIntent::HostStopLocked(input.strategy, guards),
            )
            .await?
        else {
            return Ok(None);
        };
        self.refuse_blocker(project, input, &reason).map(Some)
    }

    pub(super) fn refuse_blocker(
        &self,
        project: &str,
        input: &Stop,
        reason: &Value,
    ) -> Result<Value> {
        let original = reason["requestId"]
            .as_str()
            .context("missing blocking request")?;
        let op = self
            .receipt(original)?
            .context("missing blocking receipt")?;
        let method =
            op.receipt["method"]
                .as_str()
                .unwrap_or(if op.receipt["projects"].is_array() {
                    "host.stop"
                } else {
                    "project.stop"
                });
        let stage = op.evidence["stage"]
            .as_str()
            .or_else(|| op.receipt["migration"]["phase"].as_str())
            .unwrap_or("unknown");
        let generation = op.receipt["generation"]
            .as_str()
            .or_else(|| op.receipt["serviceGeneration"].as_str())
            .unwrap_or("unknown");
        let (digest, _) = self.accepted(&input.request_id, "host.stop", input, "")?;
        let result = json!({"version":VERSION,"requestId":input.request_id,"hostId":self.identity.host_id,
            "generation":self.identity.generation,"strategy":input.strategy,"state":"blocked","hostBlocked":true,
            "projects":[],"localRelay":{"state":"blocked"},
            "message":format!("unresolved operation prevents Host stop (project {project}, requestId {original})"),
            "blocker":{"projectId":project,"method":method,"blockerRequestId":original,"generation":generation,"stage":stage}});
        let evidence = if reason["missingProofCategory"] == "cleanupUnconfirmed" {
            json!({"missingProofCategory":"cleanupUnconfirmed"})
        } else {
            Value::Null
        };
        self.save_host_refusal(&input.request_id, &digest, &result, evidence)?;
        Ok(result)
    }
}
