use super::*;
use uuid::Uuid;

impl SourceRegistry {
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
        self.save(&record).unwrap();
        storage::write(
            &directory.join("source-published.json"),
            &json!({"version":1,"sourceDigest":self.source_digest(&record).unwrap()}),
        )
        .unwrap();
        if !pending {
            self.commit_fixture(&record.request_id);
        }
        record.request_id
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
        self.save(&record).unwrap();
        storage::write(
            &self.directory(&id).unwrap().join("source-published.json"),
            &json!({"version":1,"sourceDigest":self.source_digest(&record).unwrap()}),
        )
        .unwrap();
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

fn fixture() -> (tempfile::TempDir, SourceRegistry, Source) {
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
    let mut registry = SourceRegistry::new(&base).unwrap();
    registry.vault = vault::Vault::isolated_files(&base);
    (temp, registry, source)
}

#[test]
fn registration_retries_by_request_and_rejects_an_unclaimed_catalog() {
    let (_temp, registry, source) = fixture();
    let request_id = Uuid::new_v4().to_string();
    let register = || {
        registry.register_source(RegisterSource {
            request_id: request_id.clone(),
            _expected_generation: "fixture".into(),
            source: source.clone(),
        })
    };
    let catalog = source.core_home.join("projects.json");
    std::fs::write(&catalog, b"[]").unwrap();
    assert!(
        register()
            .unwrap_err()
            .to_string()
            .contains("migrationPending")
    );
    assert_eq!(std::fs::read(&catalog).unwrap(), b"[]");
    assert!(registry.operation(&request_id).unwrap().is_none());
    std::fs::remove_file(catalog).unwrap();
    let reply = register().unwrap();
    assert_eq!(register().unwrap(), reply);
    let restarted = SourceRegistry::new(&registry.home).unwrap();
    assert_eq!(
        restarted.source(source.clone(), &[]).unwrap()["sourceId"],
        reply["sourceId"]
    );
    assert_eq!(
        SourceRegistry::operation_offline(&registry.home, &request_id)
            .unwrap()
            .unwrap()["result"],
        reply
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
    let restarted = SourceRegistry::new(&registry.home).unwrap();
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
        let mut restarted = SourceRegistry::new(&registry.home).unwrap();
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
