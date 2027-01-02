use super::*;
use crate::workbench_owner::setup;
use anyhow::Context;
use std::fs::File;

#[derive(Serialize, Deserialize)]
struct ResetPlan {
    #[serde(default)]
    completed: bool,
    missing_master: bool,
    #[serde(default)]
    sqlite: bool,
    entries: BTreeSet<String>,
    slots: Vec<ResetSlot>,
    #[serde(default)]
    setups: BTreeMap<String, String>,
}
#[derive(Serialize, Deserialize)]
struct ResetSlot {
    slot: Slot,
    revision: u64,
    entry: String,
}

impl Vault {
    pub(crate) fn reset_plan_path(&self, scope: &str, command: &str) -> PathBuf {
        self.home
            .join("host/vault-resets")
            .join(scope)
            .join(format!("{command}.json"))
    }

    pub(super) fn reset_files(&self) -> (&str, &str) {
        #[cfg(test)]
        if self.isolated_files {
            return ("vault", "json");
        }
        #[cfg(target_os = "macos")]
        {
            ("vault-sealed", "bin")
        }
        #[cfg(not(target_os = "macos"))]
        {
            ("vault", "json")
        }
    }

    fn missing_master(&self) -> Result<bool> {
        #[cfg(target_os = "macos")]
        if self.reset_files().0 == "vault-sealed"
            && crate::credential_io::sealed_credentials_exist(&self.home)?
        {
            let owner = self.owner.lock().unwrap().clone();
            let authority = self.authority.lock().unwrap().clone();
            return match crate::credential_io::execute_with_cancel(
                owner.as_deref(),
                authority.as_ref(),
                crate::credential_io::Request::CheckMaster,
                Some(&self.closing),
            ) {
                Ok(_) => Ok(false),
                Err(cause)
                    if cause
                        .downcast_ref::<wire::Error>()
                        .is_some_and(|e| e.code == "storageMissing") =>
                {
                    Ok(true)
                }
                Err(cause) => Err(cause),
            };
        }
        // 文件后端没有共享主密钥，单条读失败不能作为全库损坏证据。
        Ok(false)
    }

    fn plan_reset(
        &self,
        owners: Vec<(Slot, Result<Option<Receipt>>)>,
        selected: BTreeSet<String>,
        global: bool,
    ) -> Result<ResetPlan> {
        let mut plan = ResetPlan {
            completed: false,
            missing_master: global,
            sqlite: self.sqlite_credentials() && !global,
            entries: BTreeSet::new(),
            slots: vec![],
            setups: Default::default(),
        };
        let mut slots = BTreeMap::new();
        for (slot, seed) in owners {
            // 仅在已证明主密钥缺失时，由下方全库清单接管历史未决槽。
            if global
                && seed.as_ref().is_err_and(|e| {
                    e.downcast_ref::<wire::Error>()
                        .is_some_and(|error| error.code == "migrationPending")
                })
            {
                continue;
            }
            slots.insert(self.state_path(&slot)?, (slot, seed?));
        }
        if global {
            let (dir, ext) = self.reset_files();
            for entry in std::fs::read_dir(self.home.join("host").join(dir))? {
                let path = entry?.path();
                if path.extension().is_some_and(|e| e == ext) {
                    let id = path
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .context("invalid sealed credential filename")?;
                    wire::request_id(id)?;
                    plan.entries.insert(id.into());
                }
            }
            let registry = WorkbenchOwner::new(&self.home)?;
            for seed in registry.reset_seeds()? {
                if seed.slot == Slot::RemoteIdentity {
                    // 未发布的导入回执不拥有 Remote 身份。下方仍检查现役状态和在途操作。
                    ensure!(
                        seed.state == "acceptedPending" || !plan.entries.contains(&seed.entry_id),
                        error("storageMissing", "remote credentials require recovery")
                    );
                } else {
                    slots
                        .entry(self.state_path(&seed.slot)?)
                        .or_insert((seed.slot.clone(), Some(seed)));
                }
            }
            // Remote 有独立的回执与配对状态；该所有者尚在引用的密文须保留。
            let remote = storage::read_json::<Value>(&self.home.join("host/remote-state.json"))?;
            ensure!(
                !remote.is_some_and(|r| r["entryId"]
                    .as_str()
                    .is_some_and(|id| plan.entries.contains(id))),
                error("storageMissing", "remote credentials require recovery")
            );
            for path in storage::json_records(&self.home.join("host/remote-operations"), false)? {
                let op: Value = storage::read(&path)?;
                ensure!(
                    op["state"] != "acceptedPending",
                    error("operationPending", "remote credential write pending")
                );
            }
            for path in storage::json_records(&self.home.join("host/vault-slots"), false)? {
                let state: SlotState = storage::read(&path)?;
                ensure!(
                    path == self.state_path(&state.slot)?,
                    "vault slot metadata mismatch"
                );
                slots.entry(path).or_insert((state.slot, None));
            }
        }
        let setups = self.check_reset_pending(&slots.keys().cloned().collect(), global)?;
        let mut states = Vec::new();
        for (path, (slot, seed)) in slots {
            // 空槽不需要为只读检查创建文件。
            let mut state = storage::read_json::<SlotState>(&path)?.unwrap_or_else(|| SlotState {
                version: None,
                slot: slot.clone(),
                revision: seed.as_ref().map_or(0, |r| r.revision),
                entry_id: seed.map(|r| r.entry_id),
                receipt: None,
            });
            ensure!(state.slot == slot, "vault slot metadata mismatch");
            self.recover_for_write(&mut state)?;
            if let Some(entry) = state.entry_id {
                wire::request_id(&entry)?;
                states.push(ResetSlot {
                    slot,
                    revision: state.revision,
                    entry,
                });
            }
        }
        // 已证实缺失主密钥的密文无需再解密；旧钥匙串项仍按单条结果处理。
        let ids: Vec<_> = states
            .iter()
            .filter(|s| !plan.entries.contains(&s.entry))
            .map(|s| s.entry.clone())
            .chain(
                setups
                    .values()
                    .filter(|entry| !global && selected.contains(*entry))
                    .cloned(),
            )
            .collect();
        let mut clear = plan.entries.clone();
        if plan.sqlite {
            // Capture immutable IDs in the plan before revoking anything. A replay
            // after interruption must never delete a newer replacement.
            clear.extend(ids);
            plan.entries = clear.clone();
            let db = self.credential_db()?;
            let mut prior = db.prepare(
                "SELECT entry_id FROM credentials WHERE slot_id=?1
                 UNION SELECT entry_id FROM credential_migrations WHERE slot_id=?1",
            )?;
            for state in &states {
                for entry in
                    prior.query_map([state.slot.database_id()?], |r| r.get::<_, String>(0))?
                {
                    plan.entries.insert(entry?);
                }
            }
        } else if !ids.is_empty() {
            let mut batch = self.without_interaction(|v| v.read_entries_batch(&ids, true))?;
            for entry in ids.into_iter().collect::<BTreeSet<_>>() {
                match batch
                    .remove(&entry)
                    .context("missing credential batch result")?
                {
                    Ok(Some(_)) => continue,
                    Ok(None) => {}
                    Err(e)
                        if e.downcast_ref::<wire::Error>().is_some_and(|e| {
                            matches!(e.code, "storageMissing" | "envelopeCorrupted")
                        }) => {}
                    Err(e) => return Err(e),
                }
                let (dir, ext) = self.reset_files();
                if self
                    .home
                    .join("host")
                    .join(dir)
                    .join(format!("{entry}.{ext}"))
                    .try_exists()?
                {
                    plan.entries.insert(entry.clone());
                }
                clear.insert(entry);
            }
        }
        // 主密钥缺失会使全库失效，定向恢复只撤销本来源已核验且缺失或损坏的条目。
        plan.setups = setups
            .into_iter()
            .filter(|(_, entry)| global || (selected.contains(entry) && clear.contains(entry)))
            .collect();
        plan.slots = states
            .into_iter()
            .filter(|s| clear.contains(&s.entry))
            .collect();
        ensure!(
            plan.slots.iter().all(|s| s.revision < u64::MAX),
            "vault revision exhausted"
        );
        Ok(plan)
    }

    pub(super) fn require_no_unfinished_reset(&self) -> Result<()> {
        let scopes = match std::fs::read_dir(self.home.join("host/vault-resets")) {
            Ok(scopes) => scopes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        };
        for scope in scopes {
            for path in storage::json_records(&scope?.path(), false)? {
                let plan = storage::read_json::<ResetPlan>(&path)?;
                ensure!(
                    plan.is_some_and(|plan| plan.completed),
                    error("storageBusy", "another credential reset must finish first")
                );
            }
        }
        Ok(())
    }

    fn check_reset_pending(
        &self,
        slots: &BTreeSet<PathBuf>,
        global: bool,
    ) -> Result<BTreeMap<String, String>> {
        for path in storage::json_records(&self.home.join("host/vault-operations"), false)? {
            let op: Value = storage::read(&path)?;
            if op["state"] == "acceptedPending" {
                let slot: Slot = serde_json::from_value(op["slot"].clone())?;
                ensure!(
                    !global && !slots.contains(&self.state_path(&slot)?),
                    error("operationPending", "credential write pending")
                );
            }
        }
        setup::reset_candidates(&self.home)
    }

    fn finish_reset(&self, plan: &ResetPlan, scope: &str, command: &str) -> Result<usize> {
        let (dir, ext) = self.reset_files();
        let host = self.home.join("host");
        let live = host.join(dir);
        let archive = host
            .join(format!("{dir}-archived"))
            .join(scope)
            .join(command);
        let setups = self.check_reset_pending(
            &plan
                .slots
                .iter()
                .map(|t| self.state_path(&t.slot))
                .collect::<Result<_>>()?,
            plan.missing_master,
        )?;
        let mut states = Vec::new();
        for target in &plan.slots {
            let mut state = storage::read_json::<SlotState>(&self.state_path(&target.slot)?)?
                .unwrap_or_else(|| SlotState {
                    version: None,
                    slot: target.slot.clone(),
                    entry_id: Some(target.entry.clone()),
                    revision: target.revision,
                    receipt: None,
                });
            ensure!(state.slot == target.slot, "vault slot metadata mismatch");
            self.recover_for_write(&mut state)?;
            if state.revision == target.revision {
                ensure!(
                    state.entry_id.as_ref() == Some(&target.entry),
                    "reset slot changed"
                );
                state.entry_id = None;
                state.receipt = None;
                state.revision = target
                    .revision
                    .checked_add(1)
                    .context("vault revision exhausted")?;
                states.push(state);
            } else {
                ensure!(
                    state.revision > target.revision
                        && state.entry_id.as_ref() != Some(&target.entry),
                    "reset slot revision changed"
                );
            }
        }
        // 清单已持久化。先撤销离线绑定再归档，中断续跑仍按原请求/条目核验。
        for (id, entry) in &plan.setups {
            setup::revoke_for_reset(&self.home, id, entry)?;
        }
        for (id, entry) in setups {
            if !plan.setups.contains_key(&id) && plan.entries.contains(&entry) {
                setup::revoke_for_reset(&self.home, &id, &entry)?;
            }
        }
        if plan.sqlite {
            let mut db = self.credential_db()?;
            let tx = db.transaction()?;
            for entry in &plan.entries {
                wire::request_id(entry)?;
                tx.execute(
                    "DELETE FROM credentials WHERE entry_id=? AND kind='provider_api_key'",
                    [entry],
                )?;
                tx.execute("UPDATE credential_migrations SET status='discarded' WHERE entry_id=? AND kind='provider_api_key'",[entry])?;
            }
            tx.commit()?;
        } else if !plan.entries.is_empty() {
            durable_directory(&host, &archive)?;
            for entry in &plan.entries {
                wire::request_id(entry)?;
                let filename = format!("{entry}.{ext}");
                let destination = archive.join(&filename);
                let source = live.join(filename);
                if destination.try_exists()? {
                    ensure!(
                        destination.is_file() && !source.try_exists()?,
                        "credential archive conflicts with source"
                    );
                } else {
                    std::fs::rename(source, destination)?;
                }
            }
            File::open(&archive)?.sync_all()?;
            File::open(live)?.sync_all()?;
        }
        for state in states {
            self.save_state(&state)?;
        }
        self.provider_reads.lock().unwrap().clear();
        Ok(plan.entries.len())
    }

    pub(crate) async fn reset_provider_storage(
        &self,
        source: &str,
        targets: ProviderStorage,
        scope: &str,
        command: &str,
        registry: &WorkbenchOwner,
    ) -> Result<usize> {
        wire::request_id(source)?;
        wire::request_id(command)?;
        let path = self.reset_plan_path(scope, command);
        let mut owners = vec![];
        if !path.try_exists()? {
            for reference in targets.references {
                let slot = Slot::ProviderCredential {
                    source_id: source.into(),
                    reference,
                };
                let seed = registry.vault_seed(&slot);
                owners.push((slot, seed));
            }
        }
        let scope = scope.to_owned();
        let command = command.to_owned();
        self.run_locked(json!({"reset":command}), true, move |worker| {
            let unknown = || anyhow::anyhow!("SUBMISSION_UNKNOWN");
            let mut plan = match storage::read_json::<ResetPlan>(&path).map_err(|_| unknown())? {
                Some(plan) if plan.completed => return Ok(plan.entries.len()),
                Some(plan) => {
                    // 中断期间用户可能恢复了原钥匙串。再次移动剩余密文前重新证明主密钥缺失。
                    if plan.missing_master {
                        let (dir, ext) = worker.reset_files();
                        for entry in &plan.entries {
                            wire::request_id(entry).map_err(|_| unknown())?;
                            if worker
                                .home
                                .join("host")
                                .join(dir)
                                .join(format!("{entry}.{ext}"))
                                .try_exists()
                                .map_err(|_| unknown())?
                            {
                                ensure!(worker.missing_master().map_err(|_| unknown())?, unknown());
                                break;
                            }
                        }
                    }
                    plan
                }
                None => {
                    worker.require_no_unfinished_reset()?;
                    let plan = worker.plan_reset(
                        owners,
                        targets.setup_entries,
                        !worker.sqlite_credentials() && worker.missing_master()?,
                    )?;
                    if plan.slots.is_empty() && plan.entries.is_empty() && plan.setups.is_empty() {
                        return Ok(0);
                    }
                    // 归档在清单写入之后才开始。调用方按清单是否落盘区分确定失败与待续跑。
                    durable_directory(&worker.home.join("host"), path.parent().unwrap())?;
                    storage::write(&path, &plan)?;
                    plan
                }
            };
            let archived = worker
                .finish_reset(&plan, &scope, &command)
                .map_err(|_| unknown())?;
            plan.completed = true;
            storage::write(&path, &plan).map_err(|_| unknown())?;
            Ok(archived)
        })
        .await
    }
}

fn durable_directory(host: &Path, directory: &Path) -> Result<()> {
    storage::private_dir(directory)?;
    for parent in directory.ancestors().skip(1) {
        File::open(parent)?.sync_all()?;
        if parent == host {
            break;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_master_reset_archives_pending_import_without_publishing_it() {
        let (_root, registry, source) = crate::workbench_owner::tests::fixture();
        let vault = &registry.vault;
        let name = "AREAL_CREDENTIAL_interrupted";
        let id = registry.pending_credentials_fixture(&source, &[name]);
        registry.seed_fixture(&id, name, json!("fixture"));
        let path = vault
            .home
            .join("host/imports")
            .join(&id)
            .join("record.json");
        let mut record: Value = storage::read(&path).unwrap();
        let receipt = &mut record["vaultReceipts"][0];
        receipt["state"] = json!("acceptedPending");
        let entry = receipt["entryId"].as_str().unwrap().to_owned();
        let slot: Slot = serde_json::from_value(receipt["slot"].clone()).unwrap();
        storage::write(&path, &record).unwrap();
        let targets = || vec![(slot.clone(), registry.vault_seed(&slot))];
        let blocked = vault
            .plan_reset(targets(), Default::default(), false)
            .err()
            .unwrap();
        assert_eq!(
            blocked.downcast_ref::<wire::Error>().unwrap().code,
            "migrationPending"
        );
        let plan = vault
            .plan_reset(targets(), Default::default(), true)
            .unwrap();
        assert!(plan.entries.contains(&entry));
        assert!(
            plan.slots
                .iter()
                .any(|s| s.slot == slot && s.entry == entry)
        );
        let command = uuid::Uuid::new_v4().to_string();
        for _ in 0..2 {
            assert_eq!(vault.finish_reset(&plan, "local", &command).unwrap(), 1);
        }
        assert!(
            vault
                .stored_state(&slot)
                .unwrap()
                .unwrap()
                .entry_id
                .is_none()
        );
        assert_eq!(storage::read::<Value>(&path).unwrap(), record);
    }

    #[test]
    fn missing_master_reset_preserves_remote_owner_even_with_pending_import() {
        let (_root, registry, source) = crate::workbench_owner::tests::fixture();
        let vault = &registry.vault;
        let id = registry.publication_fixture(&source, &[], true);
        let entry = uuid::Uuid::new_v4().to_string();
        vault.write(&entry, &json!("fixture")).unwrap();
        let host = vault.home.join("host");
        let path = host.join("imports").join(&id).join("record.json");
        let mut record: Value = storage::read(&path).unwrap();
        record["vaultReceipts"] = json!([{
            "slot":Slot::RemoteIdentity,"requestId":id,"entryId":entry,
            "revision":1,"state":"completed","sourceDigest":storage::digest(b"remote")
        }]);
        let plan = || vault.plan_reset(vec![], Default::default(), true);
        storage::write(&path, &record).unwrap();
        assert!(plan().is_err());
        record["vaultReceipts"][0]["state"] = json!("acceptedPending");
        storage::write(&path, &record).unwrap();
        assert!(plan().unwrap().entries.contains(&entry));
        storage::write(
            &host.join("remote-state.json"),
            &json!({
                "sourceId":record["sourceId"],"revision":1,"entryId":entry,"allowedProjects":[]
            }),
        )
        .unwrap();
        let blocked = plan().err().unwrap();
        assert_eq!(
            blocked.downcast_ref::<wire::Error>().unwrap().code,
            "storageMissing"
        );
    }

    #[tokio::test]
    async fn setup_r1_pending_blocks_reset_and_archive_revokes_offline_binding() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().canonicalize().unwrap();
        let mut m = WorkbenchOwner::new(&home).unwrap();
        m.vault = Vault::isolated_files(&home);
        let op = crate::workbench_owner::setup::tests::commit(&m);
        let id = op.request_id.clone();
        let receipt = m.commit_setup(op).await.unwrap();
        let path = home.join("host/provider-setups").join(format!("{id}.json"));
        let mut record: Value = storage::read(&path).unwrap();
        for state in ["preparing", "prepared"] {
            record["state"] = json!(state);
            storage::write(&path, &record).unwrap();
            let err = m
                .vault
                .plan_reset(vec![], Default::default(), true)
                .err()
                .expect("pending setup must block reset");
            assert_eq!(
                err.downcast_ref::<wire::Error>().unwrap().code,
                "operationPending"
            );
        }
        record["state"] = json!("completed");
        storage::write(&path, &record).unwrap();
        let plan = m
            .vault
            .plan_reset(vec![], Default::default(), true)
            .unwrap();
        let command = uuid::Uuid::new_v4().to_string();
        for _ in 0..2 {
            assert_eq!(m.vault.finish_reset(&plan, "local", &command).unwrap(), 1);
        }
        let inputs = areal_config::ConfigInputs {
            cwd: home.clone(),
            homedir: home.parent().map(Path::to_path_buf),
            env: [("AREAL_HARNESS_HOME".into(), home.as_os_str().into())].into(),
            ..Default::default()
        };
        let (_, resolved) = areal_config::models::read_resolved(&inputs, &[]).unwrap();
        let offline = crate::OfflineBindings::new(&inputs, &resolved, None);
        assert_eq!(
            offline.resolve(&inputs, record["reference"].as_str()),
            crate::CredentialBinding::MissingEnv
        );
        assert_eq!(m.setup_receipt(&id).unwrap(), receipt);
        assert_eq!(
            m.commit_setup(crate::workbench_owner::setup::tests::commit(&m))
                .await
                .unwrap()["slotRevision"],
            2
        );
    }

    #[test]
    fn provider_storage_recovery_missing_master_plan_accounts_for_all_owned_slots_and_orphans() {
        let dir = tempfile::tempdir().unwrap();
        let registry = WorkbenchOwner::new(dir.path()).unwrap();
        let vault = Vault::isolated_files(dir.path());
        let source = uuid::Uuid::new_v4().to_string();
        let slot = Slot::SubscriptionTransport { source_id: source };
        let owned = uuid::Uuid::new_v4().to_string();
        let orphan = uuid::Uuid::new_v4().to_string();
        for id in [&owned, &orphan] {
            vault.write(id, &json!("synthetic")).unwrap();
        }
        vault
            .save_state(&SlotState {
                version: None,
                slot: slot.clone(),
                revision: 5,
                entry_id: Some(owned.clone()),
                receipt: None,
            })
            .unwrap();
        let empty = vault
            .plan_reset(vec![], Default::default(), vault.missing_master().unwrap())
            .unwrap();
        assert!(empty.entries.is_empty() && empty.slots.is_empty());
        let command = uuid::Uuid::new_v4().to_string();
        let plan = vault.plan_reset(vec![], Default::default(), true).unwrap();
        assert_eq!(plan.entries, BTreeSet::from([owned, orphan]));
        assert_eq!(vault.finish_reset(&plan, "local", &command).unwrap(), 2);
        let saved: SlotState = storage::read(&registry.vault.state_path(&slot).unwrap()).unwrap();
        assert_eq!((saved.entry_id, saved.revision), (None, 6));
    }
}
