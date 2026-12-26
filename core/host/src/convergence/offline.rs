//! 离线封存不结算原停机请求。默认目录只核验历史派发，不封存默认 Host。
use super::*;
pub(super) use areal_local_service::retirement::verify_dead_socket;
use rustix::fs::{CWD, RenameFlags, renameat_with};

pub(super) fn check_socket(directory: &Path) -> Result<()> {
    let path = storage::control_socket(directory)?;
    if exists(&path)? {
        storage::check_private_dir(path.parent().context("missing socket parent")?)?;
        verify_dead_socket(&path, &path.symlink_metadata()?)?;
    }
    Ok(())
}

fn descriptor_digest(path: &Path) -> Result<String> {
    Ok(storage::digest(
        &storage::read_bytes(path)?.context("missing Host descriptor")?,
    ))
}

fn dead(pid: u32) -> bool {
    (2..=i32::MAX as u32).contains(&pid)
        && unsafe { libc::kill(pid as i32, 0) } == -1
        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

const RETIRED: &str = "abandoned-host.json";

pub(super) fn candidate(home: &Path) -> Result<bool> {
    let host = home.join("host");
    if exists(&host.join(RETIRED))? {
        ensure!(
            !exists(&host.join("host.json"))?,
            "conflicting Host descriptors"
        );
        return Ok(true);
    }
    // 历史描述符只用于离线证据封存，绝不据此连接或发起停机。
    if !exists(&host.join("host.json"))? {
        return Ok(false);
    }
    let original: crate::HostIdentity = storage::read(&host.join("host.json"))?;
    Ok(dead(original.pid))
}

#[derive(PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Abandoned {
    home: PathBuf,
    host_id: String,
    generation: String,
    pid: u32,
    request_id: String,
    state: &'static str,
    reason: &'static str,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    dispatches: Vec<Value>,
    descriptor: PathBuf,
    sha256: String,
}

// 仅由持有原 host.lock 和 lifecycle.lock 的切换入口调用，备份完成后再次核验。
pub(super) fn verify(home: &Path, default: &Path) -> Result<Abandoned> {
    let host = home.join("host");
    let path = host.join("host.json");
    let retired = host.join(RETIRED);
    let published = exists(&path)?;
    ensure!(published != exists(&retired)?, "Host descriptor changed");
    let descriptor = if published { &path } else { &retired };
    let id: crate::HostIdentity = storage::read(descriptor)?;
    let stable: String = storage::read(&host.join("identity.json"))?;
    let run: Value = storage::read(&host.join("service-run.json"))?;
    let stop: Value = storage::read(&host.join("stop.json"))?;
    let request = stop["requestId"].as_str().context("missing stop request")?;
    crate::wire::request_id(request)?;
    ensure!(
        id.version == crate::VERSION
            && id.host_id == stable
            && Uuid::parse_str(&stable).is_ok()
            && Uuid::parse_str(&id.generation).is_ok()
            && id.socket_path == storage::control_socket(&host)?
            && id.auth_file == host.join("auth.json")
            && dead(id.pid)
            && run["pid"] == id.pid
            && run["active"] == true
            && run["managed"] != true
            && !exists(&host.join("service-install.json"))?
            && crate::offline_service_status(home)?["restartPending"] == false
            && stop["version"] == crate::VERSION
            && stop["hostId"] == stable
            && stop["generation"] == id.generation
            && stop["projects"].is_array(),
        "unconfirmed abandoned Host"
    );
    lifecycle::verify_abandoned_stop(home, &id, &stop)?;
    check_socket(&host)?;
    let (state, reason, dispatches) = if home == default {
        ensure!(
            published
                && run["managed"] == false
                && stop["strategy"] == "ifIdle"
                && stop["state"] == "blocked"
                && stop["hostBlocked"] == true
                && stop["projects"] == json!([])
                && stop.get("method").is_none_or(|m| m == "host.stop"),
            "default Host stop unconfirmed"
        );
        let audits = crate::server::retirement::verify_offline_dispatches(home, &id, &stop)?;
        ("blocked", "supersededHostGeneration", audits)
    } else {
        ensure!(
            stop["state"] == "admissionUnknown"
                && !exists(&crate::wire::operation_path(home, request))?,
            "unconfirmed abandoned stop"
        );
        ("admissionUnknown", "missingStopOperation", Vec::new())
    };
    Ok(Abandoned {
        home: home.to_owned(),
        host_id: stable,
        generation: id.generation,
        pid: id.pid,
        request_id: request.to_owned(),
        state,
        reason,
        dispatches,
        descriptor: descriptor.clone(),
        sha256: descriptor_digest(descriptor)?,
    })
}

pub(super) fn retire(audit: &Abandoned, default: &Path) -> Result<()> {
    let home = &audit.home;
    ensure!(
        &verify(home, default)? == audit,
        "abandoned Host changed during backup"
    );
    let host = home.join("host");
    let path = host.join("host.json");
    if home != default && exists(&path)? {
        renameat_with(CWD, path, CWD, host.join(RETIRED), RenameFlags::NOREPLACE)?;
        File::open(&host)?.sync_all()?;
        ensure!(
            descriptor_digest(&host.join(RETIRED))? == audit.sha256,
            "Host descriptor changed"
        );
    }
    Ok(())
}
