//! Host 持有 host.lock 时发布。读取方只能使用已提交且与独立代际标记一致的清单。
use crate::storage;
use anyhow::{Context, Result, ensure};
use fs2::FileExt;
use rusqlite::{Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;

fn host_db(home: &Path) -> Result<Option<Connection>> {
    let path = home.join("host/host.db");
    if !path.try_exists()? {
        return Ok(None);
    }
    let db = Connection::open_with_flags(
        home.canonicalize()?.join("host/host.db"),
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )?;
    db.busy_timeout(std::time::Duration::from_secs(3))?;
    db.execute_batch("PRAGMA trusted_schema=OFF")?;
    Ok(Some(db))
}

fn registrations(home: &Path) -> Result<Vec<Value>> {
    let Some(db) = host_db(home)? else {
        // A tracked V2 home may be inspected before the first database import.
        return storage::json_records(&home.join("host/projects"), false)?
            .iter()
            .map(|path| storage::read(path))
            .collect();
    };
    let mut stmt = db.prepare("SELECT payload FROM projects")?;
    stmt.query_map([], |row| row.get::<_, Vec<u8>>(0))?
        .map(|bytes| Ok(serde_json::from_slice(&bytes?)?))
        .collect()
}
use std::{
    collections::BTreeMap,
    fs::File,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

const MANIFEST: &str = "host/inventory-manifest.json";
const HEAD: &str = "inventory-head.json";
const PENDING: &str = "host/inventory-pending.json";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Pin {
    dev: u64,
    ino: u64,
}
fn pin(path: &Path, directory: bool) -> Result<Pin> {
    let m = path.symlink_metadata()?;
    ensure!(
        m.uid() == unsafe { libc::geteuid() }
            && m.mode() & 0o022 == 0
            && if directory {
                m.is_dir()
            } else {
                m.is_file() && m.nlink() == 1
            }
            && path.canonicalize()? == path,
        "untrusted inventory path"
    );
    Ok(Pin {
        dev: m.dev(),
        ino: m.ino(),
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Root {
    path: PathBuf,
    identity: Pin,
    locks: BTreeMap<String, Pin>,
}
impl Root {
    fn capture(path: &Path, names: &[&str], create: bool) -> Result<Self> {
        let identity = pin(path, true)?;
        let mut locks = BTreeMap::new();
        for name in names {
            let file = if *name == "owner.lock" {
                storage::open_store_lock(path, create)?
            } else {
                storage::open_private(&path.join(name), create)?
            };
            storage::check_lock_identity(&file, &path.join(name))?;
            locks.insert(name.to_string(), pin(&path.join(name), false)?);
        }
        ensure!(pin(path, true)? == identity);
        Ok(Self {
            path: path.into(),
            identity,
            locks,
        })
    }
    fn verify(&self, path: &Path, names: &[&str]) -> Result<()> {
        ensure!(
            *self == Self::capture(path, names, false)?,
            "lock root or inode changed"
        );
        Ok(())
    }
    // 观察时逐个探测，取到共享锁就立即释放，不跨越其他文件访问或清单重读。
    fn busy(&self) -> Result<bool> {
        for (name, expected) in &self.locks {
            let path = self.path.join(name);
            let file = if name == "owner.lock" {
                storage::open_store_lock(&self.path, false)?
            } else {
                storage::open_private(&path, false)?
            };
            storage::check_lock_identity(&file, &path)?;
            ensure!(*expected == pin(&path, false)?);
            match FileExt::try_lock_shared(&file) {
                Ok(()) => drop(file),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(true),
                Err(e) => return Err(e.into()),
            }
        }
        Ok(false)
    }

    fn hold(&self, files: &mut Vec<File>) -> Result<()> {
        for name in self.locks.keys() {
            let path = self.path.join(name);
            let f = if name == "owner.lock" {
                storage::open_store_lock(&self.path, false)?
            } else {
                storage::open_private(&path, false)?
            };
            f.try_lock_exclusive().context("live execution lease")?;
            storage::check_lock_identity(&f, &path)?;
            ensure!(self.locks[name] == pin(&path, false)?);
            files.push(f);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Project {
    data: Root,
    registry: Root,
    registration: String,
    direct: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Inventory {
    pub publication_generation: u64,
    host: Root,
    relay: Root,
    projects: BTreeMap<String, Project>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selector_digest: Option<String>,
    completed_stop: Option<String>,
    acknowledged_stop: Option<String>,
    crash_loop_stopped: bool,
}
#[derive(Serialize, Deserialize)]
struct Manifest {
    #[serde(flatten)]
    inventory: Inventory,
    checksum: String,
}
#[derive(Serialize, Deserialize)]
struct Pending {
    old: Manifest,
    new: Manifest,
    managed_stop: bool,
}
fn digest(value: &impl Serialize) -> Result<String> {
    Ok(storage::digest(&serde_json::to_vec(value)?))
}
impl Manifest {
    fn new(inventory: Inventory) -> Result<Self> {
        Ok(Self {
            checksum: digest(&inventory)?,
            inventory,
        })
    }
    fn verify(&self, home: &Path) -> Result<()> {
        ensure!(self.checksum == digest(&self.inventory)?);
        self.inventory.verify_roots(home)
    }
    fn publish(&self, home: &Path) -> Result<()> {
        self.verify(home)?;
        ensure!(serde_json::to_vec(self)?.len() < 256 * 1024);
        storage::write(&home.join(MANIFEST), self)?;
        storage::write(&home.join(HEAD), &self.checksum)
    }
}
fn registry(home: &Path, data: &Path) -> Result<PathBuf> {
    storage::registry(
        home,
        &storage::digest(data.as_os_str().as_encoded_bytes())[..24],
    )
}
fn registration_digest(value: &Value) -> Result<String> {
    digest(&(
        &value["projectId"],
        &value["dataDir"],
        &value["workspace"],
        &value["source"],
        &value["defaultBinding"],
    ))
}
impl Inventory {
    pub fn latched(&self) -> bool {
        self.crash_loop_stopped
            || (self.completed_stop.is_some() && self.completed_stop != self.acknowledged_stop)
    }
    pub fn add(&mut self, home: &Path, value: &Value, direct: bool, create: bool) -> Result<()> {
        let id = value["projectId"]
            .as_str()
            .context("project identity missing")?;
        let data = Path::new(value["dataDir"].as_str().context("data root missing")?);
        let dir = registry(home, data)?;
        let create = create && !self.projects.contains_key(id);
        if create {
            if !data.try_exists()? {
                storage::private_dir(data)?;
            }
            storage::private_dir(&dir)?;
        }
        let p = Project {
            data: Root::capture(data, &["service.lock", "owner.lock"], create)?,
            registry: Root::capture(&dir, &["start.lock"], create)?,
            registration: registration_digest(value)?,
            direct,
        };
        if let Some(old) = self.projects.get(id) {
            ensure!(
                old.data == p.data && old.registry == p.registry,
                "project identity changed"
            );
        }
        self.projects.insert(id.to_owned(), p);
        Ok(())
    }
    /// 仅供持有新旧项目锁的工作台切换使用。不得用普通登记变更重置锁身份。
    pub fn cutover_project(&mut self, home: &Path, old: &Value, new: &Value) -> Result<()> {
        let id = old["projectId"].as_str().context("missing project id")?;
        ensure!(old["projectId"] == new["projectId"]);
        if self.projects.contains_key(id) {
            if self.verify_registration(new).is_ok() {
                return self.add(home, new, true, false);
            }
            self.verify_registration(old)?;
            self.projects.remove(id);
        }
        self.add(home, new, true, false)
    }

    pub fn quarantine_project(&mut self, id: &str) {
        self.projects.remove(id);
    }

    pub fn verify_data(&self, lock: &Path) -> Result<()> {
        ensure!(
            self.projects
                .values()
                .any(|p| p.data.path.join("service.lock") == lock),
            "inventoryUnverifiable"
        );
        Ok(())
    }
    pub fn project_ids(&self) -> impl Iterator<Item = &str> {
        self.projects.keys().map(String::as_str)
    }

    pub fn verify_registration(&self, value: &Value) -> Result<()> {
        let p = self
            .projects
            .get(
                value["projectId"]
                    .as_str()
                    .context("project identity missing")?,
            )
            .context("unpublished registration")?;
        ensure!(
            p.registration == registration_digest(value)?,
            "registration changed"
        );
        Ok(())
    }
    pub fn count(&self) -> usize {
        self.projects.len()
    }
    fn verify_roots(&self, home: &Path) -> Result<()> {
        self.host.verify(home, &["host.lock"])?;
        self.relay
            .verify(&home.join("host/local-relay"), &["writer.lock"])?;
        for p in self.projects.values() {
            p.data
                .verify(&p.data.path, &["service.lock", "owner.lock"])?;
            p.registry
                .verify(&registry(home, &p.data.path)?, &["start.lock"])?;
        }
        Ok(())
    }
    pub fn completed_stop(&self) -> Option<&str> {
        self.completed_stop.as_deref()
    }
    pub fn set_selector(&mut self, bytes: &[u8]) {
        self.selector_digest = Some(storage::digest(bytes));
    }
    pub fn set_stop(&mut self, stop: &Value) {
        self.completed_stop = stop["requestId"]
            .as_str()
            .filter(|_| stop["state"] == "completed")
            .map(str::to_owned);
    }
    pub fn set_run(&mut self, run: &Value) {
        self.acknowledged_stop = run["acknowledgedStopRequestId"].as_str().map(str::to_owned);
        self.crash_loop_stopped = run["crashLoopStopped"] == true;
    }
    fn matches_disk(&self, home: &Path) -> Result<()> {
        let mut actual = self.clone();
        if self.selector_digest.is_some() {
            ensure!(
                selector_digest(home)? == self.selector_digest,
                "runtime selector changed"
            );
        }
        actual.set_run(
            &storage::read_optional::<Value>(&home.join("host/service-run.json"))?
                .unwrap_or_default(),
        );
        ensure!(actual == *self, "managed stop changed");
        let paths = registrations(home)?;
        ensure!(
            paths.len() == self.projects.values().filter(|p| p.direct).count(),
            "registration inventory changed"
        );
        let mut seen = std::collections::BTreeSet::new();
        for r in paths {
            let id = r["projectId"].as_str().context("invalid registration")?;
            ensure!(seen.insert(id.to_owned()) && self.projects.get(id).is_some_and(|p| p.direct));
            self.verify_registration(&r)?;
        }
        Ok(())
    }
    pub fn project_busy(&self, id: &str) -> Result<bool> {
        let project = self.projects.get(id).context("unregistered project")?;
        Ok(project.registry.busy()? || project.data.busy()?)
    }
    pub fn relay_busy(&self) -> Result<bool> {
        self.relay.busy()
    }
    pub fn hold_project(&self, id: &str) -> Result<Vec<File>> {
        let mut files = Vec::new();
        let p = self.projects.get(id).context("unregistered project")?;
        p.registry.hold(&mut files)?;
        p.data.hold(&mut files)?;
        Ok(files)
    }
    pub fn hold_relay(&self) -> Result<Vec<File>> {
        let mut files = Vec::new();
        self.relay.hold(&mut files)?;
        Ok(files)
    }
    pub fn hold_all(&self, home: &Path) -> Result<Vec<File>> {
        let mut files = Vec::new();
        for id in self.projects.keys() {
            files.extend(self.hold_project(id)?);
        }
        self.relay.hold(&mut files)?;
        ensure!(load(home)? == *self, "inventory changed during exclusion");
        Ok(files)
    }
}

fn selector_digest(home: &Path) -> Result<Option<String>> {
    let path = home.join("runtime-selector.json");
    let Some(_) = storage::read_optional::<Value>(&path)? else {
        return Ok(None);
    };
    Ok(Some(storage::file_digest(&path)?))
}

pub fn tracked(home: &Path) -> Result<bool> {
    Ok(home.join(HEAD).try_exists()?
        || home.join(MANIFEST).try_exists()?
        || home.join(PENDING).try_exists()?
        || home
            .join("host.lock")
            .symlink_metadata()
            .is_ok_and(|m| m.len() > 0))
}
pub fn load(home: &Path) -> Result<Inventory> {
    (|| -> Result<_> {
        ensure!(!home.join(PENDING).try_exists()?, "publication pending");
        let m: Manifest = storage::read(&home.join(MANIFEST))?;
        m.verify(home)?;
        m.inventory.matches_disk(home)?;
        ensure!(
            storage::read::<String>(&home.join(HEAD))? == m.checksum,
            "publication generation changed"
        );
        Ok(m.inventory)
    })()
    .context("inventoryUnverifiable")
}

fn pending_plan(home: &Path) -> Result<Option<Pending>> {
    let Some(p) = storage::read_optional::<Pending>(&home.join(PENDING))? else {
        return Ok(None);
    };
    p.old.verify(home)?;
    p.new.verify(home)?;
    ensure!(
        p.new.inventory.publication_generation
            == p.old
                .inventory
                .publication_generation
                .checked_add(1)
                .context("generation exhausted")?
            && p.managed_stop == (p.old.inventory.latched() || p.new.inventory.latched())
    );
    Ok(Some(p))
}

fn verified_pending(home: &Path) -> Result<Option<(Pending, String)>> {
    let Some(p) = pending_plan(home)? else {
        return Ok(None);
    };
    let head: String = storage::read(&home.join(HEAD))?;
    ensure!(head == p.old.checksum || head == p.new.checksum);
    Ok(Some((p, head)))
}

/// 多文件发布中断时，只有原计划能从旧清单精确推导出待发布清单，才可续写。
pub fn pending_matches(
    home: &Path,
    update: impl FnOnce(&mut Inventory) -> Result<()>,
) -> Result<bool> {
    let Some((p, _)) = verified_pending(home)? else {
        return Ok(false);
    };
    let mut expected = p.old.inventory;
    update(&mut expected)?;
    expected.publication_generation = p.new.inventory.publication_generation;
    ensure!(
        expected == p.new.inventory,
        "pending inventory change mismatch"
    );
    Ok(true)
}

fn stop_committed(home: &Path, p: &Pending) -> Result<bool> {
    let committed = if let Some(id) = p.new.inventory.completed_stop()
        && p.old.inventory.completed_stop() != Some(id)
    {
        let Some(db) = host_db(home)? else {
            return Ok(false);
        };
        let name = format!("{}.json", storage::digest(id.as_bytes()));
        db.query_row(
            "SELECT payload FROM host_journal WHERE kind='operations' AND name=?1",
            [name],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()?
        .map(|bytes| serde_json::from_slice::<Value>(&bytes))
        .transpose()?
        .is_some_and(|op| {
            op["receipt"]["requestId"] == id
                && op["receipt"]["state"] == "completed"
                && (op["receipt"]["method"] == "host.stop" || op["receipt"]["projects"].is_array())
        })
    } else {
        true
    };
    Ok(committed)
}

pub fn recover(home: &Path) -> Result<()> {
    let Some((p, head)) = verified_pending(home)? else {
        return Ok(());
    };
    let chosen = if stop_committed(home, &p)? && p.new.inventory.matches_disk(home).is_ok() {
        &p.new
    } else {
        ensure!(head == p.old.checksum);
        p.old.inventory.matches_disk(home)?;
        &p.old
    };
    chosen.publish(home)?;
    clear_pending(home)
}
fn clear_pending(home: &Path) -> Result<()> {
    std::fs::remove_file(home.join(PENDING))?;
    File::open(home.join("host"))?.sync_all()?;
    Ok(())
}
/// 重建只采用已存在的登记和锁。跨越备份和两次发布持续持有排他锁。
pub fn rebuild(
    home: &Path,
    owner: &File,
    registrations: &[Value],
    backup: impl FnOnce() -> Result<()>,
) -> Result<()> {
    storage::check_lock_identity(owner, &home.join("host.lock"))?;
    owner.try_lock_exclusive()?;
    let mut v = Inventory {
        publication_generation: 1,
        host: Root::capture(home, &["host.lock"], false)?,
        relay: Root::capture(&home.join("host/local-relay"), &["writer.lock"], false)?,
        projects: BTreeMap::new(),
        selector_digest: selector_digest(home)?,
        completed_stop: None,
        acknowledged_stop: None,
        crash_loop_stopped: false,
    };
    for r in registrations {
        v.add(home, r, true, false)?;
    }
    let mut held = v.hold_relay()?;
    for id in v.project_ids() {
        held.extend(v.hold_project(id)?);
    }
    // 独立代际标记损坏时仍须验证两份清单，不能从旧清单覆盖已提交的停止回执。
    let pending = pending_plan(home).context("inventoryUnverifiable")?;
    if let Some(plan) = pending {
        ensure!(
            plan.old.inventory.projects == v.projects && plan.new.inventory.projects == v.projects,
            "inventory registration drift"
        );
        let chosen = if stop_committed(home, &plan)? {
            plan.new
        } else {
            plan.old
        };
        chosen.inventory.matches_disk(home)?;
        backup()?;
        storage::check_lock_identity(owner, &home.join("host.lock"))?;
        chosen.inventory.matches_disk(home)?;
        chosen.publish(home)?;
        clear_pending(home)?;
        load(home)?;
        return Ok(());
    }
    let old = storage::read_optional::<Value>(&home.join(MANIFEST))
        .ok()
        .flatten()
        .unwrap_or_default();
    if let Ok(previous) = serde_json::from_value::<Inventory>(old.clone()) {
        // 清单损坏不授权更换受保护的根或丢弃已登记的执行者。
        previous.verify_roots(home)?;
        ensure!(
            previous
                .projects
                .iter()
                .all(|(id, p)| v.projects.get(id) == Some(p)),
            "inventory registration drift"
        );
    }
    v.publication_generation = old["publication_generation"]
        .as_u64()
        .unwrap_or(0)
        .checked_add(1)
        .context("generation exhausted")?;
    v.set_stop(&storage::read_optional::<Value>(&home.join("host/stop.json"))?.unwrap_or_default());
    v.set_run(
        &storage::read_optional::<Value>(&home.join("host/service-run.json"))?.unwrap_or_default(),
    );
    if let Some(id) = old["completed_stop"].as_str() {
        ensure!(
            v.completed_stop.as_deref().is_none_or(|s| s == id),
            "conflicting stop"
        );
        v.completed_stop = Some(id.into());
    }
    if let Some(id) = old["acknowledged_stop"].as_str() {
        v.acknowledged_stop = Some(id.into());
    }
    v.crash_loop_stopped |= old["crash_loop_stopped"] == true;
    if let Some(selector) = old["selector_digest"].as_str() {
        ensure!(
            v.selector_digest.as_deref() == Some(selector),
            "runtime selector changed"
        );
    }
    v.matches_disk(home)?;
    backup()?;
    storage::check_lock_identity(owner, &home.join("host.lock"))?;
    v.matches_disk(home)?;
    Manifest::new(v)?.publish(home)?;

    load(home)?;
    Ok(())
}

pub fn initialize(home: &Path, registrations: &[(Value, bool)]) -> Result<()> {
    ensure!(!tracked(home)?);
    let relay = home.join("host/local-relay");
    storage::private_dir(&relay)?;
    let mut v = Inventory {
        publication_generation: 1,
        host: Root::capture(home, &["host.lock"], false)?,
        relay: Root::capture(&relay, &["writer.lock"], true)?,
        projects: BTreeMap::new(),
        selector_digest: selector_digest(home)?,
        completed_stop: None,
        acknowledged_stop: None,
        crash_loop_stopped: false,
    };
    for (r, direct) in registrations {
        // 首次导入旧注册时，缺少数据目录且有启动历史的项目不能重新造锁。
        let data = Path::new(r["dataDir"].as_str().context("missing data directory")?);
        let launched = registry(home, data)?.join("service.json").try_exists()?
            || home
                .join("host/launch")
                .join(storage::digest(
                    r["projectId"].as_str().context("missing id")?.as_bytes(),
                ))
                .join("inputs.json")
                .try_exists()?;
        ensure!(!launched || data.is_dir(), "missing project root");
        v.add(home, r, *direct, true)?;
    }
    v.set_stop(&storage::read_optional::<Value>(&home.join("host/stop.json"))?.unwrap_or_default());
    v.set_run(
        &storage::read_optional::<Value>(&home.join("host/service-run.json"))?.unwrap_or_default(),
    );
    v.matches_disk(home)?;
    Manifest::new(v)?.publish(home)?;
    // 独立于两个可替换的 JSON 文件，防止两者丢失后误判为首次导入。
    use std::io::Write;
    let mut lock = storage::open_private(&home.join("host.lock"), false)?;
    lock.write_all(b"inventory-v2")?;
    lock.sync_all()?;
    Ok(())
}

pub fn change<T>(
    home: &Path,
    update: impl FnOnce(&mut Inventory) -> Result<()>,
    write: impl FnOnce() -> Result<T>,
) -> Result<T> {
    if !tracked(home)? {
        return write();
    }
    let old = load(home)?;
    let mut new = old.clone();
    update(&mut new)?;
    publish_change(home, old, new, write)
}

/// The manifest stores registration digests only. Fence the direct registrations lost
/// with host.db and publish their removal through the same pending plan as a normal change.
pub fn replace_corrupt_host_db(
    home: &Path,
    owner: &File,
    write: impl FnOnce(Option<&str>) -> Result<()>,
) -> Result<()> {
    storage::check_lock_identity(owner, &home.join("host.lock"))?;
    owner.try_lock_exclusive()?;
    if !tracked(home)? {
        return write(None);
    }
    let manifest: Manifest = match storage::read(&home.join(MANIFEST)) {
        Ok(manifest) => manifest,
        Err(error)
            if error
                .downcast_ref::<serde_json::Error>()
                .is_some_and(|e| e.is_syntax() || e.is_eof()) =>
        {
            // The normal inventory rebuild runs immediately after database publication.
            // It cannot read registrations until the damaged database has been replaced.
            ensure!(pending_plan(home)?.is_none(), "pending inventory change");
            let stop =
                storage::read_optional::<Value>(&home.join("host/stop.json"))?.unwrap_or_default();
            let id = if stop["state"] == "completed" {
                let id = stop["requestId"].as_str().context("missing stop request")?;
                ensure!(
                    stop["projects"].is_array() && uuid::Uuid::parse_str(id).is_ok(),
                    "invalid stop pointer"
                );
                Some(id)
            } else {
                None
            };
            return write(id);
        }
        Err(error) => return Err(error),
    };
    manifest.verify(home)?;
    ensure!(storage::read::<String>(&home.join(HEAD))? == manifest.checksum);
    let old = manifest.inventory;
    let stop = old.completed_stop.clone();
    let write = || write(stop.as_deref());
    let mut held = Vec::new();
    for (id, project) in &old.projects {
        if project.direct {
            held.extend(old.hold_project(id)?);
        }
    }
    let mut new = old.clone();
    new.projects.retain(|_, p| !p.direct);
    if let Some((pending, _)) = verified_pending(home)? {
        ensure!(pending.old.inventory == old, "inventory changed");
        new.publication_generation = pending.new.inventory.publication_generation;
        ensure!(
            pending.new.inventory == new,
            "pending inventory change mismatch"
        );
        write()?;
        return recover(home);
    }
    publish_change(home, old, new, write)
}

fn publish_change<T>(
    home: &Path,
    old: Inventory,
    mut new: Inventory,
    write: impl FnOnce() -> Result<T>,
) -> Result<T> {
    if old == new {
        return write();
    }
    new.publication_generation = new
        .publication_generation
        .checked_add(1)
        .context("generation exhausted")?;
    let pending = Pending {
        managed_stop: old.latched() || new.latched(),
        old: Manifest::new(old)?,
        new: Manifest::new(new)?,
    };
    ensure!(
        serde_json::to_vec(&pending)?.len() < 256 * 1024,
        "inventory too large"
    );
    storage::write(&home.join(PENDING), &pending)?;
    let result = write();
    recover(home).context("inventoryUnverifiable")?;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn interrupted_publication_never_drops_a_committed_latch_or_accepts_stale_head() -> Result<()> {
        let root = tempfile::tempdir()?;
        let home = root.path().canonicalize()?;
        let lease = storage::open_private(&home.join("host.lock"), true)?;
        lease.try_lock_exclusive()?;
        initialize(&home, &[])?;
        let old = load(&home)?;
        let mut new = old.clone();
        let stop = json!({"state":"completed","requestId":"prior"});
        new.set_stop(&stop);
        new.publication_generation += 1;
        let pending = Pending {
            old: Manifest::new(old.clone())?,
            new: Manifest::new(new.clone())?,
            managed_stop: true,
        };
        storage::write(&home.join(PENDING), &pending)?;
        assert!(load(&home).is_err());
        recover(&home)?;
        assert_eq!(load(&home)?, old);
        storage::write(&home.join(PENDING), &pending)?;
        assert!(!home.join("host/host.db").exists());
        let db = Connection::open(home.join("host/host.db"))?;
        db.execute_batch("CREATE TABLE projects(payload BLOB); CREATE TABLE host_journal(kind TEXT,name TEXT,payload BLOB)")?;
        db.execute("INSERT INTO host_journal VALUES('operations',?1,?2)",rusqlite::params![format!("{}.json",storage::digest(b"prior")),serde_json::to_vec(&json!({"receipt":{"state":"completed","requestId":"prior","method":"host.stop"}}))?])?;
        recover(&home)?;
        assert_eq!(load(&home)?, new);
        assert!(new.latched());
        storage::write(&home.join(MANIFEST), &pending.old)?;
        assert!(load(&home).is_err());
        storage::write(&home.join(PENDING), &pending)?;
        recover(&home)?;
        assert!(load(&home)?.latched());
        storage::write(&home.join(MANIFEST), &pending.old)?;
        storage::write(&home.join(PENDING), &pending)?;
        storage::write(&home.join(HEAD), &json!(null))?;
        assert!(recover(&home).is_err());
        rebuild(&home, &lease, &[], || Ok(()))?;
        let repaired = load(&home)?;
        assert_eq!(repaired.completed_stop(), Some("prior"));
        assert!(repaired.latched());
        assert!(repaired.publication_generation >= new.publication_generation);
        storage::write(&home.join(PENDING), &json!({}))?;
        assert!(rebuild(&home, &lease, &[], || Ok(())).is_err());
        assert!(home.join(PENDING).exists());
        clear_pending(&home)?;
        std::fs::remove_file(home.join(HEAD))?;
        std::fs::remove_file(home.join(MANIFEST))?;
        assert!(tracked(&home)?);
        assert!(initialize(&home, &[]).is_err());
        Ok(())
    }

    #[test]
    fn reattaching_copied_host_at_same_path_cannot_reestablish_authority() -> Result<()> {
        let root = tempfile::tempdir()?;
        let base = root.path().canonicalize()?;
        let home = base.join("home");
        storage::private_dir(&home)?;
        let lease = storage::open_private(&home.join("host.lock"), true)?;
        lease.try_lock_exclusive()?;
        initialize(&home, &[])?;
        let original = base.join("old");
        std::fs::rename(&home, &original)?;
        storage::private_dir(&home.join("host/local-relay"))?;
        for name in [HEAD, MANIFEST, "host.lock", "host/local-relay/writer.lock"] {
            std::fs::copy(original.join(name), home.join(name))?;
        }
        assert!(load(&home).is_err());
        assert!(initialize(&home, &[]).is_err());
        Ok(())
    }
}
