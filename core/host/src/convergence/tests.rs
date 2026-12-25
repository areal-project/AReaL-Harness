use super::*;

fn fixture() -> Result<(tempfile::TempDir, Roots, PathBuf)> {
    let temp = tempfile::tempdir_in("/tmp")?;
    let base = temp.path().canonicalize()?;
    let roots = Roots {
        default: base.join(".areal"),
        long: base.join("old"),
        short: base.join(".areal/spaces"),
    };
    let home = roots.short.join("0123456789abcdef");
    for dir in [&roots.long, &home] {
        storage::private_dir(dir)?;
    }
    storage::write_bytes(&roots.long.join("active.json"), b"damaged")?;
    Ok((temp, roots, home))
}

#[tokio::test]
async fn busy_or_unproved_old_owner_never_publishes_cutover() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    lock.try_lock_exclusive()?;
    assert!(roots.retire().await.is_err());
    drop(lock);
    storage::private_dir(&home.join("host"))?;
    storage::write(
        &home.join("host/service-run.json"),
        &json!({"active":false}),
    )?;
    assert!(roots.retire().await.is_err());
    storage::write(&home.join("host/service-install.json"), &json!({}))?;
    assert!(
        roots
            .retire()
            .await
            .unwrap_err()
            .to_string()
            .contains("managed")
    );
    assert!(roots.pending()?);
    assert_eq!(fs::read(roots.long.join("active.json"))?, b"damaged");
    assert!(!roots.receipt().exists());
    assert!(storage::open_private(&home.join("host.lock"), false).is_ok());
    Ok(())
}

#[tokio::test]
async fn external_store_lease_and_alias_are_not_treated_as_clean() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let external = roots.default.parent().unwrap().join("data");
    storage::private_dir(&external)?;
    let lock = storage::open_private(&external.join("owner.lock"), true)?;
    lock.try_lock_exclusive()?;
    let path = home.join("host/projects");
    storage::private_dir(&path)?;
    let mut project = ProjectRegistration {
        project_id: "p".into(),
        workspace: roots.long.join("work"),
        data_dir: external.clone(),
        source: crate::ProjectSource::Cli,
        default_binding: false,
    };
    storage::write(&path.join("p.json"), &project)?;
    assert!(Locks::default().projects(&home).is_err());
    drop(lock);
    Locks::default().projects(&home)?;
    project.data_dir = roots.long.join("alias");
    std::os::unix::fs::symlink(&external, &project.data_dir)?;
    storage::write(&path.join("p.json"), &project)?;
    assert!(Locks::default().projects(&home).is_err());
    assert!(roots.pending()?);
    Ok(())
}

#[test]
fn replacing_named_lock_invalidates_exclusion() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let path = home.join("host.lock");
    let mut locks = Locks::default();
    locks.take(path.clone(), true)?;
    fs::rename(&path, home.join("old.lock"))?;
    storage::open_private(&path, true)?;
    assert!(locks.check().is_err());
    assert!(roots.pending()?);
    Ok(())
}

#[tokio::test]
async fn unsafe_root_or_interrupted_backup_keeps_active_and_original_bytes() -> Result<()> {
    let (_temp, roots, home) = fixture()?;
    let file = home.join("schedule");
    fs::write(&file, b"paused")?;
    let socket = home.join("live.sock");
    let _listener = std::os::unix::net::UnixListener::bind(&socket)?;
    assert!(roots.retire().await.is_err());
    assert_eq!(fs::read(&file)?, b"paused");
    assert!(storage::open_private(&home.join("host.lock"), false).is_ok());
    fs::remove_file(socket)?;
    std::os::unix::fs::symlink(&home, roots.short.join("alias"))?;
    assert!(roots.retire().await.is_err());
    assert_eq!(fs::read(roots.long.join("active.json"))?, b"damaged");
    assert!(!roots.receipt().exists());
    Ok(())
}
