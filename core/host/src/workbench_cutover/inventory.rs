use super::*;
use std::os::unix::fs::MetadataExt;

#[derive(Default, Serialize)]
struct Inventory {
    sources: Vec<Source>,
    registrations: BTreeMap<String, ProjectRegistration>,
    aliases: BTreeMap<(String, String), String>,
    collisions: BTreeMap<String, BTreeSet<String>>,
    native: Vec<PathBuf>,
    files: BTreeMap<PathBuf, disk::Stamp>,
    conflicts: BTreeSet<PathBuf>,
}
impl Inventory {
    fn register(&mut self, r: ProjectRegistration, path: &Path) -> Result<()> {
        ensure!(
            !r.project_id.is_empty()
                && r.project_id.len() <= 256
                && r.workspace.is_absolute()
                && r.data_dir.is_absolute(),
            "invalid project registration"
        );
        if let Some(old) = self.registrations.insert(r.project_id.clone(), r.clone())
            && old != r
        {
            self.conflicts.insert(path.to_owned());
        }
        Ok(())
    }
    fn scan(home: &Path, roots: &[(PathBuf, PathBuf)]) -> Result<Self> {
        let mut inv = Self::default();
        let mut declared = roots.to_vec();
        for path in disk::entries(&home.join("host/projects"))? {
            if path.extension().is_none_or(|x| x != "json") {
                continue;
            }
            // 与 Host 目录扫描一致，FIFO 等特殊文件不是登记，不得打开或等待写端。
            if std::os::unix::fs::FileTypeExt::is_fifo(&path.symlink_metadata()?.file_type()) {
                continue;
            }
            let r: ProjectRegistration = disk::read(&path)?.context("missing registration")?;
            ensure!(
                path.file_stem().unwrap() == storage::digest(r.project_id.as_bytes()).as_str(),
                "invalid registration filename"
            );
            if let ProjectSource::Gui { profile, .. } = &r.source {
                declared.push((profile.clone(), profile.join("areal-core")));
            }
            inv.register(r, &path)?;
            inv.files.insert(path.clone(), disk::stamp(&path)?.unwrap());
        }
        for dir in disk::entries(&home.join("host/imports"))? {
            if !disk::is_dir(&dir)? {
                continue;
            }
            let path = dir.join("record.json");
            let v: Value = disk::read(&path)?.context("incomplete import record")?;
            let id = v["sourceId"]
                .as_str()
                .context("missing source id")?
                .to_string();
            crate::wire::request_id(&id)?;
            let root = PathBuf::from(
                v["source"]["coreHome"]
                    .as_str()
                    .context("missing core home")?,
            );
            let profile =
                PathBuf::from(v["source"]["profile"].as_str().context("missing profile")?);
            ensure!(profile.is_absolute() && root.is_absolute());
            let request = dir
                .file_name()
                .and_then(|x| x.to_str())
                .context("invalid import directory")?;
            crate::wire::request_id(request)?;
            let commit = dir.join("committed.json");
            if let Some(stamp) = disk::stamp(&commit)? {
                inv.files.insert(commit, stamp);
            }
            if disk::directory(&root)?.is_none() {
                inv.sources.push(Source {
                    live: false,
                    root,
                    profile,
                    id: Some(id),
                    record: Some(path.clone()),
                    pending: false,
                });
                inv.files.insert(path.clone(), disk::stamp(&path)?.unwrap());
                continue;
            }
            let pending =
                !crate::workbench_owner::WorkbenchOwner::reader(home).cutover_ready(request, &v)?;
            for b in v["bindings"].as_array().context("invalid bindings")? {
                let r: ProjectRegistration = serde_json::from_value(b["registration"].clone())?;
                ensure!(
                    b["projectId"] == r.project_id && b["dataDir"] == json!(r.data_dir),
                    "invalid binding"
                );
                // 过渡：到 0.2.0 删。读取 V1 导入回执上的来源别名。
                let alias = b["alias"]["legacyProjectId"]
                    .as_str()
                    .context("invalid import alias")?;
                ensure!(
                    b["alias"]["profile"] == json!(profile) && b["workspace"] == json!(r.workspace),
                    "invalid import owner"
                );
                if let Some(previous) = inv
                    .aliases
                    .insert((id.clone(), r.project_id.clone()), alias.to_owned())
                    && previous != alias
                {
                    inv.collisions
                        .entry(id.clone())
                        .or_default()
                        .extend([previous, alias.into()]);
                }
                inv.register(r, &path)?;
            }
            declared.push((profile.clone(), profile.join("areal-core")));
            inv.sources.push(Source {
                live: disk::directory(&root)?.is_some(),
                root,
                profile,
                id: Some(id),
                record: Some(path.clone()),
                pending,
            });
            inv.files.insert(path.clone(), disk::stamp(&path)?.unwrap());
        }
        for (profile, root) in declared {
            if !inv.sources.iter().any(|s| s.root == root) && !disk::entries(&root)?.is_empty() {
                inv.sources.push(Source {
                    id: None,
                    root,
                    profile,
                    live: true,
                    record: None,
                    pending: false,
                });
            }
        }
        inv.native = disk::entries(&home.join("workbench/native"))?;
        Ok(inv)
    }
}
// 首次迁移尚未发布清单，沿用盘点中的登记和已有锁。未选中的目录不得补造锁文件。
pub(super) fn recover_schedules(
    home: &Path,
    roots: &[(PathBuf, PathBuf)],
    lock: &std::fs::File,
) -> Result<()> {
    storage::try_lock_exclusive_handoff(lock)?;
    let mut locks = disk::Locks::startup(home, lock)?;
    let inv = Inventory::scan(home, roots)?;
    let mut data: BTreeSet<_> = inv
        .registrations
        .values()
        .map(|r| r.data_dir.clone())
        .collect();
    for src in inv.sources.iter().filter(|s| s.live) {
        for dir in disk::entries(&src.root)? {
            if disk::is_dir(&dir)? && disk::directory(&dir.join("state"))?.is_some() {
                data.insert(dir.join("state"));
            }
        }
    }
    for path in data {
        let registry = storage::registry(home, &service(&path))?;
        locks.acquire(registry.join("start.lock"))?;
        for name in ["service.lock", "owner.lock"] {
            let p = path.join(name);
            if p.try_exists()? {
                locks.acquire(p)?;
            }
        }
    }
    crate::server::lifecycle_v2::offline::before_cutover(
        home,
        inv.registrations.keys().map(String::as_str).collect(),
        || locks.verify(),
    )
}

pub(super) fn list(home: &Path, roots: &[(PathBuf, PathBuf)]) -> Result<Value> {
    if let Some(plan) = disk::read::<Plan>(&home.join(PLAN))? {
        return Ok(
            json!({"phase":plan.phase,"source":plan.source,"conflicts":plan.conflicts,"blockedDeletion":plan.blocked_deletion,"job":plan.job}),
        );
    }
    let inv = Inventory::scan(home, roots)?;
    Ok(
        json!({"sources":inv.sources,"registrations":inv.registrations.len(),"native":inv.native,"conflicts":inv.conflicts,"selectionRequired":!inv.sources.is_empty()}),
    )
}
// 使用不可变、只读连接统计历史，不为未选中的资料创建 WAL 或共享内存。
fn rank(src: &Source, default: Option<&Path>) -> Result<(bool, u64, std::time::SystemTime)> {
    use rusqlite::{Connection, OpenFlags};
    let mut modified = src.root.symlink_metadata()?.modified()?;
    let mut projects = BTreeSet::new();
    let mut threads = 0u64;
    for row in disk::read::<Vec<Value>>(&src.root.join("projects.json"))?.unwrap_or_default() {
        let id = row["id"].as_str().context("missing project alias")?;
        ensure!(
            matches!(
                Path::new(id).components().next(),
                Some(std::path::Component::Normal(_))
            ) && Path::new(id).components().count() == 1
                && row["root"].is_string()
        );
        projects.insert(id.to_owned());
    }
    for dir in disk::entries(&src.root)? {
        modified = modified.max(dir.symlink_metadata()?.modified()?);
        if !disk::is_dir(&dir)? || disk::directory(&dir.join("state"))?.is_none() {
            continue;
        }
        projects.insert(dir.file_name().unwrap().to_string_lossy().into_owned());
        let db = dir.join("state/store.db");
        if let Ok(meta) = db.symlink_metadata()
            && meta.is_file()
            && meta.uid() == unsafe { libc::geteuid() }
        {
            modified = modified.max(meta.modified()?);
            let mut uri =
                url::Url::from_file_path(db).map_err(|_| anyhow::anyhow!("invalid Store path"))?;
            uri.set_query(Some("immutable=1"));
            let flags = OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_URI
                | OpenFlags::SQLITE_OPEN_NOFOLLOW;
            if let Ok(conn) = Connection::open_with_flags(uri.as_str(), flags) {
                conn.execute_batch("PRAGMA trusted_schema=OFF;")?;
                threads = threads.saturating_add(
                    conn.query_row("SELECT count(*) FROM threads", [], |r| r.get::<_, u32>(0))
                        .unwrap_or(0) as u64,
                );
            }
        }
    }
    Ok((
        default == Some(src.profile.as_path()) && src.root == src.profile.join("areal-core"),
        threads.saturating_add(projects.len() as u64),
        modified,
    ))
}

pub(super) fn primary(sources: &[Source], default: Option<&Path>) -> Result<Option<Source>> {
    let mut candidates = vec![];
    for source in sources.iter().filter(|s| s.live) {
        if disk::entries(&source.root)?.is_empty() && source.id.is_none() {
            continue;
        }
        if let Ok(score) = rank(source, default) {
            candidates.push((score, &source.root, &source.id, source));
        }
    }
    let best = candidates
        .into_iter()
        .max_by_key(|(score, path, id, _)| (*score, *path, *id))
        .map(|(_, _, _, s)| s.clone());
    ensure!(
        best.is_some() || !sources.iter().any(|s| s.live),
        "no valid workspace source"
    );
    Ok(best)
}

pub(super) fn plan(
    home: &Path,
    roots: &[(PathBuf, PathBuf)],
    selection: Option<&str>,
    locks: &mut disk::Locks,
) -> Result<Plan> {
    let mut inv = Inventory::scan(home, roots)?;
    ensure!(
        inv.sources.iter().all(|s| !s.pending),
        "migrationPending: recover incomplete import first"
    );
    let source = match selection {
        Some(s) => {
            let mut matches = inv.sources.iter().filter(|x| x.matches(s));
            let selected = matches.next().context("unknown cutover source")?.clone();
            ensure!(
                matches.next().is_none() && selected.live,
                "ambiguous or missing source"
            );
            Some(selected)
        }
        None => {
            let default = std::env::home_dir()
                .map(|p| {
                    storage::canonical_pending(
                        &p.join("Library/Application Support/AReaL Harness GUI"),
                    )
                })
                .transpose()?;
            primary(&inv.sources, default.as_deref())?
        }
    };
    let skipped_profiles = inv
        .sources
        .iter()
        .filter(|s| s.live && source.as_ref().is_none_or(|chosen| chosen.root != s.root))
        .map(|s| s.root.clone())
        .collect();
    let skipped_imports = inv
        .sources
        .iter()
        .filter(|s| !s.live)
        .filter_map(|s| s.id.clone())
        .collect();
    let explicit: BTreeMap<_, _> = std::mem::take(&mut inv.aliases)
        .into_iter()
        .filter(|((id, _), _)| source.as_ref().and_then(|s| s.id.as_ref()) == Some(id))
        .map(|((_, project), alias)| (project, alias))
        .collect();
    let mut quarantine = aliases::Quarantine::default();
    if let Some(id) = source.as_ref().and_then(|s| s.id.as_ref()) {
        quarantine.aliases = inv.collisions.remove(id).unwrap_or_default();
    }
    let mut blocked = BTreeSet::new();
    for other in &inv.sources {
        if source
            .as_ref()
            .is_none_or(|s| s.root != other.root || s.id != other.id)
        {
            blocked.insert(other.root.clone());
        }
    }
    let mut catalog_only = BTreeSet::new();
    let owner = Uuid::new_v4().to_string();
    if let Some(src) = &source {
        ensure!(
            !home.starts_with(&src.profile) && !home.starts_with(&src.root),
            "Host inside source"
        );
        let catalog = src.root.join("projects.json");
        if let Some(rows) = disk::read::<Vec<Value>>(&catalog)? {
            let mut seen = BTreeMap::new();
            for row in &rows {
                let alias = row["id"].as_str().context("missing project alias")?;
                ensure!(
                    Path::new(alias).components().count() == 1
                        && matches!(
                            Path::new(alias).components().next(),
                            Some(std::path::Component::Normal(_))
                        ),
                    "unsafe project alias"
                );
                let workspace = PathBuf::from(row["root"].as_str().context("missing workspace")?);
                if seen.insert(alias, row).is_some_and(|prior| prior != row) {
                    quarantine.aliases.insert(alias.into());
                }
                let existing = inv.registrations.values().find(|r| match &r.source {
                    ProjectSource::Gui {
                        profile,
                        // 过渡：到 0.2.0 删。按来源和别名同时匹配旧登记。
                        legacy_project_id,
                    } => *profile == src.profile && legacy_project_id == alias,
                    _ => explicit.get(&r.project_id).is_some_and(|a| a == alias),
                });
                if let Some(r) = existing {
                    if r.workspace != workspace {
                        quarantine.aliases.insert(alias.into());
                    }
                } else {
                    let project_id = storage::digest(&serde_json::to_vec(&(&src.root, alias))?);
                    catalog_only.insert(project_id.clone());
                    let source = ProjectSource::Gui {
                        profile: src.profile.clone(),
                        // 过渡：到 0.2.0 删。补录只有 GUI 目录的项目。
                        legacy_project_id: alias.to_owned(),
                    };
                    inv.register(
                        ProjectRegistration {
                            project_id,
                            source,
                            workspace,
                            data_dir: src.root.join(alias).join("state"),
                            default_binding: false,
                        },
                        &catalog,
                    )?;
                }
            }
        }
        for dir in disk::entries(&src.root)? {
            if disk::is_dir(&dir)?
                && disk::directory(&dir.join("state"))?.is_some()
                && !inv
                    .registrations
                    .values()
                    .any(|r| r.data_dir == dir.join("state"))
            {
                blocked.insert(dir.join("state"));
            }
        }
    }
    let empty = inv.sources.is_empty() && inv.registrations.is_empty() && inv.native.is_empty();
    let mut plan = Plan {
        version: 2,
        home: home.into(),
        job: Uuid::new_v4().to_string(),
        host_owner_id: owner,
        source,
        skipped_profiles,
        skipped_imports,
        phase: Phase::Planned,
        routes: vec![],
        quarantine,
        conflicts: inv.conflicts,
        blocked_deletion: blocked,
        suppressed: BTreeSet::new(),
        inventory: inv.files,
        roots: BTreeMap::new(),
        locks: BTreeMap::new(),
        schedule_files: schedules::inventory(home)?,
        schedule_pin: None,
        schedule_started: false,
        edits: vec![],
        copies: BTreeMap::new(),
        empty,
    };
    plan.isolate_aliases(&inv.registrations, &explicit)?;
    let mut destinations = BTreeSet::new();
    let mut data = BTreeSet::new();
    for old in inv.registrations.into_values() {
        if plan.quarantine.projects.contains(&old.project_id) {
            plan.blocked_deletion.insert(old.data_dir.clone());
            continue;
        }
        let mut new = old.clone();
        let key = storage::digest(old.project_id.as_bytes());
        let mut alias = explicit.get(&old.project_id).cloned();
        if let Some(s) = &plan.source {
            if old.workspace.starts_with(&s.profile) {
                plan.blocked_deletion.insert(old.workspace.clone());
            }
            if let ProjectSource::Gui {
                profile,
                // 过渡：到 0.2.0 删。核对 V1 登记和回执的别名。
                legacy_project_id,
            } = &old.source
            {
                if *profile != s.profile {
                    plan.quarantine.projects.insert(old.project_id.clone());
                    plan.blocked_deletion.insert(old.data_dir.clone());
                    continue;
                }
                if alias.as_ref().is_some_and(|a| a != legacy_project_id) {
                    // 过渡：到 0.2.0 删。同一来源内的冲突不能自动重绑。
                    plan.conflicts.insert(old.data_dir.clone());
                }
                alias = Some(legacy_project_id.clone());
            }
            if old.data_dir.starts_with(&s.profile) {
                new.data_dir = home.join("projects").join(&key).join("state");
            }
        }
        if !data.insert(old.data_dir.clone()) || !destinations.insert(new.data_dir.clone()) {
            plan.conflicts.insert(old.data_dir.clone());
        }
        locks.project(home, &old)?;
        if new != old {
            ensure!(
                disk::directory(&new.data_dir)?.is_none()
                    && disk::directory(&new.data_dir.with_file_name("state.staging"))?.is_none(),
                "managed destination occupied"
            );
            locks.project(home, &new)?;
        }
        let store = if disk::directory(&old.data_dir)?.is_some() {
            if let Some(bound) = disk::read::<PathBuf>(&old.data_dir.join("service-workspace"))? {
                ensure!(bound == old.workspace, "Store workspace mismatch");
            }
            if old != new {
                stores::preflight(&old.data_dir, home)?;
            }
            Some(stores::Tree::scan(&old.data_dir)?)
        } else {
            ensure!(
                old == new || catalog_only.contains(&old.project_id),
                "missing source Store {}",
                old.data_dir.display()
            );
            None
        };
        plan.routes.push(Route {
            old_binding: binding(&old)?,
            new_binding: binding(&new)?,
            old_service_id: service(&old.data_dir),
            new_service_id: service(&new.data_dir),
            old_alias: alias,
            new_alias: old.project_id.clone(),
            old,
            new,
            opaque_key: key,
            store,
            staged: None,
            copying: None,
        });
    }
    for p in [
        home.to_owned(),
        home.join("host"),
        home.join("host/local-relay"),
        home.join("workbench/native"),
    ]
    .into_iter()
    .chain(
        plan.source
            .iter()
            .flat_map(|s| [s.profile.clone(), s.root.clone()]),
    ) {
        if let Some(pin) = disk::directory(&p)? {
            plan.roots.insert(p, pin);
        }
    }
    for path in inv.native {
        plan.inventory_path(&path)?;
    }
    plan.locks = locks.pins()?;
    plan.prepare()?;
    plan.check(locks)?;
    Ok(plan)
}
