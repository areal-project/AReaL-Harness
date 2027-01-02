//! First boot records the old immutable entry IDs before admitting SQLite writes.
//! No Keychain I/O, long-lived DB transaction or interactive prompt on the startup path.
use super::*;
use rusqlite::params;

type Entries = BTreeMap<String, (String, &'static str)>;

fn remember(entries: &mut Entries, slot: &Slot, entry: String) -> Result<()> {
    if let Some(kind) = slot.credential_kind() {
        slot.source_id()?;
        wire::request_id(&entry)?;
        entries.insert(entry, (slot.database_id()?, kind));
    }
    Ok(())
}

fn diagnostic() {
    crate::fault_events::record_and_log(
        "storageAuthorizationRequired",
        "host.credentialMigration",
        "provider",
        "legacyStorage",
        false,
    );
}

impl Vault {
    fn inventory_legacy(&self, registry: &WorkbenchOwner) -> Result<bool> {
        let mut db = self.credential_db()?;
        if !db.query_row(
            "SELECT EXISTS(SELECT 1 FROM meta WHERE key='credential_inventory_v1')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            let mut entries = Entries::new();
            let host = self.home.join("host");
            let mut complete = true;
            for path in storage::json_records(&host.join("vault-slots"), false)? {
                let result = (|| -> Result<()> {
                    let state: SlotState = storage::read(&path)?;
                    ensure!(path == self.state_path(&state.slot)?, "invalid slot path");
                    if let Some(entry) = state.entry_id {
                        remember(&mut entries, &state.slot, entry)?;
                    }
                    Ok(())
                })();
                complete &= result.is_ok();
            }
            // The Host may have crashed between sealing an entry and publishing its slot.
            for path in storage::json_records(&host.join("vault-operations"), false)? {
                let Ok(op) = storage::read::<Value>(&path) else {
                    complete = false;
                    continue;
                };
                if op["state"] == "acceptedPending" {
                    if let (Ok(slot), Some(entry)) = (
                        serde_json::from_value::<Slot>(op["slot"].clone()),
                        op["entryId"].as_str(),
                    ) {
                        complete &= remember(&mut entries, &slot, entry.into()).is_ok();
                    } else {
                        complete = false;
                    }
                }
            }
            match registry.reset_seeds() {
                Ok(seeds) => {
                    for seed in seeds {
                        if seed.state == "completed"
                            && !self.state_path(&seed.slot)?.try_exists()?
                        {
                            complete &= remember(&mut entries, &seed.slot, seed.entry_id).is_ok();
                        }
                    }
                }
                Err(_) => complete = false,
            }
            match crate::workbench_owner::setup::reset_candidates(&self.home) {
                Ok(setups) => {
                    for entry in setups.into_values() {
                        entries.insert(entry.clone(), (entry, "provider_api_key"));
                    }
                }
                Err(_) => complete = false,
            }
            let tx = db.transaction()?;
            for (entry, (slot, kind)) in entries {
                tx.execute("INSERT OR IGNORE INTO credential_migrations(entry_id,slot_id,kind,status)
                    SELECT ?1,?2,?3,'pending' WHERE NOT EXISTS(SELECT 1 FROM credentials WHERE entry_id=?1)",
                    params![entry,slot,kind])?;
            }
            if complete {
                tx.execute("INSERT INTO meta VALUES('credential_inventory_v1','1')", [])?;
            } else {
                crate::fault_events::record_and_log(
                    "credentialInventoryIncomplete",
                    "host.credentialMigration",
                    "provider",
                    "legacyStorage",
                    false,
                );
            }
            tx.commit()?;
        }
        Ok(db.query_row(
            "SELECT EXISTS(SELECT 1 FROM credential_migrations WHERE status='pending')",
            [],
            |r| r.get(0),
        )?)
    }

    pub(crate) fn start_credential_migration(&self, registry: &WorkbenchOwner) {
        if !self.sqlite_credentials() {
            return;
        }
        match self.inventory_legacy(registry) {
            Ok(false) => (),
            Err(_) => {
                crate::fault_events::record_and_log(
                    "credentialInventoryIncomplete",
                    "host.credentialMigration",
                    "provider",
                    "legacyStorage",
                    false,
                );
            }
            Ok(true) => {
                let vault = self.clone();
                tokio::task::spawn_local(async move {
                    if vault.import_pending_credentials(false).await.is_err() {
                        diagnostic();
                    }
                });
            }
        }
    }

    pub(super) async fn import_pending_credentials(&self, interactive: bool) -> Result<()> {
        // Serialize automatic and user-authorized imports with one another, not normal saves.
        self.run(
            json!({"requestId":"legacy-credential-import"}),
            move |mut worker| {
                worker.interaction_allowed = interactive;
                worker.copy_legacy(|entries| worker.read_entries_batch(entries, true))
            },
        )
        .await
    }

    fn copy_legacy(
        &self,
        mut load: impl FnMut(&[String]) -> Result<BTreeMap<String, Result<Option<Value>>>>,
    ) -> Result<()> {
        let mut db = self.credential_db()?;
        let pending = db.prepare("SELECT entry_id FROM credential_migrations WHERE status='pending' ORDER BY entry_id")?
            .query_map([],|r| r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let mut failed = false;
        for batch in pending.chunks(32) {
            let Ok(mut values) = load(batch) else {
                failed = true;
                continue;
            };
            for entry in batch {
                let Some(Ok(Some(value))) = values.remove(entry) else {
                    failed = true;
                    continue;
                };
                // Never keep a transaction open across Keychain I/O. A retry cannot overwrite a new save.
                let tx = db.transaction()?;
                let (slot,kind): (String,String) = tx.query_row(
                    "UPDATE credential_migrations SET status='completed' WHERE entry_id=? AND status='pending' RETURNING slot_id,kind",
                    [entry],|r|Ok((r.get(0)?,r.get(1)?)))?;
                sqlite::insert(&tx, entry, &slot, &kind, &value)?;
                tx.commit()?;
            }
        }
        self.invalidate_provider_reads();
        ensure!(
            !failed,
            error(
                "storageAuthorizationRequired",
                "some previous credentials still require authorization"
            )
        );
        Ok(())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    fn seed(vault: &Vault, slot: Slot, value: &Value) -> Result<(String, Vec<(PathBuf, Vec<u8>)>)> {
        let entry = uuid::Uuid::new_v4().to_string();
        let sealed = crate::credential_io::seed_sealed(&vault.home, &[19; 32], &entry, value)?;
        let path = vault.state_path(&slot)?;
        vault.save_state(&SlotState {
            version: None,
            slot,
            revision: 3,
            entry_id: Some(entry.clone()),
            receipt: None,
        })?;
        let backup = [path, sealed]
            .into_iter()
            .map(|p| Ok((p.clone(), std::fs::read(p)?)))
            .collect::<Result<_>>()?;
        Ok((entry, backup))
    }

    #[tokio::test]
    async fn sealed_credentials_migrate_once_preserving_slots_envelopes_and_revocations()
    -> Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path();
        let owner = WorkbenchOwner::new(home)?;
        let mut vault = Vault::new(home);
        vault.legacy_fixture_key = Some([19; 32]);
        let source = uuid::Uuid::new_v4().to_string();
        let records = [
            (
                Slot::model(&source, "AREAL_CREDENTIAL_fixture"),
                json!("synthetic-key"),
            ),
            (
                Slot::SubscriptionAccount {
                    source_id: source.clone(),
                    provider_id: "openai".into(),
                },
                json!({"kind":"grant","payload":{"access":"synthetic-access","refresh":"synthetic-refresh","idToken":"synthetic-id","extensions":[1,2,3]}}),
            ),
            (
                Slot::SubscriptionTransport {
                    source_id: source.clone(),
                },
                Value::Null,
            ),
        ];
        let mut backups = vec![];
        for (slot, value) in &records {
            let (id, files) = seed(&vault, slot.clone(), value)?;
            backups.push((id, files));
        }
        assert!(vault.inventory_legacy(&owner)?);
        vault.import_pending_credentials(false).await?;
        assert_eq!(vault.backend_read_count(), 1);
        assert_eq!(vault.interactive_reads.load(Ordering::Relaxed), 0);
        let restarted = Vault::new(home);
        assert!(!restarted.inventory_legacy(&owner)?);
        restarted
            .authorize_provider_storage(&source, ProviderStorage::default(), &owner)
            .await?;
        for ((id, files), (slot, value)) in backups.iter().zip(records) {
            assert!(restarted.read_slot(&slot, id)?.as_ref() == Some(&value));
            for (path, bytes) in files {
                assert!(std::fs::read(path)? == *bytes);
            }
        }
        assert_eq!(restarted.backend_read_count(), 0);
        let db = restarted.credential_db()?;
        assert_eq!(
            db.query_row(
                "SELECT COUNT(*) FROM credential_migrations WHERE status='completed'",
                [],
                |r| r.get::<_, i64>(0)
            )?,
            3
        );
        Ok(())
    }

    #[tokio::test]
    async fn locked_import_allows_new_saves_and_explicit_authorization_retries_only_pending_entries()
    -> Result<()> {
        let temp = tempfile::tempdir()?;
        let owner = WorkbenchOwner::new(temp.path())?;
        let mut vault = Vault::new(temp.path());
        vault.legacy_fixture_key = Some([19; 32]);
        vault.locked.set(true);
        let source = uuid::Uuid::new_v4().to_string();
        let slot = Slot::model(&source, "AREAL_CREDENTIAL_previous");
        let (old, backup) = seed(&vault, slot.clone(), &json!("previous"))?;
        assert!(vault.inventory_legacy(&owner)?);
        let err = vault.import_pending_credentials(false).await.unwrap_err();
        assert_eq!(
            err.downcast_ref::<wire::Error>().unwrap().code,
            "storageAuthorizationRequired"
        );
        assert_eq!(
            vault
                .read_slot(&slot, &old)
                .unwrap_err()
                .downcast_ref::<wire::Error>()
                .unwrap()
                .code,
            "storageAuthorizationRequired"
        );
        let fresh = uuid::Uuid::new_v4().to_string();
        vault.write_slot(&slot, &fresh, &json!("new"))?;
        let db = vault.credential_db()?;
        db.execute_batch("CREATE TRIGGER interrupt_copy BEFORE INSERT ON credentials BEGIN SELECT RAISE(ABORT,'interrupted'); END;")?;
        assert!(
            vault
                .authorize_provider_storage(&source, ProviderStorage::default(), &owner)
                .await
                .is_err()
        );
        assert!(vault.inventory_legacy(&owner)?);
        db.execute_batch("DROP TRIGGER interrupt_copy")?;
        vault
            .authorize_provider_storage(&source, ProviderStorage::default(), &owner)
            .await?;
        assert_eq!(vault.read_slot(&slot, &fresh)?, Some(json!("new")));
        assert_eq!(vault.read_slot(&slot, &old)?, Some(json!("previous")));
        vault
            .authorize_provider_storage(&source, ProviderStorage::default(), &owner)
            .await?;
        assert_eq!(vault.backend_read_count(), 3);
        assert_eq!(vault.interactive_reads.load(Ordering::Relaxed), 2);
        for (path, bytes) in backup {
            assert!(std::fs::read(path)? == bytes);
        }
        Ok(())
    }
}
