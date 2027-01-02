//! First boot records the old immutable entry IDs before admitting SQLite writes.
//! No Keychain I/O, long-lived DB transaction or interactive prompt on the startup path.
use super::*;
use rusqlite::{OptionalExtension, params};

type Entries = BTreeMap<String, (String, &'static str)>;

fn remember(entries: &mut Entries, slot: &Slot, entry: String) -> Result<()> {
    if let Some(kind) = slot.credential_kind() {
        slot.source_id()?;
        wire::request_id(&entry)?;
        entries.insert(entry, (slot.database_id()?, kind));
    }
    Ok(())
}

// Inventory keeps every readable sibling. Reset collects the same results fail-closed.
fn inventory_files<T>(
    scan: Result<impl Iterator<Item = Result<T>>>,
    mut visit: impl FnMut(T) -> Result<()>,
) -> bool {
    let Ok(files) = scan else { return false };
    let mut complete = true;
    for file in files {
        complete &= file.and_then(&mut visit).is_ok();
    }
    complete
}

fn has_pending(db: &rusqlite::Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM credential_migrations WHERE status='pending')",
        [],
        |r| r.get(0),
    )?)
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
    pub(super) fn inventory_legacy(&self, registry: &WorkbenchOwner) -> Result<bool> {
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
            complete &= inventory_files(registry.inventory_seeds(), |seed| {
                ensure!(seed.state == "completed", "credential import pending");
                if !self.state_path(&seed.slot)?.try_exists()? {
                    remember(&mut entries, &seed.slot, seed.entry_id)?;
                }
                Ok(())
            });
            complete &= inventory_files(
                crate::workbench_owner::setup::inventory_candidates(&self.home),
                |(_, entry)| {
                    entries.insert(entry.clone(), (entry, "provider_api_key"));
                    Ok(())
                },
            );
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
        has_pending(&db)
    }

    pub(crate) fn start_credential_migration(
        &self,
        registry: &WorkbenchOwner,
    ) -> Option<impl Future<Output = ()> + '_> {
        if !self.sqlite_credentials() {
            return None;
        }
        match self.inventory_legacy(registry) {
            Ok(false) => None,
            Err(_) => {
                crate::fault_events::record_and_log(
                    "credentialInventoryIncomplete",
                    "host.credentialMigration",
                    "provider",
                    "legacyStorage",
                    false,
                );
                None
            }
            Ok(true) => Some(async {
                if self.import_pending_credentials(false).await.is_err() {
                    diagnostic();
                }
            }),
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
        for batch in pending.chunks(32) {
            let Ok(mut values) = load(batch) else {
                continue;
            };
            for entry in batch {
                let value = match values.remove(entry) {
                    Some(Ok(Some(value))) => value,
                    Some(Ok(None)) => {
                        db.execute(
                            "UPDATE credential_migrations SET status='discarded' WHERE entry_id=? AND status='pending'",
                            [entry],
                        )?;
                        continue;
                    }
                    _ => continue,
                };
                // Never keep a transaction open across Keychain I/O. A retry cannot overwrite a new save.
                let tx = db.transaction()?;
                let row: Option<(String, String)> = tx
                    .query_row(
                        "UPDATE credential_migrations SET status='completed'
                     WHERE entry_id=? AND status='pending' RETURNING slot_id,kind",
                        [entry],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                // A save can supersede the entry while the helper is reading it.
                let Some((slot, kind)) = row else { continue };
                sqlite::insert(&tx, entry, &slot, &kind, &value)?;
                tx.commit()?;
            }
        }
        self.invalidate_provider_reads();
        ensure!(
            !has_pending(&db)?,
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

    type Backup = Vec<(PathBuf, Vec<u8>)>;

    fn seed(vault: &Vault, slot: Slot, value: &Value) -> Result<(String, Backup)> {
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

    impl Vault {
        pub(crate) fn seed_legacy_subscription(&mut self, source: &str) -> Result<()> {
            self.legacy_fixture_key = Some([19; 32]);
            seed(
                self,
                Slot::SubscriptionTransport {
                    source_id: source.into(),
                },
                &json!({"token":"fixture-token","port":0,"network":{}}),
            )?;
            seed(
                self,
                Slot::SubscriptionAccount {
                    source_id: source.into(),
                    provider_id: "openai".into(),
                },
                &json!({"kind":"registration","payload":{"hostId":"urn:uuid:fixture"}}),
            )?;
            let owners = self.home.join("host/subscription-owners");
            storage::private_dir(&owners)?;
            storage::write(
                &owners.join(format!("{source}.json")),
                &json!({"owner":"nativeV1","sourceId":source,"accountRevision":3,"transportRevision":3}),
            )
        }
    }

    #[tokio::test]
    async fn incomplete_inventory_preserves_healthy_files_and_retries_on_authorization()
    -> Result<()> {
        use crate::workbench_owner::setup;
        let temp = tempfile::tempdir()?;
        let home = temp.path();
        let owner = WorkbenchOwner::new(home)?;
        let mut vault = Vault::new(home);
        vault.legacy_fixture_key = Some([19; 32]);
        let source = uuid::Uuid::new_v4().to_string();
        let (setup_entry, _) = setup::migration_fixture(home, false)?;
        let (pending, path) = setup::migration_fixture(home, true)?;
        let import = uuid::Uuid::new_v4().to_string();
        let repaired = uuid::Uuid::new_v4().to_string();
        let record = |entry: &str| {
            json!({
                "requestId":entry,"sourceId":source,"phase":"committed","manifestDigest":"",
                "source":{"profile":home,"coreHome":home,"legacyServiceHome":home},
                "bindings":[],"originals":[],"secrets":[],"fences":[],"blockers":[],
                "vaultReceipts":[{"requestId":entry,"revision":1,"entryId":entry,
                  "slot":Slot::model(&source,&format!("AREAL_CREDENTIAL_{}",entry.replace('-', ""))),
                  "sourceDigest":"","state":"completed"}]
            })
        };
        let imports = home.join("host/imports");
        for entry in [&import, &repaired] {
            storage::private_dir(&imports.join(entry))?;
        }
        let broken = imports.join(&repaired).join("record.json");
        storage::write(&imports.join(&import).join("record.json"), &record(&import))?;
        storage::write_bytes(&broken, b"{")?;
        for entry in [&setup_entry, &pending, &import, &repaired] {
            crate::credential_io::seed_sealed(home, &[19; 32], entry, &json!(entry))?;
        }
        assert!(setup::reset_candidates(home).is_err());
        assert!(owner.reset_seeds().is_err());
        assert!(vault.inventory_legacy(&owner)?);
        vault.import_pending_credentials(false).await?;
        for entry in [&setup_entry, &import] {
            assert_eq!(vault.read_credential(entry, false)?, Some(json!(entry)));
        }
        for entry in [&pending, &repaired] {
            assert_eq!(vault.read_credential(entry, false)?, None);
        }
        let mut binding: Value = storage::read(&path)?;
        binding["state"] = json!("completed");
        storage::write(&path, &binding)?;
        storage::write(&broken, &record(&repaired))?;
        vault
            .authorize_provider_storage(&source, ProviderStorage::default(), &owner)
            .await?;
        for entry in [&pending, &repaired] {
            assert_eq!(vault.read_credential(entry, false)?, Some(json!(entry)));
        }
        assert_eq!(vault.backend_read_count(), 2);
        Ok(())
    }

    #[tokio::test]
    async fn missing_pending_write_settles_without_authorization() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let owner = WorkbenchOwner::new(temp.path())?;
        let vault = Vault::new(temp.path());
        let source = uuid::Uuid::new_v4().to_string();
        storage::write(&temp.path().join("host/identity.json"), &source)?;
        let slot = Slot::model(&source, "AREAL_CREDENTIAL_missing");
        let id = uuid::Uuid::new_v4().to_string();
        let entry = uuid::Uuid::new_v4().to_string();
        vault.save_operation(&json!({"requestId":id,"method":"vault.replace","slot":slot,
            "previousRevision":0,"entryId":entry,"state":"acceptedPending"}))?;
        assert!(vault.inventory_legacy(&owner)?);
        vault.copy_legacy(|_| Ok(BTreeMap::from([(entry.clone(), Ok(None))])))?;
        assert_eq!(vault.read_slot(&slot, &entry)?, None);
        let receipt = vault.operation(&id, &owner)?.unwrap();
        assert_eq!(receipt["state"], "blocked");
        assert_eq!(receipt["error"]["code"], "storageWriteNotApplied");
        vault
            .authorize_provider_storage(&source, ProviderStorage::default(), &owner)
            .await?;
        assert!(!vault.inventory_legacy(&owner)?);
        assert_eq!(vault.backend_read_count(), 0);
        Ok(())
    }

    #[tokio::test]
    async fn replacing_locked_slot_does_not_block_sibling_after_receipt_gc() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let owner = WorkbenchOwner::new(temp.path())?;
        let mut vault = Vault::new(temp.path());
        vault.legacy_fixture_key = Some([19; 32]);
        vault.locked.set(true);
        let source = uuid::Uuid::new_v4().to_string();
        storage::write(&temp.path().join("host/identity.json"), &source)?;
        let slot = Slot::model(&source, "AREAL_CREDENTIAL_replace");
        let sibling = Slot::model(&source, "AREAL_CREDENTIAL_keep");
        let (old, _) = seed(&vault, slot.clone(), &json!("old"))?;
        let (keep, _) = seed(&vault, sibling.clone(), &json!("keep"))?;
        let id = uuid::Uuid::new_v4().to_string();
        vault.save_operation(&json!({"requestId":id,"method":"vault.replace","slot":slot,
            "previousRevision":2,"revision":3,"entryId":old,"state":"completed"}))?;
        assert!(vault.inventory_legacy(&owner)?);
        assert!(vault.import_pending_credentials(false).await.is_err());
        let saved = vault.dispatch(
            "vault.replace",
            json!({"slot":slot,"value":"new",
            "requestId":uuid::Uuid::new_v4().to_string(),"expectedRevision":3,
            "expectedGeneration":"fixture"}),
            "fixture",
            &owner,
        )?;
        std::fs::remove_file(vault.operation_path(&id))?;
        assert!(!crate::credential_io::entry_is_owned(temp.path(), &old)?);
        vault
            .authorize_provider_storage(&source, ProviderStorage::default(), &owner)
            .await?;
        assert_eq!(vault.read_slot(&slot, &old)?, None);
        assert_eq!(
            vault.read_slot(&slot, saved["entryId"].as_str().unwrap())?,
            Some(json!("new"))
        );
        assert_eq!(vault.read_slot(&sibling, &keep)?, Some(json!("keep")));
        assert!(!vault.inventory_legacy(&owner)?);
        Ok(())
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
        let other = Slot::model(&source, "AREAL_CREDENTIAL_other");
        vault.write_slot(&other, &fresh, &json!("new"))?;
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
        assert_eq!(vault.read_slot(&other, &fresh)?, Some(json!("new")));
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
