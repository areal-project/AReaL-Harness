//! Host 的独立运行时仓库。路径只由本代 Host 的私有 home 和编译期固定值决定。
mod descriptor;
pub(in crate::server) mod media;
#[cfg(test)]
mod tests;
pub(super) mod tree;

use super::lifecycle::Status;
use anyhow::{Context, Result, ensure};
use areal_local_service::storage::digest;
use descriptor::Descriptor;
pub(super) use descriptor::Trust;
pub(in crate::server) use media::Install;
use serde_json::Value;
use std::{
    fs::{self, File},
    io::{ErrorKind, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, SystemTime},
};

const MIB: u64 = 1024 * 1024;
const BUDGET: u64 = 1024 * MIB;
const MAX_DESCRIPTOR: usize = 8 * 1024 * 1024;
use areal_local_service::distribution::{
    self, BROWSER_ARCHIVE_ROOT as APP, BROWSER_ASSETS as BASE,
};
const DESCRIPTOR: &str = "areal-browser-runtime-v1.json";
const RETENTION: Duration = Duration::from_secs(7 * 86400);

fn uid() -> u32 {
    unsafe { libc::geteuid() }
}
pub(super) fn exists(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}
fn private(dir: &Path) -> Result<()> {
    let m = dir.symlink_metadata()?;
    ensure!(
        m.is_dir() && m.uid() == uid() && m.mode() & 0o7777 == 0o700 && dir.canonicalize()? == dir,
        "blocked"
    );
    Ok(())
}
fn create(dir: &Path) -> Result<()> {
    if let Err(e) = fs::DirBuilder::new().mode(0o700).create(dir)
        && e.kind() != ErrorKind::AlreadyExists
    {
        return Err(e.into());
    }
    private(dir)
}
fn lock_file(path: &Path) -> Result<File> {
    let f = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let m = f.metadata()?;
    ensure!(
        m.is_file() && m.uid() == uid() && m.mode() & 0o7777 == 0o600 && m.nlink() == 1,
        "blocked"
    );
    Ok(f)
}
fn sync(dir: &Path) -> Result<()> {
    File::open(dir)?.sync_all()?;
    Ok(())
}
fn capacity(available: u64, d: &Descriptor) -> Result<()> {
    ensure!(
        available >= d.archive.max_bytes + d.archive.expanded_max_bytes + 800 * MIB,
        "blocked"
    );
    Ok(())
}

pub(super) struct Store {
    root: PathBuf,
    trust: Trust,
}
pub(super) struct Lease {
    _shared: File,
    pending: PathBuf,
    spawned: bool,
    pub bundle: PathBuf,
    pub pins: Value,
    pub verified: super::VerifiedBinaries,
}
impl Drop for Lease {
    fn drop(&mut self) {
        if !self.spawned {
            let _ = self.confirmed();
        }
    }
}
impl Lease {
    pub fn spawned(&mut self) {
        self.spawned = true;
    }

    // 只有收到子进程的干净退出回执才撤销标记。Host 崩溃释放 flock 并不能证明孙进程已退出。
    pub fn confirmed(&self) -> Result<()> {
        fs::remove_file(&self.pending)?;
        sync(self.pending.parent().context("blocked")?)
    }
}
impl Store {
    pub fn new(home: &Path, trust: Trust) -> Self {
        Self {
            root: home.join("runtime/browser/darwin-arm64"),
            trust,
        }
    }
    fn prepare(&self, install: bool) -> Result<bool> {
        let parents: Vec<_> = self.root.ancestors().take(4).collect();
        for dir in parents.into_iter().rev() {
            if install {
                create(dir)?;
            } else if !exists(dir)? {
                return Ok(false);
            } else {
                private(dir)?;
            }
        }
        Ok(true)
    }
    fn gate(&self) -> Result<File> {
        let file = lock_file(&self.root.join(".store.lock"))?;
        file.lock()?;
        Ok(file)
    }
    fn current(&self) -> PathBuf {
        self.root.join(&self.trust.pin)
    }
    fn verify(&self, path: &Path) -> Result<(Descriptor, super::VerifiedBinaries)> {
        private(path)?;
        ensure!(fs::read_dir(path)?.count() == 2, "blocked");
        let descriptor = path.join(DESCRIPTOR);
        let meta = descriptor.symlink_metadata()?;
        ensure!(meta.uid() == uid() && meta.mode() & 0o6022 == 0, "blocked");
        let d = self
            .trust
            .verify(&tree::read(&descriptor, MAX_DESCRIPTOR)?, true)?;
        let verified = tree::verify(&path.join(APP), &d, self.trust.testing(), false)?;
        Ok((d, verified))
    }
    pub fn activate(&self, status: &Status) -> Result<Option<Lease>> {
        if !self.prepare(false)? {
            return Ok(None);
        }
        let _gate = self.gate()?;
        let dir = self.current();
        if !exists(&dir)? {
            return Ok(None);
        }
        let shared = self.lease_file(&self.trust.pin)?;
        shared.lock_shared()?;
        let (d, verified) = self.verify(&dir)?;
        shared.set_modified(SystemTime::now())?;
        self.prune(d.archive.expanded_max_bytes)?;
        self.profile_floor(&d)?;
        let bundle = dir.join(APP).join(BASE);
        let pins = d
            .pins
            .iter()
            .map(|(name, pin)| {
                (
                    name.clone(),
                    serde_json::json!({"path":pin.path,"sha256":pin.sha256}),
                )
            })
            .collect();
        let pending = self
            .root
            .join(format!(".{}.running-{}", self.trust.pin, super::uuid()));
        File::create_new(&pending)?.sync_all()?;
        sync(&self.root)?;
        status.send_modify(|s| {
            s.verified(
                &self.trust.pin,
                &d.components.browser_version,
                d.archive.max_bytes,
                d.archive.expanded_max_bytes,
            )
        });
        Ok(Some(Lease {
            _shared: shared,
            pending,
            spawned: false,
            bundle,
            pins: Value::Object(pins),
            verified,
        }))
    }
    fn profile_floor(&self, d: &Descriptor) -> Result<()> {
        let floor = self.root.join(".profile-version");
        let version = &d.components.browser_version;
        if exists(&floor)? {
            let prior = tree::read(&floor, 64)?;
            ensure!(
                descriptor::version::<4>(version)?
                    >= descriptor::version::<4>(std::str::from_utf8(&prior)?)?,
                "incompatible"
            );
            if prior == version.as_bytes() {
                return Ok(());
            }
        }
        let mut f = tempfile::NamedTempFile::new_in(&self.root)?;
        f.write_all(version.as_bytes())?;
        f.as_file().sync_all()?;
        f.persist(floor)?;
        sync(&self.root)
    }

    pub fn install(&self, request: &Install, status: &Status) -> Result<()> {
        request.check()?;
        let d = self
            .trust
            .verify(&request.descriptor, true)
            .inspect_err(|_| eprintln!("browser.runtime stage=descriptor-verification"))?;
        status.send_modify(|s| {
            if s.phase == super::lifecycle::Phase::Draining {
                return;
            }
            s.installing(
                &self.trust.pin,
                &d.components.browser_version,
                d.archive.max_bytes,
                d.archive.expanded_max_bytes,
            )
        });
        request.check()?;
        self.prepare(true)?;
        let pin = &self.trust.pin;
        let file = lock_file(&self.root.join(format!(".{pin}.install")))?;
        loop {
            match file.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) => {
                    request.check()?;
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(e) => return Err(e.into()),
            }
        }
        let prefix = format!(".{pin}.stage-");
        for child in fs::read_dir(&self.root)? {
            let child = child?;
            if child
                .file_name()
                .to_str()
                .is_some_and(|s| s.starts_with(&prefix))
                && child.file_type()?.is_dir()
            {
                private(&child.path())?;
                fs::remove_dir_all(child.path())?;
            }
        }
        let dir = self.current();
        {
            let _gate = self.gate()?;
            if exists(&dir)? {
                self.verify(&dir)?;
                return Ok(());
            }
        }
        capacity(fs2::available_space(&self.root)?, &d)?;
        let temp = tempfile::Builder::new()
            .prefix(&prefix)
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in(&self.root)?;
        let archive = temp.path().join(format!("runtime.{}", d.archive.format));
        request
            .transfer(&archive, &d, status)
            .inspect_err(|_| eprintln!("browser.runtime stage=archive-transfer-or-digest"))?;
        let staged = temp.path().join("payload");
        create(&staged)?;
        request.check()?;
        media::extract(&archive, &staged, &d, self.trust.testing())
            .inspect_err(|_| eprintln!("browser.runtime stage=archive-extraction"))?;
        let mut desc = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(staged.join(DESCRIPTOR))?;
        desc.write_all(&request.descriptor)?;
        desc.sync_all()?;
        self.verify(&staged)
            .inspect_err(|_| eprintln!("browser.runtime stage=payload-verification"))?;
        sync(&staged)?;
        let _gate = self.gate()?;
        request.check()?;
        ensure!(!exists(&dir)?, "blocked");
        ensure!(
            self.prune(d.archive.expanded_max_bytes)? <= BUDGET,
            "blocked"
        );
        fs::rename(staged, &dir)?;
        sync(&self.root)
    }
    fn lease_file(&self, pin: &str) -> Result<File> {
        lock_file(&self.root.join(format!(".{pin}.lease")))
    }
    // 持有全局锁时只尝试独占租约，不等待仍在使用的版本。
    fn prune(&self, current_size: u64) -> Result<u64> {
        self.collect(current_size, false)
    }
    pub(super) fn clear_old(&self) -> Result<()> {
        if self.prepare(false)? {
            let _gate = self.gate()?;
            self.collect(0, true)?;
        }
        Ok(())
    }
    pub(super) fn pin(&self) -> &str {
        &self.trust.pin
    }
    pub(super) fn versions(&self) -> Result<Vec<Value>> {
        let mut versions = Vec::new();
        if self.prepare(false)? {
            for entry in fs::read_dir(&self.root)? {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().into_owned();
                if !descriptor::hex(&name) || private(&entry.path()).is_err() {
                    continue;
                }
                let Ok(raw) = tree::read(&entry.path().join(DESCRIPTOR), MAX_DESCRIPTOR) else {
                    continue;
                };
                if digest(&raw) == name
                    && let Ok(d) = self.trust.verify(&raw, false)
                {
                    versions.push(serde_json::json!({"digest":name,"version":d.components.browser_version,"expandedBytes":d.archive.expanded_max_bytes}));
                }
            }
        }
        versions.sort_by_key(|v| v["digest"].to_string());
        Ok(versions)
    }
    fn collect(&self, current_size: u64, explicit: bool) -> Result<u64> {
        let mut old = Vec::new();
        let mut used = current_size;
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name == self.trust.pin || !descriptor::hex(&name) || private(&entry.path()).is_err()
            {
                continue;
            }
            let Ok(raw) = tree::read(&entry.path().join(DESCRIPTOR), MAX_DESCRIPTOR) else {
                continue;
            };
            if digest(&raw) != name {
                continue;
            }
            let Ok(d) = self.trust.verify(&raw, false) else {
                continue;
            };
            let file = self.lease_file(&name)?;
            let size = d.archive.expanded_max_bytes;
            let prefix = format!(".{name}.running-");
            if file.try_lock().is_err()
                || fs::read_dir(&self.root)?.any(|e| {
                    e.is_err()
                        || e.is_ok_and(|e| e.file_name().to_string_lossy().starts_with(&prefix))
                })
            {
                used = used.saturating_add(size);
                continue;
            }
            let revoked = self.trust.revoked.contains(&name)
                || self.trust.revoked.contains(&d.archive.sha256);
            old.push((
                file.metadata()?.modified()?,
                entry.path(),
                size,
                revoked,
                file,
            ));
        }
        old.sort_by_key(|item| std::cmp::Reverse(item.0));
        let mut retained = false;
        for (last, path, size, revoked, _lock) in old {
            if !explicit
                && !revoked
                && !retained
                && last.elapsed().is_ok_and(|age| age <= RETENTION)
                && used.saturating_add(size) <= BUDGET
            {
                retained = true;
                used += size;
            } else {
                let trash = self.root.join(format!(".trash-{}", super::uuid()));
                fs::rename(path, &trash)?;
                sync(&self.root)?;
                fs::remove_dir_all(trash)?;
            }
        }
        Ok(used)
    }
}
