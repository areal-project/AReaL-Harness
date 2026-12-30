//! 唯一写者是 Rust 生命周期入口。独立锁仅保护请求引用，不能授权修改 Host 回执或数据库。
use super::*;
use fs2::FileExt;
use rustix::fs::{self, AtFlags, Mode, OFlags};
use std::{fs::File, os::unix::fs::MetadataExt};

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
                    && matches!(u.action.as_str(), "prepare" | "apply" | "handover")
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
        let client = crate::Client::discover(self.home.clone())?;
        let current = client.identity();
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
    if areal_local_service::inventory::tracked(home)? {
        return Ok(vec![]);
    }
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
    if areal_local_service::inventory::tracked(home)? {
        let refs = home.join("host/requests");
        if !refs.try_exists()? {
            return Ok(None);
        }
        storage::check_private_dir(&refs)?;
        let item: Option<Anchor> = storage::read_optional(&refs.join(format!("{id}.json")))?;
        if let Some(item) = &item {
            item.validate(home)?;
            ensure!(item.request_id == id);
        }
        return Ok(item);
    }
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

pub(super) fn last_stop(home: &Path) -> Result<Option<Anchor>> {
    let _lock = match offline_lock(home) {
        Ok(Some(lock)) => lock,
        Ok(None) => return Ok(None),
        Err(e) if would_block(&e) => return Ok(None),
        Err(e) => return Err(e),
    };
    let Some(stop) = crate::service_run::last_stop(home)? else {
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
    lock: Option<File>,
}

impl<'a> Writer<'a> {
    pub async fn acquire(home: &'a Path) -> Result<Self> {
        storage::private_dir(&home.join("host"))?;
        if areal_local_service::inventory::tracked(home)? {
            return Ok(Self { home, lock: None });
        }
        let lock = storage::open_private(&home.join("host/lifecycle.lock"), true)?;
        loop {
            match lock.try_lock_exclusive() {
                Ok(()) => {
                    let writer = Self {
                        home,
                        lock: Some(lock),
                    };
                    writer.check()?;
                    return Ok(writer);
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    tokio::time::sleep(Duration::from_millis(40)).await
                }
                Err(e) => return Err(e.into()),
            }
        }
    }

    fn check(&self) -> Result<()> {
        storage::check_lock_identity(
            self.lock.as_ref().context("missing lock")?,
            &self.home.join("host/lifecycle.lock"),
        )
    }

    // V2 只有显式 ID 查询会读此引用。原子占位防止并发提交同一请求，绝不枚举它推断存活。
    fn reserve(&self, item: &Anchor) -> Result<()> {
        item.validate(self.home)?;
        let dir = self.home.join("host/requests");
        storage::private_dir(&dir)?;
        let path = dir.join(format!("{}.json", item.request_id));
        if item.update.as_ref().is_some_and(|u| u.action == "apply") {
            let mut old = item.clone();
            old.update.as_mut().unwrap().action = "prepare".into();
            ensure!(
                previous(self.home, item.request_id)?.as_ref() == Some(&old),
                "original preparation changed"
            );
            return storage::write(&path, item);
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        serde_json::to_writer(&mut tmp, item)?;
        tmp.as_file().sync_all()?;
        tmp.persist_noclobber(path)?;
        File::open(dir)?.sync_all()?;
        Ok(())
    }

    pub fn save(&self, items: &[Anchor]) -> Result<()> {
        if self.lock.is_none() {
            return match items {
                [] => Ok(()),
                [item] => self.reserve(item),
                _ => anyhow::bail!("unexpected request set"),
            };
        }
        self.check()?;
        for item in items {
            item.validate(self.home)?;
        }
        ensure!(
            serde_json::to_vec(items)?.len() < 256 * 1024,
            "too many pending lifecycle requests"
        );
        storage::write(&self.home.join("host/lifecycle.json"), &items)
    }

    pub fn remember(&self, item: &Anchor) -> Result<()> {
        if self.lock.is_none() {
            return self.reserve(item);
        }
        self.check()?;
        item.validate(self.home)?;
        storage::private_dir(&self.home.join("host/lifecycle"))?;
        storage::write(&history(self.home, item.request_id), item)
    }

    pub fn retire(&self, item: &Anchor) -> Result<()> {
        if self.lock.is_none() {
            return Ok(());
        }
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
        let Some(mut old) = DesktopIntents::open(profile)? else {
            return Ok(());
        };
        let mut items = pending(self.home)?;
        old.merge(self.home, &mut items)?;
        self.save(&items)?;
        self.check()?;
        old.remove()
    }
}

impl DesktopIntents {
    pub fn merge(&mut self, home: &Path, items: &mut Vec<Anchor>) -> Result<()> {
        for value in &mut self.pending {
            let object = value.as_object_mut().context("invalid Desktop intent")?;
            ensure!(
                object.remove("kind") == Some(json!("stopHost")) && !object.contains_key("intent"),
                "invalid Desktop intent"
            );
            object.insert("intent".into(), json!(Intent::StopHost));
            let item: Anchor = serde_json::from_value(value.take())?;
            item.validate(home)?;
            if let Some(saved) = items
                .iter()
                .find(|a| a.request_id == item.request_id)
                .cloned()
                .or(previous(home, item.request_id)?)
            {
                ensure!(
                    saved == item,
                    "Desktop intent conflicts with an earlier request"
                );
            } else {
                items.push(item);
            }
        }
        Ok(())
    }
}

// 过渡：到 0.2.0 删。整个读取、删除和同步过程绑定同一个用户目录。
pub(super) struct DesktopIntents {
    directory: File,
    file: File,
    pub pending: Vec<Value>,
}

impl DesktopIntents {
    const NAME: &'static str = "host-intents.json";

    pub fn open(profile: &Path) -> Result<Option<Self>> {
        ensure!(profile.is_absolute(), "invalid Desktop profile");
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let directory = File::from(fs::open(profile, flags | OFlags::DIRECTORY, Mode::empty())?);
        ensure!(
            directory.metadata()?.uid() == unsafe { libc::geteuid() },
            "invalid Desktop owner"
        );
        let file = match fs::openat(
            &directory,
            Self::NAME,
            flags | OFlags::NONBLOCK,
            Mode::empty(),
        ) {
            Ok(fd) => File::from(fd),
            Err(rustix::io::Errno::NOENT) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let mut old: Value = storage::read_private_json(&file)?;
        ensure!(old["version"] == 1, "invalid Desktop profile");
        let pending = serde_json::from_value(old["pending"].take())?;
        Ok(Some(Self {
            directory,
            file,
            pending,
        }))
    }

    pub fn remove(self) -> Result<()> {
        let held = fs::fstat(&self.file)?;
        let named = fs::statat(&self.directory, Self::NAME, AtFlags::SYMLINK_NOFOLLOW)?;
        ensure!(
            named.st_dev == held.st_dev && named.st_ino == held.st_ino,
            "Desktop intents replaced"
        );
        fs::unlinkat(&self.directory, Self::NAME, AtFlags::empty())?;
        self.directory.sync_all()?;
        Ok(())
    }
}
