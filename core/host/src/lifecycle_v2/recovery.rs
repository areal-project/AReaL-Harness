//! 只在持有本代独占锁、对外发布之前恢复。每个域独立计数，修复中断不能重置次数。
use super::*;
use std::{
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::PathBuf,
};

const STATE: &str = "host/auto-heal-state.json";

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Strikes {
    inventory: u8,
    schedules: u8,
    install: u8,
    // 注册暂存运行包与启动 Host 可能跨进程，修复标记必须随计数一起落盘。
    #[serde(default)]
    inventory_pending_boot: bool,
}

pub(in crate::server) struct Healed {
    inventory: bool,
    pub(in crate::server) schedules: bool,
}

pub(in crate::server) fn starting(home: &Path) -> Result<Healed> {
    let state = home.join(STATE);
    let mut strikes = storage::read_optional::<Strikes>(&state)?.unwrap_or_default();
    let inventory = std::mem::take(&mut strikes.inventory_pending_boot);
    if inventory {
        storage::write(&state, &strikes)?;
    }
    Ok(Healed {
        inventory,
        schedules: false,
    })
}

fn sync_directory(path: &Path) -> Result<()> {
    File::options()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)?
        .sync_all()?;
    Ok(())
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
    if domain == "inventory" && strike == 1 {
        strikes.inventory_pending_boot = true;
    }
    storage::write(&state, &strikes)?;
    let at = chrono::Utc::now().timestamp_millis();
    let event =
        json!({"event":"autoHeal","domain":domain,"strike":strike,"at":at,"blocked":strike>=2});
    eprintln!("{event}");
    ensure!(strike < 2, "automatic repair circuit open");
    let root = home.join("recovery");
    storage::private_dir(&root)?;
    let path = root.join(format!("{at}-{domain}"));
    std::fs::DirBuilder::new().mode(0o700).create(&path)?;
    storage::write(&path.join("audit.json"), &event)?;
    sync_directory(&root)?;
    Ok(path)
}

pub(in crate::server) fn healthy(home: &Path, healed: &Healed) -> Result<()> {
    let state = home.join(STATE);
    if let Some(mut strikes) = storage::read_optional::<Strikes>(&state)? {
        if !healed.inventory {
            strikes.inventory = 0;
        }
        if !healed.schedules {
            strikes.schedules = 0;
        }
        storage::write(&state, &strikes)?;
    }
    Ok(())
}

pub(crate) fn clean_install(home: &Path) -> Result<()> {
    let state = home.join(STATE);
    if let Some(mut strikes) = storage::read_optional::<Strikes>(&state)?
        && strikes.install != 0
    {
        strikes.install = 0;
        storage::write(&state, &strikes)?;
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
        sync_directory(&dest)?;
        Ok(())
    })?;
    storage::write(
        &home.join("host/inventory-recovered.json"),
        &json!({"at":chrono::Utc::now().timestamp_millis()}),
    )
}
