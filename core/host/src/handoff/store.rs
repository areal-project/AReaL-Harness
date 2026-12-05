use super::*;
use fs2::FileExt;
use std::fs::File;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Proof {
    pub request_id: Uuid,
    #[serde(flatten)]
    pub host: Target,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Build {
    pub generation: Uuid,
    pub identity: String,
    pub handoff_id: Option<Uuid>,
    pub settled_handoff: Option<Proof>,
}
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Phase {
    WaitingForIdle,
    Stopping,
    Starting,
    AwaitingDesktopAttach,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Active {
    pub request_id: Uuid,
    pub stop_request_id: Option<Uuid>,
    pub original_host_id: Uuid,
    pub original_generation: Uuid,
    pub strategy: StopStrategy,
    pub target_digest: String,
    pub target_identity: String,
    pub phase: Phase,
    pub successor: Option<Target>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Snapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<String>,
    #[serde(default)]
    pub starts: u8,
}
impl Active {
    pub fn original(&self) -> Target {
        Target {
            host_id: self.original_host_id,
            generation: self.original_generation,
        }
    }
    pub fn proof(&self) -> Option<Proof> {
        Some(Proof {
            request_id: self.stop_request_id?,
            host: self.original(),
        })
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Intent {
    Upgrade,
    StayStopped,
    Attach,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Ledger {
    version: u8,
    pub home: PathBuf,
    pub intent: Intent,
    pub stopped: Option<Proof>,
    pub active: Option<Active>,
    pub attached: Option<Build>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub current: Option<Snapshot>,
}
fn path(home: &Path) -> PathBuf {
    home.join("host/desktop-upgrade.json")
}
pub(super) fn load(home: &Path) -> Result<Ledger> {
    let raw: Option<Value> = storage::read_optional(&path(home))?;
    if let Some(v) = &raw
        && v["version"] == 2
    {
        let ledger: Ledger = serde_json::from_value(v.clone())?;
        ensure!(ledger.home == home, "handoff belongs to another home");
        if let Some(current) = &ledger.current {
            ensure!(snapshot::valid(&current.id), "invalid current snapshot");
        }
        if let Some(active) = &ledger.active {
            if let Some(s) = &active.snapshot {
                ensure!(
                    snapshot::valid(&s.id)
                        && s.backend == active.target_identity
                        && s.digest == active.target_digest,
                    "invalid target snapshot"
                );
            }
            ensure!(
                active.target_digest.len() == 64
                    && active.target_digest.bytes().all(|b| b.is_ascii_hexdigit())
                    && !active.target_identity.is_empty()
                    && active.target_identity.len() <= 256,
                "invalid handoff build"
            );
            ensure!(
                matches!(
                    (&active.phase, &active.successor),
                    (Phase::AwaitingDesktopAttach, Some(_))
                        | (
                            Phase::Starting | Phase::Stopping | Phase::WaitingForIdle,
                            None
                        )
                ),
                "invalid handoff phase"
            );
            ensure!(
                match active.phase {
                    Phase::WaitingForIdle =>
                        active.snapshot.is_some() && active.stop_request_id.is_none(),
                    Phase::AwaitingDesktopAttach => true,
                    _ => active.stop_request_id.is_some(),
                },
                "missing original stop ID"
            );
            ensure!(
                active
                    .successor
                    .as_ref()
                    .is_none_or(|target| target.host_id == active.original_host_id
                        && (active.stop_request_id.is_none()
                            || target.generation != active.original_generation)),
                "invalid successor identity"
            );
        }
        return Ok(ledger);
    }
    let attached: Option<Build> = storage::read_optional(&home.join("host/desktop-build.json"))?;
    ensure!(
        attached.as_ref().is_none_or(|b| !b.identity.is_empty()),
        "invalid attached build"
    );
    let active = raw
        .map(|v| -> Result<Active> {
            ensure!(
                v["version"] == 1
                    && matches!(
                        v["phase"].as_str(),
                        Some("stopping" | "starting" | "checking")
                    ),
                "invalid desktop handoff"
            );
            let target_digest = text(&v, "targetDigest")?.to_owned();
            ensure!(
                target_digest.len() == 64 && target_digest.bytes().all(|b| b.is_ascii_hexdigit()),
                "invalid target digest"
            );
            let id = serde_json::from_value(v["requestId"].clone())?;
            // 旧 starting/checking 仍须核对原停止回执，再接受继任代际。
            Ok(Active {
                request_id: id,
                stop_request_id: Some(id),
                original_host_id: serde_json::from_value(v["hostId"].clone())?,
                original_generation: serde_json::from_value(v["generation"].clone())?,
                target_digest,
                target_identity: text(&v, "targetIdentity")?.to_owned(),
                strategy: v
                    .get("strategy")
                    .map(|s| serde_json::from_value(s.clone()))
                    .transpose()?
                    .unwrap_or(StopStrategy::Cancel),
                phase: Phase::Stopping,
                successor: None,
                snapshot: None,
                failure: None,
                starts: 0,
            })
        })
        .transpose()?;
    Ok(Ledger {
        version: 2,
        home: home.into(),
        stopped: None,
        intent: if active.is_some() {
            Intent::Upgrade
        } else {
            Intent::Attach
        },
        active,
        attached,
        current: None,
    })
}
pub(super) fn lock(home: &Path) -> Result<File> {
    let lock = storage::open_private(&home.join("host/desktop-upgrade.lock"), true)?;
    lock.try_lock_exclusive()
        .context("DESKTOP_HANDOFF_LOCKED")?;
    Ok(lock)
}
pub(super) fn save(home: &Path, state: &Ledger) -> Result<()> {
    storage::write(&path(home), state)
}
pub(super) fn replace(
    home: &Path,
    previous: &Ledger,
    next: Option<Active>,
    expected: Option<&Target>,
) -> Result<()> {
    let _lock = lock(home)?;
    let mut state = load(home)?;
    ensure!(&state == previous, "DESKTOP_HANDOFF_CHANGED");
    if let Some(target) = expected {
        check_disk_target(home, target)?;
    }
    state.intent = if next
        .as_ref()
        .is_some_and(|a| a.snapshot.is_some() || a.stop_request_id.is_some())
    {
        Intent::Upgrade
    } else {
        Intent::Attach
    };
    state.stopped = None;
    state.active = next;
    save(home, &state)
}
pub(super) fn host_lock(home: &Path) -> Result<Option<File>> {
    let lock = storage::open_private(&home.join("host.lock"), true)?;
    match lock.try_lock_exclusive() {
        Ok(()) => Ok(Some(lock)),
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => Ok(None),
        Err(e) => Err(e.into()),
    }
}
