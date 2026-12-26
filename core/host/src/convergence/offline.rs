//! 离线封存不结算原停机请求。旧代仍可查询原始 UNKNOWN，不能把退出证据用于默认目录或新请求。
use super::*;
use futures_util::FutureExt;
use rustix::fs::{CWD, RenameFlags, renameat_with};
use std::os::unix::fs::FileTypeExt;

pub(super) fn verify_dead_socket(path: &Path, meta: &fs::Metadata) -> Result<()> {
    // 非阻塞探测。监听队列已满、权限错误、连接尚在建立等都不能证明监听者已经退出。
    ensure!(
        meta.file_type().is_socket()
            && meta.uid() == unsafe { libc::geteuid() }
            && matches!(tokio::net::UnixStream::connect(path).now_or_never(),
                Some(Err(e)) if e.kind() == ErrorKind::ConnectionRefused)
            && crate::service_run::socket_identity(path)? == (meta.dev(), meta.ino()),
        "live or unverifiable socket in archive"
    );
    Ok(())
}

pub(super) fn check_socket(directory: &Path) -> Result<()> {
    let path = storage::control_socket(directory)?;
    if exists(&path)? {
        storage::check_private_dir(path.parent().context("missing socket parent")?)?;
        verify_dead_socket(&path, &path.symlink_metadata()?)?;
    }
    Ok(())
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
    Ok(exists(&host.join("host.json"))? && dead(Client::discover(home.to_owned())?.identity().pid))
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
    descriptor: PathBuf,
    sha256: String,
}

// 仅由持有原 host.lock 和 lifecycle.lock 的切换入口调用，备份完成后再次核验。
pub(super) fn verify(home: &Path) -> Result<Abandoned> {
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
            && stop["state"] == "admissionUnknown"
            && stop["projects"].is_array()
            && !exists(&crate::wire::operation_path(home, request))?,
        "unconfirmed abandoned Host"
    );
    lifecycle::verify_abandoned_stop(home, &id, &stop)?;
    check_socket(&host)?;
    Ok(Abandoned {
        home: home.to_owned(),
        host_id: stable,
        generation: id.generation,
        pid: id.pid,
        request_id: request.to_owned(),
        state: "admissionUnknown",
        reason: "missingStopOperation",
        descriptor: descriptor.clone(),
        sha256: storage::file_digest(descriptor)?,
    })
}

pub(super) fn retire(audit: &Abandoned) -> Result<()> {
    let home = &audit.home;
    ensure!(
        &verify(home)? == audit,
        "abandoned Host changed during backup"
    );
    let host = home.join("host");
    let path = host.join("host.json");
    if exists(&path)? {
        renameat_with(CWD, path, CWD, host.join(RETIRED), RenameFlags::NOREPLACE)?;
        File::open(&host)?.sync_all()?;
        ensure!(
            storage::file_digest(&host.join(RETIRED))? == audit.sha256,
            "Host descriptor changed"
        );
    }
    Ok(())
}
