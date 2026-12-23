//! 唯一写者是 Rust 生命周期入口。独立锁仅保护请求引用，不能授权修改 Host 回执或数据库。
use super::*;
use fs2::FileExt;
use std::fs::File;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Update {
    pub version: String,
    pub digest: String,
    pub prepare_id: Uuid,
    pub action: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Anchor {
    pub request_id: Uuid,
    pub home: PathBuf,
    #[serde(alias = "hostId")]
    pub target_host_id: Uuid,
    #[serde(alias = "generation")]
    pub target_generation: Uuid,
    pub intent: Intent,
    pub strategy: StopStrategy,
    pub pid: u32,
    pub process_instance: String,
    pub update: Option<Update>,
}

impl Anchor {
    pub fn validate(&self, home: &Path) -> Result<()> {
        ensure!(
            self.home == home
                && self.pid > 1
                && self.pid <= i32::MAX as u32
                && self
                    .process_instance
                    .strip_prefix(&format!("{}@", self.pid))
                    .is_some_and(|s| !s.is_empty()),
            "invalid Host lifecycle identity"
        );
        ensure!(
            self.intent == Intent::StopHost
                || (self.strategy == StopStrategy::IfIdle && self.update.is_none()),
            "invalid lifecycle strategy"
        );
        if let Some(u) = &self.update {
            ensure!(
                u.prepare_id != self.request_id
                    && matches!(u.action.as_str(), "prepare" | "apply")
                    && semver::Version::parse(&u.version).is_ok()
                    && u.digest.len() == 64
                    && u.digest
                        .bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
                "invalid restart target"
            );
        }
        Ok(())
    }

    pub fn same_host(&self, live: &Live) -> bool {
        live.client.identity().host_id == self.target_host_id.to_string()
    }

    pub async fn recheck(&self, live: &Live) -> Result<()> {
        let current: crate::HostIdentity = storage::read(&self.home.join("host/host.json"))?;
        ensure!(
            self.same_host(live)
                && current.host_id == self.target_host_id.to_string()
                && current.generation == self.target_generation.to_string()
                && self.pid == current.pid
                && process_instance(self.pid).await? == self.process_instance,
            wire::error("HOST_IDENTITY_CHANGED", "Host changed before dispatch")
        );
        Ok(())
    }
}

pub(super) async fn process_instance(pid: u32) -> Result<String> {
    let output = tokio::process::Command::new("/bin/ps")
        .env_clear()
        .env("LC_ALL", "C")
        .args(["-p", &pid.to_string(), "-o", "lstart="])
        .kill_on_drop(true)
        .output()
        .await?;
    let start = std::str::from_utf8(&output.stdout)?.trim();
    ensure!(
        output.status.success() && !start.is_empty(),
        "Host process not confirmed"
    );
    Ok(format!("{pid}@{start}"))
}

pub(super) fn pending(home: &Path) -> Result<Vec<Anchor>> {
    let data: Vec<Anchor> =
        storage::read_optional(&home.join("host/lifecycle.json"))?.unwrap_or_default();
    for item in &data {
        item.validate(home)?;
    }
    Ok(data)
}

fn history(home: &Path, id: Uuid) -> PathBuf {
    home.join("host/lifecycle").join(format!("{id}.json"))
}

pub(super) fn previous(home: &Path, id: Uuid) -> Result<Option<Anchor>> {
    let dir = home.join("host/lifecycle");
    if !dir.try_exists()? {
        return Ok(None);
    }
    storage::check_private_dir(&dir)?;
    let item: Option<Anchor> = storage::read_optional(&history(home, id))?;
    if let Some(a) = &item {
        a.validate(home)?;
        ensure!(a.request_id == id, "lifecycle request mismatch");
    }
    Ok(item)
}

pub(super) async fn last_stop(home: &Path) -> Result<Option<Anchor>> {
    let Some(lock) = crate::service_run::acquire_host_lock(home, false).await? else {
        return Ok(None);
    };
    storage::check_lock_identity(&lock, &home.join("host.lock"))?;
    let Some(stop) = storage::read_optional::<Value>(&home.join("host/stop.json"))? else {
        return Ok(None);
    };
    let Some(id) = stop["requestId"]
        .as_str()
        .and_then(|id| Uuid::parse_str(id).ok())
    else {
        return Ok(None);
    };
    Ok(previous(home, id)?.filter(|item| {
        stop["hostId"] == item.target_host_id.to_string()
            && stop["generation"] == item.target_generation.to_string()
    }))
}

pub(super) struct Writer<'a> {
    home: &'a Path,
    lock: File,
}

impl<'a> Writer<'a> {
    pub async fn acquire(home: &'a Path) -> Result<Self> {
        storage::private_dir(&home.join("host"))?;
        let lock = storage::open_private(&home.join("host/lifecycle.lock"), true)?;
        loop {
            match lock.try_lock_exclusive() {
                Ok(()) => return Ok(Self { home, lock }),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    tokio::time::sleep(Duration::from_millis(40)).await
                }
                Err(e) => return Err(e.into()),
            }
        }
    }

    fn check(&self) -> Result<()> {
        storage::check_lock_identity(&self.lock, &self.home.join("host/lifecycle.lock"))
    }

    pub fn save(&self, items: &[Anchor]) -> Result<()> {
        self.check()?;
        for item in items {
            item.validate(self.home)?;
        }
        ensure!(
            serde_json::to_vec(items)?.len() <= 256 * 1024,
            "too many pending lifecycle requests"
        );
        storage::write(&self.home.join("host/lifecycle.json"), &items)
    }

    pub fn remember(&self, item: &Anchor) -> Result<()> {
        self.check()?;
        item.validate(self.home)?;
        storage::private_dir(&self.home.join("host/lifecycle"))?;
        storage::write(&history(self.home, item.request_id), item)
    }

    pub fn retire(&self, item: &Anchor) -> Result<()> {
        let mut items = pending(self.home)?;
        if items.contains(item) {
            self.remember(item)?;
            items.retain(|a| a != item);
            self.save(&items)?;
        }
        Ok(())
    }

    // 过渡：到 0.2.0 删。旧配置只读一次，引用同步落盘后才移除原文件。
    pub fn import(&self, profile: &Path) -> Result<()> {
        let path = profile.join("host-intents.json");
        let Some(mut old) = storage::read_optional::<Value>(&path)? else {
            return Ok(());
        };
        ensure!(
            profile.is_absolute() && profile.symlink_metadata()?.is_dir() && old["version"] == 1,
            "invalid Desktop profile"
        );
        let mut items = pending(self.home)?;
        for value in old["pending"]
            .as_array_mut()
            .context("missing Desktop intents")?
        {
            let object = value.as_object_mut().context("invalid Desktop intent")?;
            ensure!(
                object.remove("kind") == Some(json!("stopHost")) && !object.contains_key("intent"),
                "invalid Desktop intent"
            );
            object.insert("intent".into(), json!(Intent::StopHost));
            let item: Anchor = serde_json::from_value(value.take())?;
            item.validate(self.home)?;
            if let Some(saved) = items
                .iter()
                .find(|a| a.request_id == item.request_id)
                .cloned()
                .or(previous(self.home, item.request_id)?)
            {
                ensure!(
                    saved == item,
                    "Desktop intent conflicts with an earlier request"
                );
            } else {
                items.push(item);
            }
        }
        self.save(&items)?;
        self.check()?;
        std::fs::remove_file(path)?;
        File::open(profile)?.sync_all()?;
        Ok(())
    }
}
