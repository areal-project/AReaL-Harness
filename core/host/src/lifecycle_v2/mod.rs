//! 本代准入仅依赖仍能执行的所有者。历史操作结果仍由原始回执判定。
use super::*;
use areal_local_service::inventory::{self, Inventory};
use std::{fs::File, path::Path};
pub(crate) mod offline;
mod tombstone;
pub(super) use tombstone::{tombstone, validate};

pub(super) fn bootstrap(home: &Path, slots: &BTreeMap<String, Slot>) -> Result<()> {
    let mut direct = std::collections::BTreeSet::new();
    for path in crate::records::list(&home.join("host/projects"))? {
        let Ok(record) = crate::records::read::<ProjectRegistration>(&path) else {
            // 旧版目录的损坏项只能提供诊断，不可发布不完整的清单。
            if !inventory::tracked(home)? {
                return Ok(());
            }
            anyhow::bail!("unreadable registration");
        };
        ensure!(direct.insert(record.project_id));
    }
    let registrations = slots
        .values()
        .map(|s| {
            (
                json!(s.registration),
                direct.contains(&s.registration.project_id),
            )
        })
        .collect::<Vec<_>>();
    if !inventory::tracked(home)? {
        inventory::initialize(home, &registrations)?;
    }
    let loaded = inventory::load(home)?;
    ensure!(
        loaded.count() == registrations.len(),
        "incomplete registration inventory"
    );
    for (r, _) in registrations {
        loaded.verify_registration(&r)?;
    }
    Ok(())
}

pub(crate) mod recovery;
pub(crate) fn check_home(home: &Path, lock: &File) -> Result<()> {
    if let Err(error) = crate::workbench_cutover::check_inventory(home) {
        if !inventory::tracked(home)?
            || (home.join("host/cutover-plan-v2.json").try_exists()?
                && !home.join("host/cutover-v2.json").try_exists()?)
        {
            return Err(error);
        }
        recovery::rebuild(home, lock).context("inventoryUnverifiable")?;
    }
    Ok(())
}

// 准入已可重开与中途崩溃的原聚合结果分开判定。旧的无 Relay 回执仍按原契约核对。
fn proven_refusal(receipt: &Value) -> bool {
    settled_refusal(receipt)
        && !(receipt["localRelay"]["state"] == "settlementIncomplete"
            && receipt["projects"]
                .as_array()
                .is_some_and(|t| t.iter().any(|v| v["dispatch"] == "started")))
}

fn deleted(reg: &ProjectRegistration) -> bool {
    matches!(reg.workspace.symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
}

// Only these static predicates may reach the fault log. Underlying errors can contain paths.
#[derive(Debug)]
pub(super) struct RemapCheck(pub(super) &'static str);

impl std::fmt::Display for RemapCheck {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

fn stop_target_key(
    registration: &ProjectRegistration,
    record: &Operation,
    target: &Value,
) -> Result<String> {
    Ok(storage::digest(&serde_json::to_vec(&(
        registration,
        record,
        target,
    ))?))
}

impl Host {
    pub(super) fn inventory(&self) -> Result<Option<Inventory>> {
        if !inventory::tracked(&self.home)? && !self.stop_admission.inventory_required {
            return Ok(None);
        }
        let loaded = inventory::load(&self.home)?;
        let slots = self.slots.borrow();
        ensure!(loaded.count() == slots.len(), "inventoryUnverifiable");
        for slot in slots.values() {
            loaded
                .verify_registration(&json!(slot.registration))
                .context("inventoryUnverifiable")?;
        }
        Ok(Some(loaded))
    }

    pub(super) fn preflight_fences(&self) -> Result<()> {
        let Some(inv) = self.inventory()? else {
            return Ok(());
        };
        self.registry.vault.idle()?;
        if self.gateway.local_relay.state()["phase"] != "running" {
            inv.hold_relay().context("independent Relay writer")?;
        }
        for (id, slot) in self.slots.borrow().iter() {
            let service = storage::registry(&self.home, &Self::service_id(&slot.registration))?
                .join("service.json");
            if !service.try_exists()? && slot.live_ensure.is_none() && slot.writer.is_none() {
                inv.hold_project(id).context("unidentified project owner")?;
            }
        }
        Ok(())
    }

    // 旧请求只释放准入。当前代能按原身份停止的服务仍须在完成前通过 hold_exit。
    pub(super) fn verify_live_owners(&self) -> Result<()> {
        let inv = self.inventory()?.context("missing inventory")?;
        self.registry.vault.idle()?;
        if self.gateway.local_relay.state()["phase"] != "running" {
            ensure!(!inv.relay_busy()?, "independent Relay writer");
        }
        for (id, slot) in self.slots.borrow().iter() {
            if !inv.project_busy(id)? {
                continue;
            }
            let service_id = Self::service_id(&slot.registration);
            let path = storage::registry(&self.home, &service_id)?.join("service.json");
            let service = storage::read_optional::<Service>(&path)?;
            ensure!(
                service
                    .as_ref()
                    .is_some_and(|s| s.owner.as_ref() == Some(&self.owner())
                        && s.identity.service_id == service_id
                        && s.identity.data_dir == slot.registration.data_dir
                        && s.identity.workspace == slot.registration.workspace
                        && s.state != State::Stopped)
                    || (service.is_none() && slot.live_ensure.is_some()),
                "unidentified project owner"
            );
        }
        Ok(())
    }

    pub(super) fn hold_exit(&self) -> Result<()> {
        if let Some(inventory) = self.inventory()? {
            self.registry.vault.drained()?;
            let mut held = self.stop_admission.fences.borrow_mut();
            if held.is_empty() {
                *held = inventory.hold_all(&self.home)?;
            }
        }
        Ok(())
    }

    pub(super) fn offline_project(&self, project: &str) -> Option<Vec<File>> {
        let inv = self.inventory().ok()??;
        let slots = self.slots.borrow();
        let slot = slots.get(project)?;
        if slot.writer.is_some() || slot.live_ensure.is_some() || slot.migration.is_some() {
            return None;
        }
        inv.hold_project(project).ok()
    }

    // 空项目的旧 release 在写完 accepted 后也可能崩溃。只允许同一 Host 的已知、
    // 不派发项目工作的请求越过新停机门，不忽略来历不明的全局记录。
    pub(super) fn retired_global(&self, record: &Operation) -> bool {
        let r = &record.receipt;
        r["version"] == VERSION
            && r["hostId"] == self.identity.host_id
            && r["generation"]
                .as_str()
                .is_some_and(|g| g != self.identity.generation && uuid::Uuid::parse_str(g).is_ok())
            && r["requestId"]
                .as_str()
                .is_some_and(|id| wire::request_id(id).is_ok())
            && r["method"] == "host.release"
            && r["projectId"] == ""
            && r.get("projects").is_none()
            && matches!(
                r["state"].as_str(),
                Some("admissionUnknown" | "acceptedPending")
            )
            && self.verify_live_owners().is_ok()
    }

    pub(super) fn remapped_stop_retired(&self, record: &Operation, target: &Value) -> Result<bool> {
        let slots = self.slots.borrow();
        let Some(slot) = target["projectId"].as_str().and_then(|id| slots.get(id)) else {
            return Ok(false);
        };
        Ok(!slot.retired_stop_targets.is_empty()
            && slot.retired_stop_targets.contains(&stop_target_key(
                &slot.registration,
                record,
                target,
            )?))
    }

    fn remapped_cleanup(&self, new: &ProjectRegistration) -> Result<Option<Service>> {
        use futures_util::FutureExt;
        let id = Self::service_id(new);
        let path = storage::registry(&self.home, &id)?.join("service.json");
        let Some(service) = storage::read_optional::<Service>(&path)? else {
            return Ok(None);
        };
        if service.state != State::Stopped
            || service.owner.as_ref() != Some(&self.owner())
            || service.host_pid != std::process::id()
            || service.core_pid != std::process::id()
            || service.endpoint != format!("in-process://{}", service.identity.generation)
        {
            return Ok(None);
        }
        ensure!(
            service.identity.data_dir == new.data_dir
                && service.identity.workspace == new.workspace,
            RemapCheck("currentIdentity")
        );
        storage::validate_service_directory(&service, &id)
            .context(RemapCheck("currentIdentity"))?;
        // operation() needs start.lock. Poll once before taking either set of locks or
        // borrowing slots. A contended lookup cannot authorize this admission.
        self.cleanup_proof(&service)
            .now_or_never()
            .context(RemapCheck("cleanupBusy"))?
            .context(RemapCheck("cleanupUnconfirmed"))?;
        Ok(Some(service))
    }

    pub(super) fn retire_remapped_stop(
        &self,
        only_locked: Option<&str>,
        current: &str,
        record: &Operation,
        target: &Value,
    ) -> Result<bool> {
        use areal_local_service::retirement::{
            RetirementLocks, process_gone, verify_cutover_registry,
        };
        let Some(project) = target["projectId"].as_str() else {
            return Ok(false);
        };
        let r = &record.receipt;
        if r["state"] != "admissionUnknown" || !self.previous_generation_stop(r) {
            return Ok(false);
        }
        // 只有已确认的旧路径目标才报告退役故障。找不到可信路由时仍由原停止回执阻塞。
        let route = crate::workbench_cutover::routes(&self.home)
            .ok()
            .and_then(|mut routes| routes.remove(project))
            .filter(|(old, new)| {
                let old_id = Self::service_id(old);
                target["serviceId"] == old_id && old_id != Self::service_id(new)
            });
        // 已取证的目标仍须在原门内处理，冷启动不能沿用失效的退役证据。
        if route.is_none() && !self.remapped_stop_retired(record, target)? {
            return Ok(false);
        }
        ensure!(
            record.evidence["schedulingIntentPending"] != true
                && ["projectId", "serviceId", "serviceGeneration", "requestId"]
                    .iter()
                    .all(|field| target["receipt"]
                        .get(*field)
                        .is_none_or(|v| v == &target[*field]))
                && target["receipt"]
                    .get("strategy")
                    .is_none_or(|v| v == &r["strategy"])
                && matches!(target["dispatch"].as_str(), Some("started" | "notStarted"))
                && target["requestId"]
                    .as_str()
                    .is_some_and(|s| wire::request_id(s).is_ok())
                && target["serviceGeneration"]
                    .as_str()
                    .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok()),
            RemapCheck("stopTarget")
        );
        self.verify_epoch().context(RemapCheck("hostEpoch"))?;
        let _peer = if only_locked.is_some_and(|locked| project != locked) {
            Some(
                self.gate(project)?
                    .try_write_owned()
                    .context(RemapCheck("projectGate"))?,
            )
        } else {
            None
        };
        // Defer errors until the cold path has invalidated this target's cached proof.
        let cleanup = route
            .as_ref()
            .map_or(Ok(None), |(_, new)| self.remapped_cleanup(new));
        let key = {
            let mut slots = self.slots.borrow_mut();
            let slot = slots.get_mut(project).context("missing project")?;
            let key = stop_target_key(&slot.registration, record, target)?;
            // 新代启动后，发送和停止仍须能识别同一份旧回执；冷启动前则每次重新取证。
            if slot.retired_stop_targets.contains(&key)
                && slot.writer.is_some()
                && slot.service.as_ref().is_some_and(|service| {
                    service.owner.as_ref() == Some(&self.owner()) && service.state == State::Ready
                })
            {
                return Ok(true);
            }
            slot.retired_stop_targets.remove(&key);
            key
        };
        let Some((old, new)) = route else {
            return Ok(false);
        };
        let cleanup = cleanup?;
        let old_id = Self::service_id(&old);
        let new_id = Self::service_id(&new);
        let inv = self.inventory()?.context("missing inventory")?;
        let mut slots = self.slots.borrow_mut();
        let slot = slots.get_mut(project).context("missing project")?;
        ensure!(
            slot.registration == new
                && slot.writer.is_none()
                && !slot.uncertain_start
                && slot
                    .live_ensure
                    .as_ref()
                    .is_none_or(|e| e.request_id == current)
                && slot.live_idle_stop.is_none()
                && slot.migration.is_none()
                && matches!(slot.state.as_str(), "stopped" | "unavailable")
                && slot
                    .service
                    .as_ref()
                    .is_none_or(|s| s.state == State::Stopped),
            RemapCheck("projectSlot")
        );
        // 旧锁不能由已迁移的清单代证。新旧两组锁同时持有时才可解除这一项的阻塞。
        let old_dir = storage::registry(&self.home, &old_id)?;
        let old_locks = RetirementLocks::acquire_for_remapped_stop(
            &old_dir,
            &old.data_dir,
            &old.workspace,
            &old_id,
        )
        .context(RemapCheck("oldRegistry"))?;
        let _current = inv
            .hold_project(project)
            .context(RemapCheck("currentLocks"))?;
        let new_dir = storage::registry(&self.home, &new_id)?;
        verify_cutover_registry(&new_dir, &new_id, &new.data_dir, &new.workspace)
            .context(RemapCheck("currentRegistry"))?;
        if let Some(service) = storage::read_optional::<Service>(&old_dir.join("service.json"))? {
            ensure!(
                process_gone(service.host_pid) && process_gone(service.core_pid),
                RemapCheck("oldProcess")
            );
        }
        let current = storage::read_optional::<Service>(&new_dir.join("service.json"))?;
        if let Some(expected) = cleanup {
            let observed = current.context(RemapCheck("currentMissing"))?;
            ensure!(
                json!(observed) == json!(expected),
                RemapCheck("currentChanged")
            );
            ensure!(
                !areal_local_service::retirement::engine_generation_present(
                    &observed.identity.generation
                ),
                RemapCheck("enginePresent")
            );
            ensure!(
                inventory::load(&self.home)? == inv,
                RemapCheck("inventoryChanged")
            );
            ensure!(
                crate::workbench_cutover::routes(&self.home)
                    .context(RemapCheck("route"))?
                    .get(project)
                    == Some(&(old, new)),
                RemapCheck("route")
            );
        } else if let Some(service) = current {
            ensure!(
                process_gone(service.host_pid) && process_gone(service.core_pid),
                RemapCheck("currentProcess")
            );
        }
        old_locks.verify().context(RemapCheck("oldRegistry"))?;
        slot.retired_stop_targets.insert(key);
        Ok(true)
    }

    pub(super) fn retired(&self, project: &str, record: &Operation) -> bool {
        self.historical_project(project, record) && self.offline_project(project).is_some()
    }

    fn historical_project(&self, project: &str, record: &Operation) -> bool {
        let r = &record.receipt;
        let slots = self.slots.borrow();
        let Some(slot) = slots.get(project) else {
            return false;
        };
        if record.evidence["schedulingIntentPending"] == true
            || r["hostId"] != self.identity.host_id
            || r["generation"]
                .as_str()
                .is_none_or(|g| g == self.identity.generation || uuid::Uuid::parse_str(g).is_err())
        {
            return false;
        }
        if r["projects"].is_array() {
            self.previous_generation_stop(r)
                && r["projects"].as_array().is_some_and(|targets| {
                    targets.iter().all(|t| {
                        let Some(id) = t["projectId"].as_str() else {
                            return false;
                        };
                        let Some(slot) = slots.get(id) else {
                            return false;
                        };
                        let service = Self::service_id(&slot.registration);
                        if t["serviceId"] != service
                            || t["serviceGeneration"]
                                .as_str()
                                .is_none_or(|g| uuid::Uuid::parse_str(g).is_err())
                        {
                            return false;
                        }
                        if !matches!(t["dispatch"].as_str(), Some("started" | "notStarted")) {
                            return false;
                        }
                        if t["dispatch"] == "notStarted" {
                            return true;
                        }
                        let Some(request) = t["requestId"].as_str() else {
                            return false;
                        };
                        let Ok(dir) = storage::registry(&self.home, &service) else {
                            return false;
                        };
                        let Ok(saved) = storage::read_stop_receipt(&dir, request) else {
                            return false;
                        };
                        saved.is_none_or(|s| {
                            s.service.identity.service_id == service
                                && s.service.identity.generation == t["serviceGeneration"]
                                && s.operation.request_id == request
                                && s.operation.service_id == service
                                && s.operation.generation == t["serviceGeneration"]
                                && s.operation.cancel == (r["strategy"] == "cancel")
                        })
                    })
                })
        } else if r["method"] == "project.ensure" {
            record
                .historical_owner(&self.identity, &slot.registration)
                .is_some()
                && (record.evidence["continuousLaunch"] == true
                    || record.evidence["launchHandoff"]["state"] != "granted")
        } else {
            matches!(
                r["method"].as_str(),
                Some("project.stop" | "project.runtimeDrain")
            ) && r["projectId"] == project
                && r["serviceId"] == Self::service_id(&slot.registration)
        }
    }

    fn unavailable(&self, inv: &Inventory) -> Vec<String> {
        self.slots
            .borrow()
            .iter()
            .filter(|(id, s)| {
                deleted(&s.registration)
                    && s.live_ensure.is_none()
                    && s.writer.is_none()
                    && matches!(inv.project_busy(id), Ok(false))
            })
            .map(|(id, _)| id.clone())
            .collect()
    }

    pub(super) fn isolate_deleted(&self) -> Result<()> {
        // 旧目录含损坏登记时不能判定删除，也不能因此阻止健康项目上线。
        let Ok(Some(inv)) = self.inventory() else {
            return Ok(());
        };
        for id in self.unavailable(&inv) {
            if !self.schedules.suppressed(&id)
                && !self.schedules.import_blocked(&id)
                && !self.schedules.has_request(&id)
            {
                self.schedules.suppress(&id, true)?;
            }
        }
        Ok(())
    }

    pub(super) fn lifecycle_response(&self, method: &str, mut value: Value) -> Value {
        let view = match method {
            "host.status" | "host.activity" | "host.stopState" | "host.stop" => &mut value,
            "host.operation" if value["operation"]["projects"].is_array() => {
                &mut value["operation"]
            }
            _ => return value,
        };
        let is_stop = matches!(method, "host.stop" | "host.operation");
        let previous = is_stop && self.previous_generation_stop(view);
        let current = self.stop.borrow();
        let observed = if is_stop {
            Some(&*view)
        } else {
            current.as_ref()
        };
        let complete = observed.is_some_and(completed_stop);
        let refusal = observed.is_some_and(proven_refusal);
        let dispatch = observed
            .and_then(|s| s["projects"].as_array())
            .and_then(|targets| {
                targets.iter().find(|t| {
                    t["dispatch"] == "started"
                        && !ReceiptState::settled(ReceiptState::of(&t["receipt"]))
                })
            });
        let mut domains = self.stop_admission.degraded.borrow().clone();
        if self.schedules.store().is_err() {
            domains.push("schedules".into());
        }
        if self.bots.unavailable() {
            domains.push("bots".into());
        }
        let checked = self.inventory();
        if checked.is_err() {
            domains.push("inventoryUnverifiable".into());
        }
        let inventory = checked.ok().flatten();
        let survivor = self.stop_admission.fences.borrow().is_empty()
            && inventory.as_ref().is_some_and(|inv| {
                matches!(
                    self.gateway.local_relay.state()["phase"].as_str(),
                    Some("starting" | "running")
                ) || inv.relay_busy().unwrap_or(true)
                    || self.slots.borrow().iter().any(|(id, slot)| {
                        slot.writer.is_some()
                            || slot.live_ensure.is_some()
                            || inv.project_busy(id).unwrap_or(true)
                    })
            });
        let pending = self.stop_admission.stopping.get()
            || current.as_ref().is_some_and(|r| !completed_stop(r));
        let unavailable = inventory
            .as_ref()
            .map(|inv| self.unavailable(inv))
            .unwrap_or_default();
        let blocked = survivor
            || pending
            || self.stop_admission.update_reserved.get()
            || self.registry.vault.idle().is_err()
            || domains.iter().any(|s| s == "inventoryUnverifiable");
        let remote_reference =
            storage::read_optional::<Value>(&self.home.join("host/remote-command-reference.json"));
        let remote = remote_reference.is_err()
            || remote_reference.ok().flatten().is_some_and(|r| {
                !r["pending"].is_null()
                    && r["pending"]["requestId"].as_str().is_none_or(|id| {
                        !self
                            .receipt(id)
                            .is_ok_and(|op| op.is_some_and(|o| o.settled()))
                    })
            });
        let project_write = !blocked
            && !previous
            && !is_stop
            && unavailable.is_empty()
            && inventory.is_some()
            && self.slots.borrow().iter().any(|(id, slot)| {
                slot.migration.is_none()
                    && self.pending_operations(id).is_ok_and(|ops| {
                        ops.iter().any(|(_, op)| {
                            op.receipt["method"] == "project.ensure"
                                && self.historical_project(id, op)
                        })
                    })
            });
        let outcome = if complete {
            "completed"
        } else if refusal {
            "refused"
        } else if previous
            || remote
            || project_write
            || !unavailable.is_empty()
            || (observed.is_some() && !self.stop_admission.stopping.get())
        {
            "unknown_historical"
        } else {
            "completed"
        };
        let phase = if pending && dispatch.is_some() {
            "partial_live"
        } else if pending {
            "draining"
        } else if survivor {
            "running"
        } else {
            "idle"
        };
        let target = dispatch
            .and_then(|t| t["projectId"].as_str())
            .map(str::to_owned);
        view["livePhase"] = json!(phase);
        if !pending || previous || refusal {
            view["operationOutcome"] = json!(outcome);
        }
        view["blocksLifecycle"] = json!(blocked || remote || project_write);
        view["blockScope"] = json!(if blocked {
            "host_shutdown"
        } else if project_write {
            "project_write"
        } else if remote {
            "remote_domain"
        } else {
            "none"
        });
        view["observationGeneration"] = json!(self.identity.generation);
        if pending {
            view["lifecycleAction"] = json!("queryOriginal");
            if let Some(id) = target {
                view["outstandingTarget"] = json!(id);
            }
        }
        if !unavailable.is_empty() {
            view["workspaceUnavailable"] = json!(unavailable);
        }
        if !domains.is_empty() {
            view["degradedDomains"] = json!(domains);
        }
        value
    }
}

impl Host {
    pub(super) fn verify_epoch(&self) -> Result<()> {
        if self.stop_admission.inventory_required {
            let lease = self.recovery.lease.upgrade().context("stale Host epoch")?;
            storage::check_lock_identity(&lease, &self.home.join("host.lock"))?;
            // 启动结算早于发布，干净退出回执晚于撤下。只有这两段允许仅凭原锁写入。
            let binding = storage::read_optional::<crate::auth_binding::Binding>(
                &self.home.join("host/auth-binding.json"),
            )?;
            ensure!(
                binding.is_some() == self.stop_admission.published.get(),
                "Host publication changed"
            );
            if let Some(binding) = binding {
                let actual = binding.verify(&self.home, &lease, &self.token)?;
                ensure!(actual == self.identity, "stale Host epoch");
            }
        }
        Ok(())
    }
}
pub(super) fn isolate_endpoint(host: &Host) -> Result<()> {
    let path = host.home.join("host/endpoint.json");
    if storage::read_optional::<areal_protocol::host::LoopbackEndpoint>(&path).is_err() {
        storage::quarantine_corrupt_config(&path)?;
        host.stop_admission
            .degraded
            .borrow_mut()
            .push("endpoint".into());
    }
    Ok(())
}
pub(super) fn browser_available(host: &Host) -> bool {
    if crate::browser_auth::BrowserAuth::new(&host.home, &host.identity.host_id).is_err() {
        host.stop_admission
            .degraded
            .borrow_mut()
            .push("browser-grants".into());
        false
    } else {
        true
    }
}

#[cfg(test)]
mod recovery_tests {
    use super::*;
    use fs2::FileExt;
    use std::fs;
    #[test]
    fn inventory_strikes_and_writer_fence() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let home = &storage::prepare_host_home(tmp.path())?;
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        lock.try_lock_exclusive()?;
        storage::private_dir(&home.join("host"))?;
        inventory::initialize(home, &[])?;
        let path = home.join("host/inventory-manifest.json");
        let bad = json!({"completed_stop":"stop-42","checksum":"broken"});
        storage::write(&path, &bad)?;
        let relay = storage::open_private(&home.join("host/local-relay/writer.lock"), false)?;
        relay.try_lock_exclusive()?;
        assert!(check_home(home, &lock).is_err());
        assert_eq!(storage::read::<Value>(&path)?, bad);
        drop(relay);
        check_home(home, &lock)?;
        assert_eq!(inventory::load(home)?.completed_stop(), Some("stop-42"));
        let backup = fs::read_dir(home.join("recovery"))?.next().unwrap()?.path();
        assert_eq!(
            storage::read::<Value>(&backup.join("inventory-manifest.json"))?,
            bad
        );
        storage::write(&path, &bad)?;
        assert!(check_home(home, &lock).is_err());
        assert_eq!(storage::read::<Value>(&path)?, bad);
        Ok(())
    }
    #[test]
    fn staged_inventory_and_install_strikes_have_independent_resets() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let home = &storage::prepare_host_home(tmp.path())?;
        storage::private_dir(&home.join("host"))?;
        recovery::begin(home, "install")?;
        recovery::begin(home, "inventory")?;
        let state = || storage::read::<Value>(&home.join("host/auto-heal-state.json"));
        let first = recovery::starting(home)?;
        recovery::healthy(home, &first)?;
        assert_eq!(state()?["inventory"], 1);
        recovery::healthy(home, &recovery::starting(home)?)?;
        assert_eq!(state()?["inventory"], 0);
        assert_eq!(state()?["install"], 1);
        assert!(recovery::begin(home, "install").is_err());
        recovery::clean_install(home)?;
        assert_eq!(state()?["install"], 0);
        Ok(())
    }
    #[test]
    fn schedule_corruption_recovers_after_cutover() -> Result<()> {
        recover_registered_project(false)
    }

    #[test]
    fn cutover_page_corruption_recovers_after_cutover() -> Result<()> {
        recover_registered_project(true)
    }

    fn recover_registered_project(cutover_page: bool) -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let home = &storage::prepare_host_home(tmp.path())?;
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        lock.try_lock_exclusive()?;
        crate::host_db::activate(home, &lock)?;
        let reg = ProjectRegistration {
            project_id: "project".into(),
            workspace: home.join("workspace"),
            data_dir: home.join("data"),
            source: crate::ProjectSource::Cli,
            default_binding: false,
        };
        let dir = home.join("host");
        crate::records::write(
            &dir.join("projects")
                .join(format!("{}.json", storage::digest(b"project"))),
            &reg,
        )?;
        inventory::initialize(home, &[(json!(reg), true)])?;
        let id = uuid::Uuid::new_v4().to_string();
        let op = Operation {
            digest: storage::digest(id.as_bytes()),
            receipt: json!({"requestId":id,"method":"host.stop","state":"completed","strategy":"ifIdle","projects":[]}),
            evidence: Value::Null,
        };
        inventory::change(
            home,
            |inv| {
                inv.set_stop(&op.receipt);
                Ok(())
            },
            || crate::records::write(&crate::wire::operation_path(home, &id), &op),
        )?;
        assert_eq!(crate::service_run::last_stop(home)?, Some(op.receipt));
        let prepare = |lock: &File| -> Result<()> {
            check_home(home, lock)?;
            let publication = crate::publication::Publication::new(home, lock)?;
            let delay = crate::service_run::ServiceRun::prepare(
                home,
                false,
                &publication,
                false,
                Some(lock),
            )?;
            assert!(delay.is_some());
            assert_eq!(inventory::load(home)?.completed_stop(), Some(id.as_str()));
            Ok(())
        };
        let path = dir.join("host.db");
        let mut corrupt = fs::read(&path)?;
        let offset = if cutover_page {
            let db = crate::host_db::open(&dir)?;
            let page: u32 = db.query_row(
                "SELECT rootpage FROM sqlite_schema WHERE name='cutover_state'",
                [],
                |r| r.get(0),
            )?;
            assert!(page > 1);
            ((page - 1) * db.query_row("PRAGMA page_size", [], |r| r.get::<_, u32>(0))?) as usize
        } else {
            0
        };
        corrupt[offset] = 0xff;
        let held = inventory::load(home)?.hold_project("project")?;
        fs::write(&path, &corrupt)?;
        assert!(crate::host_db::activate(home, &lock).is_err());
        assert_eq!(fs::read(&path)?, corrupt);
        drop(held);
        assert!(crate::host_db::activate(home, &lock)?);
        prepare(&lock)?;
        let schedules = schedules::Schedules::after_cutover(home)?;
        let store = schedules.store()?.borrow();
        assert!(!store.demand()?.1);
        assert_eq!(
            store.db.query_row(
                "SELECT count(*) FROM meta WHERE key='schedulesRecovery'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            1
        );
        let backup = fs::read_dir(home.join("host/backups"))?
            .next()
            .unwrap()?
            .path();
        assert_eq!(fs::read(backup.join("host.db"))?, corrupt);
        assert!(reg.data_dir.is_dir());
        drop(store);
        drop(schedules);
        drop(lock);
        let lock = storage::open_private(&home.join("host.lock"), false)?;
        lock.try_lock_exclusive()?;
        assert!(!crate::host_db::activate(home, &lock)?);
        prepare(&lock)?;
        Ok(())
    }
}
