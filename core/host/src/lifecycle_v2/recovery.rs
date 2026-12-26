//! 只在持有本代独占锁、对外发布之前恢复。每个域独立计数，修复中断不能重置次数。
use super::*;
use std::path::PathBuf;

const STATE: &str = "host/auto-heal-state.json";

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Strikes {
    inventory: u8,
    schedules: u8,
    install: u8,
}

pub(crate) fn begin(home: &Path, domain: &str) -> Result<PathBuf> {
    let state = home.join(STATE);
    let mut strikes = storage::read_optional::<Strikes>(&state)?.unwrap_or_default();
    let count = match domain {
        "inventory" => &mut strikes.inventory,
        "schedules" => &mut strikes.schedules,
        "install" => &mut strikes.install,
        _ => anyhow::bail!("invalid recovery domain"),
    };
    *count = count.saturating_add(1);
    let strike = *count;
    storage::write(&state, &strikes)?;
    let at = chrono::Utc::now().timestamp_millis();
    let event =
        json!({"event":"autoHeal","domain":domain,"strike":strike,"at":at,"blocked":strike>=2});
    eprintln!("{event}");
    ensure!(strike < 2, "automatic repair circuit open");
    let root = home.join("recovery");
    storage::private_dir(&root)?;
    let path = root.join(format!("{at}-{domain}"));
    std::fs::create_dir(&path)?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
    storage::write(&path.join("audit.json"), &event)?;
    File::open(&root)?.sync_all()?;
    Ok(path)
}

pub(in crate::server) fn healthy(home: &Path) -> Result<()> {
    let state = home.join(STATE);
    if state.try_exists()? {
        storage::write(&state, &Strikes::default())?;
    }
    Ok(())
}

pub(super) fn rebuild(home: &Path, owner: &File) -> Result<()> {
    let mut registrations = vec![];
    for path in storage::json_records(&home.join("host/projects"), false)? {
        let r: ProjectRegistration = storage::read(&path)?;
        ensure!(
            path.file_stem().and_then(|s| s.to_str())
                == Some(storage::digest(r.project_id.as_bytes()).as_str())
        );
        registrations.push(json!(r));
    }
    inventory::rebuild(home, owner, &registrations, || {
        let dest = begin(home, "inventory")?;
        for name in [
            "host/inventory-manifest.json",
            "inventory-head.json",
            "host/inventory-pending.json",
        ] {
            let path = home.join(name);
            if matches!(path.symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound) {
                continue;
            }
            let mut raw = storage::open_private(&path, false)?;
            storage::check_lock_identity(&raw, &path)?;
            let mut copy = storage::open_private(&dest.join(path.file_name().unwrap()), true)?;
            ensure!(std::io::copy(&mut raw, &mut copy)? == raw.metadata()?.len());
            copy.sync_all()?;
            storage::check_lock_identity(&raw, &path)?;
        }
        File::open(&dest)?.sync_all()?;
        Ok(())
    })?;
    storage::write(
        &home.join("host/inventory-recovered.json"),
        &json!({"at":chrono::Utc::now().timestamp_millis()}),
    )
}
