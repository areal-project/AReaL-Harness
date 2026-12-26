//! 仅用于构造升级前的磁盘证据。
use super::*;
impl Source {
    pub(super) fn canonical(mut self) -> Result<Self> {
        let mut homes = BTreeSet::new();
        for path in [
            &mut self.profile,
            &mut self.core_home,
            // 过渡：到 0.2.0 删。三个路径均须规范化后比较。
            &mut self.legacy_service_home,
        ] {
            if !path.is_absolute() {
                return Err(error("invalidRequest", "source paths must be absolute"));
            }
            *path = storage::canonical_pending(path)?;
            ensure!(
                homes.insert(path.clone()),
                "GUI source homes must be distinct"
            );
        }
        if std::fs::symlink_metadata(self.core_home.join(".areal-test-copy.json")).is_ok() {
            return Err(error(
                "testCopySource",
                "development test copies cannot register as GUI sources",
            ));
        }
        Ok(self)
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RegisterSource {
    pub request_id: String,
    #[serde(rename = "expectedGeneration")]
    pub(super) _expected_generation: String,
    pub(super) source: Source,
}
impl WorkbenchOwner {
    pub(super) fn save(&self, r: &Record) -> Result<()> {
        storage::write(&self.directory(&r.request_id)?.join("record.json"), r)
    }
    pub fn register_source(&self, input: RegisterSource) -> Result<Value> {
        let source = input.source.canonical()?;
        ensure!(
            source.profile.is_dir() && source.core_home.is_dir(),
            "missing GUI source directory"
        );
        for record in self.records()? {
            if record.source == source
                && record.phase == Phase::Registered
                && record.request_id == input.request_id
            {
                return Ok(json!({"sourceId":record.source_id}));
            }
            ensure!(
                record.request_id != input.request_id
                    && record.source.profile != source.profile
                    && record.source.core_home != source.core_home,
                error(
                    "sourceConflict",
                    "source or request already registered; query the original source"
                )
            );
        }
        // 已有旧数据时不能将该目录当作空来源，保留原件供用户离线处理。
        for name in [
            "projects.json",
            "provider-credentials.json",
            "providers.json",
            "openai-subscription.json",
            "subscription-transport.json",
            "remote.json",
            "projectless-drafts.json",
            "library.json",
            "relay-service/local",
        ] {
            ensure!(
                !source.core_home.join(name).try_exists()?,
                error(
                    "migrationPending",
                    "existing GUI data requires offline recovery"
                )
            );
        }
        for name in [
            "worktree-requests",
            "thread-owners",
            "task-owners",
            "lifecycle-operations",
        ] {
            let directory = source.core_home.join(name);
            if !directory.try_exists()? {
                continue;
            }
            let metadata = std::fs::symlink_metadata(&directory)?;
            ensure!(
                metadata.is_dir() && metadata.uid() == unsafe { libc::geteuid() },
                "invalid source metadata directory"
            );
            for entry in std::fs::read_dir(directory)? {
                ensure!(
                    entry?.path().extension().is_none_or(|ext| ext != "json"),
                    error(
                        "migrationPending",
                        "existing GUI data requires offline recovery"
                    )
                );
            }
        }
        let directory = self.directory(&input.request_id)?;
        storage::private_dir(&directory)?;
        File::open(directory.parent().context("missing imports directory")?)?.sync_all()?;
        let record = Record::new(input.request_id, source, Phase::Registered);
        self.save(&record)?;
        Ok(json!({"sourceId":record.source_id}))
    }
    pub fn source(&self, source: Source, current: &[ProjectRegistration]) -> Result<Value> {
        let source = source.canonical()?;
        let mut selected = None;
        let mut matching_profiles = 0;
        for record in self.records()? {
            if record.source.profile == source.profile && self.source_ready(&record)? {
                matching_profiles += 1;
                if record.source == source {
                    selected = Some(record);
                }
            }
        }
        let Some(record) = selected else {
            return Ok(Value::Null);
        };
        if matching_profiles != 1 {
            return Err(error(
                "sourceConflict",
                "GUI profile has multiple committed sources",
            ));
        }
        let credentials = self.credential_metadata(&record)?;
        let pending_projects = record
            .bindings
            .iter()
            .filter_map(|binding| match self.project_ready(&record, binding) {
                Ok(false) => Some(Ok(binding.project_id.clone())),
                Ok(true) => None,
                Err(error) => Some(Err(error)),
            })
            .collect::<Result<Vec<_>>>()?;
        let progress = json!({"state":if record.phase == Phase::Registered || self.committed(&record)?.is_some(){"completed"}else{"pending"},"pendingProjects":pending_projects});
        let mut bindings = record.bindings;
        for binding in &mut bindings {
            if let Some(registration) = current.iter().find(|r| r.project_id == binding.project_id)
            {
                binding.default_binding = registration.default_binding;
                binding.registration = registration.clone();
            }
        }
        for registration in current {
            let profile = &source.profile;
            let Some(alias) = gui_alias(registration, profile) else {
                continue;
            };
            if let Some(binding) = bindings.iter().find(|b| b.alias.project_id == *alias) {
                ensure!(
                    binding.project_id == registration.project_id,
                    "sourceConflict: GUI alias has another project binding"
                );
                continue;
            }
            bindings.push(Binding {
                alias: Alias {
                    profile: profile.clone(),
                    project_id: alias.clone(),
                },
                project_id: registration.project_id.clone(),
                workspace: registration.workspace.clone(),
                data_dir: registration.data_dir.clone(),
                scratch_dir: storage::canonical_pending(
                    &source.core_home.join(alias).join("scratch"),
                )?,
                default_binding: registration.default_binding,
                logical_alias: None,
                worktree_request_id: None,
                projectless_request_id: None,
                registration: registration.clone(),
            });
        }
        let mut result = json!({"sourceId":record.source_id,"source":source,"bindings":bindings,"credentials":credentials,"migration":progress});
        if record.phase != Phase::Registered {
            result["migrationId"] = json!(record.request_id);
        }
        Ok(result)
    }
}
