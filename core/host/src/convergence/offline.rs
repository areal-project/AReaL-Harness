//! 离线封存不结算原停机请求。默认目录只核验历史派发，不封存默认 Host。
use super::*;
pub(super) use areal_local_service::retirement::verify_dead_socket;
use rustix::fs::{CWD, RenameFlags, renameat_with};

pub(super) fn check_socket(directory: &Path) -> Result<Option<(u64, u64)>> {
    let path = storage::control_socket(directory)?;
    if exists(&path)? {
        storage::check_private_dir(path.parent().context("missing socket parent")?)?;
        let meta = path.symlink_metadata()?;
        verify_dead_socket(&path, &meta)?;
        return Ok(Some((meta.dev(), meta.ino())));
    }
    Ok(None)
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

const V1: &str = "host.json";
const AUTH: &str = "auth-binding.json";

// 备份后逐项改名，允许上一次在两次改名之间中断。封存文件绝不参与在线发现。
fn source(host: &Path, name: &str) -> Result<Option<PathBuf>> {
    let path = host.join(name);
    let retired = host.join(format!("abandoned-{name}"));
    if exists(&retired)? {
        ensure!(!exists(&path)?, "conflicting Host descriptors");
        return Ok(Some(retired));
    }
    Ok(exists(&path)?.then_some(path))
}

struct Original {
    v1: Option<PathBuf>,
    auth: Option<PathBuf>,
    id: crate::HostIdentity,
}

impl Original {
    fn published(&self) -> bool {
        self.v1.as_ref().is_none_or(|path| path.ends_with(V1))
            && self.auth.as_ref().is_none_or(|path| path.ends_with(AUTH))
    }
}

fn original(home: &Path) -> Result<Option<Original>> {
    let host = home.join("host");
    let v1 = source(&host, V1)?;
    let auth = source(&host, AUTH)?;
    let mut identity = v1
        .as_ref()
        .map(|path| storage::read::<crate::HostIdentity>(path))
        .transpose()?;
    if let Some(path) = &auth {
        let binding: crate::auth_binding::Binding = storage::read(path)?;
        // 已封存的锁为 0400，中断恢复仍需核验其原始身份。
        let owner = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
            .open(home.join("host.lock"))?;
        binding.check_owner(&owner)?;
        if let Some(old) = &identity {
            ensure!(*old == binding.identity, "conflicting Host generations");
        }
        identity = Some(binding.identity);
    }
    Ok(identity.map(|id| Original { v1, auth, id }))
}

pub(super) fn candidate(home: &Path) -> Result<bool> {
    Ok(original(home)?.is_some_and(|source| !source.published() || dead(source.id.pid)))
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
    evidence: std::collections::BTreeMap<PathBuf, String>,
    #[serde(skip)]
    socket: Option<(u64, u64)>,
}

// 仅由持有原 host.lock 和 lifecycle.lock 的切换入口调用，备份完成后再次核验。
pub(super) fn verify(home: &Path, default: &Path) -> Result<Abandoned> {
    let host = home.join("host");
    let source = original(home)?.context("missing Host descriptor")?;
    let published = source.published();
    let Original { v1, auth, id } = source;
    let mut evidence = std::collections::BTreeMap::new();
    // 清单主描述仍优先记录 V1，已改名的原件也必须逐一参与备份前后的比对。
    for path in v1.iter().chain(&auth) {
        evidence.insert(path.clone(), descriptor_digest(path)?);
    }
    let descriptor = v1.or(auth).context("missing Host descriptor")?;
    for path in [
        host.join("service-run.json"),
        host.join("stop.json"),
        host.join("lifecycle.json"),
        host.join("identity.json"),
    ] {
        if exists(&path)? {
            evidence.insert(path.clone(), descriptor_digest(&path)?);
        }
    }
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
    let socket = check_socket(&host)?;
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
                && crate::records::optional::<Value>(&crate::wire::operation_path(home, request))?
                    .is_none(),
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
        sha256: evidence[&descriptor].clone(),
        descriptor,
        evidence,
        socket,
    })
}

pub(super) fn retire(audit: &Abandoned, default: &Path) -> Result<()> {
    let home = &audit.home;
    ensure!(
        &verify(home, default)? == audit,
        "abandoned Host changed during backup"
    );
    let host = home.join("host");
    if home != default {
        // 只改名仍以发布路径记录的原件，已封存的路径只参与核验。
        for name in [AUTH, V1] {
            let path = host.join(name);
            let Some(digest) = audit.evidence.get(&path) else {
                continue;
            };
            let retired = host.join(format!("abandoned-{name}"));
            renameat_with(CWD, path, CWD, &retired, RenameFlags::NOREPLACE)?;
            File::open(&host)?.sync_all()?;
            ensure!(
                descriptor_digest(&retired)? == *digest,
                "Host descriptor changed"
            );
        }
    }
    Ok(())
}
