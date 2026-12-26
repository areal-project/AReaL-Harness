use super::*;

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
        None if inv.sources.len() == 1 && inv.sources[0].live && inv.sources[0].id.is_some() => {
            Some(inv.sources[0].clone())
        }
        None => {
            ensure!(
                inv.sources.is_empty(),
                "migrationPending: select source with --source <id-or-path> --confirm"
            );
            None
        }
    };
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
