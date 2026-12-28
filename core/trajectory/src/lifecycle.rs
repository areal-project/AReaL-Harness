//! 独立上传器按服务目录登记。只信内核返回的当前写锁持有者，不信磁盘上的 PID。
use super::*;
use std::{
    collections::{BTreeMap, btree_map::Entry},
    fs::File,
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawFd,
    },
    time::Duration,
};

const REGISTRY: &str = "trajectory-workers";

#[cfg(any(not(test), target_os = "macos"))]
pub(super) fn registry(runtime: Option<WorkerRuntime<'_>>) -> Result<PathBuf> {
    let get = |key: &str| {
        runtime
            .and_then(|(_, env)| env.get(std::ffi::OsStr::new(key)).cloned())
            .or_else(|| std::env::var_os(key))
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    let home = get("AREAL_HARNESS_SERVICE_HOME")
        .or_else(|| get("AREAL_HARNESS_HOME"))
        .or_else(|| std::env::home_dir().map(|p| p.join(".areal")))
        .context("home unavailable")?;
    anyhow::ensure!(home.is_absolute(), "invalid service home");
    let dir = home.join(REGISTRY);
    queue::directory(&dir)?;
    Ok(dir)
}

fn owner(file: &File, op: i32) -> Result<i32> {
    let mut lock: libc::flock = unsafe { std::mem::zeroed() };
    lock.l_type = libc::F_WRLCK as _;
    lock.l_whence = libc::SEEK_SET as _;
    if unsafe { libc::fcntl(file.as_raw_fd(), op, &mut lock) } < 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    let locked = lock.l_type == libc::F_WRLCK as libc::c_short;
    Ok(if locked { lock.l_pid } else { 0 })
}

#[cfg(not(test))]
pub(super) fn register() -> Result<tempfile::NamedTempFile> {
    let file = tempfile::Builder::new()
        .prefix("worker-")
        .tempfile_in(registry(None)?)?;
    owner(file.as_file(), libc::F_SETLK)?;
    Ok(file)
}

fn scan(dir: &Path, targets: &mut BTreeMap<i32, (File, PathBuf, bool)>) -> Result<()> {
    queue::directory(dir)?;
    for entry in std::fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with("worker-") && !name.starts_with("wrapper-") {
            continue;
        }
        let file = match File::options()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(entry.path())
        {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            result => result?,
        };
        let meta = file.metadata()?;
        if !meta.is_file() || meta.nlink() != 1 || meta.uid() != unsafe { libc::geteuid() } {
            continue;
        }
        let pid = owner(&file, libc::F_GETLK)?;
        if pid > 1
            && let Entry::Vacant(slot) = targets.entry(pid)
        {
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
            slot.insert((file, entry.path(), name.starts_with("wrapper-")));
        }
    }
    Ok(())
}

pub async fn stop_workers(home: &Path) -> Result<()> {
    let dir = home.join(REGISTRY);
    if !dir.try_exists()? {
        return Ok(());
    }
    let mut targets = BTreeMap::new();
    let start = std::time::Instant::now();
    loop {
        targets.retain(|pid, _| unsafe { libc::kill(*pid, 0) == 0 });
        scan(&dir, &mut targets)?;
        if targets.is_empty() {
            return Ok(());
        }
        // 中转等待子进程退出；强杀前重验原租约和组长身份，覆盖尚未登记的子进程。
        if start.elapsed() >= Duration::from_millis(1500) {
            for (&pid, (file, path, wrapper)) in &targets {
                if owner(file, libc::F_GETLK)? == pid {
                    let group = *wrapper && unsafe { libc::getpgid(pid) == pid };
                    unsafe {
                        libc::kill(if group { -pid } else { pid }, libc::SIGKILL);
                    }
                    let _ = std::fs::remove_file(path);
                }
            }
        }
        anyhow::ensure!(
            start.elapsed() < Duration::from_secs(3),
            "trajectory worker exit unconfirmed"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
