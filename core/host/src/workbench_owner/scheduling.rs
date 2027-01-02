use super::*;
pub(crate) struct SchedulingImport {
    pub source_id: String,
    pub projects: BTreeSet<String>,
    pub suppressed: Result<BTreeSet<String>>,
}

pub(super) fn check_worktree_directory(directory: &Path, uid: u32) -> Result<()> {
    let metadata = std::fs::symlink_metadata(directory)?;
    ensure!(
        metadata.is_dir() && !metadata.file_type().is_symlink() && metadata.uid() == uid,
        "invalid worktree metadata directory"
    );
    Ok(())
}

impl WorkbenchOwner {
    pub fn scheduling_metadata(
        &self,
        project: &ProjectRegistration,
    ) -> Result<Option<(PathBuf, String)>> {
        if self.committed_owner()?.is_some() {
            return Ok(Some((
                self.home.join("workbench/native"),
                project.project_id.clone(),
            )));
        }
        let mut owner = None;
        for record in self.records()? {
            if !self.source_ready(&record)? {
                continue;
            }
            if let Some(binding) = record
                .bindings
                .iter()
                .find(|binding| binding.project_id == project.project_id)
            {
                owner = Some((record.source.core_home, binding.alias.project_id.clone()));
                break;
            }
            if let Some(alias) = gui_alias(project, &record.source.profile) {
                owner = Some((record.source.core_home, alias.clone()));
            }
        }
        ensure!(
            owner.is_some() || matches!(project.source, ProjectSource::Cli),
            error("migrationBlocked", "GUI scheduling source is not published")
        );
        Ok(owner)
    }
    pub fn assert_scheduling_available(&self, project: &ProjectRegistration) -> Result<()> {
        let metadata = self.scheduling_metadata(project)?;
        // Once imported, only the SQL checkout for this registration and
        // workspace can decide deletion. Legacy files are migration evidence.
        if self.home.join("host/host.db").try_exists()?
            && let Some(state) =
                crate::server::worktree_catalog::registration_state_at(&self.home, project)?
        {
            ensure!(
                !matches!(state.as_str(), "removed" | "deleting") && project.workspace.is_dir(),
                error(
                    "scheduleWorktreeUnavailable",
                    "scheduled worktree unavailable"
                )
            );
            return Ok(());
        }
        if self.committed_owner()?.is_some() {
            return Ok(());
        }
        let Some((home, alias)) = metadata else {
            return Ok(());
        };
        let directory = home.join("worktree-requests");
        if !directory.try_exists()? {
            return Ok(());
        }
        check_worktree_directory(&directory, unsafe { libc::geteuid() })?;
        for entry in std::fs::read_dir(directory)? {
            let path = entry?.path();
            if path.extension().is_none_or(|extension| extension != "json") {
                continue;
            }
            let value: Value =
                storage::read_json(&path)?.context("worktree metadata disappeared")?;
            let id = value["executionProjectId"].as_str();
            if id != Some(alias.as_str()) && id != Some(project.project_id.as_str()) {
                continue;
            }
            if value["deleted"] == true
                || matches!(
                    value["deletion"]["status"].as_str(),
                    Some("running" | "unknown")
                )
            {
                return Err(error(
                    "scheduleWorktreeUnavailable",
                    "scheduled worktree is deleted or deletion is unresolved",
                ));
            }
        }
        Ok(())
    }
    pub fn scheduling_suppressed(
        &self,
        imported: &BTreeSet<String>,
        current: &[ProjectRegistration],
    ) -> Result<Vec<SchedulingImport>> {
        let mut sources = Vec::new();
        for record in self.records()? {
            if imported.contains(&record.source_id) || !self.source_ready(&record)? {
                continue;
            }
            let mut source_projects = record
                .bindings
                .iter()
                .map(|binding| binding.project_id.clone())
                .collect::<BTreeSet<_>>();
            source_projects.extend(
                current
                    .iter()
                    .filter(|project| match &project.source {
                        ProjectSource::Gui { profile, .. } => *profile == record.source.profile,
                        _ => false,
                    })
                    .map(|project| project.project_id.clone()),
            );
            let suppressed = (|| -> Result<BTreeSet<String>> {
                let mut operations = Vec::new();
                let originals = record
                    .originals
                    .iter()
                    .filter(|file| file.role == "lifecycleOperation")
                    .collect::<Vec<_>>();
                if !originals.is_empty() {
                    for file in originals {
                        if let Some(value) = self.original_json(&record, &file.relative_name)? {
                            operations.push(value);
                        }
                    }
                } else {
                    // H2 已提交来源的旧 manifest 没有 lifecycle 角色，只读取一次现存的停止意图。
                    let directory = record.source.core_home.join("lifecycle-operations");
                    if directory.try_exists()? {
                        let metadata = std::fs::symlink_metadata(&directory)?;
                        ensure!(
                            metadata.is_dir()
                                && !metadata.file_type().is_symlink()
                                && metadata.uid() == unsafe { libc::geteuid() },
                            "invalid lifecycle directory"
                        );
                        for entry in std::fs::read_dir(directory)? {
                            let entry = entry?;
                            let name = entry.file_name();
                            let Some(name) = name.to_str() else {
                                return Err(error("invalidSource", "invalid lifecycle filename"));
                            };
                            if !name.ends_with(".json") {
                                continue;
                            }
                            wire::request_id(&name[..name.len() - 5])?;
                            if let Some(bytes) = storage::read_bytes(&entry.path())? {
                                operations.push(serde_json::from_slice(&bytes)?);
                            }
                        }
                    }
                }
                let mut projects = BTreeSet::new();
                for operation in operations {
                    ensure!(
                        operation["version"] == 1,
                        "unsupported lifecycle operation version"
                    );
                    let targets = operation["targets"]
                        .as_array()
                        .context("invalid lifecycle targets")?;
                    for target in targets {
                        if target["scheduleActivationSuppressed"] != true {
                            continue;
                        }
                        let id = target["projectId"]
                            .as_str()
                            .context("invalid lifecycle project identity")?;
                        if let Some(binding) = record.bindings.iter().find(|binding| {
                            binding.alias.project_id == id || binding.project_id == id
                        }) {
                            projects.insert(binding.project_id.clone());
                            continue;
                        }
                        let project = current.iter().find(|project| {
                            gui_alias(project, &record.source.profile)
                                .is_some_and(|alias| alias == id || project.project_id == id)
                        });
                        if let Some(project) = project {
                            projects.insert(project.project_id.clone());
                        }
                    }
                }
                Ok(projects)
            })();
            sources.push(SchedulingImport {
                source_id: record.source_id,
                projects: source_projects,
                suppressed,
            });
        }
        Ok(sources)
    }
}
