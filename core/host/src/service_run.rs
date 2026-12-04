use anyhow::{Result, ensure};
use areal_local_service::storage;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    fs::File,
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub async fn run_when_available(options: crate::RunOptions) -> Result<crate::HostExit> {
    tokio::task::LocalSet::new()
        .run_until(crate::server::run_local_mode(options, false, true))
        .await
}

pub(crate) async fn acquire_host_lock(home: &Path, wait: bool) -> Result<Option<File>> {
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(14);
    loop {
        match lock.try_lock_exclusive() {
            Ok(()) => return Ok(Some(lock)),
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
    pub(crate) fn prepare(home: &Path, managed: bool) -> Result<Option<Duration>> {
        let path = home.join("host/service-run.json");
        let mut state = storage::read_optional::<Self>(&path)?.unwrap_or_default();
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
        let delay = state.begin(managed, completed_stop, now);
        if delay.is_some() {
            state.managed = managed;
            state.pid = std::process::id();
        }
        storage::write(&path, &state)?;
        Ok(delay)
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
        storage::write(&path, &state)
    }
    pub(crate) fn is_managed_process(home: &Path, pid: u32) -> Result<bool> {
        Ok(
            storage::read_optional::<Self>(&home.join("host/service-run.json"))?
                .is_some_and(|state| state.active && state.managed && state.pid == pid),
        )
    }
    pub(crate) fn finish(home: &Path, host_id: &str, generation: &str) -> Result<()> {
        let path = home.join("host/service-run.json");
        let mut state: Self = storage::read(&path)?;
        state.active = false;
        state.last_exit_kind = Some(LastExitKind::Clean);
        state.last_clean_exit_host_id = Some(host_id.to_owned());
        state.last_clean_exit_generation = Some(generation.to_owned());
        state.last_exit_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|d| u64::try_from(d.as_millis()).ok());
        storage::write(&path, &state)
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
        storage::write(&path, &state)?;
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
        storage::write(&path, &state)
    }
}

pub fn clear_offline_desktop_handoff(
    home: &Path,
    request_id: &str,
    host_id: &str,
    generation: &str,
    allow_live_successor: bool,
) -> Result<Value> {
    crate::wire::request_id(request_id)?;
    // 先取得交接文件专属排他锁，串行化同一 Host home 下多桌面配置文件对 desktop-upgrade.json 的清理。
    storage::private_dir(&home.join("host"))?;
    let handoff_lock = storage::open_private(&home.join("host/desktop-upgrade.lock"), true)?;
    let lock_deadline = std::time::Instant::now() + Duration::from_secs(2);
    loop {
        match handoff_lock.try_lock_exclusive() {
            Ok(()) => break,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= lock_deadline {
                    return Ok(serde_json::json!({
                        "cleared": false,
                        "code": "DESKTOP_HANDOFF_CHANGED",
                    }));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => return Err(error.into()),
        }
    }
    let host_lock = if allow_live_successor {
        // 仅当发现文件证实同 hostId 的继任代际已接管时允许跳过 host.lock；否则仍要求排他 host.lock。
        let descriptor: Option<Value> = storage::read_optional(&home.join("host/host.json"))?;
        let successor_active = descriptor.as_ref().is_some_and(|value| {
            value["hostId"].as_str() == Some(host_id)
                && value["generation"]
                    .as_str()
                    .is_some_and(|current| current != generation)
        });
        if successor_active {
            None
        } else {
            let lock = storage::open_private(&home.join("host.lock"), true)?;
            match lock.try_lock_exclusive() {
                Ok(()) => Some(lock),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    drop(handoff_lock);
                    return Ok(serde_json::json!({
                        "cleared": false,
                        "code": "DESKTOP_HANDOFF_HOST_ALIVE",
                    }));
                }
                Err(error) => return Err(error.into()),
            }
        }
    } else {
        let lock = storage::open_private(&home.join("host.lock"), true)?;
        match lock.try_lock_exclusive() {
            Ok(()) => Some(lock),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                drop(handoff_lock);
                return Ok(serde_json::json!({
                    "cleared": false,
                    "code": "DESKTOP_HANDOFF_HOST_ALIVE",
                }));
            }
            Err(error) => return Err(error.into()),
        }
    };
    // 持有锁期间重读并核对原交接身份后再删除，避免与启动窗口或其他配置文件的交接写入发生竞争。
    let handoff_path = home.join("host/desktop-upgrade.json");
    let current: Option<Value> = storage::read_optional(&handoff_path)?;
    let Some(record) = current else {
        drop(host_lock);
        drop(handoff_lock);
        return Ok(serde_json::json!({ "cleared": false }));
    };
    if record["requestId"].as_str() != Some(request_id)
        || record["hostId"].as_str() != Some(host_id)
        || record["generation"].as_str() != Some(generation)
    {
        drop(host_lock);
        drop(handoff_lock);
        return Ok(serde_json::json!({
            "cleared": false,
            "code": "DESKTOP_HANDOFF_CHANGED",
        }));
    }
    match std::fs::remove_file(&handoff_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    drop(host_lock);
    drop(handoff_lock);
    Ok(serde_json::json!({ "cleared": true }))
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
pub(crate) fn remove_own_socket(path: &Path, bound: (u64, u64)) {
    if socket_identity(path).is_ok_and(|current| current == bound) {
        let _ = std::fs::remove_file(path);
    }
}
#[cfg(test)]
mod tests {
    use super::*;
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
        ServiceRun::finish(root.path(), "host-1", "gen-1").unwrap();
        let finished: ServiceRun =
            storage::read(&root.path().join("host/service-run.json")).unwrap();
        assert_eq!(finished.active, false);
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
    #[test]
    fn clear_offline_desktop_handoff_respects_host_lock_and_identity() {
        let root = tempfile::tempdir().unwrap();
        storage::private_dir(&root.path().join("host")).unwrap();
        let request_id = uuid::Uuid::new_v4().to_string();
        let handoff = root.path().join("host/desktop-upgrade.json");
        storage::write(
            &handoff,
            &serde_json::json!({
                "version": 1,
                "requestId": request_id,
                "hostId": "host-1",
                "generation": "gen-1",
                "phase": "stopping",
            }),
        )
        .unwrap();
        let held = storage::open_private(&root.path().join("host.lock"), true).unwrap();
        held.try_lock_exclusive().unwrap();
        assert_eq!(
            clear_offline_desktop_handoff(root.path(), &request_id, "host-1", "gen-1", false)
                .unwrap(),
            serde_json::json!({"cleared": false, "code": "DESKTOP_HANDOFF_HOST_ALIVE"})
        );
        assert!(handoff.exists());
        drop(held);
        let other = uuid::Uuid::new_v4().to_string();
        assert_eq!(
            clear_offline_desktop_handoff(root.path(), &other, "host-1", "gen-1", false).unwrap(),
            serde_json::json!({"cleared": false, "code": "DESKTOP_HANDOFF_CHANGED"})
        );
        assert!(handoff.exists());
        assert_eq!(
            clear_offline_desktop_handoff(root.path(), &request_id, "host-1", "gen-1", false)
                .unwrap(),
            serde_json::json!({"cleared": true})
        );
        assert!(!handoff.exists());
    }
}
