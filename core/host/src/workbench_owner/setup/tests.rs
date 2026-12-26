use super::*;
use std::fs;

fn fixture() -> (tempfile::TempDir, WorkbenchOwner) {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().canonicalize().unwrap().join("home");
    storage::private_dir(&home.join("host")).unwrap();
    let mut registry = WorkbenchOwner::new(&home).unwrap();
    registry.vault = vault::Vault::isolated_files(&home);
    (root, registry)
}

pub(crate) fn commit(m: &WorkbenchOwner) -> Commit {
    let doc = models::read(&inputs(&m.home), &[]).unwrap();
    Commit {
        request_id: Uuid::new_v4().to_string(),
        expected_generation: Uuid::new_v4().to_string(),
        expected_slot_revision: provider_revision(&m.home, &doc, "fixture").unwrap(),
        expected_config_revision: doc.revision,
        provider_id: "fixture".into(),
        model_id: "sample".into(),
        endpoint: "https://example.org/v1/chat/completions".into(),
        api_key: Some("temporary-fixture".into()),
        source_id: None,
        api_key_env: None,
    }
}
fn entries(m: &WorkbenchOwner) -> usize {
    storage::json_records(&m.home.join("host/vault"), false)
        .unwrap()
        .len()
}
pub(crate) fn source(m: &WorkbenchOwner) -> String {
    let id = Uuid::new_v4().to_string();
    let root = m.home.join(&id);
    let record = Record::new(
        id.clone(),
        Source {
            profile: root.join("profile"),
            core_home: root.join("core"),
            // 过渡：到 0.2.0 删；迁移夹具沿用旧服务目录字段。
            legacy_service_home: root.join("old"),
        },
        Phase::Registered,
    );
    storage::private_dir(&m.directory(&id).unwrap()).unwrap();
    m.save(&record).unwrap();
    record.source_id
}

#[tokio::test]
async fn one_winner_and_no_orphan_even_on_late_conflict() {
    let (_temp, m) = fixture();
    let (a, b) = tokio::join!(m.commit_setup(commit(&m)), m.commit_setup(commit(&m)));
    let (receipt, cause) = match (a, b) {
        (Ok(reply), Err(e)) | (Err(e), Ok(reply)) => (reply, e),
        _ => panic!("expected one setup winner"),
    };
    assert_eq!(
        cause.downcast_ref::<wire::Error>().unwrap().code,
        "revisionConflict"
    );
    assert_eq!(receipt["state"], "completed");
    assert_eq!(entries(&m), 1);
    let id = receipt["requestId"].as_str().unwrap();
    let before = fs::read_to_string(m.home.join("config.toml")).unwrap();
    assert!(before.contains(&reference(id).unwrap()) && !before.contains("temporary-fixture"));
    let mut stale = commit(&m);
    assert_eq!(stale.expected_slot_revision, 1);
    stale.expected_slot_revision = 0;
    assert!(
        m.commit_setup(stale)
            .await
            .unwrap_err()
            .to_string()
            .contains("revisionConflict")
    );
    let attempt = commit(&m);
    let result = m
        .save_setup(&m.vault, attempt, |stage| {
            if stage == "prepared" {
                fs::write(m.home.join("config.toml"), format!("{before}\n# edit"))?;
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(result["code"], "revisionConflict");
    assert_eq!(entries(&m), 1);
    assert_eq!(m.setup_receipt(id).unwrap(), receipt);
    let next = m.commit_setup(commit(&m)).await.unwrap();
    assert_eq!(next["slotRevision"], 2);
    assert_eq!(m.setup_receipt(id).unwrap(), receipt);
}

#[test]
fn restart_on_both_sides_of_config_rename_never_replays() {
    for stage in ["admitted", "written", "prepared", "committed"] {
        let (_temp, m) = fixture();
        let op = commit(&m);
        let id = op.request_id.clone();
        let cause = m
            .save_setup(&m.vault, op, |at| {
                ensure!(at != stage, "interrupted {at}");
                Ok(())
            })
            .unwrap_err();
        assert_eq!(cause.to_string(), format!("interrupted {stage}"));
        let published = stage == "committed";
        let expected = if published { "completed" } else { "unknown" };
        assert_eq!(m.setup_receipt(&id).unwrap()["state"], expected);
        assert_eq!(m.home.join("config.toml").exists(), published);
        let mut restarted = WorkbenchOwner::new(&m.home).unwrap();
        restarted.vault = vault::Vault::isolated_files(&m.home);
        restarted.recover_setups().unwrap();
        let receipt = restarted.setup_receipt(&id).unwrap();
        assert_eq!(
            receipt["state"],
            if published { "completed" } else { "rejected" }
        );
        restarted.recover_setups().unwrap();
        assert_eq!(receipt, restarted.setup_receipt(&id).unwrap());
        assert_eq!(entries(&m), usize::from(published));
        assert_eq!(restarted.vault.backend_read_count(), 0);
    }
}

#[tokio::test]
async fn scoped_default_preserves_gui_owners_and_rejects_changed_destinations() {
    let (_temp, m) = fixture();
    let op = commit(&m);
    let name = reference(&op.request_id).unwrap();
    let saved = m.commit_setup(op).await.unwrap();
    assert_eq!(saved["state"], "completed");
    let config = inputs(&m.home);
    let (_, resolved) = models::read_resolved(&config, &[]).unwrap();
    let offline = |home: Option<&Path>| {
        OfflineBindings::new(&config, &resolved, home).resolve(&config, Some(&name))
    };
    assert_eq!(offline(None), CredentialBinding::VaultBoundUnverified);
    let other = m.home.join("acp/host-home");
    assert_eq!(offline(Some(&other)), CredentialBinding::MissingEnv);
    assert!(!other.exists());
    let mut external = config.clone();
    let external_path = m.home.join("other.toml");
    fs::copy(m.home.join("config.toml"), &external_path).unwrap();
    external.config_file = Some(external_path);
    assert!(
        m.provider_bindings(&external, None)
            .unwrap()
            .slots
            .is_empty()
    );
    let first = source(&m);
    let bindings = m.provider_bindings(&config, Some(&first)).unwrap();
    assert_eq!(
        bindings.slots[&name].read(&m.vault).await.unwrap(),
        "temporary-fixture"
    );
    let mut changed = config.clone();
    changed.overrides.model_endpoint = Some("https://example.org/v2/chat/completions".into());
    assert_eq!(
        m.provider_bindings(&changed, None).unwrap().unavailable[&name],
        CredentialBinding::TargetChanged
    );
    assert!(m.vault.subscription_owner(&first).unwrap().is_none());
    assert_eq!(m.vault.cloud_revision(&first).unwrap(), 0);
    assert!(m.vault_seed(&vault::Slot::RemoteIdentity).is_err());
    let op = commit(&m);
    let selected = reference(&op.request_id).unwrap();
    m.commit_setup(op).await.unwrap();
    let second = source(&m);
    assert!(
        m.provider_bindings(&config, Some(&first))
            .unwrap()
            .slots
            .contains_key(&selected)
    );
    assert!(
        m.provider_bindings(&config, Some(&second))
            .unwrap()
            .slots
            .is_empty()
    );
    let old = m
        .home
        .join("host/vault-sealed")
        .join(format!("{}.bin", Uuid::new_v4()));
    storage::private_dir(old.parent().unwrap()).unwrap();
    fs::write(&old, b"preserve").unwrap();
    assert!(
        m.commit_setup(commit(&m))
            .await
            .unwrap_err()
            .to_string()
            .contains("sourceConflict")
    );
    assert_eq!(entries(&m), 2);
    let mut op = commit(&m);
    op.source_id = Some(second.clone());
    m.commit_setup(op).await.unwrap();
    assert!(
        m.provider_bindings(&config, Some(&first))
            .unwrap()
            .slots
            .is_empty()
    );
    assert_eq!(
        m.provider_bindings(&config, Some(&second))
            .unwrap()
            .slots
            .len(),
        1
    );
    assert_eq!(fs::read(old).unwrap(), b"preserve");
}

#[tokio::test]
async fn locked_slot_does_not_publish_and_is_not_a_live_preflight() {
    let (_temp, m) = fixture();
    m.vault.locked.set(true);
    let op = commit(&m);
    let reply = m.commit_setup(op).await.unwrap();
    assert_eq!(reply["code"], "storageLocked");
    assert_eq!(entries(&m), 0);
    assert!(!m.home.join("config.toml").exists());
    m.vault.locked.set(false);
    m.commit_setup(commit(&m)).await.unwrap();
    m.vault.locked.set(true);
    let config = inputs(&m.home);
    let view = m.provider_bindings(&config, None).unwrap();
    let (name, slot) = view.slots.first_key_value().unwrap();
    let count = m.vault.backend_read_count();
    let (_, resolved) = models::read_resolved(&config, &[]).unwrap();
    assert_eq!(
        OfflineBindings::new(&config, &resolved, None).resolve(&config, Some(name)),
        CredentialBinding::VaultBoundUnverified
    );
    assert_eq!(count, m.vault.backend_read_count());
    assert!(
        slot.read(&m.vault)
            .await
            .unwrap_err()
            .to_string()
            .contains("storageLocked")
    );
}

#[test]
fn invalid_editor_change_and_late_scope_change_discard_only_the_candidate() {
    for stage in ["editor", "source"] {
        let (_temp, m) = fixture();
        let initial = commit(&m);
        let id = initial.request_id.clone();
        let reply = m
            .save_setup(&m.vault, initial, |at| {
                if at == "prepared" {
                    match stage {
                        "editor" => fs::write(m.home.join("config.toml"), "[bad edit")?,
                        _ => {
                            source(&m);
                        }
                    }
                }
                Ok(())
            })
            .unwrap();
        assert_eq!(reply["state"], "rejected");
        assert_eq!(
            reply["code"],
            if stage == "editor" {
                "revisionConflict"
            } else {
                "sourceConflict"
            }
        );
        assert_eq!(entries(&m), 0);
        assert_eq!(m.setup_receipt(&id).unwrap(), reply);
        if stage == "editor" {
            assert_eq!(
                fs::read_to_string(m.home.join("config.toml")).unwrap(),
                "[bad edit"
            );
        } else {
            assert!(!m.home.join("config.toml").exists());
        }
    }
}

#[tokio::test]
async fn copied_publication_and_changed_metadata_are_not_authority() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let (_temp, m) = fixture();
    let (_space, other) = fixture();
    let op = commit(&m);
    let id = op.request_id.clone();
    let name = reference(&id).unwrap();
    m.commit_setup(op).await.unwrap();
    let record = path(&m.home, &id).unwrap();
    storage::private_dir(&directory(&other.home)).unwrap();
    fs::copy(m.home.join("config.toml"), other.home.join("config.toml")).unwrap();
    fs::copy(&record, path(&other.home, &id).unwrap()).unwrap();
    let binding = |m: &WorkbenchOwner| {
        let config = inputs(&m.home);
        let (_, resolved) = models::read_resolved(&config, &[]).unwrap();
        OfflineBindings::new(&config, &resolved, None).resolve(&config, Some(&name))
    };
    assert_eq!(binding(&other), CredentialBinding::InvalidMetadata);
    assert_eq!(binding(&m), CredentialBinding::VaultBoundUnverified);
    fs::set_permissions(&record, fs::Permissions::from_mode(0o644)).unwrap();
    assert_eq!(binding(&m), CredentialBinding::InvalidMetadata);
    let backup = record.with_extension("backup");
    fs::rename(&record, &backup).unwrap();
    symlink(&backup, &record).unwrap();
    assert_eq!(binding(&m), CredentialBinding::InvalidMetadata);
    assert_eq!(entries(&m), 1);
    assert_eq!(entries(&other), 0);
}

#[test]
fn setup_r1_lock_owned_through_completion() {
    let (_temp, m) = fixture();
    let lock_path = m.home.join(".config.toml.lock");
    let result = m
        .save_setup(&m.vault, commit(&m), |at| {
            if at == "committed" {
                ensure!(!storage::available(&lock_path)?, "lock already released");
            }
            Ok(())
        })
        .unwrap();
    assert_eq!(result["state"], "completed");
    assert!(storage::available(&lock_path).unwrap());
}

#[tokio::test]
async fn setup_r1_recover_after_later_config_edit() {
    let (_temp, m) = fixture();
    let op = commit(&m);
    let id = op.request_id.clone();
    m.save_setup(&m.vault, op, |at| {
        ensure!(at != "committed", "interrupted");
        Ok(())
    })
    .unwrap_err();
    let file = m.home.join("config.toml");
    let revision = models::read(&inputs(&m.home), &[]).unwrap().revision;
    fs::write(
        &file,
        format!("{}\n# later edit", fs::read_to_string(&file).unwrap()),
    )
    .unwrap();
    assert_ne!(
        models::read(&inputs(&m.home), &[]).unwrap().revision,
        revision
    );
    assert_eq!(m.setup_receipt(&id).unwrap()["state"], "completed");
    let mut restarted = WorkbenchOwner::new(&m.home).unwrap();
    restarted.vault = vault::Vault::isolated_files(&m.home);
    restarted.recover_setups().unwrap();
    let receipt = restarted.setup_receipt(&id).unwrap();
    assert_eq!(receipt["state"], "completed");
    assert_eq!(receipt["configRevision"], revision);
    assert_eq!(
        Binding::load(&m.home, &id).unwrap().unwrap().state,
        State::Completed
    );
    assert_eq!(
        restarted
            .provider_bindings(&inputs(&m.home), None)
            .unwrap()
            .slots
            .len(),
        1
    );
    assert_eq!(
        restarted.commit_setup(commit(&restarted)).await.unwrap()["slotRevision"],
        2
    );
}

fn install_owner(m: &mut WorkbenchOwner, generation: &str) {
    let lock = storage::open_private(&m.home.join("host.lock"), true).unwrap();
    fs2::FileExt::try_lock_exclusive(&lock).unwrap();
    let identity = crate::HostIdentity {
        version: 1,
        host_id: Uuid::new_v4().to_string(),
        generation: generation.into(),
        pid: std::process::id(),
        socket_path: storage::control_socket(&m.home.join("host")).unwrap(),
        auth_file: m.home.join("host/auth.json"),
        executable_version: "fixture".into(),
        executable_digest: None,
    };
    storage::write(&identity.auth_file, &"fixture").unwrap();
    storage::write(
        &m.home.join("host/auth-binding.json"),
        &crate::auth_binding::Binding::new(&identity, &lock, "fixture").unwrap(),
    )
    .unwrap();
    crate::Client::discover(m.home.clone()).unwrap();
    m.vault
        .hold_owner(std::sync::Arc::new(lock), &identity, "fixture");
}

#[tokio::test]
async fn setup_r1_graceful_drain_cleans_candidate() {
    for stop_at in ["admitted", "written", "prepared", "committed"] {
        let (_temp, mut m) = fixture();
        let op = commit(&m);
        let id = op.request_id.clone();
        install_owner(&mut m, &op.expected_generation);
        let home = m.home.clone();
        let (entered, wait) = tokio::sync::oneshot::channel();
        let (release, resume) = std::sync::mpsc::channel();
        let work = m.vault.run(json!({"requestId":id}), move |vault| {
            let entered = std::cell::RefCell::new(Some(entered));
            WorkbenchOwner::reader(&home).save_setup(&vault, op, |stage| {
                if stage == stop_at {
                    entered.borrow_mut().take().unwrap().send(()).unwrap();
                    resume.recv_timeout(std::time::Duration::from_secs(5))?;
                }
                Ok(())
            })
        });
        let drain = async {
            wait.await.unwrap();
            tokio::join!(biased; m.vault.close(),async{release.send(()).unwrap()});
            assert_eq!(entries(&m), usize::from(stop_at == "committed"));
        };
        let (result, ()) = tokio::join!(work, drain);
        let result = result.unwrap();
        if stop_at == "committed" {
            assert_eq!(result["state"], "completed");
        } else {
            assert_eq!(result["state"], "rejected");
            assert_eq!(result["code"], "hostStopping");
        }
        assert_eq!(m.setup_receipt(&id).unwrap(), result);
        assert_eq!(m.home.join("config.toml").exists(), stop_at == "committed");
    }
}

#[test]
fn setup_r1_replaced_owner_does_not_clean_successor_state() {
    for fault in ["lock", "pid", "generation"] {
        let (_temp, mut m) = fixture();
        let op = commit(&m);
        let id = op.request_id.clone();
        install_owner(&mut m, &op.expected_generation);
        let err = m
            .save_setup(&m.vault, op, |stage| {
                if stage != "written" {
                    return Ok(());
                }
                if fault == "lock" {
                    fs::rename(m.home.join("host.lock"), m.home.join("retired"))?;
                    storage::open_private(&m.home.join("host.lock"), true)?;
                } else {
                    let path = m.home.join("host/auth-binding.json");
                    let mut binding: crate::auth_binding::Binding = storage::read(&path)?;
                    let identity = &mut binding.identity;
                    if fault == "generation" {
                        identity.generation = Uuid::new_v4().to_string();
                    } else {
                        identity.pid += 1;
                    }
                    storage::write(&path, &binding)?;
                }
                Ok(())
            })
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<wire::Error>().map(|e| e.code),
            Some("generationMismatch")
        );
        assert_eq!(entries(&m), 1);
        assert_eq!(m.setup_receipt(&id).unwrap()["state"], "unknown");
    }
}

#[tokio::test]
async fn setup_r1_invalid_request_id_is_definitive() {
    let (_temp, m) = fixture();
    let mut op = commit(&m);
    op.request_id = "bad".into();
    for err in [
        m.setup_receipt("bad").unwrap_err(),
        m.commit_setup(op).await.unwrap_err(),
    ] {
        assert_eq!(
            err.downcast_ref::<wire::Error>().map(|e| e.code),
            Some("invalidRequest")
        );
    }
}
