use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::File,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// 即使有后继也须同时证明原代干净退出和同一命名锁的所有权转移。
pub async fn wait_released(home: &Path, generation: uuid::Uuid) -> Result<()> {
    let id = storage::read::<String>(&home.join("host/identity.json"))?;
    wait_released_for(home, generation, &id).await
}

pub async fn wait_released_for(home: &Path, generation: uuid::Uuid, id: &str) -> Result<()> {
    wait_released_for_stop(home, generation, id, None).await
}

pub async fn wait_released_for_stop(
    home: &Path,
    generation: uuid::Uuid,
    id: &str,
    stop_id: Option<&str>,
) -> Result<()> {
    if areal_local_service::inventory::tracked(home)? {
        areal_local_service::inventory::load(home)?;
    }
    let expected = generation.to_string();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(14);
    let lease = storage::open_private(&home.join("host.lock"), false)?;
    let proved = |run: &ServiceRun| {
        (run.last_clean_exit_host_id.as_deref() == Some(id)
            && run.last_clean_exit_generation.as_deref() == Some(&expected))
            || stop_id
                .is_some_and(|request| crate::server::clean_stop_exit(home, id, &expected, request))
    };
    loop {
        ensure!(
            storage::read::<String>(&home.join("host/identity.json"))? == id,
            "Host identity changed"
        );
        storage::check_lock_identity(&lease, &home.join("host.lock"))?;
        match lease.try_lock_exclusive() {
            Ok(()) => {
                let _fences = if areal_local_service::inventory::tracked(home)? {
                    areal_local_service::inventory::load(home)?.hold_all(home)?
                } else {
                    vec![]
                };
                let run: ServiceRun = storage::read(&home.join("host/service-run.json"))?;
                ensure!(
                    proved(&run)
                        && (!run.active
                            || stop_id.is_some_and(|request| crate::server::clean_stop_exit(
                                home, id, &expected, request
                            ))),
                    "original Host clean exit is unconfirmed"
                );
                return storage::check_lock_identity(&lease, &home.join("host.lock"));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                // 描述发布、socket 开始接收和切代不原子。仅在同一总期限内重读，不重发任何操作。
                if let Ok(next) = storage::read::<crate::HostIdentity>(&home.join("host/host.json"))
                {
                    ensure!(next.host_id == id, "successor Host identity changed");
                    if next.generation != expected
                        && let Ok(Ok(successor)) = tokio::time::timeout_at(
                            deadline,
                            crate::Client::connect_at(home.to_owned()),
                        )
                        .await
                    {
                        let actual = successor.identity();
                        ensure!(actual.host_id == id, "successor Host identity changed");
                        if actual.generation == next.generation
                            && actual.pid == next.pid
                            && let Ok(run) =
                                storage::read::<ServiceRun>(&home.join("host/service-run.json"))
                            && run.active
                            && run.pid == actual.pid
                            && proved(&run)
                        {
                            return storage::check_lock_identity(&lease, &home.join("host.lock"));
                        }
                    }
                }
                ensure!(
                    tokio::time::Instant::now() < deadline,
                    "original Host lease or successor remains unconfirmed"
                );
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

pub(crate) const AUTOMATIC_START: &str = "AREAL_HOST_AUTOMATIC_START";
pub(crate) const CONTROLLED_UPDATE: &str = "AREAL_STAGED_UPDATE_REQUEST_ID";

pub(crate) fn exec_host(
    exe: &Path,
    home: &Path,
    managed: bool,
    staged_request: Option<&str>,
) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    let mut command = std::process::Command::new(exe);
    command
        .args(["host", "run"])
        .env(AUTOMATIC_START, "1")
        .env_remove("AREAL_STAGED_RUNTIME_CACHE")
        .env("AREAL_HARNESS_HOME", home)
        .env("AREAL_HARNESS_SERVICE_HOME", home);
    command.env_remove(CONTROLLED_UPDATE);
    if let Some(id) = staged_request {
        command.env(CONTROLLED_UPDATE, id);
    }
    if managed {
        command.arg("--managed");
    }
    command.exec()
}

pub(crate) async fn acquire_host_lock(home: &Path, wait: bool) -> Result<Option<File>> {
    let tracked = areal_local_service::inventory::tracked(home)?;
    let lock = storage::open_private(&home.join("host.lock"), !tracked)
        .context("inventoryUnverifiable")?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(14);
    loop {
        match lock.try_lock_exclusive() {
            Ok(()) => {
                storage::check_lock_identity(&lock, &home.join("host.lock"))?;
                return Ok(Some(lock));
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if !wait || tokio::time::Instant::now() >= deadline {
                    return Ok(None);
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            Err(error) => return Err(error.into()),
        }
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum LastExitKind {
    Clean,
    UnmanagedReset,
    CrashLoopStopped,
    UnexpectedRestart,
}

impl LastExitKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Clean => "clean",
            Self::UnmanagedReset => "unmanagedReset",
            Self::CrashLoopStopped => "crashLoopStopped",
            Self::UnexpectedRestart => "unexpectedRestart",
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum ExitProof {
    Unknown,
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ServiceRun {
    active: bool,
    #[serde(default)]
    managed: bool,
    #[serde(default)]
    pid: u32,
    acknowledged_stop_request_id: Option<String>,
    crashes: Vec<u64>,
    crash_loop_stopped: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_exit_kind: Option<LastExitKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exit_proof: Option<ExitProof>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_exit_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_clean_exit_host_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_clean_exit_generation: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct ServiceRunSnapshot {
    pub active: bool,
    pub managed: bool,
    pub crash_count: u32,
    pub crash_loop_stopped: bool,
    pub last_exit_kind: Option<LastExitKind>,
    pub last_exit_at_ms: Option<u64>,
}
impl ServiceRun {
    pub(crate) fn prepare(
        home: &Path,
        managed: bool,
        publication: &crate::publication::Publication,
        controlled: bool,
        ordinary_lock: Option<&File>,
    ) -> Result<Option<Duration>> {
        let path = home.join("host/service-run.json");
        let mut state = match storage::read_optional::<Self>(&path) {
            Ok(state) => state.unwrap_or_default(),
            Err(error)
                if error.is::<serde_json::Error>()
                    && !managed
                    && !controlled
                    && std::env::var_os(AUTOMATIC_START).is_none()
                    && std::env::var_os(CONTROLLED_UPDATE).is_none() =>
            {
                let Some(lock) = ordinary_lock else {
                    return Err(error);
                };
                publication.check()?;
                Self::archive_damaged(home, lock)?;
                Self {
                    exit_proof: Some(ExitProof::Unknown),
                    ..Self::default()
                }
            }
            Err(error) => return Err(error),
        };
        crate::server::prepare_stop_pointer(home, managed, controlled)?;
        let stop: Option<Value> = storage::read_optional(&home.join("host/stop.json"))?;
        let completed_stop = stop
            .as_ref()
            .filter(|value| value["state"] == "completed")
            .and_then(|value| value["requestId"].as_str())
            .map(str::to_owned);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)?
            .as_millis()
            .try_into()?;
        if controlled {
            // activate 已在命名锁内核验原停止、旧代干净退出、候选清单和当前可执行文件。
            // 重新进入尚未结算的同一目标时，不能把崩溃的新代当作原停止代清除证据。
            ensure!(
                !managed
                    && state.acknowledged_stop_request_id == completed_stop
                    && completed_stop.is_some(),
                "controlled stop changed"
            );
            state.active = false;
        }
        let delay = state.begin(managed, completed_stop, now);
        if delay.is_some() {
            state.managed = managed;
            state.pid = std::process::id();
        }
        state.publish(home, || publication.write("service-run.json", &state))?;
        Ok(delay)
    }
    fn archive_damaged(home: &Path, lock: &File) -> Result<()> {
        use std::io::Read;
        let named = home.join("host.lock");
        storage::check_lock_identity(lock, &named)?;
        let probe = storage::open_private(&named, false)?;
        ensure!(
            probe
                .try_lock_exclusive()
                .is_err_and(|e| e.kind() == std::io::ErrorKind::WouldBlock),
            "Host lock not held"
        );
        lock.try_lock_exclusive()?;
        crate::server::updates::verify_ordinary_start(home)?;
        let path = home.join("host/service-run.json");
        let file = storage::open_private(&path, false)?;
        let mut bytes = Vec::new();
        (&file).take(256 * 1024 + 1).read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= 256 * 1024 && serde_json::from_slice::<Self>(&bytes).is_err(),
            "service run changed"
        );
        storage::check_lock_identity(lock, &named)?;
        storage::check_lock_identity(&file, &path)?;
        // 先同步备份，再由既有发布路径原子替换。中断不能留下可被托管启动当作首启的空档。
        storage::write_bytes(
            &path.with_file_name(format!(
                "service-run.json.corrupt.{}.bak",
                uuid::Uuid::new_v4()
            )),
            &bytes,
        )
    }

    fn begin(
        &mut self,
        managed: bool,
        completed_stop: Option<String>,
        now: u64,
    ) -> Option<Duration> {
        if !managed {
            self.acknowledged_stop_request_id = completed_stop;
            if self.active || !self.crashes.is_empty() || self.crash_loop_stopped {
                self.last_exit_kind = Some(LastExitKind::UnmanagedReset);
                self.last_exit_at_ms = Some(now);
                self.last_clean_exit_host_id = None;
                self.last_clean_exit_generation = None;
            }
            self.crashes.clear();
            self.crash_loop_stopped = false;
            self.active = true;
            return Some(Duration::ZERO);
        }
        if (completed_stop.is_some() && completed_stop != self.acknowledged_stop_request_id)
            || self.crash_loop_stopped
        {
            return None;
        }
        self.crashes
            .retain(|timestamp| now.saturating_sub(*timestamp) < 300_000);
        let delay = if self.active {
            self.crashes.push(now);
            self.last_clean_exit_host_id = None;
            self.last_clean_exit_generation = None;
            if self.crashes.len() > 5 {
                self.active = false;
                self.crash_loop_stopped = true;
                self.last_exit_kind = Some(LastExitKind::CrashLoopStopped);
                self.last_exit_at_ms = Some(now);
                return None;
            }
            self.last_exit_kind = Some(LastExitKind::UnexpectedRestart);
            self.last_exit_at_ms = Some(now);
            Duration::from_secs(1 << (self.crashes.len() - 1))
        } else {
            Duration::ZERO
        };
        self.active = true;
        Some(delay)
    }
    fn publish<T>(&self, home: &Path, write: impl FnOnce() -> Result<T>) -> Result<T> {
        areal_local_service::inventory::change(
            home,
            |v| {
                v.set_run(&serde_json::to_value(self)?);
                Ok(())
            },
            write,
        )
    }
    pub(crate) fn acknowledge_start(home: &Path) -> Result<()> {
        let path = home.join("host/service-run.json");
        let mut state = storage::read_optional::<Self>(&path)?.unwrap_or_default();
        let stop: Option<Value> = storage::read_optional(&home.join("host/stop.json"))?;
        state.acknowledged_stop_request_id = stop
            .as_ref()
            .filter(|s| s["state"] == "completed")
            .and_then(|s| s["requestId"].as_str())
            .map(str::to_owned);
        if state.active {
            // 上一进程未走完 ServiceRun::finish 即退出，不得沿用旧代的干净退出证明。
            state.last_clean_exit_host_id = None;
            state.last_clean_exit_generation = None;
        }
        state.crashes.clear();
        state.crash_loop_stopped = false;
        state.active = false;
        state.publish(home, || storage::write(&path, &state))
    }
    pub(crate) fn is_managed_process(home: &Path, pid: u32) -> Result<bool> {
        Ok(
            storage::read_optional::<Self>(&home.join("host/service-run.json"))?
                .is_some_and(|state| state.active && state.managed && state.pid == pid),
        )
    }
    pub(crate) fn finish(
        publication: &crate::publication::Publication,
        home: &Path,
        host_id: &str,
        generation: &str,
    ) -> Result<()> {
        let path = home.join("host/service-run.json");
        let mut state: Self = storage::read(&path)?;
        publication.check()?;
        ensure!(
            state.active && state.pid == std::process::id(),
            "Host run changed"
        );
        state.active = false;
        state.exit_proof = None;
        state.last_exit_kind = Some(LastExitKind::Clean);
        state.last_clean_exit_host_id = Some(host_id.to_owned());
        state.last_clean_exit_generation = Some(generation.to_owned());
        state.last_exit_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| u64::try_from(d.as_millis()).ok());
        publication.write("service-run.json", &state)?;
        Ok(())
    }
    pub(crate) fn verify_controlled_exit(home: &Path, stop: &Value) -> Result<()> {
        let state: Self = storage::read(&home.join("host/service-run.json"))?;
        ensure!(
            !state.managed
                && state.last_exit_kind == Some(LastExitKind::Clean)
                && state.acknowledged_stop_request_id.as_deref()
                    == Some(
                        stop["requestId"]
                            .as_str()
                            .ok_or_else(|| anyhow::anyhow!("missing stop request"))?
                    )
                && state.last_clean_exit_host_id.is_some()
                && state.last_clean_exit_host_id.as_deref() == stop["hostId"].as_str()
                && state.last_clean_exit_generation.is_some()
                && state.last_clean_exit_generation.as_deref() == stop["generation"].as_str(),
            "unconfirmed controlled exit"
        );
        Ok(())
    }
    pub(crate) fn acknowledge_controlled_stop(home: &Path, id: &str) -> Result<Option<String>> {
        let stop: Value = storage::read(&home.join("host/stop.json"))?;
        ensure!(
            stop["requestId"] == id && stop["state"] == "completed",
            "controlled stop changed before exec"
        );
        let path = home.join("host/service-run.json");
        let mut state: Self = storage::read(&path)?;
        let previous = state.acknowledged_stop_request_id.replace(id.into());
        state.active = false;
        state.publish(home, || storage::write(&path, &state))?;
        Ok(previous)
    }
    pub(crate) fn undo_controlled_stop(
        home: &Path,
        id: &str,
        previous: Option<String>,
    ) -> Result<()> {
        let path = home.join("host/service-run.json");
        let mut state: Self = storage::read(&path)?;
        ensure!(
            state.acknowledged_stop_request_id.as_deref() == Some(id),
            "controlled acknowledgement changed"
        );
        state.acknowledged_stop_request_id = previous;
        state.publish(home, || storage::write(&path, &state))
    }
}

pub fn offline_service_status(home: &Path) -> Result<Value> {
    let state = storage::read_optional::<ServiceRun>(&home.join("host/service-run.json"))?;
    let stop: Option<Value> = storage::read_optional(&home.join("host/stop.json"))?;
    ensure!(
        state.is_some() || stop.is_some(),
        "Host has no saved service status"
    );
    let identity = storage::read_optional::<String>(&home.join("host/identity.json"))?;
    Ok(serde_json::json!({
        "hostId":identity,
        "state": if state.as_ref().is_some_and(|s| s.crash_loop_stopped) {"crashLoopStopped"} else if state.as_ref().is_some_and(|s| s.active) {"unavailable"} else {"stopped"},
        "stopIntent":stop.as_ref().is_some_and(|s| (s["state"] == "completed" && state.as_ref().and_then(|s| s.acknowledged_stop_request_id.as_deref()) != s["requestId"].as_str()) || (s["state"] != "completed" && !crate::server::settled_refusal(s))),
        "restartPending":crate::server::updates::restart_pending(home)?,
        "automaticRestarts":state.as_ref().map(|s| s.crashes.len().min(5)).unwrap_or(0),
        "live":false
    }))
}

/// 发现文件消失或换成别的代次后，客户端再也连不上本 Host；继续常驻只会成为残留进程，所以退出且不改动目录里的文件。
pub(crate) async fn until_discovery_lost(home: &Path, generation: &str) {
    while !discovery_lost(home, generation) {
        tokio::time::sleep(Duration::from_secs(30)).await;
    }
}
fn discovery_lost(home: &Path, generation: &str) -> bool {
    match std::fs::read(home.join("host/host.json")) {
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        // 读到半截写入时不下结论，等下一轮。
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes)
            .is_ok_and(|identity| identity["generation"] != generation),
    }
}
pub(crate) fn socket_identity(path: &Path) -> std::io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::symlink_metadata(path)?;
    Ok((metadata.dev(), metadata.ino()))
}
/// 数据目录删除后在原路径重建时，同一路径上已是继任 Host 的套接字；只撤自己绑定的那一个。
#[cfg(test)]
pub(crate) fn remove_own_socket(path: &Path, bound: (u64, u64)) {
    if socket_identity(path).is_ok_and(|current| current == bound) {
        let _ = std::fs::remove_file(path);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn damaged_run_requires_explicit_locked_start_without_handoff() -> Result<()> {
        let root = tempfile::tempdir()?;
        let home = storage::prepare_host_home(&root.path().join("home"))?;
        let dir = home.join("host");
        storage::private_dir(&dir.join("operations"))?;
        let lease = acquire_host_lock(&home, false).await?.unwrap();
        let publication = crate::publication::Publication::new(&home, &lease)?;
        let path = dir.join("service-run.json");
        let bytes = b"{\"crashes\":[12,34,56],\"active\":true,\xff";
        storage::write_bytes(&path, bytes)?;
        let id = uuid::Uuid::new_v4().to_string();
        let stop = serde_json::json!({"requestId":id,"hostId":"host","generation":"old",
            "state":"completed","version":1,"projects":[],"strategy":"ifIdle"});
        storage::write(&dir.join("stop.json"), &stop)?;
        let op = crate::wire::operation_path(&home, &id);
        storage::write(&op, &serde_json::json!({"digest":"test","receipt":stop}))?;
        let before = std::fs::read(&op)?;
        assert!(ServiceRun::prepare(&home, true, &publication, false, Some(&lease)).is_err());
        assert!(ServiceRun::prepare(&home, false, &publication, true, Some(&lease)).is_err());
        assert!(ServiceRun::acknowledge_start(&home).is_err());
        assert!(ServiceRun::prepare(&home, false, &publication, false, None).is_err());
        FileExt::unlock(&lease)?;
        assert!(ServiceRun::prepare(&home, false, &publication, false, Some(&lease)).is_err());
        lease.try_lock_exclusive()?;
        let update = dir.join("update.json");
        storage::write(
            &update,
            &serde_json::json!({"prepareRequestId":id,"applyRequestId":id}),
        )?;
        assert!(ServiceRun::prepare(&home, false, &publication, false, Some(&lease)).is_err());
        assert_eq!(std::fs::read(&path)?, bytes);
        std::fs::remove_file(update)?;
        let service =
            crate::ServiceInstallation::at(home.clone(), root.path(), &std::env::current_exe()?)?;
        storage::write_bytes(&service.descriptor, service.contents()?.as_bytes())?;
        let installed = dir.join("service-install.json");
        storage::write(&installed, &service)?;
        assert_eq!(
            crate::ServiceInstallation::status(&home)?["installed"],
            true
        );
        assert!(ServiceRun::prepare(&home, false, &publication, false, Some(&lease)).is_err());
        assert_eq!(std::fs::read(&path)?, bytes);
        std::fs::remove_file(installed)?;
        assert_eq!(
            ServiceRun::prepare(&home, false, &publication, false, Some(&lease))?,
            Some(Duration::ZERO)
        );
        let state: ServiceRun = storage::read(&path)?;
        assert!(state.active);
        assert!(matches!(state.exit_proof, Some(ExitProof::Unknown)));
        assert!(
            state.last_clean_exit_generation.is_none() && state.last_clean_exit_host_id.is_none()
        );
        assert!(ServiceRun::verify_controlled_exit(&home, &stop).is_err());
        assert_eq!(storage::read::<Value>(&dir.join("stop.json"))?, stop);
        assert_eq!(std::fs::read(&op)?, before);
        let backups: Vec<_> = std::fs::read_dir(&dir)?
            .filter_map(Result::ok)
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("service-run.json.corrupt.")
            })
            .collect();
        assert_eq!(backups.len(), 1);
        assert_eq!(std::fs::read(backups[0].path())?, bytes);
        Ok(())
    }

    #[test]
    fn orphan_exit_leaves_a_successor_socket_at_the_same_path() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("control.sock");
        let mine = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let bound = socket_identity(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        let _successor = std::os::unix::net::UnixListener::bind(&path).unwrap();
        remove_own_socket(&path, bound);
        assert!(path.exists());
        drop(mine);
        let own = socket_identity(&path).unwrap();
        remove_own_socket(&path, own);
        assert!(!path.exists());
    }
    #[test]
    fn discovery_is_lost_only_when_the_descriptor_is_gone_or_replaced() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        storage::private_dir(&home.join("host")).unwrap();
        let path = home.join("host/host.json");
        storage::write(&path, &serde_json::json!({"generation":"mine"})).unwrap();
        assert!(!discovery_lost(&home, "mine"));
        std::fs::write(&path, b"{\"gener").unwrap();
        assert!(!discovery_lost(&home, "mine"));
        storage::write(&path, &serde_json::json!({"generation":"successor"})).unwrap();
        assert!(discovery_lost(&home, "mine"));
        std::fs::remove_dir_all(&home).unwrap();
        assert!(discovery_lost(&home, "mine"));
    }
    #[test]
    fn controlled_exec_acknowledges_only_original_stop_without_resetting_budget() {
        let root = tempfile::tempdir().unwrap();
        storage::private_dir(&root.path().join("host")).unwrap();
        let state = ServiceRun {
            active: false,
            managed: true,
            pid: std::process::id(),
            crashes: vec![100, 200],
            ..Default::default()
        };
        storage::write(&root.path().join("host/service-run.json"), &state).unwrap();
        storage::write(
            &root.path().join("host/stop.json"),
            &serde_json::json!({"requestId":"original","state":"completed"}),
        )
        .unwrap();
        assert!(ServiceRun::acknowledge_controlled_stop(root.path(), "another").is_err());
        let previous = ServiceRun::acknowledge_controlled_stop(root.path(), "original").unwrap();
        let mut saved: ServiceRun =
            storage::read(&root.path().join("host/service-run.json")).unwrap();
        assert_eq!(saved.crashes, vec![100, 200]);
        assert_eq!(
            saved.begin(true, Some("original".into()), 250),
            Some(Duration::ZERO)
        );
        assert_eq!(saved.crashes, vec![100, 200]);
        ServiceRun::undo_controlled_stop(root.path(), "original", previous).unwrap();
        let saved: ServiceRun = storage::read(&root.path().join("host/service-run.json")).unwrap();
        assert_eq!(saved.acknowledged_stop_request_id, None);
        assert_eq!(saved.crashes, vec![100, 200]);
    }
    #[test]
    fn managed_budget_and_stop_acknowledgement_follow_explicit_intent() {
        let mut state = ServiceRun::default();
        assert_eq!(state.begin(true, None, 1), Some(Duration::ZERO));
        for (attempt, delay) in [1, 2, 4, 8, 16].into_iter().enumerate() {
            assert_eq!(
                state.begin(true, None, (attempt as u64 + 1) * 100),
                Some(Duration::from_secs(delay))
            );
        }
        assert_eq!(state.begin(true, None, 700), None);
        assert!(state.crash_loop_stopped);
        let root = tempfile::tempdir().unwrap();
        storage::private_dir(&root.path().join("host")).unwrap();
        storage::write(&root.path().join("host/service-run.json"), &state).unwrap();
        let offline = offline_service_status(root.path()).unwrap();
        assert_eq!(offline["state"], "crashLoopStopped");
        assert_eq!(offline["automaticRestarts"], 5);
        assert_eq!(state.begin(true, None, 400_000), None);
        assert_eq!(state.begin(false, None, 400_001), Some(Duration::ZERO));
        assert!(state.crashes.is_empty());
        assert_eq!(state.begin(true, Some("stop-one".into()), 400_002), None);
        assert_eq!(state.acknowledged_stop_request_id, None);
        assert_eq!(
            state.begin(false, Some("stop-one".into()), 400_003),
            Some(Duration::ZERO)
        );
        state.active = false;
        assert_eq!(
            state.begin(true, Some("stop-one".into()), 400_004),
            Some(Duration::ZERO)
        );
        assert_eq!(state.begin(true, Some("stop-two".into()), 400_005), None);
    }
    #[test]
    fn clean_exit_identity_is_generation_bound_and_cleared_on_unclean_recovery() {
        let root = tempfile::tempdir().unwrap();
        storage::private_dir(&root.path().join("host")).unwrap();
        let initial = ServiceRun {
            active: true,
            managed: false,
            pid: std::process::id(),
            ..Default::default()
        };
        storage::write(&root.path().join("host/service-run.json"), &initial).unwrap();
        let lock = storage::open_private(&root.path().join("host.lock"), true).unwrap();
        lock.try_lock_exclusive().unwrap();
        let publication = crate::publication::Publication::new(root.path(), &lock).unwrap();
        ServiceRun::finish(&publication, root.path(), "host-1", "gen-1").unwrap();
        let finished: ServiceRun =
            storage::read(&root.path().join("host/service-run.json")).unwrap();
        assert!(!finished.active);
        assert_eq!(finished.last_exit_kind, Some(LastExitKind::Clean));
        assert_eq!(finished.last_clean_exit_host_id.as_deref(), Some("host-1"));
        assert_eq!(
            finished.last_clean_exit_generation.as_deref(),
            Some("gen-1")
        );
        // 上一代已干净退出时，acknowledge_start 保留该代证明；若新代未调用 finish 即崩溃（active=true），则必须清除。
        ServiceRun::acknowledge_start(root.path()).unwrap();
        let after_clean_ack: ServiceRun =
            storage::read(&root.path().join("host/service-run.json")).unwrap();
        assert_eq!(
            after_clean_ack.last_clean_exit_generation.as_deref(),
            Some("gen-1")
        );
        let crashed = ServiceRun {
            active: true,
            ..after_clean_ack
        };
        storage::write(&root.path().join("host/service-run.json"), &crashed).unwrap();
        ServiceRun::acknowledge_start(root.path()).unwrap();
        let after_crash_ack: ServiceRun =
            storage::read(&root.path().join("host/service-run.json")).unwrap();
        assert_eq!(after_crash_ack.last_clean_exit_host_id, None);
        assert_eq!(after_crash_ack.last_clean_exit_generation, None);
    }

    #[tokio::test]
    async fn wait_released_retries_handoff_and_binds_identity() {
        let temp = tempfile::tempdir().unwrap();
        let home = &storage::prepare_host_home(&temp.path().join("home")).unwrap();
        storage::private_dir(&home.join("host")).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let generation = uuid::Uuid::new_v4();
        storage::write(&home.join("host/identity.json"), &id).unwrap();
        let lock = acquire_host_lock(home, false).await.unwrap().unwrap();
        let next = crate::HostIdentity {
            version: crate::VERSION,
            host_id: id.clone(),
            generation: uuid::Uuid::new_v4().to_string(),
            pid: std::process::id(),
            socket_path: storage::control_socket(&home.join("host")).unwrap(),
            auth_file: home.join("host/auth.json"),
            executable_version: "1.0.0".into(),
            executable_digest: None,
        };
        storage::write(&home.join("host/host.json"), &next).unwrap();
        storage::write(
            &home.join("host/service-run.json"),
            &ServiceRun {
                last_clean_exit_host_id: Some(id.clone()),
                last_clean_exit_generation: Some(generation.to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(wait_released_for(home, generation, "other").await.is_err());
        // 描述先于 socket 发布，受控 exec 的后继和原代使用相同 PID。
        let (released, ()) = tokio::join!(wait_released_for(home, generation, &id), async {
            use std::os::unix::fs::PermissionsExt;
            tokio::time::sleep(Duration::from_millis(90)).await;
            let listener = tokio::net::UnixListener::bind(&next.socket_path).unwrap();
            std::fs::set_permissions(&next.socket_path, std::fs::Permissions::from_mode(0o600))
                .unwrap();
            storage::write(&next.auth_file, &"test").unwrap();
            let (stream, _) = tokio::time::timeout(Duration::from_secs(2), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let mut stream = tokio::io::BufReader::new(stream);
            let hello = crate::wire::read(&mut stream).await.unwrap().unwrap();
            assert_eq!(hello["method"], "hello");
            storage::write(
                &home.join("host/service-run.json"),
                &ServiceRun {
                    active: true,
                    pid: next.pid,
                    last_clean_exit_host_id: Some(id.clone()),
                    last_clean_exit_generation: Some(generation.to_string()),
                    ..Default::default()
                },
            )
            .unwrap();
            crate::wire::write(stream.get_mut(),&serde_json::json!({"version":1,"id":"hello","result":{"hostId":id,"generation":next.generation}})).await.unwrap();
        });
        released.unwrap();
        drop(lock);
        storage::write(
            &home.join("host/service-run.json"),
            &ServiceRun {
                last_clean_exit_host_id: Some(id.clone()),
                last_clean_exit_generation: Some(generation.to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        wait_released_for(home, generation, &id).await.unwrap();
        assert!(
            wait_released_for(home, uuid::Uuid::new_v4(), &id)
                .await
                .is_err()
        );
    }
}
