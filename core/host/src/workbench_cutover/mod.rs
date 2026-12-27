//! 持有 Host 锁、尚未发布控制端点时执行一次；已提交的启动只校验 Host 内部回执。
use crate::{ProjectRegistration, ProjectSource};
use anyhow::{Context, Result, bail, ensure};
use areal_local_service::{inventory as manifest, storage};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};
use uuid::Uuid;
mod aliases;
mod disk;
mod inventory;
mod metadata;
mod ownership;
mod schedules;
mod stores;
#[cfg(test)]
mod tests;

const PLAN: &str = "host/cutover-plan-v2.json";
const DONE: &str = "host/cutover-v2.json";
pub(crate) fn binding(r: &ProjectRegistration) -> Result<String> {
    Ok(storage::digest(&serde_json::to_vec(&(
        &r.project_id,
        &r.source,
        &r.workspace,
        &r.data_dir,
    ))?))
}
fn service(data: &Path) -> String {
    storage::digest(data.as_os_str().as_encoded_bytes())[..24].into()
}
#[derive(Clone, Serialize, Deserialize, Debug)]
struct Source {
    id: Option<String>,
    profile: PathBuf,
    root: PathBuf,
    record: Option<PathBuf>,
    pending: bool,
    live: bool,
}
impl Source {
    fn matches(&self, s: &str) -> bool {
        self.id.as_deref() == Some(s) || self.root == Path::new(s) || self.profile == Path::new(s)
    }
}
#[derive(Serialize, Deserialize)]
struct Route {
    old: ProjectRegistration,
    new: ProjectRegistration,
    old_alias: Option<String>,
    new_alias: String,
    old_service_id: String,
    new_service_id: String,
    old_binding: String,
    new_binding: String,
    opaque_key: String,
    store: Option<stores::Tree>,
    staged: Option<disk::Pin>,
    copying: Option<disk::Pin>,
}
#[derive(Serialize, Deserialize, PartialEq, Eq, Debug, Clone, Copy, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Planned,
    StoresStaged,
    StoresVerified,
    BindingsMigrated,
    StoresSwitched,
    Committed,
}
#[derive(Serialize, Deserialize)]
struct Plan {
    version: u32,
    home: PathBuf,
    job: String,
    host_owner_id: String,
    source: Option<Source>,
    #[serde(default)]
    skipped_profiles: BTreeSet<PathBuf>,
    #[serde(default)]
    skipped_imports: BTreeSet<String>,
    phase: Phase,
    routes: Vec<Route>,
    #[serde(default)]
    quarantine: aliases::Quarantine,
    conflicts: BTreeSet<PathBuf>,
    blocked_deletion: BTreeSet<PathBuf>,
    suppressed: BTreeSet<String>,
    inventory: BTreeMap<PathBuf, disk::Stamp>,
    roots: BTreeMap<PathBuf, disk::Pin>,
    locks: BTreeMap<PathBuf, disk::Pin>,
    schedule_files: BTreeMap<PathBuf, disk::Stamp>,
    schedule_pin: Option<disk::Pin>,
    schedule_started: bool,
    edits: Vec<metadata::Edit>,
    copies: BTreeMap<PathBuf, PathBuf>,
    empty: bool,
}
fn checkpoint(_point: &str) {
    #[cfg(test)]
    if std::env::var("AREAL_TEST_CUTOVER_KILL").as_deref() == Ok(_point) {
        eprintln!("cutover reached {_point}");
        unsafe {
            libc::raise(libc::SIGKILL);
        }
    }
}
impl Plan {
    fn inventory_path(&mut self, path: &Path) -> Result<()> {
        if disk::is_dir(path)? {
            self.roots.insert(
                path.to_owned(),
                disk::directory(path)?.context("missing directory")?,
            );
            for child in disk::entries(path)? {
                self.inventory_path(&child)?;
            }
        } else {
            self.inventory
                .insert(path.to_owned(), disk::stamp(path)?.context("missing file")?);
        }
        Ok(())
    }
    fn save(&self) -> Result<()> {
        let bytes = serde_json::to_vec(self)?;
        ensure!(
            bytes.len() as u64 <= disk::LIMIT,
            "cutover plan exceeds metadata limit"
        );
        disk::atomic(&self.home.join(PLAN), |out| {
            use std::io::Write;
            Ok(out.write_all(&bytes)?)
        })
    }
    fn advance(&mut self, phase: Phase) -> Result<()> {
        self.phase = phase;
        self.save()?;
        checkpoint(&format!("{phase:?}"));
        Ok(())
    }
    fn receipt(&self) -> Value {
        let mut receipt = json!({
            "version": 2, "job": self.job, "host_owner_id": self.host_owner_id,
            "source": self.source, "empty": self.empty, "phase": "committed",
            "projects": self.routes.len(), "quarantine":self.quarantine, "conflicts": self.conflicts,
            "blockedDeletion": self.blocked_deletion,
            "deletionEligible": self.blocked_deletion.is_empty() && self.conflicts.is_empty() && self.source.is_some()
        });
        if !self.skipped_profiles.is_empty() {
            // 过渡：到 0.2.0 删。记录 V1 来源，保留未选目录。
            receipt["skippedLegacyProfiles"] = json!(self.skipped_profiles);
        }
        if !self.skipped_imports.is_empty() {
            receipt["skippedImportIds"] = json!(self.skipped_imports);
        }
        receipt
    }
    fn check(&self, locks: &disk::Locks) -> Result<()> {
        locks.verify()?;
        for (path, pin) in &self.locks {
            disk::verify_lock(path, *pin)?;
        }
        for (p, pin) in &self.roots {
            ensure!(
                disk::directory(p)? == Some(*pin),
                "root replaced {}",
                p.display()
            );
        }
        for (p, stamp) in &self.inventory {
            if self.edits.iter().any(|e| e.path == *p) {
                continue;
            }
            ensure!(
                disk::stamp(p)?.as_ref() == Some(stamp),
                "input changed {}",
                p.display()
            );
        }
        Ok(())
    }
    fn run(&mut self, mut locks: disk::Locks) -> Result<Value> {
        ensure!(
            self.version == 2 && self.conflicts.is_empty(),
            "unresolved cutover conflicts {:?}",
            self.conflicts
        );
        self.check(&locks)?;
        for r in &self.routes {
            locks.project(&self.home, &r.old)?;
            if r.old != r.new {
                locks.project(&self.home, &r.new)?;
            }
        }
        self.stage(&mut locks)?;
        self.check(&locks)?;
        if self.phase <= Phase::StoresVerified {
            schedules::preflight(self)?;
            self.publish(false)?;
            if !self.schedule_started {
                self.schedule_started = true;
                self.save()?;
                checkpoint("schedule-started");
            }
            schedules::migrate(self)?;
            self.schedule_pin = Some(schedules::verify(self)?);
            self.advance(Phase::BindingsMigrated)?;
        }
        schedules::verify(self)?;
        self.switch(&mut locks)?;
        self.check(&locks)?;
        let update = |v: &mut manifest::Inventory| self.update_inventory(v);
        if self.phase == Phase::StoresSwitched && manifest::pending_matches(&self.home, update)? {
            self.publish(true)?;
            manifest::recover(&self.home)?;
        } else {
            manifest::change(&self.home, update, || self.publish(true))?;
        }
        if manifest::tracked(&self.home)? {
            let loaded = manifest::load(&self.home)?;
            for r in &self.routes {
                loaded.verify_registration(&json!(r.new))?;
            }
        }
        checkpoint("inventory-published");
        self.check(&locks)?;
        schedules::verify(self)?;
        self.advance(Phase::Committed)?;
        let receipt = self.receipt();
        checkpoint("before-marker");
        disk::save(&self.home.join(DONE), &receipt)?;
        checkpoint("marker");
        Ok(receipt)
    }
}

/// 在无 RPC 的环境下列出候选，或按已确认的来源执行。内部调用可为真正空的安装建档。
pub fn offline(
    home: &Path,
    roots: &[(PathBuf, PathBuf)],
    selection: Option<&str>,
    list: bool,
) -> Result<Value> {
    if list {
        return inventory::list(home, roots);
    }
    let locks = disk::Locks::host(home)?;
    check_inventory(home).context("inventoryUnverifiable")?;
    if selection.is_none() && !home.join(PLAN).try_exists()? {
        ensure!(
            inventory::list(home, roots)?["sources"]
                .as_array()
                .is_some_and(|v| v.is_empty()),
            "migrationPending: select source with --source <id-or-path> --confirm"
        );
    }
    execute(home, roots, selection, locks)
}

// 部分登记已写入时两代清单都不匹配磁盘。仅允许原作业在重新取得全部锁后续写。
pub(crate) fn check_inventory(home: &Path) -> Result<()> {
    if manifest::tracked(home)? {
        if !home.join(DONE).try_exists()?
            && let Some(plan) = disk::read::<Plan>(&home.join(PLAN))?
            && plan.home == home
            && plan.phase == Phase::StoresSwitched
            && manifest::pending_matches(home, |v| plan.update_inventory(v))?
        {
            return Ok(());
        }
        manifest::recover(home)?;
        manifest::load(home)?;
    }
    Ok(())
}

pub fn profile_roots(home: &Path) -> Result<Vec<(PathBuf, PathBuf)>> {
    let declared = std::env::var_os("AREAL_GUI_USER_DATA").map(PathBuf::from);
    let default = std::env::home_dir()
        .filter(|p| {
            storage::canonical_pending(&p.join(".areal"))
                .ok()
                .as_deref()
                == Some(home)
        })
        .map(|p| p.join("Library/Application Support/AReaL Harness GUI"));
    let mut roots = Vec::new();
    for profile in declared.iter().chain(default.iter()) {
        let p = storage::canonical_pending(profile)?;
        roots.push((p.clone(), p.join("areal-core")));
    }
    if let Some(core) = std::env::var_os("AREAL_CORE_HOME") {
        let root = storage::canonical_pending(Path::new(&core))?;
        let profile = roots
            .first()
            .map(|r| r.0.clone())
            .unwrap_or_else(|| root.join(".profile"));
        roots.push((profile, root));
    }
    Ok(roots)
}

// Host 发布路径必须核对原库，只有独立离线修复才能用备份和新库替换损坏的原件。
pub(crate) fn activate(home: &Path, lock: &std::fs::File, allow_repair: bool) -> Result<bool> {
    let mut healed_schedules = false;
    if !home.join(DONE).try_exists()? {
        // 单测共享进程环境。只使用夹具登记的来源，显式盘点仍可调用 profile_roots。
        let roots = if cfg!(test) || home.join(PLAN).try_exists()? {
            Vec::new()
        } else {
            profile_roots(home)?
        };
        if !home.join(PLAN).try_exists()?
            && let Err(error) =
                crate::schedule_store::ScheduleStore::check_before_cutover(&home.join("host"))
        {
            if !allow_repair || !crate::schedule_store::ScheduleStore::corrupt(&error) {
                return Err(error);
            }
            if manifest::tracked(home)? {
                crate::server::lifecycle_v2::offline::recover_schedules(home, lock)?;
            } else {
                inventory::recover_schedules(home, &roots, lock)?;
            }
            healed_schedules = true;
        }
        execute(home, &roots, None, disk::Locks::startup(home, lock)?)?;
    }
    if let Err(error) = startup(home) {
        if !allow_repair || !crate::schedule_store::ScheduleStore::corrupt(&error) {
            return Err(error);
        }
        crate::server::lifecycle_v2::offline::recover_schedules(home, lock)?;
        healed_schedules = true;
        startup(home)?;
    }
    Ok(healed_schedules)
}

fn execute(
    home: &Path,
    roots: &[(PathBuf, PathBuf)],
    selection: Option<&str>,
    mut locks: disk::Locks,
) -> Result<Value> {
    let path = home.join(PLAN);
    let mut plan = if let Some(p) = disk::read::<Plan>(&path)? {
        ensure!(
            p.home == home
                && selection.is_none_or(|s| p.source.as_ref().is_some_and(|x| x.matches(s))),
            "cutover selection changed"
        );
        if let Some(done) = disk::read::<Value>(&home.join(DONE))? {
            ensure!(
                done == p.receipt() && p.phase == Phase::Committed,
                "commit mismatch"
            );
            return Ok(done);
        }
        p
    } else {
        ensure!(
            disk::stamp(&home.join(DONE))?.is_none(),
            "cutover plan missing"
        );
        let p = inventory::plan(home, roots, selection, &mut locks)?;
        ensure!(
            p.conflicts.is_empty(),
            "cutover conflicts {:?}",
            p.conflicts
        );
        checkpoint("before-plan");
        p.save()?;
        checkpoint("Planned");
        p
    };
    plan.run(locks)
}

// 已确认的离线作业尚未提交时，任何版本的业务写入都不能穿插到两个检查点之间。
pub(crate) fn startup(
    home: &Path,
) -> Result<BTreeMap<String, (ProjectRegistration, ProjectRegistration)>> {
    if !home.join(PLAN).try_exists()? {
        ensure!(!home.join(DONE).try_exists()?, "cutover plan missing");
        return Ok(BTreeMap::new());
    }
    let done = disk::read::<Value>(&home.join(DONE))?
        .context("migrationPending: resume offline workbench cutover")?;
    schedules::check_job(home, done["job"].as_str().context("missing job")?)?;
    routes(home)
}
// 仅供已核对摘要并持有全部离线锁的显式重置调用。普通启动不能为丢失的数据库补回执。
pub(crate) fn record_repaired_schedule(home: &Path, db: &mut rusqlite::Connection) -> Result<()> {
    if !home.join(PLAN).try_exists()? {
        ensure!(!home.join(DONE).try_exists()?, "cutover plan missing");
        return Ok(());
    }
    read_routes(home)?;
    let done = disk::read::<Value>(&home.join(DONE))?.context("missing workbench receipt")?;
    let tx = db.transaction()?;
    schedules::record_job(&tx, done["job"].as_str().context("missing job")?)?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn routes(
    home: &Path,
) -> Result<BTreeMap<String, (ProjectRegistration, ProjectRegistration)>> {
    Ok(read_routes(home)?
        .into_iter()
        .map(|(id, (old, new, _))| (id, (old, new)))
        .collect())
}

pub(crate) fn remote_aliases(
    home: &Path,
) -> Result<BTreeMap<String, (ProjectRegistration, String)>> {
    Ok(read_routes(home)?
        .into_iter()
        .filter_map(|(id, (_, new, alias))| Some((id, (new, alias?))))
        .collect())
}

type RouteIdentity = (ProjectRegistration, ProjectRegistration, Option<String>);
fn read_routes(home: &Path) -> Result<BTreeMap<String, RouteIdentity>> {
    let mut routes = BTreeMap::new();
    let done = disk::read::<Value>(&home.join(DONE))?.context("missing workbench receipt")?;
    let map = disk::read::<Value>(&home.join("host/workbench-identities-v2.json"))?
        .context("missing workbench identities")?;
    ensure!(
        map["version"] == 2
            && done["version"] == 2
            && map["host_owner_id"] == done["host_owner_id"]
            && map["job"] == done["job"]
            && map["quarantine"] == done["quarantine"]
            && done["phase"] == "committed",
        "incomplete workbench publication"
    );
    for pair in map["routes"]
        .as_array()
        .context("missing workbench routes")?
    {
        let old: ProjectRegistration = serde_json::from_value(pair["old"].clone())?;
        let new: ProjectRegistration = serde_json::from_value(pair["new"].clone())?;
        ensure!(
            old.project_id == new.project_id
                && old.workspace == new.workspace
                && old.source == new.source
                && pair["new_binding"] == binding(&new)?
                && pair["old_binding"] == binding(&old)?,
            "invalid workbench route"
        );
        ensure!(
            routes
                .insert(
                    old.project_id.clone(),
                    (old, new, serde_json::from_value(pair["old_alias"].clone())?)
                )
                .is_none(),
            "duplicate route"
        );
    }
    ensure!(
        done["projects"] == routes.len(),
        "incomplete workbench routes"
    );
    Ok(routes)
}

pub(crate) fn owner(home: &Path) -> Result<Option<(String, String)>> {
    if !home.join(DONE).try_exists()? {
        return Ok(None);
    }
    let Some(done) = disk::read::<Value>(&home.join(DONE))? else {
        return Ok(None);
    };
    let Some(old) = done["source"]["id"].as_str() else {
        return Ok(None);
    };
    let new = done["host_owner_id"]
        .as_str()
        .context("missing Host owner")?;
    crate::wire::request_id(new)?;
    ensure!(done["phase"] == "committed" && done["version"] == 2);
    Ok(Some((old.into(), new.into())))
}

pub(crate) fn quarantined(home: &Path) -> Result<BTreeSet<String>> {
    let Some(done) = disk::read::<Value>(&home.join(DONE))? else {
        return Ok(BTreeSet::new());
    };
    if done.get("quarantine").is_none() {
        return Ok(BTreeSet::new());
    }
    Ok(serde_json::from_value(
        done["quarantine"]["projects"].clone(),
    )?)
}

// 停机恢复须先排除尚未发布的旧登记，不能仅凭项目文件认领。
pub(crate) fn unpublished_reserved(home: &Path, project: &str) -> Result<bool> {
    crate::workbench_owner::WorkbenchOwner::reader(home).import_reserved(project)
}
