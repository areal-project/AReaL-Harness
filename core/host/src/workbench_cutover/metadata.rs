use super::*;
#[derive(Serialize, Deserialize)]
pub(super) struct Edit {
    pub path: PathBuf,
    before: Option<disk::Stamp>,
    after: Option<Value>,
    category: String,
}
impl Edit {
    fn matches(&self, current: Option<&disk::Stamp>) -> Result<bool> {
        Ok(match (&self.after, current) {
            (None, None) => true,
            (Some(v), Some(s)) => storage::digest(&serde_json::to_vec(v)?) == s.sha256,
            _ => false,
        })
    }
    fn apply(&self) -> Result<()> {
        let current = disk::stamp(&self.path)?;
        if self.matches(current.as_ref())? {
            return Ok(());
        }
        ensure!(
            current == self.before,
            "metadata changed {}",
            self.path.display()
        );
        checkpoint(&format!("before-{}", self.category));
        if let Some(v) = &self.after {
            disk::save(&self.path, v)?;
        } else {
            disk::remove(&self.path)?;
        }
        ensure!(
            self.matches(disk::stamp(&self.path)?.as_ref())?,
            "publication failed"
        );
        checkpoint(&self.category);
        Ok(())
    }
}
impl Plan {
    pub(super) fn edit(
        &mut self,
        path: PathBuf,
        after: Option<Value>,
        category: &str,
    ) -> Result<()> {
        let before = disk::stamp(&path)?;
        if let Some(stamp) = &before {
            self.inventory.insert(path.clone(), stamp.clone());
        }
        ensure!(
            !self.edits.iter().any(|e| e.path == path),
            "duplicate metadata target {}",
            path.display()
        );
        self.edits.push(Edit {
            path,
            before,
            after,
            category: category.into(),
        });
        Ok(())
    }
    fn include(&mut self, src: &Path, dst: &Path) -> Result<()> {
        if disk::is_dir(src)? {
            self.roots
                .insert(src.into(), disk::directory(src)?.unwrap());
            let skills = self
                .source
                .as_ref()
                .is_some_and(|s| src == s.root.join("resources"));
            for child in disk::entries(src)? {
                let name = child.file_name().unwrap();
                if skills {
                    if let Some(scope) =
                        self.skill_scope(name.to_str().context("invalid resource name")?)?
                    {
                        self.include(&child, &dst.join(scope))?;
                    }
                } else {
                    self.include(&child, &dst.join(name))?;
                }
            }
        } else {
            let stamp = disk::stamp(src)?.context("missing input")?;
            if self.projection(src, dst)? {
                self.inventory.insert(src.to_owned(), stamp);
                return Ok(());
            }
            if let Some(existing) = disk::stamp(dst)? {
                if existing.sha256 != stamp.sha256 {
                    self.conflicts.insert(dst.to_owned());
                }
                self.inventory.insert(dst.to_owned(), existing);
            }
            self.inventory.insert(src.to_owned(), stamp);
            self.copies.insert(dst.to_owned(), src.to_owned());
        }
        Ok(())
    }
    fn suppressions(&mut self, source: &Source) -> Result<()> {
        if let Some(id) = &source.id {
            let registry = crate::workbench_owner::WorkbenchOwner::reader(&self.home);
            let projects = self
                .routes
                .iter()
                .map(|r| r.old.clone())
                .collect::<Vec<_>>();
            for import in registry.scheduling_suppressed(&BTreeSet::new(), &projects)? {
                if &import.source_id == id {
                    self.suppressed.extend(import.suppressed?);
                }
            }
        }
        for path in disk::entries(&source.root.join("lifecycle-operations"))? {
            if path.extension().is_none_or(|x| x != "json") {
                continue;
            }
            let op: Value = disk::read(&path)?.context("lifecycle operation disappeared")?;
            ensure!(op["version"] == 1, "unknown lifecycle operation");
            for target in op["targets"]
                .as_array()
                .context("missing lifecycle targets")?
            {
                if target["scheduleActivationSuppressed"] != true {
                    continue;
                }
                let id = target["projectId"]
                    .as_str()
                    .context("invalid lifecycle project")?;
                let matches = self
                    .routes
                    .iter()
                    .filter(|r| {
                        r.old_alias.as_deref() == Some(id)
                            || r.old_alias.is_some() && r.old.project_id == id
                    })
                    .collect::<Vec<_>>();
                ensure!(matches.len() <= 1, "ambiguous schedule suppression");
                if let Some(r) = matches.first() {
                    self.suppressed.insert(r.old.project_id.clone());
                }
            }
        }
        Ok(())
    }
    fn launch(&mut self, i: usize) -> Result<()> {
        let r = &self.routes[i];
        let launch = self
            .home
            .join("host/launch")
            .join(&r.opaque_key)
            .join("inputs.json");
        let Some(mut inputs) = disk::read::<crate::LaunchInputs>(&launch)? else {
            return Ok(());
        };
        crate::launch::validate(&inputs, &r.old)?;
        let base = self.home.join("projects").join(&r.opaque_key);
        let from = r.old.data_dir.parent().context("missing Store parent")?;
        let mut hook = None;
        if r.old.data_dir != r.new.data_dir {
            inputs.options.data_dir = Some(r.new.data_dir.clone());
            if inputs
                .options
                .scratch
                .as_ref()
                .is_none_or(|s| s == &from.join("scratch"))
            {
                inputs.options.scratch = Some(base.join("scratch"));
            }
            if let Some(value) = inputs.environment.get_mut("AREAL_HARNESS_TOOL_EXTENSIONS") {
                let path = PathBuf::from(&*value);
                if path.parent() == Some(from)
                    && path
                        .file_name()
                        .is_some_and(|n| n.to_string_lossy().starts_with("tool-extensions-"))
                {
                    let to = base.join(path.file_name().unwrap());
                    *value = to.to_string_lossy().into_owned();
                    hook = Some((path, to));
                }
            }
        }
        if let Some(crate::SchedulePreparation::Managed {
            resource_state_path,
            user_managed_skills_root,
            project_managed_skills_root,
            project_resource_scope,
            ..
        }) = &mut inputs.schedule_preparation
            && let Some(src) = &self.source
            && *resource_state_path == src.root.join("resources.json")
        {
            ensure!(
                r.old_alias.as_ref() == Some(project_resource_scope)
                    && project_resource_scope != "user"
                    && *user_managed_skills_root == src.root.join("resources/user/skills")
                    && *project_managed_skills_root
                        == src
                            .root
                            .join("resources")
                            .join(&*project_resource_scope)
                            .join("skills"),
                "inconsistent managed resources"
            );
            let native = self.home.join("workbench/native");
            *resource_state_path = native.join("resources.json");
            *user_managed_skills_root = native.join("resources/user/skills");
            *project_managed_skills_root =
                native.join("resources").join(&r.opaque_key).join("skills");
            project_resource_scope.clone_from(&r.opaque_key);
        }
        crate::launch::validate(&inputs, &r.new)?;
        let v = serde_json::to_value(inputs)?;
        if let Some(source) = &self.source {
            dependencies(&v, &source.profile, &mut self.blocked_deletion);
        }
        if let Some((path, to)) = hook {
            self.include(&path, &to)?;
        }
        self.edit(launch, Some(v), "launch")
    }
    pub(super) fn update_inventory(&self, inventory: &mut manifest::Inventory) -> Result<()> {
        for id in &self.quarantine.projects {
            inventory.quarantine_project(id);
        }
        for r in &self.routes {
            inventory.cutover_project(&self.home, &json!(r.old), &json!(r.new))?;
        }
        Ok(())
    }

    pub(super) fn prepare(&mut self) -> Result<()> {
        if let Some(src) = self.source.clone() {
            for path in disk::entries(&src.root)? {
                let name = path
                    .file_name()
                    .unwrap()
                    .to_str()
                    .context("invalid filename")?;
                if matches!(
                    name,
                    "library.json"
                        | "projects.json"
                        | "resources.json"
                        | "resources"
                        | "tool-extensions.json"
                        | "worktree-requests"
                        | "projectless-drafts.json"
                        | "cloud-sessions.json"
                        | "model-selection.json"
                        | "thread-owners"
                        | "schedule-authors"
                        | "workspace-authors"
                        | "task-owners"
                        | "model-config-migrations.json"
                        | "builtin-skills"
                        | "lifecycle-operations"
                ) || name.starts_with("feedback-") && name.ends_with(".json")
                {
                    self.include(&path, &self.home.join("workbench/native").join(name))?;
                } else if matches!(
                    name,
                    "provider-credentials.json"
                        | "providers.json"
                        | "openai-subscription.json"
                        | "subscription-transport.json"
                        | "remote.json"
                ) && src.id.is_none()
                {
                    self.blocked_deletion.insert(path);
                }
            }
            self.suppressions(&src)?;
            self.ownership(&src)?;
        }
        // 先持久保存原登记供审计，再随同批登记退出活动目录。两步都由计划校验并可续写。
        for id in self.quarantine.projects.clone() {
            let name = format!("{}.json", storage::digest(id.as_bytes()));
            let path = self.home.join("host/projects").join(&name);
            if let Some(record) = disk::read::<Value>(&path)? {
                ensure!(record["projectId"] == id);
                let archive = self.home.join("host/quarantined-projects").join(name);
                ensure!(
                    disk::stamp(&archive)?.is_none(),
                    "existing quarantine record"
                );
                self.edit(archive, Some(record), "quarantine")?;
                self.edit(path, None, "registration")?;
            }
        }
        let mut identities = vec![];
        for i in 0..self.routes.len() {
            self.launch(i)?;
            let r = &self.routes[i];
            identities.push(json!({"old":r.old,"new":r.new,"old_alias":r.old_alias,"new_alias":r.new_alias,"old_binding":r.old_binding,"new_binding":r.new_binding,"old_service_id":r.old_service_id,"new_service_id":r.new_service_id}));
            self.edit(
                self.home
                    .join("host/projects")
                    .join(format!("{}.json", r.opaque_key)),
                Some(serde_json::to_value(&r.new)?),
                "registration",
            )?;
        }
        let map = self.home.join("host/workbench-identities-v2.json");
        ensure!(disk::stamp(&map)?.is_none(), "existing identities");
        self.edit(map,Some(json!({"version":2,"job":self.job,"host_owner_id":self.host_owner_id,"source":self.source,"routes":identities,"quarantine":self.quarantine})),"identities")?;
        let old = self.home.join("workbench/backend-launch.json");
        if disk::stamp(&old)?.is_some() {
            self.edit(old, None, "retire-bootstrap")?;
        }
        Ok(())
    }
    pub(super) fn publish(&self, registration: bool) -> Result<()> {
        if !registration {
            for (dst, src) in &self.copies {
                let stamp = &self.inventory[src];
                if let Some(current) = disk::stamp(dst)? {
                    ensure!(
                        current.sha256 == stamp.sha256,
                        "native data changed {}",
                        dst.display()
                    );
                } else {
                    disk::copy(src, dst, stamp)?;
                    checkpoint("native");
                }
            }
            for r in &self.routes {
                if r.old != r.new {
                    disk::mkdir(&r.new.data_dir.with_file_name("scratch"))?;
                }
            }
        }
        for e in &self.edits {
            #[cfg(target_os = "macos")]
            if !registration
                && matches!(
                    e.category.as_str(),
                    "vault-slot" | "vault-seed" | "vault-operations" | "vault-receipt"
                )
                && let Some(id) = e.after.as_ref().and_then(|v| v["entryId"].as_str())
            {
                e.apply()?;
                ensure!(
                    crate::credential_io::entry_is_owned(&self.home, id)?,
                    "credential ownership not published"
                );
                continue;
            }
            if matches!(e.category.as_str(), "registration" | "retire-bootstrap") == registration {
                e.apply()?;
            } else if registration {
                ensure!(
                    e.matches(disk::stamp(&e.path)?.as_ref())?,
                    "metadata changed {}",
                    e.path.display()
                );
            }
        }
        for (dst, src) in &self.copies {
            ensure!(
                disk::stamp(dst)?.is_some_and(|s| s.sha256 == self.inventory[src].sha256),
                "copy changed {}",
                dst.display()
            );
        }
        Ok(())
    }
}
fn dependencies(v: &Value, profile: &Path, out: &mut BTreeSet<PathBuf>) {
    match v {
        Value::String(s) if Path::new(s).starts_with(profile) => {
            out.insert(s.into());
        }
        Value::Object(o) => {
            for x in o.values() {
                dependencies(x, profile, out);
            }
        }
        Value::Array(a) => {
            for x in a {
                dependencies(x, profile, out);
            }
        }
        _ => {}
    }
}
