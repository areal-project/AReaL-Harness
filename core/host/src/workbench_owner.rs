//! Host 工作台持有凭据和项目映射。旧登记只作为迁移证据，不再接收客户端登记。
use crate::{
    ProjectRegistration, ProjectSource, vault,
    wire::{self, error},
};
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    fs::File,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
};

#[cfg(test)]
mod fixtures;
#[cfg(test)]
use fixtures::RegisterSource;
mod bindings;
mod credentials;
mod publication;
mod scheduling;
pub use bindings::*;
#[path = "workbench_owner/provider_setup.rs"]
pub(crate) mod setup;
pub use setup::{setup_shared_config, setup_versions};
#[cfg(test)]
pub(crate) mod tests;

pub(crate) const FENCE: &str = "AREAL_HOST_MIGRATED\n";
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Source {
    pub profile: PathBuf,
    pub core_home: PathBuf,
    // 过渡：到 0.2.0 删。原服务目录参与已发布来源的身份与摘要。
    pub legacy_service_home: PathBuf,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Binding {
    pub alias: Alias,
    pub project_id: String,
    pub workspace: PathBuf,
    pub data_dir: PathBuf,
    pub scratch_dir: PathBuf,
    pub default_binding: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logical_alias: Option<Alias>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub worktree_request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub projectless_request_id: Option<String>,
    pub registration: ProjectRegistration,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Alias {
    pub profile: PathBuf,
    // 过渡：到 0.2.0 删。磁盘和协议字段参与发布摘要。
    #[serde(rename = "legacyProjectId")]
    pub project_id: String,
}
impl Alias {
    fn submission_file(&self, role: &str) -> String {
        format!("{}-{role}.json", self.project_id)
    }
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
enum Original {
    Absent,
    Bytes {
        sha256: String,
        #[serde(rename = "byteLength")]
        byte_length: u64,
        #[serde(rename = "backupId")]
        backup_id: String,
    },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OriginalFile {
    role: String,
    relative_name: String,
    original: Original,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Secret {
    slot: vault::Slot,
    source_digest: String,
    relative_name: String,
    read_path: PathBuf,
    entry_id: String,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Registered,
    AwaitingSource,
    SecretsPending,
    // 过渡：到 0.2.0 删。未结算的项目仍占用原 Store。
    LegacyPending,
    Fencing,
    Committed,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    request_id: String,
    #[serde(default)]
    request_aliases: Vec<String>,
    source_id: String,
    source: Source,
    phase: Phase,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    progressive: bool,
    manifest_digest: String,
    bindings: Vec<Binding>,
    originals: Vec<OriginalFile>,
    secrets: Vec<Secret>,
    vault_receipts: Vec<vault::Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    verified_remote_entry: Option<String>,
    fences: Vec<String>,
    blockers: Vec<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    prior_boot_adoptions: Vec<Value>,
}
impl Record {
    #[cfg(test)]
    fn new(request_id: String, source: Source, phase: Phase) -> Self {
        Self {
            request_id,
            request_aliases: Vec::new(),
            source_id: uuid::Uuid::new_v4().to_string(),
            source,
            phase,
            progressive: false,
            manifest_digest: String::new(),
            bindings: Vec::new(),
            originals: Vec::new(),
            secrets: Vec::new(),
            vault_receipts: Vec::new(),
            verified_remote_entry: None,
            fences: Vec::new(),
            blockers: Vec::new(),
            prior_boot_adoptions: Vec::new(),
        }
    }
    fn navigation_alias(
        &self,
        registration: &ProjectRegistration,
        binding: Option<&Binding>,
    ) -> Result<(String, bool)> {
        let own_alias = gui_alias(registration, &self.source.profile);
        if let Some(binding) = binding {
            let bound = &binding.alias.project_id;
            ensure!(
                own_alias.is_none_or(|alias| bound == alias),
                "sourceConflict: navigation alias changed"
            );
            return Ok((bound.clone(), true));
        }
        Ok(match own_alias {
            Some(alias) => (alias.clone(), true),
            None => (workbench_fallback_id(registration), false),
        })
    }
    fn explicit_bindings(&self, current: &[ProjectRegistration]) -> Vec<(String, String)> {
        let mut bindings: Vec<(String, String)> = self
            .bindings
            .iter()
            .map(|binding| (binding.project_id.clone(), binding.alias.project_id.clone()))
            .collect();
        for registration in current {
            if let Some(alias) = gui_alias(registration, &self.source.profile)
                && !bindings
                    .iter()
                    .any(|(id, _)| id == &registration.project_id)
            {
                bindings.push((registration.project_id.clone(), alias.clone()));
            }
        }
        bindings
    }

    // 导入可能复用原 CLI Store，只有未绑定的 CLI 才以自身 ID 参与别名冲突。
    fn conflicting_aliases(
        current: &[ProjectRegistration],
        explicit: &[(String, String)],
    ) -> BTreeSet<String> {
        let owners: BTreeSet<_> = explicit.iter().map(|(id, _)| id).collect();
        let aliases: BTreeSet<_> = explicit.iter().map(|(_, alias)| alias).collect();
        current
            .iter()
            .filter(|r| {
                matches!(r.source, ProjectSource::Cli)
                    && !owners.contains(&r.project_id)
                    && aliases.contains(&r.project_id)
            })
            .map(|r| r.project_id.clone())
            .collect()
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Commit {
    bundle_digest: String,
    receipt: Value,
}
#[derive(Default)]
struct SourceViews {
    files: Option<crate::file_inputs::FileInputs>,
    revision: u64,
    pending: Option<Vec<(ProjectRegistration, String)>>,
    navigation: Option<(
        Vec<ProjectRegistration>,
        Vec<crate::shell::NavigationSource>,
    )>,
}
pub(crate) struct WorkbenchOwner {
    views: RefCell<SourceViews>,
    #[cfg(test)]
    pub(crate) record_scans: std::cell::Cell<usize>,
    home: PathBuf,
    pub vault: vault::Vault,
}
fn remote_fallback_id(registration: &ProjectRegistration) -> String {
    storage::digest(format!("host:{}", registration.project_id).as_bytes())[..24].to_owned()
}
fn workbench_fallback_id(registration: &ProjectRegistration) -> String {
    match registration.source {
        ProjectSource::InternalGlobal { .. } => unreachable!("internal slot has no public alias"),
        ProjectSource::Cli => registration.project_id.clone(),
        ProjectSource::Gui { .. } => remote_fallback_id(registration),
    }
}
impl WorkbenchOwner {
    pub(crate) fn operation_offline(home: &Path, id: &str) -> Result<Option<Value>> {
        wire::request_id(id)?;
        if !home.join("host/imports").try_exists()? {
            return Ok(None);
        }
        let registry = Self::reader(home);
        registry.operation(id)
    }
    pub fn new(home: &Path) -> Result<Self> {
        storage::private_dir(&home.join("host/imports"))?;
        File::open(home.join("host"))?.sync_all()?;
        File::open(home)?.sync_all()?;
        Ok(Self::reader(home))
    }
    pub(crate) fn reader(home: &Path) -> Self {
        Self {
            home: home.to_owned(),
            views: RefCell::default(),
            #[cfg(test)]
            record_scans: Default::default(),
            vault: vault::Vault::new(home),
        }
    }
    fn directory(&self, id: &str) -> Result<PathBuf> {
        wire::request_id(id)?;
        Ok(self.home.join("host/imports").join(id))
    }
    fn read(&self, id: &str) -> Result<Record> {
        storage::read_json(&self.directory(id)?.join("record.json"))?
            .ok_or_else(|| error("migrationNotFound", "unknown migrationId"))
    }
    fn records(&self) -> Result<Vec<Record>> {
        self.scan_records()?.collect()
    }
    fn scan_records(&self) -> Result<impl Iterator<Item = Result<Record>>> {
        #[cfg(test)]
        self.record_scans.set(self.record_scans.get() + 1);
        let entries = std::fs::read_dir(self.home.join("host/imports"))?;
        Ok(entries.filter_map(|entry| {
            let record = entry.map_err(anyhow::Error::from).and_then(|entry| {
                if !entry.file_type()?.is_dir() {
                    return Ok(None);
                }
                storage::read_json(&entry.path().join("record.json"))
            });
            record.transpose()
        }))
    }
    fn committed_owner(&self) -> Result<Option<String>> {
        if let Some(done) =
            storage::read_optional::<Value>(&self.home.join("host/cutover-v2.json"))?
        {
            ensure!(
                done["phase"] == "committed" && done["version"] == 2,
                "incomplete cutover"
            );
            let owner = done["host_owner_id"].as_str().context("missing owner")?;
            crate::wire::request_id(owner)?;
            return Ok(Some(owner.into()));
        }
        Ok(None)
    }
    pub(crate) fn native_owner(&self) -> Result<Option<String>> {
        if let Some(id) = self.committed_owner()? {
            return Ok(Some(id));
        }
        if self.records()?.is_empty() {
            return storage::read_optional(&self.home.join("host/identity.json"));
        }
        Ok(None)
    }
    pub fn published(&self) -> Result<Vec<ProjectRegistration>> {
        if self.committed_owner()?.is_some() {
            return Ok(crate::workbench_cutover::routes(&self.home)?
                .into_values()
                .map(|(_, new)| new)
                .collect());
        }
        let mut output = Vec::new();
        for r in self.records()? {
            for binding in &r.bindings {
                if self.project_ready(&r, binding)? {
                    output.push(binding.registration.clone());
                }
            }
        }
        Ok(output)
    }
    pub(crate) fn source_revision(&self) -> u64 {
        let mut views = self.views.borrow_mut();
        if views.files.as_ref().is_some_and(|files| files.current()) {
            return views.revision;
        }
        // 旁路印记不能阻断权威读取，比如无关导入的项目发布目录暂时不可读。
        views.revision += 1;
        views.files = self.source_files().ok();
        views.pending = None;
        views.navigation = None;
        views.revision
    }
    fn source_files(&self) -> Result<crate::file_inputs::FileInputs> {
        let mut files = crate::file_inputs::FileInputs::default();
        files.watch(self.home.join("host/cutover-v2.json"))?;
        files.watch(self.home.join("host/identity.json"))?;
        files.watch(self.home.join("workbench/native/projects.json"))?;
        if self.committed_owner()?.is_some() {
            return Ok(files);
        }
        let imports = self.home.join("host/imports");
        files.watch(imports.clone())?;
        for entry in std::fs::read_dir(imports)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let path = entry.path();
            for name in [
                "record.json",
                "committed.json",
                "source-published.json",
                "projects",
            ] {
                files.watch(path.join(name))?;
            }
            for project in storage::json_records(&path.join("projects"), false)? {
                files.watch(project)?;
            }
        }
        Ok(files)
    }
    pub(crate) fn pending_projects(&self) -> Result<Vec<(ProjectRegistration, String)>> {
        if self.committed_owner()?.is_some() {
            return Ok(Vec::new());
        }
        self.source_revision();
        if let Some(pending) = &self.views.borrow().pending {
            return Ok(pending.clone());
        }
        let mut projects = Vec::new();
        for record in self.records()? {
            if !self.source_ready(&record)? {
                continue;
            }
            for binding in &record.bindings {
                if !self.project_ready(&record, binding)? {
                    projects.push((binding.registration.clone(), record.request_id.clone()));
                }
            }
        }
        self.views.borrow_mut().pending = Some(projects.clone());
        Ok(projects)
    }
    fn profile_source(&self, profile: &Path) -> Result<Record> {
        let mut selected = None;
        for record in self.records()? {
            if record.source.profile != profile || !self.source_ready(&record)? {
                continue;
            }
            if selected.is_some() {
                return Err(error(
                    "sourceConflict",
                    "GUI profile has multiple committed sources",
                ));
            }
            selected = Some(record);
        }
        selected.ok_or_else(|| error("sourceNotFound", "GUI profile has no committed source"))
    }
    pub fn validate_registration(
        &self,
        registration: &mut ProjectRegistration,
        current: &[ProjectRegistration],
    ) -> Result<()> {
        // 过渡：到 0.2.0 删。保持同一 profile 的原协议别名唯一。
        let ProjectSource::Gui {
            profile,
            legacy_project_id: alias,
        } = &mut registration.source
        else {
            return Ok(());
        };
        ensure!(
            profile.is_absolute() && valid_alias(alias),
            "invalidRequest: invalid GUI profile or project alias"
        );
        if self.committed_owner()?.is_some() {
            ensure!(current.iter().any(|r| r == registration), "FORBIDDEN");
            return Ok(());
        }
        *profile = storage::canonical_pending(profile)?;
        let record = self.profile_source(profile)?;
        let original = record
            .bindings
            .iter()
            .find(|b| b.alias.project_id == *alias);
        let original_conflict = original.is_some_and(|binding| {
            binding.project_id != registration.project_id
                || binding.workspace != registration.workspace
                || binding.data_dir != registration.data_dir
        });
        let current_conflict = current.iter().any(|other| {
            gui_alias(other, profile) == Some(alias) && other.project_id != registration.project_id
        });
        if original_conflict || current_conflict {
            return Err(error(
                "aliasConflict",
                "GUI alias already binds another project",
            ));
        }
        if original.is_none() {
            let expected =
                storage::canonical_pending(&record.source.core_home.join(alias).join("state"))?;
            ensure!(
                registration.data_dir == expected,
                "invalidRequest: GUI dataDir must match its source alias"
            );
        }
        Ok(())
    }
    pub fn unpublished_reserved(&self, project: &str) -> Result<bool> {
        if self.committed_owner()?.is_some() {
            return Ok(crate::workbench_cutover::quarantined(&self.home)?.contains(project));
        }
        self.import_reserved(project)
    }
    pub(crate) fn import_reserved(&self, project: &str) -> Result<bool> {
        for record in self.records()? {
            if let Some(binding) = record.bindings.iter().find(|b| b.project_id == project)
                && !self.project_ready(&record, binding)?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
    pub fn check_registration_reservations<'a>(
        &self,
        registration: &ProjectRegistration,
        current: impl Iterator<Item = &'a ProjectRegistration> + Clone,
    ) -> Result<()> {
        if self.committed_owner()?.is_some() {
            ensure!(
                !self.unpublished_reserved(&registration.project_id)?,
                "migrationConflict"
            );
            return Ok(());
        }
        for record in self.records()? {
            if record.bindings.iter().any(|b| {
                b.project_id == registration.project_id || b.data_dir == registration.data_dir
            }) {
                return Err(error(
                    "migrationConflict",
                    "project ID or Store is reserved by a GUI import",
                ));
            }
            // 读写两侧使用同一套来源别名，包含 CLI 的 projectId 回退与已导入的绑定。
            let (alias, _) = record.navigation_alias(registration, None)?;
            let mut imported = BTreeSet::new();
            for binding in &record.bindings {
                if binding.alias.project_id == alias {
                    return Err(error(
                        "aliasConflict",
                        "navigation alias reserved by a GUI import",
                    ));
                }
                imported.insert(&binding.project_id);
            }
            for other in current.clone() {
                if other.project_id != registration.project_id
                    && !imported.contains(&other.project_id)
                    && record.navigation_alias(other, None)?.0 == alias
                {
                    return Err(error(
                        "aliasConflict",
                        "navigation alias already binds another project",
                    ));
                }
            }
        }
        Ok(())
    }
    pub fn remote_projects(
        &self,
        source_id: &str,
        current: &[ProjectRegistration],
    ) -> Result<Vec<String>> {
        Ok(self
            .remote_bindings(source_id, current)?
            .into_iter()
            .map(|(_, alias)| alias)
            .collect())
    }
    pub(crate) fn source_migration_id(&self, source_id: &str) -> Result<String> {
        if let Some(owner) = self.committed_owner()? {
            ensure!(owner == source_id, "sourceNotFound");
            let marker: Value = storage::read(&self.home.join("host/cutover-v2.json"))?;
            return Ok(marker["source"]["record"]
                .as_str()
                .and_then(|p| Path::new(p).parent()?.file_name()?.to_str())
                .unwrap_or(source_id)
                .to_owned());
        }
        for record in self.records()? {
            if record.source_id == source_id && self.source_ready(&record)? {
                return Ok(record.request_id);
            }
        }
        Err(error("sourceNotFound", "GUI source is not ready"))
    }
    pub(crate) fn archived_pending_creations(
        &self,
        source_id: &str,
    ) -> Result<BTreeMap<String, Vec<Value>>> {
        let mut projects = BTreeMap::new();
        let owner = crate::workbench_cutover::owner(&self.home)?;
        let source_id = match &owner {
            Some((old, new)) if source_id == new => old.as_str(),
            Some(_) => anyhow::bail!("sourceNotFound"),
            None => source_id,
        };
        for record in self.records()? {
            if record.source_id != source_id || !self.source_ready(&record)? {
                continue;
            }
            for binding in &record.bindings {
                if !self.project_ready(&record, binding)? {
                    continue;
                }
                let Ok(Some(Value::Array(pending))) =
                    self.original_json(&record, &binding.alias.submission_file("pending"))
                else {
                    continue;
                };
                let Ok(outcomes) =
                    self.original_json(&record, &binding.alias.submission_file("outcomes"))
                else {
                    continue;
                };
                let pending = pending
                    .into_iter()
                    .filter(|entry| {
                        entry["method"] == "areal/thread/start"
                            && entry["params"]["requestId"].as_str().is_some_and(|id| {
                                outcomes
                                    .as_ref()
                                    .is_none_or(|values| values.get(id).is_none())
                            })
                    })
                    .collect();
                projects.insert(binding.project_id.clone(), pending);
            }
        }
        Ok(projects)
    }
    /// 工作台使用项目登记身份；远程配对授权另外保留已发出的设备别名。
    pub(crate) fn workbench_bindings(
        &self,
        source_id: &str,
        current: &[ProjectRegistration],
    ) -> Result<Vec<(String, String)>> {
        if source_id == "host" || self.native_owner()?.as_deref() == Some(source_id) {
            return Ok(current
                .iter()
                .map(|r| (r.project_id.clone(), r.project_id.clone()))
                .collect());
        }
        ensure!(self.committed_owner()?.is_none(), "sourceNotFound");
        self.source_bindings(source_id, current, false)
    }
    pub(crate) fn remote_bindings(
        &self,
        source_id: &str,
        current: &[ProjectRegistration],
    ) -> Result<Vec<(String, String)>> {
        if let Some(owner) = self.committed_owner()? {
            ensure!(owner == source_id, "sourceNotFound");
            if crate::workbench_cutover::owner(&self.home)?.is_some() {
                let aliases = crate::workbench_cutover::remote_aliases(&self.home)?;
                let mut seen = BTreeSet::new();
                return current
                    .iter()
                    .map(|r| {
                        let alias = if let Some((registered, alias)) = aliases.get(&r.project_id) {
                            ensure!(registered == r, "Remote project binding changed");
                            alias.clone()
                        } else {
                            remote_fallback_id(r)
                        };
                        ensure!(seen.insert(alias.clone()), "Host project alias collision");
                        Ok((r.project_id.clone(), alias))
                    })
                    .collect();
            }
        }
        if self.native_owner()?.as_deref() == Some(source_id) {
            return Ok(current
                .iter()
                .map(|p| (p.project_id.clone(), p.project_id.clone()))
                .collect());
        }
        self.source_bindings(source_id, current, true)
    }
    fn source_bindings(
        &self,
        source_id: &str,
        current: &[ProjectRegistration],
        remote: bool,
    ) -> Result<Vec<(String, String)>> {
        let mut selected = None;
        for record in self.records()? {
            if record.source_id == source_id && self.source_ready(&record)? {
                selected = Some(record);
                break;
            }
        }
        let record =
            selected.ok_or_else(|| error("sourceNotFound", "Remote source is not published"))?;
        let mut bindings = record.explicit_bindings(current);
        let conflicts = if remote {
            BTreeSet::new()
        } else {
            Record::conflicting_aliases(current, &bindings)
        };
        let mut aliases: BTreeSet<_> = bindings.iter().map(|(_, alias)| alias.clone()).collect();
        for registration in current {
            if !bindings
                .iter()
                .any(|(id, _)| id == &registration.project_id)
            {
                let alias = if remote {
                    remote_fallback_id(registration)
                } else {
                    workbench_fallback_id(registration)
                };
                ensure!(
                    aliases.insert(alias.clone()) || conflicts.contains(&alias),
                    "Host project alias collision"
                );
                bindings.push((registration.project_id.clone(), alias));
            }
        }
        bindings.retain(|(_, alias)| !conflicts.contains(alias));
        Ok(bindings)
    }
    pub(crate) fn navigation_sources(
        &self,
        current: &[ProjectRegistration],
    ) -> Result<Vec<crate::shell::NavigationSource>> {
        use crate::shell::{NavigationBinding, NavigationSource};
        self.source_revision();
        if let Some((registrations, sources)) = &self.views.borrow().navigation
            && registrations == current
        {
            return Ok(sources.clone());
        }
        if let Some(source_id) = self.native_owner()? {
            let core_home = self.home.join("workbench/native");
            let rows: Vec<Value> =
                storage::read_optional(&core_home.join("projects.json"))?.unwrap_or_default();
            let bindings = current
                .iter()
                .map(|r| {
                    let row = rows.iter().find(|v| v["id"] == r.project_id);
                    NavigationBinding {
                        project_id: r.project_id.clone(),
                        alias: r.project_id.clone(),
                        owned: row.is_some(),
                        logical_project_id: row
                            .and_then(|v| v["logicalProjectId"].as_str())
                            .map(String::from),
                        projectless: row.is_some_and(|v| v["projectless"] == true),
                    }
                })
                .collect();
            let sources = vec![NavigationSource {
                host_home: Some(self.home.clone()),
                source_id,
                core_home,
                bindings,
                conflicting_aliases: BTreeSet::new(),
            }];
            self.views.borrow_mut().navigation = Some((current.to_vec(), sources.clone()));
            return Ok(sources);
        }
        let mut sources = Vec::new();
        let mut profiles = BTreeSet::new();
        let mut homes = BTreeSet::new();
        let mut source_ids = BTreeSet::new();
        for record in self.records()? {
            if !self.source_ready(&record)? {
                continue;
            }
            ensure!(
                profiles.insert(record.source.profile.clone())
                    && homes.insert(record.source.core_home.clone())
                    && source_ids.insert(record.source_id.clone()),
                "sourceConflict: navigation source is ambiguous"
            );
            let conflicts =
                Record::conflicting_aliases(current, &record.explicit_bindings(current));
            for alias in &conflicts {
                crate::fault_events::record_and_log(
                    "navigationAliasConflict",
                    "host.shell",
                    "projectAlias",
                    &format!("{}:{alias}", record.source_id),
                    true,
                );
            }
            let mut bindings = Vec::new();
            let mut aliases = BTreeSet::new();
            for registration in current {
                let binding = record
                    .bindings
                    .iter()
                    .find(|binding| binding.project_id == registration.project_id);
                let (alias, owned) = record.navigation_alias(registration, binding)?;
                if conflicts.contains(&alias) {
                    continue;
                }
                ensure!(
                    aliases.insert(alias.clone()),
                    "sourceConflict: navigation alias collision"
                );
                let logical_project_id = binding
                    .and_then(|binding| binding.logical_alias.as_ref())
                    .map(|logical| {
                        current
                            .iter()
                            .find(|candidate| {
                                record.bindings.iter().any(|binding| {
                                    binding.project_id == candidate.project_id
                                        && binding.alias.profile == logical.profile
                                        && binding.alias.project_id == logical.project_id
                                }) || gui_alias(candidate, &logical.profile)
                                    == Some(&logical.project_id)
                            })
                            .map(|candidate| candidate.project_id.clone())
                            .context("sourceConflict: logical navigation project is not registered")
                    })
                    .transpose()?;
                bindings.push(NavigationBinding {
                    project_id: registration.project_id.clone(),
                    alias,
                    owned,
                    logical_project_id,
                    projectless: binding
                        .is_some_and(|binding| binding.projectless_request_id.is_some()),
                });
            }
            sources.push(NavigationSource {
                host_home: Some(self.home.clone()),
                source_id: record.source_id,
                core_home: record.source.core_home,
                conflicting_aliases: conflicts,
                bindings,
            });
        }
        sources.sort_by(|a, b| a.source_id.cmp(&b.source_id));
        self.views.borrow_mut().navigation = Some((current.to_vec(), sources.clone()));
        Ok(sources)
    }
    pub fn power_sources(&self) -> Result<BTreeMap<String, PathBuf>> {
        if let Some(owner) = self.native_owner()? {
            return Ok(BTreeMap::from([(
                owner,
                self.home.join("workbench/native"),
            )]));
        }
        let mut sources = BTreeMap::new();
        for record in self.records()? {
            if self.source_ready(&record)? {
                sources.insert(record.source_id, record.source.core_home);
            }
        }
        Ok(sources)
    }
    pub(crate) fn source_profile(&self, source: &str) -> Result<PathBuf> {
        if let Some(owner) = self.committed_owner()? {
            ensure!(source == owner, "sourceNotFound");
            let done: Value = storage::read(&self.home.join("host/cutover-v2.json"))?;
            return Ok(PathBuf::from(
                done["source"]["profile"]
                    .as_str()
                    .context("sourceNotFound")?,
            ));
        }
        let mut selected = None;
        for record in self.records()? {
            if record.source_id != source || !self.source_ready(&record)? {
                continue;
            }
            ensure!(
                selected.is_none(),
                "sourceConflict: multiple committed source profiles"
            );
            selected = Some(record.source.profile);
        }
        selected.context("sourceConflict: committed source profile missing")
    }
    #[cfg(test)]
    pub(crate) fn navigation_source_id(&self, profile: &Path) -> Result<Option<String>> {
        if let Some(owner) = self.committed_owner()? {
            let done: Value = storage::read(&self.home.join("host/cutover-v2.json"))?;
            return Ok((done["source"]["profile"] == json!(profile)).then_some(owner));
        }
        let mut selected = None;
        for record in self.records()? {
            if record.source.profile == profile && self.source_ready(&record)? {
                ensure!(
                    selected.is_none(),
                    "sourceConflict: GUI profile has multiple navigation sources"
                );
                selected = Some(record.source_id);
            }
        }
        Ok(selected)
    }
    pub(crate) fn local_relay_home(
        &self,
        source: &str,
    ) -> Result<Option<crate::local_relay::takeover::Source>> {
        let mapping = crate::workbench_cutover::owner(&self.home)?;
        let source = mapping
            .as_ref()
            .filter(|(_, new)| new == source)
            .map_or(source, |(old, _)| old);
        if let Some(owner) = crate::local_relay::takeover::completed_source(&self.home, source)? {
            return Ok(Some(owner));
        }
        if self.committed_owner()?.is_some() {
            let marker: Value = storage::read(&self.home.join("host/cutover-v2.json"))?;
            ensure!(
                !marker["blockedDeletion"]
                    .as_array()
                    .is_some_and(|paths| paths.iter().any(|v| v
                        .as_str()
                        .is_some_and(|p| Path::new(p).ends_with("relay-service/local")))),
                "migrationPending: Relay ownership unresolved"
            );
            return Ok(None);
        }
        for record in self.records()? {
            if record.source_id != source || !self.source_ready(&record)? {
                continue;
            }
            let store = record.source.core_home.join("relay-service/local");
            if !store.try_exists()? {
                if let Some(receipt) = record
                    .vault_receipts
                    .iter()
                    .find(|receipt| receipt.slot == vault::Slot::RemoteIdentity)
                {
                    ensure!(
                        self.committed(&record)?.is_some() || Self::secret_ready(&record, receipt),
                        error(
                            "migrationPending",
                            "Remote identity verification is incomplete"
                        )
                    );
                    let original = self
                        .vault
                        .read(&receipt.entry_id)?
                        .context("original Remote vault entry missing")?;
                    ensure!(
                        !original["relayLocal"].is_object()
                            && !original["relayProfiles"]
                                .as_array()
                                .is_some_and(|profiles| profiles
                                    .iter()
                                    .any(|profile| profile["kind"] == "local")),
                        "original local Relay store is missing"
                    );
                }
                return Ok(None);
            }
            ensure!(
                store.canonicalize()? == store,
                "original Relay store path changed"
            );
            let original = record
                .originals
                .iter()
                .find(|file| file.relative_name == "provider-credentials.json")
                .context("original Relay source fence missing")?;
            ensure!(
                storage::read_bytes(&record.source.core_home.join("provider-credentials.json"))?
                    .as_deref()
                    == Some(self.fence_bytes(&record, original)?.as_slice()),
                "original Relay source fence changed"
            );
            return Ok(Some(crate::local_relay::takeover::Source {
                fence_digest: storage::digest(&self.fence_bytes(&record, original)?),
                core_home: record.source.core_home,
                source_id: record.source_id,
            }));
        }
        Ok(None)
    }
}
fn valid_alias(id: &str) -> bool {
    id.len() == 24
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn gui_alias<'a>(project: &'a ProjectRegistration, profile: &Path) -> Option<&'a String> {
    match &project.source {
        ProjectSource::Gui {
            // 过渡：到 0.2.0 删。相同别名在不同来源下可以指向不同项目。
            profile: owner,
            legacy_project_id,
        } if owner == profile => Some(legacy_project_id),
        _ => None,
    }
}
