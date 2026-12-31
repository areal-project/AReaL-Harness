use super::*;
use uuid::Uuid;

impl WorkbenchOwner {
    pub(crate) fn register_fixture(&self, source: &Source) -> String {
        if let Some(id) = self.source(source.clone(), &[]).unwrap()["sourceId"].as_str() {
            return id.into();
        }
        let request_id = Uuid::new_v4().to_string();
        self.register_source(RegisterSource {
            request_id,
            _expected_generation: "fixture".into(),
            source: source.clone(),
        })
        .unwrap()["sourceId"]
            .as_str()
            .unwrap()
            .into()
    }

    // 直接构造已落盘的交接证据，不运行旧写者或导入流程。
    pub(crate) fn publication_fixture(
        &self,
        source: &Source,
        projects: &[ProjectRegistration],
        pending: bool,
    ) -> String {
        let mut record = Record::new(Uuid::new_v4().to_string(), source.clone(), Phase::Fencing);
        record.progressive = true;
        let directory = self.directory(&record.request_id).unwrap();
        storage::private_dir(&directory).unwrap();
        for name in ["providers.json", "provider-credentials.json"] {
            let original = match storage::read_bytes(&source.core_home.join(name)).unwrap() {
                None => Original::Absent,
                Some(bytes) => {
                    let backup_id = Uuid::new_v4().to_string();
                    let backups = directory.join("backups");
                    storage::private_dir(&backups).unwrap();
                    storage::write_bytes(&backups.join(format!("{backup_id}.bytes")), &bytes)
                        .unwrap();
                    Original::Bytes {
                        sha256: storage::digest(&bytes),
                        byte_length: bytes.len() as u64,
                        backup_id,
                    }
                }
            };
            record.originals.push(OriginalFile {
                role: name.into(),
                relative_name: name.into(),
                original,
            });
        }
        for registration in projects {
            let alias = registration.project_id.clone();
            record.bindings.push(Binding {
                alias: Alias {
                    profile: source.profile.clone(),
                    project_id: alias.clone(),
                },
                project_id: alias.clone(),
                workspace: registration.workspace.clone(),
                data_dir: registration.data_dir.clone(),
                scratch_dir: source.core_home.join(alias).join("scratch"),
                default_binding: registration.default_binding,
                logical_alias: None,
                worktree_request_id: None,
                projectless_request_id: None,
                registration: registration.clone(),
            });
        }
        self.publish_fixture_record(&record);
        if !pending {
            self.commit_fixture(&record.request_id);
        }
        record.request_id
    }

    fn publish_fixture_record(&self, record: &Record) {
        self.save(record).unwrap();
        storage::write(
            &self
                .directory(&record.request_id)
                .unwrap()
                .join("source-published.json"),
            &json!({"version":1,"sourceDigest":self.source_digest(record).unwrap()}),
        )
        .unwrap();
    }

    pub(crate) fn commit_fixture(&self, id: &str) {
        let record = self.read(id).unwrap();
        storage::write(&self.directory(id).unwrap().join("committed.json"), &Commit{
            bundle_digest:self.bundle_digest(&record).unwrap(),
            receipt:json!({"requestId":id,"sourceId":record.source_id,"bindings":record.bindings})
        }).unwrap();
    }

    pub(crate) fn pending_credentials_fixture(
        &self,
        source: &Source,
        references: &[&str],
    ) -> String {
        let id = self.publication_fixture(source, &[], true);
        let mut record = self.read(&id).unwrap();
        for name in references {
            record.secrets.push(Secret {
                slot: vault::Slot::model(&record.source_id, name),
                source_digest: storage::digest(name.as_bytes()),
                relative_name: "provider-credentials.json".into(),
                read_path: "unused".into(),
                entry_id: Uuid::new_v4().to_string(),
            });
        }
        self.publish_fixture_record(&record);
        id
    }

    pub(crate) fn seed_fixture(&self, id: &str, name: &str, value: Value) {
        let mut record = self.read(id).unwrap();
        let slot = vault::Slot::model(&record.source_id, name);
        let secret = record.secrets.iter().find(|s| s.slot == slot).unwrap();
        self.vault.write(&secret.entry_id, &value).unwrap();
        record.vault_receipts.push(vault::Receipt {
            request_id: secret.entry_id.clone(),
            slot,
            revision: 1,
            entry_id: secret.entry_id.clone(),
            source_digest: secret.source_digest.clone(),
            state: "completed".into(),
        });
        self.save(&record).unwrap();
    }
}

pub(crate) fn gui_registration(source: &Source, id: &str, workspace: &Path) -> ProjectRegistration {
    ProjectRegistration {
        project_id: id.into(),
        workspace: workspace.into(),
        data_dir: source.core_home.join(id).join("state"),
        source: ProjectSource::Gui {
            profile: source.profile.clone(),
            // 过渡：到 0.2.0 删。夹具保留协议中的项目别名。
            legacy_project_id: id.into(),
        },
        default_binding: false,
    }
}

pub(crate) fn fixture() -> (tempfile::TempDir, WorkbenchOwner, Source) {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path().canonicalize().unwrap();
    let source = Source {
        profile: base.join("profile"),
        core_home: base.join("core"),
        // 过渡：到 0.2.0 删。夹具使用完整来源身份。
        legacy_service_home: base.join("previous"),
    };
    for dir in [&source.profile, &source.core_home, &base.join("host")] {
        storage::private_dir(dir).unwrap();
    }
    let mut registry = WorkbenchOwner::new(&base).unwrap();
    registry.vault = vault::Vault::isolated_files(&base);
    (temp, registry, source)
}

#[test]
fn registration_retries_by_request_and_rejects_an_unclaimed_catalog() {
    let (_temp, registry, source) = fixture();
    let request_id = Uuid::new_v4().to_string();
    let register = |registry: &WorkbenchOwner| {
        registry.register_source(RegisterSource {
            request_id: request_id.clone(),
            _expected_generation: "fixture".into(),
            source: source.clone(),
        })
    };
    let catalog = source.core_home.join("projects.json");
    std::fs::write(&catalog, b"[]").unwrap();
    assert!(
        register(&registry)
            .unwrap_err()
            .to_string()
            .contains("migrationPending")
    );
    assert_eq!(std::fs::read(&catalog).unwrap(), b"[]");
    assert!(registry.operation(&request_id).unwrap().is_none());
    std::fs::remove_file(catalog).unwrap();
    let reply = register(&registry).unwrap();
    assert_eq!(register(&registry).unwrap(), reply);
    let restarted = WorkbenchOwner::new(&registry.home).unwrap();
    assert_eq!(
        restarted.source(source.clone(), &[]).unwrap()["sourceId"],
        reply["sourceId"]
    );
    assert_eq!(register(&restarted).unwrap(), reply);
    // Registered sources are retained as evidence, not as live import commands.
    let saved = WorkbenchOwner::reader(&registry.home)
        .read(&request_id)
        .unwrap();
    assert_eq!(saved.request_id, request_id);
    assert_eq!(saved.source, source);
    assert_eq!(saved.source_id, reply["sourceId"]);
    assert!(
        WorkbenchOwner::operation_offline(&registry.home, &request_id)
            .unwrap()
            .is_none()
    );
}

#[test]
fn interrupted_publication_keeps_sibling_available_and_unpublished_store_reserved() {
    let (_temp, registry, source) = fixture();
    let projects = ["a".repeat(24), "b".repeat(24)]
        .map(|id| gui_registration(&source, &id, &registry.home.join(&id)));
    let id = registry.publication_fixture(&source, &projects, true);
    let r = registry.read(&id).unwrap();
    let directory = registry.directory(&id).unwrap().join("projects");
    storage::private_dir(&directory).unwrap();
    let marker = directory.join(format!("{}.json", projects[0].project_id));
    storage::write(&marker,&json!({"version":1,"sourceDigest":registry.source_digest(&r).unwrap(),"projectId":projects[0].project_id})).unwrap();
    let restarted = WorkbenchOwner::new(&registry.home).unwrap();
    assert_eq!(restarted.published().unwrap(), projects[..1]);
    assert_eq!(
        restarted.pending_projects().unwrap(),
        vec![(projects[1].clone(), id.clone())]
    );
    assert!(
        restarted
            .unpublished_reserved(&projects[1].project_id)
            .unwrap()
    );
    assert!(
        restarted
            .check_registration_reservations(&projects[1], std::iter::empty())
            .is_err()
    );
    assert!(restarted.subscription_retired(&r.source_id, &id).is_err());
    assert_eq!(
        restarted.operation(&id).unwrap().unwrap()["state"],
        "acceptedPending"
    );
    storage::write(
        &marker,
        &json!({"version":1,"sourceDigest":"wrong","projectId":projects[0].project_id}),
    )
    .unwrap();
    assert!(restarted.published().is_err());
}

#[tokio::test]
async fn existing_seed_is_noninteractive_and_cannot_revive_a_revoked_slot() {
    let (_temp, registry, source) = fixture();
    let name = "AREAL_CREDENTIAL_fixture";
    let request = registry.pending_credentials_fixture(&source, &[name]);
    let id = registry.read(&request).unwrap().source_id;
    let slot = vault::Slot::model(&id, name);
    assert!(registry.vault_seed(&slot).is_err());
    registry.seed_fixture(&request, name, json!("original"));
    assert_eq!(
        registry
            .credential_for_source_async(&id, name)
            .await
            .unwrap()
            .as_deref(),
        Some("original")
    );
    for (revision, value) in [(1, json!("replacement")), (2, Value::Null)] {
        registry.vault.dispatch("vault.replace",json!({"requestId":Uuid::new_v4(),"expectedGeneration":"fixture","slot":slot,"expectedRevision":revision,"value":value}),"fixture",&registry).unwrap();
        let mut restarted = WorkbenchOwner::new(&registry.home).unwrap();
        restarted.vault = vault::Vault::isolated_files(&registry.home);
        assert_eq!(
            restarted
                .credential_for_source_async(&id, name)
                .await
                .unwrap()
                .as_deref(),
            value.as_str()
        );
        assert_eq!(
            restarted
                .vault
                .interactive_reads
                .load(std::sync::atomic::Ordering::SeqCst),
            0
        );
    }
}

fn remote_record(registry: &WorkbenchOwner, source: &Source) -> Record {
    let id = registry.publication_fixture(source, &[], true);
    let mut record = registry.read(&id).unwrap();
    let entry = Uuid::new_v4().to_string();
    let digest = storage::digest(b"remote");
    record.secrets.push(Secret {
        slot: vault::Slot::RemoteIdentity,
        source_digest: digest.clone(),
        relative_name: "remote.json".into(),
        read_path: source.core_home.join("remote.json"),
        entry_id: entry.clone(),
    });
    record.vault_receipts.push(vault::Receipt {
        slot: vault::Slot::RemoteIdentity,
        request_id: Uuid::new_v4().to_string(),
        source_digest: digest,
        entry_id: entry,
        revision: 1,
        state: "completed".into(),
    });
    registry.publish_fixture_record(&record);
    record
}

#[test]
fn relay_requires_exact_fence_and_original_local_store() {
    let (_root, registry, source) = fixture();
    let record = remote_record(&registry, &source);
    let entry = &record.vault_receipts[0].entry_id;
    registry
        .vault
        .write(entry, &json!({"relayProfiles":[{"kind":"local"}]}))
        .unwrap();
    registry.commit_fixture(&record.request_id);
    let lookup = || registry.local_relay_home(&record.source_id);
    assert!(
        lookup()
            .unwrap_err()
            .to_string()
            .contains("original local Relay store is missing")
    );
    let store = source.core_home.join("relay-service/local");
    storage::private_dir(store.parent().unwrap()).unwrap();
    std::os::unix::fs::symlink(&source.profile, &store).unwrap();
    assert!(
        lookup()
            .unwrap_err()
            .to_string()
            .contains("store path changed")
    );
    std::fs::remove_file(&store).unwrap();
    storage::private_dir(&store).unwrap();
    let fence = source.core_home.join("provider-credentials.json");
    let expected = registry.fence_bytes(&record, &record.originals[1]).unwrap();
    storage::write_bytes(&fence, &[expected.as_slice(), b"\n"].concat()).unwrap();
    assert!(
        lookup()
            .unwrap_err()
            .to_string()
            .contains("source fence changed")
    );
    storage::write_bytes(&fence, &expected).unwrap();
    let owner = lookup().unwrap().unwrap();
    assert_eq!(owner.core_home, source.core_home);
    assert_eq!(owner.fence_digest, storage::digest(&expected));
}

#[test]
fn worktree_schedule_tracks_live_deletion_and_directory_owner() {
    let (_root, registry, source) = fixture();
    let alias = "a".repeat(24);
    let mut project = gui_registration(&source, &alias, &source.profile);
    project.project_id = "canonical".into();
    assert!(registry.scheduling_metadata(&project).is_err());
    registry.register_fixture(&source);
    assert_eq!(
        registry.scheduling_metadata(&project).unwrap(),
        Some((source.core_home.clone(), alias.clone()))
    );
    let directory = source.core_home.join("worktree-requests");
    std::os::unix::fs::symlink(&source.profile, &directory).unwrap();
    assert!(registry.assert_scheduling_available(&project).is_err());
    std::fs::remove_file(&directory).unwrap();
    storage::private_dir(&directory).unwrap();
    let uid = std::fs::metadata(&directory).unwrap().uid();
    assert!(scheduling::check_worktree_directory(&directory, uid ^ 1).is_err());
    let path = directory.join("operation.json");
    for row in [
        json!({"executionProjectId":alias,"deleted":true}),
        json!({"executionProjectId":alias,"deletion":{"status":"running"}}),
        json!({"executionProjectId":project.project_id,"deletion":{"status":"unknown"}}),
    ] {
        storage::write(&path, &row).unwrap();
        let failure = registry.assert_scheduling_available(&project).unwrap_err();
        assert_eq!(
            failure.downcast_ref::<wire::Error>().unwrap().code,
            "scheduleWorktreeUnavailable"
        );
    }
    storage::write(&path, &json!({"executionProjectId":"other","deleted":true})).unwrap();
    registry.assert_scheduling_available(&project).unwrap();
}

#[test]
fn suppression_uses_verified_lifecycle_backup_and_original_alias() {
    let (_root, registry, source) = fixture();
    let project = gui_registration(&source, "canonical", &source.profile);
    let id = registry.publication_fixture(&source, &[project], true);
    let mut record = registry.read(&id).unwrap();
    let alias = "a".repeat(24);
    record.bindings[0].alias.project_id = alias.clone();
    let bytes = serde_json::to_vec(
        &json!({"version":1,"targets":[{"projectId":alias,"scheduleActivationSuppressed":true}]}),
    )
    .unwrap();
    let backups = registry.directory(&id).unwrap().join("backups");
    storage::private_dir(&backups).unwrap();
    let path = backups.join("stop.bytes");
    storage::write_bytes(&path, &bytes).unwrap();
    record.originals.push(OriginalFile {
        role: "lifecycleOperation".into(),
        relative_name: format!("lifecycle-operations/{}.json", Uuid::new_v4()),
        original: Original::Bytes {
            backup_id: "stop".into(),
            sha256: storage::digest(&bytes),
            byte_length: bytes.len() as u64,
        },
    });
    registry.publish_fixture_record(&record);
    registry.commit_fixture(&id);
    let suppressed = || {
        registry
            .scheduling_suppressed(&BTreeSet::new(), &[])
            .unwrap()
            .pop()
            .unwrap()
            .suppressed
    };
    assert_eq!(
        suppressed().unwrap(),
        BTreeSet::from(["canonical".to_owned()])
    );
    storage::write(&path, &json!({"version":1,"targets":[]})).unwrap();
    assert!(
        suppressed()
            .unwrap_err()
            .to_string()
            .contains("backup digest mismatch")
    );
}

#[test]
fn provider_metadata_accepts_only_original_or_proven_retired_bytes() {
    let (_root, registry, source) = fixture();
    storage::write(
        &source.core_home.join("providers.json"),
        &json!({"data":[{"id":"fixture","secret":"private","apiKeyEnv":"unverified"}]}),
    )
    .unwrap();
    storage::write(
        &source.core_home.join("provider-credentials.json"),
        &json!({"migrated":["original.toml"]}),
    )
    .unwrap();
    let id = registry.publication_fixture(&source, &[], false);
    let record = registry.read(&id).unwrap();
    let metadata = || registry.source_credential_metadata(&record.source_id);
    let original = metadata().unwrap();
    // 过渡：到 0.2.0 删。已发布配置仅投影非秘密字段。
    assert_eq!(
        original["legacyProviders"],
        json!({"data":[{"id":"fixture"}]})
    );
    assert_eq!(original["migratedConfigPaths"], json!(["original.toml"]));
    let directory = registry.directory(&id).unwrap();
    let Original::Bytes {
        backup_id, sha256, ..
    } = &record.originals[0].original
    else {
        panic!("missing provider backup")
    };
    let backup = directory.join("backups").join(format!("{backup_id}.bytes"));
    let retired = br#"{"data":[{"id":"fixture"}]}"#;
    storage::write_bytes(&backup, retired).unwrap();
    assert!(
        metadata()
            .unwrap_err()
            .to_string()
            .contains("backup digest mismatch")
    );
    storage::write(&directory.join("retirement.json"), &json!({
        "requestId":Uuid::new_v4(),"migrationId":id,"sourceId":record.source_id,"manifestDigest":record.manifest_digest,
        "committedBundleDigest":registry.bundle_digest(&record).unwrap(),"planId":Uuid::new_v4(),"completed":true,
        "items":[{"target":{"site":"backup","relativeName":"providers.json","backupId":backup_id,
            "beforeDigest":sha256,"afterDigest":storage::digest(retired),"byteLength":retired.len()},
            "derivedFromOriginal":true,"applied":true}]
    })).unwrap();
    assert_eq!(metadata().unwrap(), original);
    storage::write(&backup, &json!({"data":[]})).unwrap();
    assert!(metadata().is_err());
}

#[test]
fn remote_seed_requires_selected_source_and_verified_completed_entry() {
    let (_root, registry, source) = fixture();
    let mut record = remote_record(&registry, &source);
    let entry = record.vault_receipts[0].entry_id.clone();
    let pending = || {
        let err = registry.remote_seed().unwrap_err();
        assert_eq!(
            err.downcast_ref::<wire::Error>().unwrap().code,
            "migrationPending"
        );
    };
    pending();
    record.verified_remote_entry = Some(entry.clone());
    record.vault_receipts[0].state = "acceptedPending".into();
    registry.save(&record).unwrap();
    pending();
    record.vault_receipts[0].state = "completed".into();
    registry.save(&record).unwrap();
    assert_eq!(
        registry.remote_seed().unwrap(),
        Some((record.source_id.clone(), entry, vec![]))
    );
    storage::write(
        &registry.home.join("host/remote-state.json"),
        &json!({
            "sourceId":Uuid::new_v4(),"revision":1,"entryId":Uuid::new_v4(),"allowedProjects":[]
        }),
    )
    .unwrap();
    assert_eq!(registry.remote_seed().unwrap(), None);
}

#[test]
fn canonical_source_refuses_a_development_copy() {
    let (_root, registry, source) = fixture();
    storage::write(&source.core_home.join(".areal-test-copy.json"), &json!({})).unwrap();
    let failure = registry.source(source, &[]).unwrap_err();
    assert_eq!(
        failure.downcast_ref::<wire::Error>().unwrap().code,
        "testCopySource"
    );
}

#[test]
fn bundle_digest_omits_empty_adoptions_and_binds_recorded_ones() {
    let (_root, registry, source) = fixture();
    let id = registry.publication_fixture(&source, &[], false);
    let mut record = registry.read(&id).unwrap();
    let mut bundle = json!({"source":source,"sourceId":record.source_id,"manifestDigest":"","bindings":[],"vaultReceipts":[],"fences":[]});
    let digest = |value: &Value| storage::digest(&serde_json::to_vec(value).unwrap());
    assert_eq!(registry.bundle_digest(&record).unwrap(), digest(&bundle));
    record
        .prior_boot_adoptions
        .push(json!({"generation":"original"}));
    bundle["priorBootAdoptions"] = json!(record.prior_boot_adoptions);
    assert_eq!(registry.bundle_digest(&record).unwrap(), digest(&bundle));
    assert!(registry.committed(&record).is_err());
}

#[test]
fn registration_requires_matching_store_and_unambiguous_profile() {
    let (_root, registry, source) = fixture();
    registry.register_fixture(&source);
    let mut project = gui_registration(&source, &"a".repeat(24), &source.profile);
    registry.validate_registration(&mut project, &[]).unwrap();
    project.data_dir = source.core_home.join("unrelated");
    let mismatch = registry
        .validate_registration(&mut project, &[])
        .unwrap_err();
    assert!(mismatch.to_string().contains("dataDir must match"));
    let other = Source {
        core_home: registry.home.join("other"),
        ..source.clone()
    };
    registry.publication_fixture(&other, &[], false);
    let conflict = registry.source(source, &[]).unwrap_err();
    assert_eq!(
        conflict.downcast_ref::<wire::Error>().unwrap().code,
        "sourceConflict"
    );
}

#[test]
fn native_navigation_tracks_project_ownership_without_a_cutover_marker() -> Result<()> {
    let (_temp, registry, _) = fixture();
    let owner = Uuid::new_v4().to_string();
    storage::write(&registry.home.join("host/identity.json"), &owner)?;
    let current = [ProjectRegistration {
        project_id: "original-cli-project".into(),
        workspace: registry.home.join("workspace"),
        data_dir: registry.home.join("data"),
        source: ProjectSource::Cli,
        default_binding: true,
    }];
    let views = registry.navigation_sources(&current)?;
    assert_eq!(views[0].source_id, owner);
    assert_eq!(views[0].bindings[0].alias, current[0].project_id);
    assert!(!views[0].bindings[0].owned);
    let native = registry.home.join("workbench/native");
    storage::private_dir(&native)?;
    storage::write(
        &native.join("projects.json"),
        &json!([{"id":current[0].project_id, "root":current[0].workspace}]),
    )?;
    assert!(registry.navigation_sources(&current)?[0].bindings[0].owned);
    let restarted = WorkbenchOwner::new(&registry.home)?;
    assert!(restarted.navigation_sources(&current)?[0].bindings[0].owned);
    Ok(())
}
