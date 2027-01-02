//! Host 的跨项目工作树目录。项目内 Git 副作用由 Core 实现，资料库写入复用 Host 单写事务。
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{collections::BTreeSet, path::Path};

#[path = "worktree_catalog/db.rs"]
mod db;
#[path = "worktree_catalog/domain.rs"]
pub(crate) mod domain;
#[path = "worktree_catalog/lifecycle.rs"]
pub(super) mod lifecycle;
pub(crate) use db::{catalog_revision, display_row};
pub(super) use db::{operations, persist, record};
pub(crate) use lifecycle::registration_state_at;

/// 直接读取既有项目登记，不维护第二份逻辑项目/执行项目映射。
pub(super) fn saved_projects(home: &Path) -> Result<Vec<Value>> {
    Ok(load_projects(home)?.rows)
}

#[derive(Default)]
struct Projects {
    rows: Vec<Value>,
    damaged: Option<Vec<u8>>,
}

impl Projects {
    fn save(self, home: &Path) -> Result<()> {
        let path = home.join("projects.json");
        let bytes = serde_json::to_vec(&self.rows)?;
        storage::private_dir(home)?;
        if let Some(original) = self.damaged {
            // 通过全部绑定校验后才备份，不在只读轮询或幂等重试中制造副本。
            crate::fault_events::backup_corrupt_config(&path, &original)?;
            crate::fault_events::record_and_log(
                "projectEntryCorrupt",
                "host.worktree",
                "projectCatalog",
                &storage::digest(&original),
                true,
            );
        }
        storage::write_bytes(&path, &bytes)
    }
}

fn load_projects(home: &Path) -> Result<Projects> {
    let path = home.join("projects.json");
    let Some(bytes) = storage::read_bytes(&path)? else {
        return Ok(Projects::default());
    };
    ensure!(bytes.len() <= 8 * 1024 * 1024, "LIMIT_EXCEEDED");
    let rows: Vec<Value> = serde_json::from_slice(&bytes).context("invalid project directory")?;
    ensure!(rows.len() <= 65536, "LIMIT_EXCEEDED");
    let mut ids = BTreeMap::new();
    let mut valid = Vec::with_capacity(rows.len());
    let mut dirty = false;
    for row in rows {
        // 坏行不能先占用别名。只有完全相同的重复项能合并，否则不能判定工作树归属。
        if let Some(id) = row["id"].as_str().filter(|id| !id.is_empty())
            && row["root"]
                .as_str()
                .is_some_and(|root| Path::new(root).is_absolute())
            && row.get("logicalProjectId").is_none_or(Value::is_string)
            && row.get("projectless").is_none_or(Value::is_boolean)
        {
            if let Some(&prior) = ids.get(id) {
                ensure!(valid[prior] == row, "conflicting project alias");
            } else {
                ids.insert(id.to_owned(), valid.len());
                valid.push(row);
                continue;
            }
        }
        dirty = true;
    }
    if dirty {
        crate::fault_events::report_once(
            "projectEntryCorrupt",
            "host.worktree",
            "projectCatalog",
            &storage::digest(&bytes),
        );
    }
    Ok(Projects {
        rows: valid,
        damaged: dirty.then_some(bytes),
    })
}

pub(super) fn owners(home: &Path, logical_id: &str) -> Result<Vec<Value>> {
    Ok(saved_projects(home)?.iter().filter(|row|row["id"]==logical_id||row["logicalProjectId"]==logical_id)
        .map(|row|json!({"id":row["id"],"root":row["root"],"logicalProjectId":row.get("logicalProjectId"),"projectless":row["projectless"]==true,"worktreeRequestId":row.get("worktreeRequestId")})).collect())
}

/// 只读旧生命周期记录，UNKNOWN 不触发重放。
fn file_operations(home: &Path, known: &BTreeSet<String>) -> Result<Vec<Value>> {
    let directory = home.join("worktree-requests");
    if directory.try_exists()? {
        ensure!(
            directory.symlink_metadata()?.is_dir(),
            "unsafe worktree catalog"
        );
    }
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut rows = Vec::new();
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".json")) else {
            continue;
        };
        if known.contains(id) || uuid::Uuid::parse_str(id).is_err() {
            continue;
        }
        let bytes = storage::read_bytes(&entry.path())?.context("worktree record disappeared")?;
        ensure!(bytes.len() <= 1024 * 1024, "LIMIT_EXCEEDED");
        let row: Value = serde_json::from_slice(&bytes)?;
        ensure!(
            row["requestId"] == id && row["projectId"].is_string() && row["state"].is_string(),
            "invalid worktree record"
        );
        rows.push(row);
        ensure!(rows.len() <= 65536, "LIMIT_EXCEEDED");
    }
    rows.sort_by(|a, b| a["requestId"].as_str().cmp(&b["requestId"].as_str()));
    Ok(rows)
}

use super::{Ensure, Host, Register};
use crate::{LaunchInputs, ProjectRegistration, ProjectSource};
use areal_local_service::storage;
use std::{collections::BTreeMap, path::PathBuf, rc::Rc};

fn library(home: &Path) -> Result<Value> {
    Ok(match storage::read_bytes(&home.join("library.json"))? {
        Some(bytes) => serde_json::from_slice(&bytes)?,
        None => {
            json!({"projects":{},"threads":{},"settings":{},"projectOrder":[],"sections":[],"sidebarThreadOrder":[],"sidebarRevision":0})
        }
    })
}
fn settings(value: &Value) -> Value {
    let mut settings = json!({"worktreeRoot":"","branchPrefix":"areal","fetchBeforeCreate":false,"autoCleanup":false,"keepCount":10});
    if let Some(saved) = value["settings"]["worktrees"].as_object() {
        settings.as_object_mut().unwrap().extend(saved.clone());
    }
    settings
}
fn environment_store(value: &Value, id: &str) -> Value {
    json!({"environments":value["projects"][id].get("worktreeEnvironments").cloned().unwrap_or(json!([])),
        "environmentRevision":value["projects"][id]["worktreeEnvironmentRevision"].as_u64().unwrap_or(0)})
}
fn required<'a>(value: &'a Value, key: &str) -> Result<&'a str> {
    value[key]
        .as_str()
        .filter(|text| {
            !text.is_empty() && text.len() <= 4096 && !text.chars().any(char::is_control)
        })
        .context("INVALID_PARAMS")
}
fn stable_id(value: &str) -> String {
    let hash = storage::digest(value.as_bytes());
    format!(
        "{}-{}-4{}-a{}-{}",
        &hash[..8],
        &hash[8..12],
        &hash[13..16],
        &hash[17..20],
        &hash[20..32]
    )
}
#[derive(Default)]
pub(super) struct Isolation {
    pub aliases: BTreeSet<String>,
    pub canonical: BTreeSet<String>,
}

impl Isolation {
    pub(super) fn load(host: &Host, source: &str) -> Result<Self> {
        if source == "host" || host.registry.native_owner()?.as_deref() == Some(source) {
            return Ok(Self::default());
        }
        let registrations = host.registrations();
        let Some(nav) = host
            .registry
            .navigation_sources(&registrations)?
            .into_iter()
            .find(|nav| nav.source_id == source && !nav.conflicting_aliases.is_empty())
        else {
            return Ok(Self::default());
        };
        let rows = saved_projects(&nav.core_home)?;
        let aliases = nav.isolated_aliases(
            rows.iter()
                .filter_map(|row| Some((row["id"].as_str()?, row["logicalProjectId"].as_str()?))),
        );
        // 来源投影覆盖全部当前登记；冲突双方在绑定阶段就已移除，不能再由设备别名旁路选中。
        let visible: BTreeSet<_> = nav
            .bindings
            .iter()
            .filter(|b| !aliases.contains(&b.alias))
            .map(|b| &b.project_id)
            .collect();
        let canonical = registrations
            .into_iter()
            .map(|r| r.project_id)
            .filter(|id| !visible.contains(id))
            .collect();
        Ok(Self { aliases, canonical })
    }

    pub(super) fn check(&self, alias: &str) -> Result<()> {
        ensure!(!self.aliases.contains(alias), "RESOURCE_UNAVAILABLE");
        Ok(())
    }

    fn allows(&self, record: &Value) -> bool {
        ["projectId", "executionProjectId"].iter().all(|key| {
            record[*key]
                .as_str()
                .is_none_or(|alias| !self.aliases.contains(alias))
        })
    }

    pub(super) fn projects(&self, home: &Path) -> Result<Vec<Value>> {
        Ok(saved_projects(home)?
            .into_iter()
            .filter(|row| !self.aliases.contains(row["id"].as_str().unwrap()))
            .collect())
    }

    pub(super) fn bindings(&self, host: &Host, source: &str) -> Result<Vec<(String, String)>> {
        let mut bindings = host
            .registry
            .workbench_bindings(source, &host.registrations())?;
        bindings
            .retain(|(id, alias)| !self.canonical.contains(id) && !self.aliases.contains(alias));
        Ok(bindings)
    }

    pub(super) fn resolve(
        &self,
        host: &Host,
        source: &str,
        alias: &str,
    ) -> Result<ProjectRegistration> {
        if source == "host" || host.registry.native_owner()?.as_deref() == Some(source) {
            return host
                .slots
                .borrow()
                .get(alias)
                .map(|slot| slot.registration.clone())
                .context("RESOURCE_UNAVAILABLE");
        }
        self.check(alias)?;
        let registrations = host.registrations();
        // 设备授权和已落盘的引用仍使用来源别名；原生 CLI 工作区同时可用其登记 ID 定位。
        let bindings = if registrations
            .iter()
            .any(|r| r.project_id == alias && matches!(r.source, ProjectSource::Cli))
        {
            host.registry.workbench_bindings(source, &registrations)?
        } else {
            host.registry.remote_bindings(source, &registrations)?
        };
        let mut matches = bindings.iter().filter(|(_, name)| name == alias);
        let (id, _) = matches.next().context("RESOURCE_UNAVAILABLE")?;
        ensure!(
            matches.next().is_none() && !self.canonical.contains(id),
            "RESOURCE_UNAVAILABLE"
        );
        registrations
            .into_iter()
            .find(|r| &r.project_id == id)
            .context("RESOURCE_UNAVAILABLE")
    }
}

fn source_projects(host: &Host, source: &str, home: &Path) -> Result<Vec<Value>> {
    // CLI 登记只补充可见列表。写回 projects.json 会把独立项目误授予工作台。
    let mut saved = saved_projects(home)?;
    if source == "host" || host.registry.native_owner()?.as_deref() == Some(source) {
        for slot in host.slots.borrow().values() {
            if !matches!(slot.registration.source, ProjectSource::Cli) {
                continue;
            }
            if !saved
                .iter()
                .any(|row| row["id"] == slot.registration.project_id)
            {
                saved.push(
                    json!({"id":slot.registration.project_id,"root":slot.registration.workspace}),
                );
            }
        }
    }
    Ok(saved)
}

fn merge_project_metadata(home: &Path, incoming: Value) -> Result<Value> {
    let id = required(&incoming, "id")?;
    let root = required(&incoming, "root")?;
    let mut projects = load_projects(home)?;
    if let Some(existing) = projects.rows.iter().find(|row| row["id"] == id) {
        ensure!(existing["root"] == root, "project alias cannot be rebound");
        if let Some(logical) = incoming.get("logicalProjectId") {
            ensure!(
                existing.get("logicalProjectId") == Some(logical),
                "worktree directory belongs to another logical project"
            );
        }
        return Ok(existing.clone());
    }
    projects.rows.push(incoming.clone());
    projects.save(home)?;
    Ok(incoming)
}

pub(super) async fn add_project(host: &Rc<Host>, source: &str, params: Value) -> Result<Value> {
    host.admission()?;
    let native = host.registry.native_owner()?.as_deref() == Some(source);
    ensure!(source != "host", "FORBIDDEN");
    let root = PathBuf::from(required(&params, "root")?).canonicalize()?;
    ensure!(root.is_dir(), "project root is not a directory");
    let alias = storage::digest(root.to_string_lossy().as_bytes())[..24].to_owned();
    let home = super::library_store::source_home(host, source)?;
    let profile = if native {
        None
    } else {
        Some(host.registry.source_profile(source)?)
    };
    // 已迁移的 GUI 项目沿用原登记 ID。相同目录下的 CLI 副本不能被误认成工作台项目。
    let existing = if native {
        let rows: Vec<Value> =
            storage::read_optional(&home.join("projects.json"))?.unwrap_or_default();
        let mut candidates = rows
            .iter()
            .filter(|row| row["root"] == json!(root))
            .filter_map(|row| row["id"].as_str());
        let first = candidates.next().map(String::from);
        ensure!(candidates.next().is_none(), "ambiguous project root");
        first
    } else {
        None
    };
    let project_id = existing.unwrap_or_else(|| stable_id(&format!("{source}:{alias}")));
    let alias = if native { project_id.clone() } else { alias };
    let mut row = json!({"id":alias,"root":root});
    for field in ["worktreeResources", "projectlessRequestId"] {
        if let Some(value) = params.get(field) {
            uuid::Uuid::parse_str(value.as_str().context("INVALID_PARAMS")?)?;
            row[field] = value.clone();
        }
    }
    if params.get("projectlessRequestId").is_some() {
        row["projectless"] = json!(true);
    }

    let default_binding = !host.slots.borrow().values().any(|slot| {
        slot.registration.workspace == root
            && slot.registration.default_binding
            && slot.registration.project_id != project_id
    });
    let registrations = host.registrations();
    ensure!(
        !Isolation::load(host, source)?.aliases.contains(&alias),
        crate::wire::error("aliasConflict", "project alias is isolated")
    );
    let matching: Vec<_> = host
        .registry
        .workbench_bindings(source, &registrations)?
        .into_iter()
        .filter(|(_, name)| name == &alias)
        .collect();
    ensure!(matching.len() <= 1, "RESOURCE_UNAVAILABLE");
    if let Some((existing_id, _)) = matching.first() {
        let existing = registrations
            .iter()
            .find(|registration| &registration.project_id == existing_id)
            .context("RESOURCE_UNAVAILABLE")?;
        ensure!(
            existing.workspace == root,
            "project alias cannot be rebound"
        );
        ensure!(
            native || host.registry.credential_source(existing)?.as_deref() == Some(source),
            crate::wire::error("aliasConflict", "project alias is not owned by this source")
        );
    } else {
        host.register(Register {
            bind_existing: false,
            request_id: stable_id(&format!("{source}:register:{alias}")),
            expected_generation: host.identity.generation.clone(),
            registration: ProjectRegistration {
                project_id: project_id.clone(),
                workspace: root,
                data_dir: if native {
                    super::project_inputs::directory(host, &project_id).join("state")
                } else {
                    home.join(&alias).join("state")
                },
                source: profile.map_or(ProjectSource::Cli, |profile| ProjectSource::Gui {
                    profile,
                    legacy_project_id: alias.clone(),
                }),
                default_binding,
            },
        })
        .await?;
    }
    // 受理登记可 await；整表合并必须在它之后同步读最新文件，不能回写调用方旧快照。
    let registration = project(host, source, &alias)?;
    merge_project_metadata(&home, row)?;
    super::project_inputs::initialize(host, source, &registration).await?;
    let mut unhid = false;
    super::library_store::change(host, source, |state| {
        if state["projects"]
            .get(&alias)
            .and_then(|entry| entry.get("hidden"))
            == Some(&json!(true))
        {
            state["projects"][&alias]["hidden"] = json!(false);
            unhid = true;
        }
        Ok(())
    })?;
    if !unhid {
        host.changed();
    }
    Ok(json!({"projectId":alias}))
}
pub(super) fn project(host: &Host, source: &str, alias: &str) -> Result<ProjectRegistration> {
    Isolation::load(host, source)?.resolve(host, source, alias)
}

/// 会话操作沿既有归属索引与创建记录定位执行工作树，不把逻辑项目当成执行实例。
pub(super) async fn thread_project(
    host: &Host,
    source: &str,
    requested: &str,
    thread: &str,
) -> Result<String> {
    let home = super::library_store::source_home(host, source)?;
    let isolation = Isolation::load(host, source)?;
    isolation.check(requested)?;
    // CLI 逻辑项目可能仅在 Host 注册表中，新建工作树时目录只写入子项目。
    let rows = source_projects(host, source, &home)?;
    let original = rows
        .iter()
        .find(|row| row["id"] == requested)
        .context("RESOURCE_UNAVAILABLE")?;
    let logical = original["logicalProjectId"].as_str().unwrap_or(requested);
    let logical_of = |row: &Value| {
        row["logicalProjectId"]
            .as_str()
            .or_else(|| row["id"].as_str())
            .map(str::to_owned)
    };
    let mut matches = BTreeSet::new();
    let library = super::library_store::read_source(host, source)?;
    let shell = host.read_models.shell(host).await?;
    for row in &rows {
        let alias = row["id"].as_str().unwrap();
        let indexed = storage::read_optional::<Vec<String>>(
            &super::session_commands::thread_owner_file(&home, alias),
        )?
        .is_some_and(|ids| ids.iter().any(|id| id == thread));
        let cached = library["projects"][alias]["navigationSummaries"]
            .as_array()
            .is_some_and(|items| items.iter().any(|item| item["id"] == thread));
        let observed =
            shell.projects.iter().any(|project| {
                project.alias.as_ref().is_some_and(|binding| {
                    binding.source_id == source && binding.project_id == alias
                }) && match &project.summaries {
                    crate::shell::Summaries::Fresh { items }
                    | crate::shell::Summaries::Cached { items }
                    | crate::shell::Summaries::Unknown { items } => {
                        items.iter().any(|item| item.id == thread)
                    }
                }
            });
        if indexed || cached || observed {
            ensure!(logical_of(row).as_deref() == Some(logical), "FORBIDDEN");
            matches.insert(alias.to_owned());
        }
    }
    for record in operations(&host.home, &home)? {
        if record["projectId"] == logical
            && record["threadId"] == thread
            && let Some(alias) = record["executionProjectId"].as_str()
        {
            let row = rows
                .iter()
                .find(|row| row["id"] == alias)
                .context("RESOURCE_UNAVAILABLE")?;
            ensure!(logical_of(row).as_deref() == Some(logical), "FORBIDDEN");
            matches.insert(alias.into());
        }
    }
    ensure!(matches.len() <= 1, "RESOURCE_UNAVAILABLE");
    if let Some(alias) = matches.into_iter().next() {
        isolation.check(&alias)?;
        return Ok(alias);
    }
    ensure!(
        rows.iter()
            .filter(|row| logical_of(row).as_deref() == Some(logical))
            .count()
            == 1,
        "RESOURCE_UNAVAILABLE"
    );
    Ok(logical.into())
}
async fn request(host: &Rc<Host>, id: &str, method: &str, params: Value) -> Result<Value> {
    let connections = &host.schedules.connections;
    if connections.shared_identity(host, id).is_err() {
        host.ensure(Ensure {
            no_auto_restart: false,
            resume_scheduling: false,
            request_id: uuid::Uuid::new_v4().to_string(),
            expected_generation: host.identity.generation.clone(),
            project_id: id.into(),
            launch_inputs: None,
            credentials: BTreeMap::new(),
        })
        .await?;
    }
    let scope = connections.shared_identity(host, id)?;
    connections
        .remote_request(host, id, (&scope.0, &scope.1, &scope.2), method, params)
        .await
}
fn persist_and_notify(host: &Host, home: &Path, value: &mut Value) -> Result<()> {
    persist(&host.home, home, value)?;
    domain::publish(host, required(value, "projectId")?);
    host.changed();
    Ok(())
}

fn event(value: &mut Value, state: &str) {
    value["state"] = json!(state);
    if !value["events"].is_array() {
        value["events"] = json!([]);
    }
    let id = value["requestId"].as_str().unwrap_or_default().to_owned();
    let rows = value["events"].as_array_mut().unwrap();
    rows.push(json!({"id":format!("{id}:{}",rows.len()),"state":state,"time":timestamp()}));
}
fn timestamp() -> String {
    chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
fn initial_checkout(value: &mut Value) {
    // 旧 checkout 只在 record 保存时间；首次纳入 Host 不能改变既有自动清理排序。
    if value["kind"] == "checkout" {
        value.as_object_mut().unwrap().remove("createdAt");
    }
}
fn cancel_transition(value: &mut Value) {
    let created = matches!(value["state"].as_str(), Some("created" | "failed"));
    event(value, "cancelled");
    if created {
        value["message"] = json!("创建已取消，目录保留");
        value["events"].as_array_mut().unwrap().last_mut().unwrap()["message"] =
            json!("创建已取消，目录保留");
    }
}
fn begin_cancel(value: &mut Value) -> bool {
    if value["state"] == "ready" {
        value["cancelResult"] = json!("tooLate");
        return false;
    }
    if value["state"] == "cancelled" {
        return false;
    }
    value["intent"] = json!("cancel");
    if !setup_unsettled(value) {
        cancel_transition(value);
    }
    true
}
fn setup_unsettled(value: &Value) -> bool {
    matches!(
        value["setup"]["status"].as_str(),
        Some("running" | "unknown")
    )
}

async fn cancel_setup(
    host: &Rc<Host>,
    source: &str,
    home: &Path,
    mut value: Value,
    id: &str,
) -> Result<Value> {
    let creation = required(&value, "requestId")?.to_owned();
    let logical = required(&value, "projectId")?.to_owned();
    let thread = required(&value, "threadId")?.to_owned();
    let target = project(host, source, required(&value, "executionProjectId")?)?;
    ensure!(
        value["setup"]["terminateRequestId"].is_null(),
        "SUBMISSION_UNKNOWN"
    );
    value["setup"]["terminateRequestId"] = json!(id);
    persist_and_notify(host, home, &mut value)?;
    if value["setup"]["processId"].is_null() {
        // 取消可能早于 start 的答复，只核对原启动回执。
        let start = required(&value["setup"], "requestId")?.to_owned();
        let receipt = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let receipts = request(
                    host,
                    &target.project_id,
                    "areal/request/read",
                    json!({"threadId":thread,"requestId":start}),
                )
                .await?;
                if let Some(receipt) =
                    receipt_result(&receipts, &start, "areal/process/start", Some(&thread))
                    && receipt["id"].is_string()
                {
                    return Ok::<_, anyhow::Error>(receipt);
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        })
        .await
        .context("SUBMISSION_UNKNOWN")??;
        value = record(&host.home, home, &creation, &logical)?;
        if value["state"] == "cancelled" {
            return Ok(value);
        }
        value["setup"]["processId"] = receipt["id"].clone();
        value["setup"]["receipt"] = receipt;
        persist_and_notify(host, home, &mut value)?;
    }
    let process = required(&value["setup"], "processId")?.to_owned();
    let _ = request(
        host,
        &target.project_id,
        "areal/process/terminate",
        json!({"requestId":id,"threadId":thread,"id":process}),
    )
    .await;
    // 回执可以丢失，只有原进程退出和两层清理证据才结束取消。
    let observed = request(
        host,
        &target.project_id,
        "areal/process/get",
        json!({"threadId":thread,"id":process}),
    )
    .await?;
    ensure!(
        observed["runtime"]["state"] == "exited"
            && observed["runtime"]["cleanupConfirmed"] == true
            && observed["process"]["cleanupConfirmed"] == true,
        "SUBMISSION_UNKNOWN"
    );
    value = record(&host.home, home, &creation, &logical)?;
    ensure!(
        value["intent"] == "cancel"
            && value["setup"]["processId"] == process
            && value["setup"]["terminateRequestId"] == id,
        "SUBMISSION_UNKNOWN"
    );
    if value["state"] != "cancelled" {
        value["setup"]["runtime"] = observed["runtime"].clone();
        value["setup"]["managed"] = observed["process"].clone();
        value["setup"]["exitCode"] = observed["runtime"]["exitCode"].clone();
        value["setup"]["finishedAt"] = json!(timestamp());
        value["setup"]["status"] = json!("cancelled");
        cancel_transition(&mut value);
        persist_and_notify(host, home, &mut value)?;
    }
    Ok(value)
}
fn open_record(value: &mut Value, execution: &str) {
    value["executionProjectId"] = json!(execution);
    value["kind"] = json!("thread");
    value["sourceRoot"] = value["record"]["target"].clone();
}

// Engine journals live in the logical project's data directory. Give each
// source its own Engine identity while retaining the external ID on V1.
fn checkout_result(mut observed: Value, mut info: Value, id: &str, logical: &str) -> Result<Value> {
    ensure!(
        observed["requestId"] == info["engineId"] && observed["projectId"] == logical,
        "INVALID_RESPONSE"
    );
    observed["requestId"] = json!(id);
    if observed["record"].is_object() {
        observed["record"]["requestId"] = json!(id);
    }
    for (i, event) in observed["events"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .enumerate()
    {
        event["id"] = json!(format!("{id}:{i}"));
    }
    for name in ["baseRef", "copiedFiles", "skippedFiles"] {
        if let Some(item) = observed.as_object_mut().unwrap().remove(name) {
            info[name] = item;
        }
    }
    observed["engineReceipt"] = info;
    Ok(observed)
}

pub(super) async fn read(host: &Rc<Host>, source: &str, mut params: Value) -> Result<Value> {
    if let Some(object) = params.as_object_mut() {
        object.remove("sourceId");
    }
    let home = super::library_store::source_home(host, source)?;
    let library = library(&home)?;
    let isolation = Isolation::load(host, source)?;
    let default_root = host.home.join("worktrees");
    match required(&params, "operation")? {
        "worktreeList" => {
            let mut rows = source_projects(host, source, &home)?;
            rows.retain(|row| !isolation.aliases.contains(row["id"].as_str().unwrap()));
            let projects:Vec<_>=rows.iter().filter(|row|row.get("logicalProjectId").is_none_or(Value::is_null)).map(|row| {
                let id=row["id"].as_str().unwrap(); let mut project=json!({"id":id,"root":row["root"],"name":library["projects"][id].get("name").cloned().unwrap_or_else(||json!(Path::new(row["root"].as_str().unwrap()).file_name().unwrap_or_default().to_string_lossy()))});
                project.as_object_mut().unwrap().extend(environment_store(&library,id).as_object().unwrap().clone()); project
            }).collect();
            let worktrees: Vec<_> = operations(&host.home, &home)?
                .into_iter()
                .filter(|row| row.get("record").is_some() && isolation.allows(row))
                .map(|mut row| {
                    row["directory"] = row["record"]["directory"].clone();
                    row["branch"] = row["record"]["branch"].clone();
                    row["deleted"] = json!(row["deleted"] == true);
                    row
                })
                .collect();
            Ok(
                json!({"settings":settings(&library),"defaultRoot":default_root,"revision":library["settings"]["worktreeRevision"].as_u64().unwrap_or(0),"projects":projects,"worktrees":worktrees}),
            )
        }
        "worktreeRead" => {
            let logical = required(&params, "projectId")?;
            isolation.check(logical)?;
            let id = required(&params, "requestId")?;
            let Some(mut value) = db::lookup(&host.home, &home, id, logical)? else {
                ensure!(!db::request_exists(&host.home, &home, id)?, "FORBIDDEN");
                return Ok(json!({"state":"missing"}));
            };
            ensure!(isolation.allows(&value), "RESOURCE_UNAVAILABLE");
            if params["snapshotOnly"] == true {
                return Ok(value);
            }
            if value["setup"]["generation"].is_null()
                && matches!(
                    value["setup"]["status"].as_str(),
                    Some("running" | "unknown")
                )
            {
                let script = value["setup"]["script"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let request = value["setup"]["requestId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                let _ = environment_attempt(
                    host, source, &home, &mut value, "setup", &script, None, &request, true,
                )
                .await?;
            }
            if matches!(
                value["deletion"]["status"].as_str(),
                Some("running" | "unknown")
            ) {
                let _ = lifecycle::reconcile(host, &home, &mut value).await;
                return Ok(value);
            }
            let git_unknown = matches!(value["state"].as_str(), Some("creating" | "unknown"))
                && value.get("bindingParams").is_none()
                && value.get("setup").is_none();
            if git_unknown {
                let source_project = project(host, source, logical)?;
                let mut info = db::evidence(&host.home, &home, &value)?;
                if info["engineId"].is_null() {
                    info["engineId"] = json!(id);
                }
                if let Ok(observed) = request(
                    host,
                    &source_project.project_id,
                    "areal/worktree/read",
                    json!({"operation":"worktreeRead","requestId":info["engineId"]}),
                )
                .await
                    && matches!(observed["state"].as_str(), Some("created" | "failed"))
                {
                    let observed = checkout_result(observed, info, id, logical)?;
                    for key in ["state", "record", "message", "events", "engineReceipt"] {
                        if let Some(field) = observed.get(key) {
                            value[key] = field.clone();
                        }
                    }
                    persist_and_notify(host, &home, &mut value)?;
                }
            }
            Ok(value)
        }
        "worktreeOptions" => {
            ensure!(
                params.as_object().is_some_and(|fields| fields
                    .keys()
                    .all(|key| matches!(key.as_str(), "operation" | "projectId" | "sourceRoot"))),
                "INVALID_PARAMS"
            );
            let alias = required(&params, "projectId")?;
            let project = isolation.resolve(host, source, alias)?;
            let selected = params
                .get("sourceRoot")
                .map(|_| required(&params, "sourceRoot").map(PathBuf::from))
                .transpose()?;
            let mut value =
                super::workspace_ops::worktree_options(project.workspace, selected).await?;
            value["settings"] = settings(&library);
            value["defaultRoot"] = json!(default_root);
            value.as_object_mut().context("INVALID_RESPONSE")?.extend(
                environment_store(&library, alias)
                    .as_object()
                    .unwrap()
                    .clone(),
            );
            Ok(value)
        }
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
}

pub(super) fn validate_admission(host: &Host, source: &str, params: &Value) -> Result<()> {
    if source != "host"
        || params["operation"] != "worktreeOpen"
        || params.get("agentProfile").is_some()
    {
        return Ok(());
    }
    let home = super::library_store::source_home(host, source)?;
    let creation =
        required(params, "worktreeRequestId").or_else(|_| required(params, "requestId"))?;
    let value = record(&host.home, &home, creation, required(params, "projectId")?)?;
    if value["state"] == "ready" {
        return Ok(());
    }
    if !platform_script(&value["environment"]["setup"])?.is_empty()
        || !platform_script(&value["environment"]["cleanup"])?.is_empty()
        || value["environment"]["actions"]
            .as_array()
            .is_some_and(|actions| !actions.is_empty())
    {
        return Err(crate::wire::error(
            "ENVIRONMENT_PROFILE_REQUIRED",
            "worktree environment processes require an explicit authorized --agent id@revision and trusted --allow-concurrent-writes launch configuration",
        ));
    }
    Ok(())
}

pub(super) async fn command(host: &Rc<Host>, source: &str, params: Value) -> Result<Value> {
    // Keep the multi-stage stop and checkout state out of every gateway
    // request's stack frame, including ordinary thread creation.
    Box::pin(run_command(host, source, params, None)).await
}

async fn run_command(
    host: &Rc<Host>,
    source: &str,
    mut params: Value,
    domain: Option<&domain::Call<'_>>,
) -> Result<Value> {
    host.admission()?;
    let home = super::library_store::source_home(host, source)?;
    let operation = required(&params, "operation")?.to_owned();
    if operation == "worktreeSettings" || operation.starts_with("worktreeEnvironment") {
        if operation != "worktreeSettings" {
            project(host, source, required(&params, "projectId")?)?;
        }
        let value =
            super::library_store::change(host, source, |state| preference_change(state, &params))?;
        return Ok(if operation == "worktreeSettings" {
            settings(&value)
        } else {
            environment_store(&value, required(&params, "projectId")?)
        });
    }
    let alias = required(&params, "projectId")?.to_owned();
    let isolation = Isolation::load(host, source)?;
    let source_project = isolation.resolve(host, source, &alias)?;
    let id = uuid::Uuid::parse_str(required(&params, "requestId")?)?.to_string();
    let existing = |creation: &str| -> Result<Value> {
        let value = if let Some(call) = domain {
            call.original(host, creation)?
        } else {
            record(&host.home, &home, creation, &alias)?
        };
        ensure!(isolation.allows(&value), "RESOURCE_UNAVAILABLE");
        Ok(value)
    };
    match operation.as_str() {
        "worktreeCreate" => {
            let library = library(&home)?;
            let mut parameters = json!({"source":params["source"].as_str().unwrap_or("head")});
            for key in ["sourceRoot", "worktreeRoot", "branch", "branchPrefix"] {
                if let Some(value) = params.get(key) {
                    parameters[key] = value.clone();
                }
            }
            if params["source"] == "branch"
                && let Some(value) = params.get("ref")
            {
                parameters["ref"] = value.clone();
            }
            if domain.is_none() && db::lookup(&host.home, &home, &id, &alias)?.is_some() {
                let original = existing(&id)?;
                ensure!(original["parameters"] == parameters, "COMMAND_CONFLICT");
                return Ok(original);
            }
            let selected_environment = if let Some(id) = params["environmentId"].as_str() {
                Some(
                    library["projects"][&alias]["worktreeEnvironments"]
                        .as_array()
                        .context("environment unavailable")?
                        .iter()
                        .find(|environment| environment["id"] == id)
                        .context("environment unavailable")?
                        .clone(),
                )
            } else {
                None
            };
            let environment_revision = library["projects"][&alias]["worktreeEnvironmentRevision"]
                .as_u64()
                .unwrap_or(0);
            let configured = settings(&library);
            for key in ["branchPrefix", "fetchBeforeCreate"] {
                if params.get(key).is_none() {
                    params[key] = configured[key].clone();
                }
            }
            if params["worktreeRoot"].as_str().is_none_or(str::is_empty) {
                let base = configured["worktreeRoot"]
                    .as_str()
                    .filter(|root| !root.is_empty())
                    .map(PathBuf::from)
                    .unwrap_or_else(|| host.home.join("worktrees"));
                let name = source_project
                    .workspace
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()
                    .chars()
                    .map(|c| {
                        if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                            c
                        } else {
                            '-'
                        }
                    })
                    .take(60)
                    .collect::<String>();
                params["worktreeRoot"] = json!(base.join(format!(
                    "{}-{}",
                    if name.is_empty() { "project" } else { &name },
                    &storage::digest(source_project.workspace.to_string_lossy().as_bytes())[..12]
                )));
            }
            params.as_object_mut().unwrap().remove("sourceId");
            let engine_id = uuid::Uuid::new_v4().to_string();
            let info = json!({"engineId":engine_id,"managed":params["branch"].is_null()});
            let mut value = json!({"requestId":id,"projectId":alias,"kind":"checkout","state":"creating","parameters":parameters,"events":[],"engineReceipt":info});
            if let Some(call) = domain {
                (call.authorize)()?;
                value["domainScope"] = json!(call.scope);
                value["continuedFrom"] = params
                    .as_object_mut()
                    .unwrap()
                    .remove("continuedFrom")
                    .unwrap_or(Value::Null);
            }
            if let Some(environment) = selected_environment {
                value["environment"] = environment;
                value["environmentRevision"] = json!(environment_revision);
            }
            persist_and_notify(host, &home, &mut value)?;
            params["requestId"] = json!(engine_id);
            let observed = request(
                host,
                &source_project.project_id,
                "areal/worktree/command",
                params,
            )
            .await?;
            let mut observed = checkout_result(observed, info, &id, &alias)?;
            observed.as_object_mut().unwrap().remove("parameters");
            value
                .as_object_mut()
                .unwrap()
                .extend(observed.as_object().unwrap().clone());
            initial_checkout(&mut value);
            persist_and_notify(host, &home, &mut value)?;
            Ok(value)
        }
        "worktreeCancel" => {
            let creation = required(&params, "worktreeRequestId")
                .or_else(|_| required(&params, "requestId"))?;
            let mut value = existing(creation)?;
            if !begin_cancel(&mut value) {
                return Ok(value);
            }
            if setup_unsettled(&value) {
                return cancel_setup(host, source, &home, value, &id).await;
            }
            persist_and_notify(host, &home, &mut value)?;
            Ok(value)
        }
        "worktreeOpen" => {
            let creation = required(&params, "worktreeRequestId")
                .or_else(|_| required(&params, "requestId"))?;
            let mut value = existing(creation)?;
            if value["state"] == "ready" {
                return Ok(
                    json!({"projectId":alias,"threadId":value["threadId"],"root":value["record"]["directory"]}),
                );
            }
            ensure!(value["state"] == "created", "SUBMISSION_UNKNOWN");
            let target = register_target(host, source, &alias, &home, &mut value, &id).await?;
            let root = PathBuf::from(required(&target, "root")?);
            let mut binding = json!({"requestId":creation,"cwd":root,"dynamicTools":[]});
            if let Some(profile) = params.get("agentProfile") {
                let reference: areal_protocol::desktop::VersionRef =
                    serde_json::from_value(profile.clone())?;
                binding["agentProfile"] = serde_json::to_value(reference)?;
            }
            let result = bind_thread_target(host, source, &alias, creation, binding).await?;
            let mut finished = existing(creation)?;
            if finished["state"] != "ready" {
                return Ok(finished);
            }
            finished["parameters"] = json!({});
            persist_and_notify(host, &home, &mut finished)?;
            Ok(
                json!({"projectId":alias,"root":root,"threadId":result["threadId"],"requestId":creation}),
            )
        }

        "worktreeDelete" => {
            const UNCONFIRMED_DELETION: &str = "SUBMISSION_UNKNOWN";
            let creation = required(&params, "worktreeRequestId")?.to_owned();
            let mut value = existing(&creation)?;
            if value["deleted"] == true {
                return Ok(value);
            }
            ensure!(
                value["usesSource"] != true && value["executionProjectId"] != value["projectId"],
                "cannot delete source workspace"
            );
            if let Some(original) = value.get("deletion")
                && (original["requestId"] == id
                    || matches!(original["status"].as_str(), Some("running" | "unknown")))
            {
                return Ok(value);
            }
            ensure!(
                !host.swarm_protects_delete(&creation, params["automatic"] == true)?,
                "worktree belongs to an open Swarm"
            );
            ensure!(
                !setup_unsettled(&value)
                    && !matches!(
                        value["cleanup"]["status"].as_str(),
                        Some("running" | "unknown")
                    ),
                "worktree process unconfirmed"
            );
            let path = Path::new(required(&value["record"], "directory")?).to_owned();
            let _tree = host
                .gateway
                .workbench
                .workspace_ops
                .claim_worktrees(&[&path])?;
            if let Some(call) = domain {
                (call.authorize)()?;
            }
            if let Some(execution) = value["executionProjectId"].as_str() {
                let execution = project(host, source, execution)?;
                // Establish the management connection before closing admission.
                request(
                    host,
                    &execution.project_id,
                    "areal/server/status",
                    json!({}),
                )
                .await?;
            }
            ensure!(
                !host.swarm_protects_delete(&creation, params["automatic"] == true)?,
                "worktree belongs to an open Swarm"
            );
            let mut info = db::evidence(&host.home, &home, &value)?;
            let engine_id = info["engineId"].as_str().unwrap_or(&creation).to_owned();
            value["deletion"] = json!({"requestId":id,"status":"running","blockers":[],"stopRequestId":stable_id(&format!("{id}:stop"))});
            persist_and_notify(host, &home, &mut value)?;
            let mut dispatched = false;
            let outcome = async {
                let observed=request(host,&source_project.project_id,"areal/worktree/read",json!({"operation":"worktreeInspect","requestId":engine_id,"legacyOperation":value,"allowDirty":domain.is_some()})).await?;
                ensure!(observed["record"]["directory"]==value["record"]["directory"] && observed["record"]["branch"]==value["record"]["branch"],"worktree identity changed");
                info["deleteHead"]=observed["deleteHead"].clone();
                value["record"]["gitDir"]=observed["record"]["gitDir"].clone();
                value["engineReceipt"]=info.clone();
                persist_and_notify(host,&home,&mut value)?;
                // Refuse unsnapshottable work before cleanup scripts can erase
                // files or IfIdle suppresses the execution project's connection.
                let mut saved = None;
                if let Some(execution_alias) = value["executionProjectId"].as_str().map(str::to_owned) {
                    let execution = project(host, source, &execution_alias)?;
                    let status = request(
                        host,
                        &execution.project_id,
                        "areal/server/status",
                        json!({}),
                    )
                    .await?;
                    for key in [
                        "activeTurns",
                        "resources",
                        "unresolvedTools",
                        "activeGoals",
                        "compactions",
                        "workgroups",
                    ] {
                        ensure!(
                            status[key].as_array().is_some_and(Vec::is_empty),
                            "worktree has active or unconfirmed resources"
                        );
                    }
                    ensure!(
                        status["activeTasks"] == 0 && status["pendingQueueItems"] == 0,
                        "worktree has active tasks or queued messages"
                    );
                    let (_, journal) = host.journal.native_snapshot(&execution.project_id).await?;
                    ensure!(
                        journal["pending"].as_array().is_some_and(Vec::is_empty),
                        "worktree has unconfirmed submissions"
                    );
                    let mut after = Value::Null;
                    for page in 0..1000 {
                        let mut args = json!({"limit":100});
                        if !after.is_null() {
                            args["after"] = after.clone();
                        }
                        let tasks =
                            request(host, &execution.project_id, "areal/task/list", args).await?;
                        ensure!(
                            tasks["data"].as_array().is_some_and(|rows| rows.iter().all(
                                |task| matches!(
                                    task.get("status")
                                        .or_else(|| task.get("state"))
                                        .and_then(Value::as_str),
                                    Some("completed" | "cancelled" | "failed")
                                )
                            )),
                            "worktree has unfinished tasks"
                        );
                        let next = tasks
                            .get("nextCursor")
                            .context("task pagination unavailable")?;
                        if next.is_null() {
                            break;
                        }
                        ensure!(*next != after && page < 999, "incomplete task catalog");
                        after = next.clone();
                    }
                    if let Some(call) = domain {
                        saved = Some(call.checkpoint(host, &mut value, &info, &source_project.workspace).await?);
                    }
                    let cleanup = platform_script(&value["environment"]["cleanup"])?;
                    if !cleanup.is_empty() && domain.is_some(){
                        (domain.context("missing owner")?.authorize)()?;
                        domain::cleanup(host,&home,&mut value,&cleanup,&id).await?;
                        // Retain the pre-cleanup snapshot as well as any new files.
                        saved = Some(domain.context("missing owner")?.checkpoint(host, &mut value, &info, &source_project.workspace).await?);
                    } else if !cleanup.is_empty() {
                        let attempt = environment_attempt(
                            host,
                            source,
                            &home,
                            &mut value,
                            "cleanup",
                            &cleanup,
                            None,
                            &stable_id(&format!("{id}:cleanup")),
                            false,
                        )
                        .await?;
                        ensure!(
                            attempt["status"] == "succeeded",
                            "worktree cleanup remains unconfirmed"
                        );
                    }
                    let status_after = request(
                        host,
                        &execution.project_id,
                        "areal/server/status",
                        json!({}),
                    )
                    .await?;
                    for key in [
                        "activeTurns",
                        "resources",
                        "unresolvedTools",
                        "activeGoals",
                        "compactions",
                        "workgroups",
                    ] {
                        ensure!(
                            status_after[key].as_array().is_some_and(Vec::is_empty),
                            "worktree has active or unconfirmed resources after cleanup"
                        );
                    }
                    ensure!(
                        status_after["activeTasks"] == 0 && status_after["pendingQueueItems"] == 0,
                        "worktree has tasks or queued messages after cleanup"
                    );
                    let service = host
                        .slots
                        .borrow()
                        .get(&execution.project_id)
                        .and_then(|slot| slot.service.clone())
                        .context("RESOURCE_UNAVAILABLE")?;
                    let stop_id = stable_id(&format!("{id}:stop"));
                    let mut target = json!({"projectId":execution_alias,"serviceId":service.identity.service_id,"generation":service.identity.generation,"dataDir":execution.data_dir,"requestId":stop_id,"phase":"acceptedPending"});
                    dispatched = true;
                    let operation = host
                        .stop_project(super::Stop {
                            request_id: stop_id.clone(),
                            expected_generation: host.identity.generation.clone(),
                            strategy: crate::StopStrategy::IfIdle,
                            suppress_scheduling: true,
                            project_id: Some(execution.project_id.clone()),
                            service_generation: Some(service.identity.generation),
                        })
                        .await?;
                    dispatched = false;
                    ensure!(operation["projectId"] == execution.project_id, "LIFECYCLE_RECEIPT_INVALID");
                    super::workbench_lifecycle::host_receipt(&mut target, &operation, false)?;
                    let receipt = deletion_stop_receipt(&stop_id, &host.identity.generation, &host.home, target)?;
                    value["deletion"]["stopReceipt"] = receipt.clone();
                    persist_and_notify(host, &home, &mut value)?;
                    ensure!(
                        receipt["phase"] == "completed",
                        "worktree Core stop remains unconfirmed"
                    );
                }
                ensure!(!host.swarm_protects_delete(&creation, params["automatic"] == true)?,"worktree belongs to an open Swarm");
                lifecycle::stopped(host,&value)?;
                if let Some(call)=domain{
                    let snapshot = match saved {
                        Some(snapshot) => snapshot,
                        None => call.checkpoint(host, &mut value, &info, &source_project.workspace).await?,
                    };
                    return call.discard(host,&mut value,&mut info,&source_project.workspace,snapshot,&mut dispatched).await;
                }
                info["removing"]=json!(id);
                value["engineReceipt"]=info.clone();
                persist_and_notify(host,&home,&mut value)?;
                params.as_object_mut().unwrap().remove("sourceId");
                params["worktreeRequestId"]=json!(engine_id);
                params["legacyOperation"] = value.clone();
                dispatched = true;
                let observed = request(
                    host,
                    &source_project.project_id,
                    "areal/worktree/command",
                    params,
                )
                .await?;
                ensure!(
                    observed["deleted"] == true
                        && observed["deletion"]["requestId"] == id
                        && observed["deletion"]["status"] == "succeeded",
                    UNCONFIRMED_DELETION
                );
                dispatched = false;
                for key in ["deleted", "deletedAt"] {
                    if let Some(field) = observed.get(key) {
                        value[key] = field.clone();
                    }
                }
                if let Some(deletion) = observed["deletion"].as_object() {
                    value["deletion"]
                        .as_object_mut()
                        .unwrap()
                        .extend(deletion.clone());
                }
                if value["deletion"]["result"].is_object(){value["deletion"]["result"]["creationId"]=json!(creation);}
                Ok::<(), anyhow::Error>(())
            }
            .await;
            if let Err(error) = outcome {
                let uncertain = dispatched
                    || value["cleanup"]["status"] == "unknown"
                    || value["deletion"]["stopReceipt"]
                        .get("phase")
                        .is_some_and(|state| state != "completed")
                    || error.to_string().contains(UNCONFIRMED_DELETION);
                value["deletion"]["status"] = json!(if uncertain { "unknown" } else { "blocked" });
                value["deletion"]["blockers"] = json!([error.to_string()]);
            }
            persist_and_notify(host, &home, &mut value)?;
            if value["deleted"] == true {
                let _ = lifecycle::finish_branch(&host.home, &home, &value).await;
            }
            Ok(value)
        }
        "worktreeAction" => {
            let creation = required(&params, "worktreeRequestId")?;
            let mut value = existing(creation)?;
            ensure!(
                value["state"] == "ready" && value["deleted"] != true,
                "worktree environment unavailable"
            );
            let action = required(&params, "actionId")?;
            let definition = value["environment"]["actions"]
                .as_array()
                .context("environment actions unavailable")?
                .iter()
                .find(|item| item["id"] == action)
                .context("environment action unavailable")?
                .clone();
            let script = platform_script(&definition["script"])?;
            ensure!(
                !script.is_empty(),
                "environment action unavailable on this platform"
            );
            environment_attempt(
                host,
                source,
                &home,
                &mut value,
                "actions",
                &script,
                Some(action),
                &id,
                false,
            )
            .await
        }
        _ => anyhow::bail!("unsupported worktree operation"),
    }
}

fn preference_change(state: &mut Value, params: &Value) -> Result<()> {
    if !state["settings"].is_object() {
        state["settings"] = json!({});
    }
    match required(params, "operation")? {
        "worktreeSettings" => {
            let revision = state["settings"]["worktreeRevision"].as_u64().unwrap_or(0);
            ensure!(
                params
                    .get("expectedRevision")
                    .is_none_or(|value| value.as_u64() == Some(revision)),
                "settings revision conflict"
            );
            let root = match params.get("worktreeRoot") {
                Some(value) => value.as_str().context("invalid worktree root")?,
                None => state["settings"]["worktrees"]["worktreeRoot"]
                    .as_str()
                    .unwrap_or(""),
            };
            ensure!(
                root.is_empty()
                    || (Path::new(root).is_absolute()
                        && !Path::new(root).components().any(|part| matches!(
                            part,
                            std::path::Component::ParentDir | std::path::Component::CurDir
                        ))),
                "invalid worktree root"
            );
            if !root.is_empty() {
                safe_parents(Path::new(root))?;
            }
            let prefix = required(params, "branchPrefix")?;
            ensure!(
                prefix.len() <= 120
                    && !prefix.starts_with('-')
                    && !prefix.contains("..")
                    && !prefix.ends_with('/')
                    && !prefix.contains("//")
                    && prefix
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/')),
                "invalid branch prefix"
            );
            let mut next = settings(state);
            for key in [
                "worktreeRoot",
                "branchPrefix",
                "fetchBeforeCreate",
                "autoCleanup",
                "keepCount",
            ] {
                if let Some(value) = params.get(key) {
                    next[key] = value.clone();
                }
            }
            ensure!(
                next["fetchBeforeCreate"].is_boolean()
                    && next["autoCleanup"].is_boolean()
                    && next["keepCount"]
                        .as_u64()
                        .is_some_and(|n| (1..=1000).contains(&n)),
                "invalid worktree settings"
            );
            state["settings"]["worktrees"] = next;
            state["settings"]["worktreeRevision"] = json!(revision + 1);
        }
        "worktreeEnvironmentSave" | "worktreeEnvironmentDelete" => {
            let id = required(params, "projectId")?;
            if !state["projects"].is_object() {
                state["projects"] = json!({});
            }
            if !state["projects"][id].is_object() {
                state["projects"][id] = json!({});
            }
            let meta = &mut state["projects"][id];
            let revision = meta["worktreeEnvironmentRevision"].as_u64().unwrap_or(0);
            ensure!(
                params["expectedRevision"].as_u64() == Some(revision),
                "environment revision conflict"
            );
            let remove = params["operation"] == "worktreeEnvironmentDelete";
            let environment = &params["environment"];
            let environment_id = if remove {
                required(params, "environmentId")?
            } else {
                required(environment, "id")?
            };
            if !remove {
                required(environment, "name")?;
                for key in ["setup", "cleanup"] {
                    validate_script(&environment[key])?;
                }
                let actions = environment["actions"]
                    .as_array()
                    .context("invalid environment actions")?;
                ensure!(actions.len() <= 100, "too many environment actions");
                let mut ids = BTreeSet::new();
                for action in actions {
                    ensure!(ids.insert(required(action, "id")?), "duplicate action id");
                    required(action, "name")?;
                    validate_script(&action["script"])?;
                }
            }
            let mut environments = meta["worktreeEnvironments"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            environments.retain(|row| row["id"] != environment_id);
            if !remove {
                environments.push(environment.clone());
            }
            meta["worktreeEnvironments"] = json!(environments);
            meta["worktreeEnvironmentRevision"] = json!(revision + 1);
        }
        _ => anyhow::bail!("INVALID_PARAMS"),
    }
    Ok(())
}
fn validate_script(value: &Value) -> Result<()> {
    let object = value.as_object().context("invalid environment script")?;
    ensure!(
        object
            .keys()
            .all(|key| matches!(key.as_str(), "default" | "macos" | "linux"))
            && value["default"].is_string(),
        "invalid environment script"
    );
    ensure!(
        object.values().all(|value| value
            .as_str()
            .is_some_and(|text| text.len() <= 65536 && !text.contains('\0'))),
        "invalid environment script"
    );
    Ok(())
}

fn deletion_stop_receipt(
    request: &str,
    host_generation: &str,
    home: &Path,
    target: Value,
) -> Result<Value> {
    // 保留已落盘的回执字段，代次来自实际签发停止回执的 Host。
    let value = json!({"version":1,"requestId":request,"desktopGeneration":host_generation,"kind":"stopProject","mode":"ifIdle","targets":[target.clone()],"phase":target["phase"],"desktopExit":"notRequested","sharedHost":true,"harnessHome":home});
    serde_json::from_value::<areal_protocol::host::WorkbenchLifecycleReceipt>(value.clone())
        .context("LIFECYCLE_RECEIPT_INVALID")?;
    Ok(value)
}

pub(super) fn platform_script(value: &Value) -> Result<String> {
    if value.is_null() {
        return Ok(String::new());
    }
    validate_script(value)?;
    let platform = if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    };
    Ok(value[platform]
        .as_str()
        .filter(|script| !script.trim().is_empty())
        .or_else(|| {
            value["default"]
                .as_str()
                .filter(|script| !script.trim().is_empty())
        })
        .unwrap_or_default()
        .to_owned())
}
fn attempt_slot<'a>(value: &'a mut Value, slot: &str, id: &str) -> &'a mut Value {
    if slot == "actions" {
        if !value["actions"].is_object() {
            value["actions"] = json!({});
        }
        &mut value["actions"][id]
    } else {
        &mut value[slot]
    }
}
#[expect(
    clippy::too_many_arguments,
    reason = "环境脚本按工作目录、操作身份和只读观察模式执行"
)]
async fn environment_attempt(
    host: &Rc<Host>,
    source: &str,
    home: &Path,
    value: &mut Value,
    slot: &str,
    script: &str,
    action: Option<&str>,
    id: &str,
    observe_only: bool,
) -> Result<Value> {
    let execution_alias = required(value, "executionProjectId")?.to_owned();
    let thread = required(value, "threadId")?.to_owned();
    let execution = project(host, source, &execution_alias)?;
    let mut attempt = attempt_slot(value, slot, id).clone();
    if matches!(
        attempt["status"].as_str(),
        Some("succeeded" | "failed" | "cancelled")
    ) {
        return Ok(attempt);
    }
    if !attempt.is_object() {
        ensure!(!observe_only, "SUBMISSION_UNKNOWN");
        attempt = json!({"requestId":id,"kind":if slot=="actions"{"action"}else{slot},"script":script,"status":"running","startedAt":timestamp(),"timeoutMs":600000,"output":""});
        if let Some(action) = action {
            attempt["actionId"] = json!(action);
        }
        *attempt_slot(value, slot, id) = attempt.clone();
        persist_and_notify(host, home, value)?;
        let source_project = project(host, source, required(value, "projectId")?)?;
        let argv = json!([
            "/usr/bin/env",
            format!(
                "AREAL_WORKTREE_PATH={}",
                required(&value["record"], "directory")?
            ),
            format!("AREAL_PROJECT_PATH={}", source_project.workspace.display()),
            format!(
                "AREAL_WORKTREE_BRANCH={}",
                required(&value["record"], "branch")?
            ),
            "/bin/sh",
            "-c",
            script
        ]);
        match request(host,&execution.project_id,"areal/process/start",json!({"requestId":id,"threadId":thread,"lifetime":"thread","cwd":execution.workspace,"argv":argv,"timeoutMs":600000})).await {
            Ok(receipt)=>{attempt["processId"]=receipt["id"].clone();attempt["receipt"]=receipt;},
            Err(error)=>{
                if let Some(failure) = error.downcast_ref::<crate::server::schedule_connection::RpcFailure>().filter(|failure| matches!(failure.0["data"]["outcome"]["kind"].as_str(), Some("rejected" | "noMutation"))) {
                    attempt["status"]=json!("failed");
                    attempt["admissionState"]=json!("rejected");
                    attempt["error"]=failure.0.clone();
                    attempt["finishedAt"]=json!(timestamp());
                    *attempt_slot(value, slot, id)=attempt.clone();
                    if slot == "setup" { event(value,"failed"); }
                    persist_and_notify(host, home,value)?;
                    host.changed();
                    return Ok(attempt);
                }
                if let Some(failure) = error.downcast_ref::<crate::server::schedule_connection::RpcFailure>() {
                    attempt["error"] = failure.0.clone();
                }
                attempt["status"]=json!("unknown");attempt["message"]=json!(error.to_string());
            },
        }
        *attempt_slot(value, slot, id) = attempt.clone();
        persist_and_notify(host, home, value)?;
    }
    if attempt["processId"].as_str().is_none() {
        let receipts = request(
            host,
            &execution.project_id,
            "areal/request/read",
            json!({"threadId":thread,"requestId":id}),
        )
        .await?;
        if let Some(receipt) = receipt_result(&receipts, id, "areal/process/start", Some(&thread))
            && receipt["id"].is_string()
        {
            attempt["processId"] = receipt["id"].clone();
            attempt["receipt"] = receipt;
            attempt["status"] = json!("running");
        }
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(615000);
    if let Some(process) = attempt["processId"].as_str().map(str::to_owned) {
        loop {
            let target = json!({"threadId":thread,"id":process});
            let observed = request(
                host,
                &execution.project_id,
                "areal/process/get",
                target.clone(),
            )
            .await?;
            let output=request(host,&execution.project_id,"areal/process/read",json!({"threadId":thread,"id":process,"after":attempt.get("cursor"),"maxBytes":65536,"waitMs":0})).await?;
            let mut text = attempt["output"].as_str().unwrap_or_default().to_owned();
            if let Some(chunks) = output["chunks"].as_array() {
                use base64::Engine;
                for chunk in chunks {
                    if let Some(bytes) = chunk["dataBase64"].as_str() {
                        text.push_str(&String::from_utf8_lossy(
                            &base64::engine::general_purpose::STANDARD.decode(bytes)?,
                        ));
                    }
                }
            }
            let truncated = text.len() > 65536;
            if truncated {
                let mut start = text.len() - 65536;
                while !text.is_char_boundary(start) {
                    start += 1;
                }
                text = text[start..].to_owned();
            }
            attempt["output"] = json!(text);
            attempt["cursor"] = output["nextCursor"].clone();
            attempt["outputTruncated"] = json!(
                attempt["outputTruncated"] == true
                    || truncated
                    || output["gap"] == true
                    || output["truncated"] == true
            );
            attempt["runtime"] = observed["runtime"].clone();
            attempt["managed"] = observed["process"].clone();
            if observed["runtime"]["state"] == "exited"
                && observed["runtime"]["cleanupConfirmed"] == true
            {
                if !observe_only && observed["process"]["cleanupConfirmed"] != true {
                    let close = stable_id(&format!("{id}:close"));
                    attempt["closeRequestId"] = json!(close);
                    *attempt_slot(value, slot, id) = attempt.clone();
                    persist_and_notify(host, home, value)?;
                    let _ = request(
                        host,
                        &execution.project_id,
                        "areal/process/terminate",
                        json!({"threadId":thread,"id":process,"requestId":close}),
                    )
                    .await;
                    let closed =
                        request(host, &execution.project_id, "areal/process/get", target).await?;
                    attempt["managed"] = closed["process"].clone();
                }
                attempt["status"] = json!(if attempt["managed"]["cleanupConfirmed"] != true {
                    "unknown"
                } else if value["intent"] == "cancel" && slot == "setup" {
                    "cancelled"
                } else if observed["runtime"]["exitCode"] == 0
                    && observed["runtime"]["stopReason"].is_null()
                {
                    "succeeded"
                } else {
                    "failed"
                });
                attempt["finishedAt"] = json!(timestamp());
                attempt["exitCode"] = observed["runtime"]["exitCode"].clone();
            } else if observed["runtime"]["state"] == "unknown"
                || observed["process"]["state"] == "unknown"
            {
                attempt["status"] = json!("unknown");
            }
            *attempt_slot(value, slot, id) = attempt.clone();
            if slot == "setup"
                && matches!(
                    attempt["status"].as_str(),
                    Some("succeeded" | "failed" | "cancelled")
                )
            {
                event(
                    value,
                    if attempt["status"] == "succeeded" {
                        "ready"
                    } else if attempt["status"] == "cancelled" {
                        "cancelled"
                    } else {
                        "failed"
                    },
                );
            }
            persist_and_notify(host, home, value)?;
            host.changed();
            if slot == "setup" && attempt["status"] == "succeeded" {
                host.gateway
                    .workbench
                    .schedule_worktree_cleanup(host, source);
            }
            if observe_only
                || matches!(
                    attempt["status"].as_str(),
                    Some("succeeded" | "failed" | "cancelled" | "unknown")
                )
            {
                break;
            }
            if std::time::Instant::now() >= deadline {
                attempt["status"] = json!("unknown");
                attempt["message"] = json!("环境脚本超时后的清理结果尚未确认");
                *attempt_slot(value, slot, id) = attempt.clone();
                persist_and_notify(host, home, value)?;
                break;
            }
            request(
                host,
                &execution.project_id,
                "areal/process/wait",
                json!({"threadId":thread,"id":process,"timeoutMs":30000}),
            )
            .await?;
        }
    }
    Ok(attempt)
}

async fn register_target(
    host: &Rc<Host>,
    source: &str,
    alias: &str,
    home: &Path,
    value: &mut Value,
    id: &str,
) -> Result<Value> {
    let source_project = project(host, source, alias)?;
    let creation = required(value, "requestId")?.to_owned();
    let root = PathBuf::from(
        required(&value["record"], "cwd").or_else(|_| required(&value["record"], "directory"))?,
    )
    .canonicalize()?;
    let _tree = host.gateway.workbench.workspace_ops.claim_tree(
        value["record"]["directory"]
            .as_str()
            .map(Path::new)
            .unwrap_or(&root),
    )?;
    ensure!(
        value["deleted"] != true
            && !matches!(
                value["deletion"]["status"].as_str(),
                Some("running" | "unknown")
            ),
        "worktree unavailable"
    );
    let execution_alias = storage::digest(root.to_string_lossy().as_bytes())[..24].to_owned();
    let execution_id = if source == "host" {
        stable_id(&format!("host:{execution_alias}"))
    } else {
        stable_id(&format!("{source}:{execution_alias}"))
    };
    let data_dir = if source == "host" || host.registry.native_owner()?.as_deref() == Some(source) {
        super::project_inputs::directory(host, &execution_id).join("state")
    } else {
        home.join(&execution_alias).join("state")
    };
    let registration = ProjectRegistration {
        project_id: execution_id.clone(),
        workspace: root.clone(),
        data_dir,
        source: match &source_project.source {
            ProjectSource::Gui { .. }
                if host.registry.native_owner()?.as_deref() == Some(source) =>
            {
                ProjectSource::Cli
            }
            ProjectSource::Gui { profile, .. } => ProjectSource::Gui {
                profile: profile.clone(),
                legacy_project_id: execution_alias.clone(),
            },
            ProjectSource::InternalGlobal { .. } => anyhow::bail!("reserved schedule workspace"),
            ProjectSource::Cli => ProjectSource::Cli,
        },
        default_binding: !host.slots.borrow().values().any(|slot| {
            slot.registration.workspace == root
                && slot.registration.project_id != execution_id
                && slot.registration.default_binding
        }),
    };
    let saved_alias =
        if source == "host" || host.registry.native_owner()?.as_deref() == Some(source) {
            execution_id.as_str()
        } else {
            execution_alias.as_str()
        };
    Isolation::load(host, source)?.check(saved_alias)?;
    let check_target = |rows: &[Value]| -> Result<bool> {
        let Some(existing) = rows.iter().find(|row| row["id"] == saved_alias) else {
            return Ok(false);
        };
        ensure!(
            existing["root"] == root.to_string_lossy().as_ref()
                && existing["logicalProjectId"] == alias,
            "worktree directory belongs to another logical project"
        );
        Ok(existing["worktreeRequestId"] == creation)
    };
    check_target(&saved_projects(home)?)?;
    let target_data = registration.data_dir.clone();
    host.register(Register {
        bind_existing: false,
        request_id: stable_id(&format!("{source}:register:{execution_alias}")),
        expected_generation: host.identity.generation.clone(),
        registration,
    })
    .await?;
    let template_path = host
        .home
        .join("host/launch")
        .join(storage::digest(source_project.project_id.as_bytes()))
        .join("inputs.json");
    let launch: LaunchInputs = storage::read(&template_path)?;
    let scope = super::project_inputs::resource_scope(
        host,
        &host.slots.borrow()[&execution_id].registration,
        home,
        &execution_alias,
    );
    let mut launch = target_launch_inputs(launch, &root, &target_data, home, &scope)?;
    if launch.schedule_preparation.is_some() {
        let registration = host.slots.borrow()[&execution_id].registration.clone();
        let resources = crate::schedule_resources::materialize(&host.home, &registration, &launch)?;
        launch.deployment_path = Some(resources.deployment_path.clone());
        launch.options.desktop_config = Some(resources.deployment_path);
    }
    let credentials = host
        .slots
        .borrow()
        .get(&source_project.project_id)
        .map(|slot| slot.credentials.clone())
        .unwrap_or_default();
    host.ensure(Ensure {
        no_auto_restart: false,
        resume_scheduling: false,
        request_id: stable_id(&format!("{id}:ensure")),
        expected_generation: host.identity.generation.clone(),
        project_id: execution_id.clone(),
        launch_inputs: Some(launch),
        credentials,
    })
    .await?;
    let mut projects = load_projects(home)?;
    // 跨过注册和启动的等待后，按最新目录复核归属，幂等重试不改写目录。
    if !check_target(&projects.rows)? {
        if let Some(row) = projects
            .rows
            .iter_mut()
            .find(|row| row["id"] == saved_alias)
        {
            row["logicalProjectId"] = json!(alias);
            row["worktreeRequestId"] = json!(creation);
        } else {
            projects.rows.push(json!({"id":saved_alias,"root":root,"logicalProjectId":alias,"worktreeRequestId":creation}));
        }
        projects.save(home)?;
    }
    open_record(value, saved_alias);
    freeze_prepared_core(host, source, &execution_id, value)?;
    persist_and_notify(host, home, value)?;

    Ok(prepared_projection(
        value,
        json!({"projectId":execution_id,"alias":saved_alias,"root":root,"requestId":creation}),
    ))
}

fn target_launch_inputs(
    mut launch: LaunchInputs,
    root: &Path,
    target_data: &Path,
    home: &Path,
    alias: &str,
) -> Result<LaunchInputs> {
    launch.workspace = root.to_owned();
    launch.cwd = root.to_owned();
    launch.options.workspace = Some(root.to_owned());
    launch.options.data_dir = Some(target_data.to_owned());
    launch.options.scratch = Some(
        target_data
            .parent()
            .context("target state parent missing")?
            .join("scratch"),
    );
    storage::private_dir(
        launch
            .options
            .scratch
            .as_ref()
            .context("target scratch missing")?,
    )?;
    // 调度准备也是 Host 共享连接的合同；只重绑项目资源，不丢弃可信的来源配置。
    if let Some(crate::SchedulePreparation::Managed {
        project_managed_skills_root,
        project_resource_scope,
        ..
    }) = &mut launch.schedule_preparation
    {
        *project_managed_skills_root = home.join("resources").join(alias).join("skills");
        *project_resource_scope = alias.to_owned();
    }
    Ok(launch)
}

fn creation_owner(host: &Host, source: &str) -> Result<Value> {
    if source == "host" {
        return Ok(Value::Null);
    }
    ensure!(
        host.gateway.workbench.active_source().as_deref() == Some(source),
        "RESYNC_REQUIRED"
    );
    Ok(
        json!({"hostId":host.identity.host_id,"generation":host.identity.generation,"sourceId":source}),
    )
}

fn freeze_prepared_core(
    host: &Rc<Host>,
    source: &str,
    execution: &str,
    value: &mut Value,
) -> Result<()> {
    let scope = host
        .schedules
        .connections
        .shared_identity(host, execution)?;
    let backend = creation_owner(host, source)?;
    let inputs = super::schedule_connection::inputs(host, execution)?;
    let resources = prepared_resources(&inputs)?;
    let binding = json!({"projectId":execution,"instanceId":scope.0,"generation":scope.1,"connectionId":scope.2,"backend":backend,
        "resourceProfile":resources["profile"],"resourceFingerprint":resources["fingerprint"]});
    if let Some(original) = value.get("preparedCore") {
        ensure!(*original == binding, "RESYNC_REQUIRED");
    } else {
        value["preparedCore"] = binding;
    }
    Ok(())
}
fn prepared_resources(inputs: &LaunchInputs) -> Result<Value> {
    let profile = crate::launch::remote_profile(inputs)?;
    let fingerprint = match &inputs.schedule_preparation {
        Some(crate::SchedulePreparation::Managed { .. }) => profile
            .as_ref()
            .context("saved managed resource profile missing")?
            .revision
            .clone(),
        _ => "external".to_owned(),
    };
    Ok(json!({"profile":profile,"fingerprint":fingerprint}))
}
fn prepared_projection(value: &Value, mut result: Value) -> Value {
    for field in ["resourceProfile", "resourceFingerprint"] {
        if let Some(proof) = value["preparedCore"]
            .get(field)
            .filter(|proof| !proof.is_null())
        {
            result[field] = proof.clone();
        }
    }
    result
}
fn prepared_core(host: &Rc<Host>, source: &str, value: &Value) -> Result<(String, String, String)> {
    let expected = &value["preparedCore"];
    let execution = project(host, source, required(value, "executionProjectId")?)?;
    ensure!(
        expected["projectId"] == execution.project_id,
        "RESYNC_REQUIRED"
    );
    let scope = host
        .schedules
        .connections
        .shared_identity(host, &execution.project_id)?;
    ensure!(
        expected["instanceId"] == scope.0
            && expected["generation"] == scope.1
            && expected["connectionId"] == scope.2,
        "RESYNC_REQUIRED"
    );
    if source != "host" {
        ensure!(
            creation_owner(host, source)? == expected["backend"],
            "RESYNC_REQUIRED"
        );
    }
    Ok(scope)
}
fn thread_signature(request: &Value) -> Value {
    let mut signature = json!({});
    for key in [
        "worktree",
        "model",
        "parameters",
        "options",
        "profile",
        "browserEnabled",
    ] {
        if let Some(value) = request.get(key) {
            signature[key] = value.clone();
        }
    }
    // 仅持久化首条消息的 SHA-256 摘要，避免大块 MCP/引用内容在目录记录里重复膨胀超过 1 MiB 上限。
    if let Some(first) = request.get("firstMessage") {
        signature["firstMessageDigest"] = json!(storage::digest(
            &serde_json::to_vec(first).unwrap_or_default()
        ));
    }
    signature
}

fn compact_binding_params(core_params: &Value) -> Value {
    let mut compact = core_params.clone();
    if let Some(object) = compact.as_object_mut()
        && let Some(first_input) = object.remove("firstInput")
    {
        object.insert(
            "firstInputDigest".into(),
            json!(storage::digest(
                &serde_json::to_vec(&first_input).unwrap_or_default()
            )),
        );
    }
    compact
}

fn thread_checkout_params(logical: &str, id: &str, worktree: &Value) -> Result<Value> {
    let mut params =
        json!({"operation":"worktreeCreate","projectId":logical,"requestId":id,"source":"head"});
    // 旧 thread 准备把空可选字符串按 || undefined 省略；公共 Core create 仍严格校验显式值。
    for key in [
        "sourceRoot",
        "ref",
        "branch",
        "worktreeRoot",
        "environmentId",
    ] {
        if let Some(value) = worktree.get(key) {
            let text = value.as_str().context("INVALID_PARAMS")?;
            if !text.is_empty() {
                params[key] = value.clone();
            }
        }
    }
    if params.get("ref").is_some() {
        params["source"] = json!("branch");
    }
    Ok(params)
}
/// 准备归属与目录，不执行会话创建；首次准备先应用当前 Host 资源配置。
pub(super) async fn prepare_thread_target(
    host: &Rc<Host>,
    source: &str,
    logical: &str,
    input: Value,
) -> Result<Value> {
    host.admission()?;
    let isolation = Isolation::load(host, source)?;
    isolation.check(logical)?;
    let home = super::library_store::source_home(host, source)?;
    let id = uuid::Uuid::parse_str(required(&input, "requestId")?)?.to_string();
    let signature = thread_signature(&input);
    let prior = db::lookup(&host.home, &home, &id, logical)?;
    if prior.is_none() {
        let registration = project(host, source, logical)?;
        super::session_commands::ensure_project(host, &registration.project_id).await?;
        host.schedules
            .connections
            .refresh_gui(host, &registration.project_id)
            .await?;
    }
    let mut value = match prior {
        Some(value) => {
            ensure!(isolation.allows(&value), "RESOURCE_UNAVAILABLE");
            ensure!(
                value["kind"] == "thread" && value["parameters"] == signature,
                "COMMAND_CONFLICT"
            );
            ensure!(
                !matches!(
                    value["state"].as_str(),
                    Some("failed" | "cancelled" | "unknown" | "creating")
                ),
                "SUBMISSION_UNKNOWN"
            );
            value
        }
        None => {
            if input["worktree"]["mode"] == "worktree" {
                if input.get("firstMessage").is_some()
                    && let Some(env_id) = input["worktree"]["environmentId"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                {
                    let lib = library(&home)?;
                    let env = lib["projects"][logical]["worktreeEnvironments"]
                        .as_array()
                        .and_then(|rows| rows.iter().find(|row| row["id"] == env_id));
                    if let Some(env) = env {
                        ensure!(platform_script(&env["setup"])?.is_empty(), "INVALID_PARAMS");
                    }
                }
                let params = thread_checkout_params(logical, &id, &input["worktree"])?;
                let mut value = command(host, source, params).await?;
                ensure!(value["state"] == "created", "SUBMISSION_UNKNOWN");
                value["kind"] = json!("thread");
                value["createdAt"] = value["record"]["createdAt"].clone();
                value["parameters"] = signature.clone();
                value["intent"] = json!("continue");
                value["usesSource"] = json!(false);
                persist_and_notify(host, &home, &mut value)?;
                value
            } else {
                ensure!(
                    input["worktree"].get("environmentId").is_none(),
                    "environment scripts require an isolated worktree"
                );
                let mut value = json!({"kind":"thread","requestId":id,"projectId":logical,"parameters":signature,"state":"created","executionProjectId":logical,"usesSource":true,"intent":"continue","events":[],"createdAt":timestamp()});
                persist_and_notify(host, &home, &mut value)?;
                value
            }
        }
    };
    if matches!(value["state"].as_str(), Some("binding" | "settingUp")) {
        let observed = read_thread_target(host, source, logical, input.clone()).await?;
        ensure!(observed["state"] == "ready", "SUBMISSION_UNKNOWN");
        value = record(&host.home, &home, &id, logical)?;
    }
    if value["state"] == "ready" {
        let alias = required(&value, "executionProjectId")?;
        let execution = project(host, source, alias)?;
        return Ok(prepared_projection(
            &value,
            json!({"projectId":execution.project_id,"alias":alias,"root":execution.workspace,"requestId":id,"threadId":value["threadId"]}),
        ));
    }
    if value["usesSource"] == true {
        let registration = project(host, source, logical)?;
        let _ = request(
            host,
            &registration.project_id,
            "areal/server/status",
            json!({}),
        )
        .await?;
        freeze_prepared_core(host, source, &registration.project_id, &mut value)?;
        persist_and_notify(host, &home, &mut value)?;
        return Ok(prepared_projection(
            &value,
            json!({"projectId":registration.project_id,"alias":logical,"root":registration.workspace,"requestId":id}),
        ));
    }
    register_target(host, source, logical, &home, &mut value, &id).await
}
fn receipt_result(receipts: &Value, id: &str, method: &str, thread: Option<&str>) -> Option<Value> {
    let mut matches = receipts["data"].as_array()?.iter().filter(|row| {
        row["requestId"] == id
            && row["method"] == method
            && thread.is_none_or(|thread| row["threadId"] == thread)
    });
    let receipt = matches.next()?;
    if matches.next().is_some() {
        return None;
    }
    receipt
        .get("result")
        .or_else(|| receipt["response"].get("result"))
        .cloned()
}
pub(super) async fn bind_thread_target(
    host: &Rc<Host>,
    source: &str,
    logical: &str,
    id: &str,
    core_params: Value,
) -> Result<Value> {
    bind_thread_target_with_lease(host, source, logical, id, core_params, None, None).await
}

pub(super) async fn bind_thread_target_with_lease(
    host: &Rc<Host>,
    source: &str,
    logical: &str,
    id: &str,
    mut core_params: Value,
    browser_lease: Option<&str>,
    pending: Option<super::browser_service::PendingPageBind>,
) -> Result<Value> {
    let isolation = Isolation::load(host, source)?;
    isolation.check(logical)?;
    let home = super::library_store::source_home(host, source)?;
    let mut value = record(&host.home, &home, id, logical)?;
    ensure!(isolation.allows(&value), "RESOURCE_UNAVAILABLE");
    if value["state"] == "ready"
        || (value["state"] == "settingUp" && value["setup"]["generation"].is_string())
    {
        return Ok(json!({"threadId":value["threadId"],"requestId":id}));
    }
    ensure!(
        value["intent"] != "cancel" && value["deleted"] != true,
        "worktree creation cancelled"
    );
    let alias = required(&value, "executionProjectId")?.to_owned();
    let execution = project(host, source, &alias)?;
    ensure!(core_params["requestId"] == id, "INVALID_PARAMS");
    ensure!(
        core_params
            .get("cwd")
            .is_none_or(|cwd| cwd == execution.workspace.to_string_lossy().as_ref()),
        "worktree cwd changed"
    );
    core_params["cwd"] = json!(execution.workspace);
    let script = platform_script(&value["environment"]["setup"])?;
    let has_first_input =
        core_params.get("firstInput").is_some() || core_params.get("firstInputDigest").is_some();
    ensure!(!has_first_input || script.is_empty(), "INVALID_PARAMS");
    let recovered = value["state"] == "binding" || value["state"] == "settingUp";
    let compact_params = compact_binding_params(&core_params);
    if let Some(original) = value.get("bindingParams") {
        ensure!(*original == compact_params, "COMMAND_CONFLICT");
    }
    let reply = if recovered {
        let receipts = request(
            host,
            &execution.project_id,
            "areal/request/read",
            json!({"requestId":id}),
        )
        .await?;
        receipt_result(&receipts, id, "areal/thread/start", None).context("SUBMISSION_UNKNOWN")?
    } else {
        ensure!(value["state"] == "created", "SUBMISSION_UNKNOWN");
        host.admission()?;
        if let Some(candidate) = super::project_inputs::refresh_inputs(host, &execution).await? {
            ensure!(
                super::project_inputs::same_inputs(
                    &super::schedule_connection::inputs(host, &execution.project_id)?,
                    &candidate
                )?,
                "配置已变化，原创建请求已保留，请重新确认"
            );
        }
        let scope = prepared_core(host, source, &value)?;
        if let Some(lease) = browser_lease {
            let browser = host.schedules.connections.workbench_identity(
                host,
                &execution.project_id,
                lease,
            )?;
            ensure!(
                browser.0 == scope.0 && browser.1 == scope.1,
                "RESYNC_REQUIRED"
            );
        }
        value["bindingParams"] = compact_params;
        event(&mut value, "binding");
        persist_and_notify(host, &home, &mut value)?;
        let started = if let Some(lease) = browser_lease {
            let response = host
                .schedules
                .connections
                .workbench_request(
                    host,
                    &execution.project_id,
                    lease,
                    "areal/thread/start",
                    core_params,
                )
                .await?;
            if let Some(error) = response.get("error") {
                Err(crate::server::schedule_connection::RpcFailure(error.clone()).into())
            } else {
                response.get("result").cloned().context("INVALID_RESPONSE")
            }
        } else {
            host.schedules
                .connections
                .remote_request(
                    host,
                    &execution.project_id,
                    (&scope.0, &scope.1, &scope.2),
                    "areal/thread/start",
                    core_params,
                )
                .await
        };
        match started {
            Ok(reply) => reply,
            Err(error) => {
                if let Some(failure) = error
                    .downcast_ref::<crate::server::schedule_connection::RpcFailure>()
                    .filter(|failure| {
                        matches!(
                            failure.0["data"]["outcome"]["kind"].as_str(),
                            Some("rejected" | "noMutation")
                        )
                    })
                {
                    value["bindingAdmissionState"] = json!("rejected");
                    value["bindingError"] = failure.0.clone();
                    event(&mut value, "failed");
                    persist_and_notify(host, &home, &mut value)?;
                    host.changed();
                    return Ok(
                        json!({"state":"failed","admissionState":"rejected","error":failure.0,"requestId":id}),
                    );
                }
                return Err(error);
            }
        }
    };
    let thread = reply["thread"]["id"]
        .as_str()
        .or_else(|| reply["threadId"].as_str())
        .context("INVALID_RESPONSE")?
        .to_owned();
    if has_first_input {
        let turn = reply["turn"]["id"]
            .as_str()
            .or_else(|| reply["turnId"].as_str())
            .or_else(|| reply["result"]["turnId"].as_str())
            .filter(|id| !id.is_empty())
            .context("INVALID_RESPONSE")?
            .to_owned();
        value["turnId"] = json!(turn);
    }
    let mut config_revision = reply["thread"]["desktop"]["configuration"]["revision"]
        .as_u64()
        .or_else(|| reply["configRevision"].as_u64())
        .or_else(|| reply["result"]["configRevision"].as_u64())
        .or_else(|| value["configRevision"].as_u64());
    if recovered && config_revision.is_none() {
        // 丢失 start 响应后经 areal/request/read 恢复时，若回执仅含 threadId/turnId，
        // 从权威 thread/read 补回 configuration.revision；拉取失败或缺失时保持可重试状态，绝不无 revision 封口。
        let caps = super::session_commands::core_capabilities(host, &execution.project_id).await?;
        if super::session_commands::has_method(&caps, "thread/read") {
            let read = request(
                host,
                &execution.project_id,
                "thread/read",
                json!({"threadId": thread, "includeTurns": false}),
            )
            .await?;
            config_revision = Some(
                read["thread"]["desktop"]["configuration"]["revision"]
                    .as_u64()
                    .context("INVALID_RESPONSE")?,
            );
        }
    }
    if let Some(revision) = config_revision {
        value["configRevision"] = json!(revision);
    }
    // 在可能失败的 setup 之前记录 Core 创建事实，读取旧回执不能为旧线程授予新视图。
    if !recovered && let Some(pending) = pending {
        pending.commit(&host.browsers().router, &thread, browser_lease);
    }
    value["threadId"] = json!(thread);
    const UNCONFIRMED_SETUP: &str = "SUBMISSION_UNKNOWN";
    if script.is_empty() {
        event(&mut value, "ready");
        persist_and_notify(host, &home, &mut value)?;
    } else if source == "host" && host.swarm_owns_checkout(id, &alias)? {
        ensure!(!recovered, UNCONFIRMED_SETUP);
        domain::start_setup("swarm", id, host, &home, &mut value, script)?;
        return Ok(json!({"threadId":thread,"requestId":id,"state":"settingUp"}));
    } else {
        if recovered && value.get("setup").is_none() {
            event(&mut value, "unknown");
            persist_and_notify(host, &home, &mut value)?;
            anyhow::bail!(UNCONFIRMED_SETUP);
        }
        event(&mut value, "settingUp");
        persist_and_notify(host, &home, &mut value)?;
        let attempt = environment_attempt(
            host,
            source,
            &home,
            &mut value,
            "setup",
            &script,
            None,
            &stable_id(&format!("{id}:setup")),
            recovered,
        )
        .await?;
        if matches!(attempt["status"].as_str(), Some("failed" | "cancelled")) {
            return Ok(
                json!({"threadId":thread,"requestId":id,"state":value["state"],"setup":attempt}),
            );
        }
        ensure!(
            attempt["status"] == "succeeded",
            "worktree setup remains unconfirmed"
        );
    }
    host.changed();
    host.gateway
        .workbench
        .schedule_worktree_cleanup(host, source);
    Ok(json!({"threadId":thread,"requestId":id}))
}

pub(super) async fn read_thread_target(
    host: &Rc<Host>,
    source: &str,
    logical: &str,
    input: Value,
) -> Result<Value> {
    let isolation = Isolation::load(host, source)?;
    isolation.check(logical)?;
    let home = super::library_store::source_home(host, source)?;
    let id = uuid::Uuid::parse_str(required(&input, "requestId")?)?.to_string();
    let mut value = match record(&host.home, &home, &id, logical) {
        Ok(value) => value,
        Err(_) => return Ok(json!({"state":"unknown"})),
    };
    ensure!(isolation.allows(&value), "RESOURCE_UNAVAILABLE");
    if value["kind"] != "thread" || value["parameters"] != thread_signature(&input) {
        return Ok(json!({"state":"unknown"}));
    }
    if matches!(value["state"].as_str(), Some("binding" | "settingUp"))
        && let Some(params) = value.get("bindingParams").cloned()
    {
        let _ = bind_thread_target(host, source, logical, &id, params).await;
        value = record(&host.home, &home, &id, logical)?;
    }
    Ok(
        if value["state"] == "ready"
            && value["threadId"].is_string()
            && value["executionProjectId"].is_string()
        {
            let mut ready = json!({"state":"ready","requestId":id,"threadId":value["threadId"],"executionProjectId":value["executionProjectId"]});
            if let Some(turn) = value.get("turnId").filter(|v| v.is_string()) {
                ready["turnId"] = turn.clone();
            }
            if let Some(revision) = value.get("configRevision").filter(|v| v.is_u64()) {
                ready["configRevision"] = revision.clone();
            }
            ready
        } else if matches!(value["state"].as_str(), Some("failed" | "cancelled")) {
            let message = value
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| value["bindingError"]["message"].as_str())
                .unwrap_or("Creation rejected");
            let mut out = json!({"state":"rejected","requestId":id,"message":message});
            if value["bindingError"].is_object() {
                out["error"] = value["bindingError"].clone();
            }
            out
        } else {
            json!({"state":"unknown"})
        },
    )
}
pub(super) async fn auto_cleanup(host: &Rc<Host>, source: &str) -> Result<()> {
    host.admission()?;
    let home = super::library_store::source_home(host, source)?;
    let library = library(&home)?;
    let config = settings(&library);
    if config["autoCleanup"] != true {
        return Ok(());
    }
    let isolation = Isolation::load(host, source)?;
    let mut retained: Vec<_> = operations(&host.home, &home)?
        .into_iter()
        .filter(|value| isolation.allows(value))
        .filter(|value| value.get("record").is_some() && value["deleted"] != true)
        .collect();
    let mut excess = retained
        .len()
        .saturating_sub(config["keepCount"].as_u64().unwrap_or(10) as usize);
    retained.sort_by(|a, b| a["createdAt"].as_str().cmp(&b["createdAt"].as_str()));
    for value in retained {
        if excess == 0 {
            break;
        }
        let logical = required(&value, "projectId")?;
        if host.swarm_protects_delete(required(&value, "requestId")?, true)?
            || library["projects"][logical]["pinned"] == true
            || matches!(
                value["deletion"]["status"].as_str(),
                Some("running" | "unknown" | "succeeded")
            )
            || !matches!(
                value["state"].as_str(),
                Some("ready" | "created" | "cancelled" | "failed")
            )
        {
            continue;
        }
        if value.get("threadId").is_some() {
            let Some(execution) = value["executionProjectId"].as_str() else {
                continue;
            };
            let Some(summaries) = library["projects"][execution]["navigationSummaries"].as_array()
            else {
                continue;
            };
            if summaries.is_empty()||!summaries.iter().all(|thread|thread["desktop"]["archived"]==true&&library["threads"][format!("{logical}:{}",thread["id"].as_str().unwrap_or_default())]["pinned"]!=true){continue;}
        }
        let removed=command(host,source,json!({"operation":"worktreeDelete","projectId":logical,"requestId":uuid::Uuid::new_v4().to_string(),"worktreeRequestId":value["requestId"],"automatic":true})).await;
        if removed.is_ok_and(|result| result["deleted"] == true) {
            excess -= 1;
        }
    }
    Ok(())
}

fn safe_parents(path: &Path) -> Result<()> {
    let mut cursor = PathBuf::new();
    for part in path.components() {
        cursor.push(part);
        match std::fs::symlink_metadata(&cursor) {
            Ok(meta) => ensure!(
                meta.is_dir() && !meta.file_type().is_symlink(),
                "worktree root traverses a link or file"
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

#[cfg(test)]
pub(super) async fn register_test_worktree(
    host: &Rc<Host>,
    source: &str,
    logical: &str,
    launch: LaunchInputs,
) -> Result<()> {
    let home = super::library_store::source_home(host, source)?;
    let parent = ProjectRegistration {
        project_id: logical.into(),
        workspace: launch.workspace.clone(),
        data_dir: super::project_inputs::directory(host, logical).join("state"),
        source: ProjectSource::Cli,
        default_binding: true,
    };
    storage::private_dir(&host.home.join("host/projects"))?;
    host.commit_registration(parent.clone(), false)?;
    crate::launch::write_initial(&host.home, &parent, &launch)?;
    let root = host.home.join("checkout");
    storage::private_dir(&root)?;
    let alias = &storage::digest(root.to_string_lossy().as_bytes())[..24];
    let project = stable_id(&format!("{source}:{alias}"));
    let data = super::project_inputs::directory(host, &project).join("state");
    let id = uuid::Uuid::new_v4().to_string();
    // 模拟启动回执已落盘、连接随后断开。重试仍须登记目标，不能连带接管其他 CLI。
    let input = Ensure {
        request_id: stable_id(&format!("{id}:ensure")),
        expected_generation: host.identity.generation.clone(),
        project_id: project.clone(),
        launch_inputs: Some(target_launch_inputs(launch, &root, &data, &home, alias)?),
        credentials: BTreeMap::new(),
        no_auto_restart: false,
        resume_scheduling: false,
    };
    let (digest, _) = host.accepted(&input.request_id, "project.ensure", &input, &project)?;
    host.finish_mutation(&input.request_id, &digest, Ok(json!({})))?;
    let mut value =
        json!({"requestId":id,"projectId":logical,"state":"created","record":{"directory":root}});
    let err = register_target(host, source, logical, &home, &mut value, &id)
        .await
        .unwrap_err();
    assert_eq!(
        err.downcast_ref::<crate::wire::Error>().map(|e| e.code),
        Some("scheduleHostUnavailable"),
        "{err:#}"
    );
    assert_eq!(value["executionProjectId"], project);
    assert!(saved_projects(&home)?.iter().any(|row| row["id"] == project
        && row["logicalProjectId"] == logical
        && row["worktreeRequestId"] == id));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn thread_checkout_empty_options_match_legacy_defaults() {
        let empty = json!({"mode":"worktree","sourceRoot":"","ref":"","branch":"","worktreeRoot":"","environmentId":""});
        assert_eq!(
            thread_checkout_params("project", "request", &empty).unwrap(),
            json!({"operation":"worktreeCreate","projectId":"project","requestId":"request","source":"head"})
        );
        let mut selected = empty;
        selected["ref"] = json!("release/acceptance");
        selected["environmentId"] = json!("acceptance");
        let params = thread_checkout_params("project", "request", &selected).unwrap();
        assert_eq!(params["source"], "branch");
        assert_eq!(params["ref"], "release/acceptance");
        assert_eq!(params["environmentId"], "acceptance");
        assert!(
            params.get("branch").is_none(),
            "UI空分支必须让Core使用配置前缀生成原request分支"
        );
        assert!(params.get("worktreeRoot").is_none());
        selected["branch"] = json!("feature/explicit");
        selected["worktreeRoot"] = json!("/isolated/trees");
        let params = thread_checkout_params("project", "request", &selected).unwrap();
        assert_eq!(params["branch"], "feature/explicit");
        assert_eq!(params["worktreeRoot"], "/isolated/trees");
        selected["branch"] = json!(" ");
        assert_eq!(
            thread_checkout_params("project", "request", &selected).unwrap()["branch"],
            " ",
            "不修正或放宽显式无效分支"
        );
        selected["branch"] = json!(42);
        assert!(thread_checkout_params("project", "request", &selected).is_err());
    }
    #[test]
    fn checkout_receipt_keeps_legacy_fields_and_cleanup_order() {
        let mut checkout = json!({"kind":"checkout","requestId":"checkout","projectId":"source","parameters":{},"state":"created","createdAt":"2030-01-01T00:00:00.000Z","record":{"createdAt":"2030-01-01T00:00:00.000Z","target":"/source","directory":"/checkout"},"events":[{"id":"checkout:0","state":"created","time":"2030-01-01T00:00:00.000Z"}],"recordRevision":1});
        initial_checkout(&mut checkout);
        assert!(checkout.get("createdAt").is_none());
        assert_eq!(checkout["record"]["createdAt"], "2030-01-01T00:00:00.000Z");
        assert_eq!(checkout["recordRevision"], 1);
        let mut retained = [
            json!({"requestId":"thread","createdAt":"2020-01-01T00:00:00.000Z"}),
            checkout.clone(),
        ];
        retained.sort_by(|a, b| a["createdAt"].as_str().cmp(&b["createdAt"].as_str()));
        assert_eq!(
            retained[0]["requestId"], "checkout",
            "旧 checkout 缺省时间不能变成比现有 thread 更新"
        );
        cancel_transition(&mut checkout);
        assert_eq!(checkout["message"], "创建已取消，目录保留");
        assert_eq!(checkout["events"][1]["message"], checkout["message"]);
        assert_eq!(checkout["events"][0]["state"], "created");
        open_record(&mut checkout, "execution");
        assert_eq!(checkout["sourceRoot"], "/source");
        assert_ne!(checkout["sourceRoot"], checkout["record"]["directory"]);
        assert_eq!(checkout["kind"], "thread");
        assert_eq!(checkout["executionProjectId"], "execution");
        let mut thread = json!({"kind":"thread","createdAt":"2020-01-01T00:00:00.000Z"});
        initial_checkout(&mut thread);
        assert_eq!(thread["createdAt"], "2020-01-01T00:00:00.000Z");
    }
    #[test]
    fn cancellation_terminal_states_match_legacy_oracle() {
        for state in ["created", "failed"] {
            let original = json!({"state":state,"requestId":"request","recordRevision":7,"events":[{"state":state,"id":"request:0","time":"original"}]});
            let mut value = original.clone();
            assert!(begin_cancel(&mut value));
            assert_eq!(value["state"], "cancelled");
            assert_eq!(value["intent"], "cancel");
            assert_eq!(value["message"], "创建已取消，目录保留");
            assert_eq!(value["events"][0], original["events"][0]);
            assert_eq!(value["events"][1]["message"], value["message"]);
            assert_eq!(value["recordRevision"], 7);
        }
        let original = json!({"state":"ready","intent":"continue","recordRevision":7,"events":[]});
        let mut ready = original.clone();
        assert!(!begin_cancel(&mut ready));
        ready.as_object_mut().unwrap().remove("cancelResult");
        assert_eq!(ready, original, "太晚取消不得持久修改 intent 或日志");
        let mut ready = original;
        assert!(!begin_cancel(&mut ready));
        assert_eq!(ready["cancelResult"], "tooLate");
        let original =
            json!({"state":"cancelled","intent":"cancel","recordRevision":7,"events":[]});
        let mut cancelled = original.clone();
        assert!(!begin_cancel(&mut cancelled));
        assert_eq!(cancelled, original);
        for state in ["settingUp", "failed"] {
            let mut active = json!({"state":state,"setup":{"status":"running"},"events":[]});
            assert!(begin_cancel(&mut active));
            assert_eq!(active["state"], state, "活动 setup 仍须走原进程终止确认");
            assert_eq!(active["events"], json!([]));
        }
    }
    #[test]
    fn deletion_receipt_survives_desktop_restart_and_keeps_unknown_phase() {
        let request = "11111111-1111-4111-8111-111111111111";
        let node = std::env::var_os("AREAL_GUI_NODE_BIN").unwrap_or_else(|| "node".into());
        for (state, phase) in [
            ("completed", "completed"),
            ("admissionUnknown", "admissionUnconfirmed"),
        ] {
            let home = tempfile::tempdir().unwrap();
            let operation = json!({"version":1,"projectId":"canonical","requestId":request,"serviceId":"core","serviceGeneration":"generation","strategy":"ifIdle","state":state});
            let mut target = json!({"projectId":"execution-alias","requestId":request,"serviceId":"core","generation":"generation","dataDir":home.path().join("execution/state")});
            super::super::workbench_lifecycle::host_receipt(&mut target, &operation, false)
                .unwrap();
            let host_generation = uuid::Uuid::new_v4().to_string();
            let receipt =
                deletion_stop_receipt(request, &host_generation, home.path(), target).unwrap();
            assert_eq!(receipt["phase"], phase);
            assert_eq!(receipt["desktopGeneration"], host_generation);
            assert_eq!(
                receipt["targets"][0]["dataDir"],
                json!(home.path().join("execution/state"))
            );
            assert_eq!(receipt["targets"][0]["hostReceipt"]["requestId"], request);
            assert_eq!(
                receipt["targets"][0]["hostReceipt"]["serviceGeneration"],
                "generation"
            );
            let mut value = json!({"kind":"thread","requestId":request,"projectId":"logical","parameters":{},"state":"ready","deletion":{"requestId":request,"status":if state=="completed"{"succeeded"}else{"unknown"},"stopRequestId":request,"stopReceipt":receipt}});
            persist(home.path(), home.path(), &mut value).unwrap();
            let path = home.path().join("decoder-input.json");
            storage::write(
                &path,
                &record(home.path(), home.path(), request, "logical").unwrap(),
            )
            .unwrap();
            assert_eq!(
                record(home.path(), home.path(), request, "logical").unwrap()["deletion"]["stopReceipt"]
                    ["phase"],
                phase
            );
            // Rust 分片单独运行，用包的源码导出读取同一解码器。
            let result = std::process::Command::new(&node)
                .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../clients/gui/packages/workbench"))
                .args(["--conditions=browser", "-e", r#"
                    const { readOperation } = require("@areal/workbench/desktop-contract/workspace-worktrees");
                    readOperation(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")));
                "#])
                .arg(path)
                .output();
            match result {
                Ok(output) => assert!(
                    output.status.success(),
                    "desktop decoder rejected persisted {phase}: {}",
                    String::from_utf8_lossy(&output.stderr)
                ),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => eprintln!(
                    "desktop decoder not run: Node unavailable; Rust receipt schema/persistence checked"
                ),
                Err(error) => panic!("desktop decoder failed: {error}"),
            }
            let mut changed = operation;
            changed["serviceGeneration"] = json!("different");
            let mut target = json!({"projectId":"execution-alias","requestId":request,"serviceId":"core","generation":"generation"});
            assert!(
                super::super::workbench_lifecycle::host_receipt(&mut target, &changed, false)
                    .is_err()
            );
        }
    }
    #[test]
    fn worktree_target_keeps_host_connection_preparation_and_rebinds_managed_resources() {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path().join("gui");
        let root = fixture.path().join("checkout");
        let data = home.join("execution/state");
        let profile = json!({"id":"fixture","revision":"v1"});
        let template = LaunchInputs {
            workspace: fixture.path().join("source"),
            cwd: fixture.path().join("source"),
            config_home: home.clone(),
            homedir: None,
            config_path: None,
            deployment_path: None,
            schedule_preparation: Some(crate::SchedulePreparation::External {
                default_profile: Some(profile.clone()),
            }),
            environment: BTreeMap::new(),
            credential_names: vec![],
            options: Default::default(),
        };
        assert_eq!(
            prepared_resources(&template).unwrap(),
            json!({"profile":profile,"fingerprint":"external"})
        );
        let target =
            target_launch_inputs(template.clone(), &root, &data, &home, "execution").unwrap();
        assert!(
            matches!(target.schedule_preparation, Some(crate::SchedulePreparation::External { default_profile: Some(value) }) if value == profile)
        );
        assert_eq!(target.workspace, root);
        assert_eq!(target.options.data_dir.as_deref(), Some(data.as_path()));
        assert!(target.options.scratch.unwrap().is_dir());
        let mut managed = template;
        managed.schedule_preparation = Some(crate::SchedulePreparation::Managed {
            resource_state_path: home.join("resource-state.json"),
            user_managed_skills_root: home.join("user-skills"),
            project_managed_skills_root: home.join("resources/source/skills"),
            project_resource_scope: "source".into(),
            default_profile: profile.clone(),
        });
        let deployment = fixture.path().join("prepared-deployment.json");
        let revision = "resources-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        storage::write(&deployment, &json!({"profiles":[{"id":"fixture","revision":"v1"},{"id":"fixture","revision":revision,"allowPluginSkills":true}]})).unwrap();
        managed.deployment_path = Some(deployment);
        assert_eq!(
            prepared_resources(&managed).unwrap(),
            json!({"profile":{"id":"fixture","revision":revision},"fingerprint":revision})
        );
        let target = target_launch_inputs(managed, &root, &data, &home, "execution").unwrap();
        let Some(crate::SchedulePreparation::Managed {
            resource_state_path,
            user_managed_skills_root,
            project_managed_skills_root,
            project_resource_scope,
            default_profile,
        }) = target.schedule_preparation
        else {
            panic!("GUI preparation must remain configured")
        };
        assert_eq!(resource_state_path, home.join("resource-state.json"));
        assert_eq!(user_managed_skills_root, home.join("user-skills"));
        assert_eq!(
            project_managed_skills_root,
            home.join("resources/execution/skills")
        );
        assert_eq!(project_resource_scope, "execution");
        assert_eq!(default_profile, profile);
    }
    #[test]
    fn project_metadata_add_merges_current_owners_and_keeps_unknown_fields() {
        let home = tempfile::tempdir().unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let original = json!({"id":"worktree","root":"/tree","logicalProjectId":"source","worktreeRequestId":"creation","futureField":{"keep":true}});
        std::fs::write(
            home.path().join("projects.json"),
            serde_json::to_vec(&json!([original])).unwrap(),
        )
        .unwrap();
        merge_project_metadata(home.path(), json!({"id":"ordinary","root":"/new","projectless":true,"projectlessRequestId":"new-request"})).unwrap();
        let rows = saved_projects(home.path()).unwrap();
        assert_eq!(
            rows,
            vec![
                original.clone(),
                json!({"id":"ordinary","root":"/new","projectless":true,"projectlessRequestId":"new-request"})
            ]
        );
        assert_eq!(
            merge_project_metadata(home.path(), json!({"id":"worktree","root":"/tree"})).unwrap(),
            original
        );
        assert!(
            merge_project_metadata(home.path(), json!({"id":"worktree","root":"/other"})).is_err()
        );
        assert_eq!(saved_projects(home.path()).unwrap(), rows);
    }
    #[test]
    fn upgrade_v17_catalog_skips_only_bad_rows_and_preserves_metadata() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        std::fs::set_permissions(home.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = home.path().join("projects.json");
        let first = json!({"id":"main","root":"/repo","extra":{"keep":true}});
        let last = json!({"id":"child","root":"/tree","logicalProjectId":"main"});
        let rows = json!([first,{"root":"/no-id"},{"id":3,"root":"/number"},
            {"id":"child","root":42},first,
            {"id":"flag","root":"/bad","projectless":1},{"id":"alias","root":"/bad","logicalProjectId":false},
            {"id":"missing"},last]);
        storage::write(&path, &rows).unwrap();
        assert_eq!(
            saved_projects(home.path()).unwrap(),
            vec![first.clone(), last.clone()]
        );
        assert_eq!(owners(home.path(), "main").unwrap().len(), 2);
        let digest = storage::digest(&std::fs::read(&path).unwrap());
        let faults = || {
            crate::fault_events::snapshot()
                .into_iter()
                .filter(|e| {
                    e.code == "projectEntryCorrupt" && e.resource_id == digest && !e.quarantined
                })
                .collect::<Vec<_>>()
        };
        let before = faults();
        assert_eq!(before.len(), 1);
        for _ in 0..2 {
            assert_eq!(
                merge_project_metadata(home.path(), first.clone()).unwrap(),
                first
            );
            assert!(
                merge_project_metadata(home.path(), json!({"id":"main","root":"/other"})).is_err()
            );
        }
        assert_eq!(faults(), before);
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 1);
        assert_eq!(storage::read::<Value>(&path).unwrap(), rows);
        let new = json!({"id":"new","root":"/new"});
        merge_project_metadata(home.path(), new.clone()).unwrap();
        assert_eq!(saved_projects(home.path()).unwrap(), vec![first, last, new]);
        assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 2);
        assert!(
            crate::fault_events::snapshot()
                .iter()
                .any(|e| e.code == "projectEntryCorrupt"
                    && e.resource_id == digest
                    && e.quarantined)
        );
        assert!(
            std::fs::read_dir(home.path())
                .unwrap()
                .flatten()
                .any(|file| file
                    .file_name()
                    .to_string_lossy()
                    .starts_with("projects.json.corrupt.")
                    && storage::read::<Value>(&file.path()).unwrap() == rows)
        );
    }

    #[test]
    fn upgrade_v17_catalog_rejects_conflicting_ids_in_either_order() {
        let home = tempfile::tempdir().unwrap();
        let path = home.path().join("projects.json");
        let first = json!({"id":"main","root":"/repo"});
        for other in [
            json!({"id":"main","root":"/other"}),
            json!({"id":"main","root":"/repo","logicalProjectId":"parent"}),
        ] {
            for rows in [json!([first, other]), json!([other, first])] {
                storage::write(&path, &rows).unwrap();
                assert!(saved_projects(home.path()).is_err());
                assert!(
                    merge_project_metadata(home.path(), json!({"id":"child","root":"/new"}))
                        .is_err()
                );
                assert_eq!(storage::read::<Value>(&path).unwrap(), rows);
                assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 1);
            }
        }
    }

    #[test]
    fn owners_preserve_logical_grouping_without_a_backend_process() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join("projects.json"),serde_json::to_vec(&json!([
            {"id":"logical","root":"/repository"},
            {"id":"execution","root":"/worktree","logicalProjectId":"logical","worktreeRequestId":"creation"},
            {"id":"other","root":"/other"}
        ])).unwrap()).unwrap();
        let rows = owners(home.path(), "logical").unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], "logical");
        assert_eq!(rows[1]["id"], "execution");
        assert_eq!(owners(home.path(), "execution").unwrap().len(), 1);
    }
    #[test]
    fn stale_lifecycle_snapshot_cannot_overwrite_a_cancel_intent() {
        let home = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let mut current = json!({"kind":"checkout","requestId":id,"projectId":"p","parameters":{},"state":"created","events":[]});
        persist(home.path(), home.path(), &mut current).unwrap();
        let mut stale = current.clone();
        current["intent"] = json!("cancel");
        persist(home.path(), home.path(), &mut current).unwrap();
        stale["state"] = json!("ready");
        assert!(persist(home.path(), home.path(), &mut stale).is_err());
        let observed = record(home.path(), home.path(), &id, "p").unwrap();
        assert_eq!(observed["intent"], "cancel");
        assert_eq!(observed["state"], "created");
        assert_eq!(observed["recordRevision"], 2);
    }
    #[test]
    fn worktree_settings_without_root_preserves_current_root_for_retry_digest() {
        let mut state = json!({"projects":{},"settings":{"worktrees":{"worktreeRoot":"/isolated/trees","branchPrefix":"old"},"worktreeRevision":3}});
        preference_change(
            &mut state,
            &json!({"operation":"worktreeSettings","branchPrefix":"fixture","expectedRevision":3}),
        )
        .unwrap();
        assert_eq!(
            state["settings"]["worktrees"]["worktreeRoot"],
            "/isolated/trees"
        );
        assert_eq!(state["settings"]["worktrees"]["branchPrefix"], "fixture");
    }

    #[test]
    fn concurrent_root_change_requires_fresh_revision_and_preserves_root() {
        let mut state = json!({"settings":{"worktreeRevision":3}});
        let mut edit =
            json!({"operation":"worktreeSettings","branchPrefix":"mine","expectedRevision":3});
        preference_change(&mut state,&json!({"operation":"worktreeSettings","branchPrefix":"other","worktreeRoot":"/isolated/new","expectedRevision":3})).unwrap();
        let before = state.clone();
        assert_eq!(
            preference_change(&mut state, &edit)
                .unwrap_err()
                .to_string(),
            "settings revision conflict"
        );
        assert_eq!(state, before);
        edit["expectedRevision"] = json!(4);
        preference_change(&mut state, &edit).unwrap();
        assert_eq!(
            state["settings"]["worktrees"]["worktreeRoot"],
            "/isolated/new"
        );
        assert_eq!(state["settings"]["worktrees"]["branchPrefix"], "mine");
        assert_eq!(state["settings"]["worktreeRevision"], 5);
    }

    #[test]
    fn worktree_root_must_be_a_string_when_present() {
        let mut state = json!({"settings":{"worktrees":{"worktreeRoot":"/isolated/new"}}});
        let before = state.clone();
        for root in [json!(null), json!(1), json!({})] {
            let params =
                json!({"operation":"worktreeSettings","branchPrefix":"mine","worktreeRoot":root});
            assert_eq!(
                preference_change(&mut state, &params)
                    .unwrap_err()
                    .to_string(),
                "invalid worktree root"
            );
            assert_eq!(state, before);
        }
    }

    #[test]
    fn worktree_preferences_keep_unrelated_desktop_settings_and_use_revisions() {
        let mut state = json!({"projects":{},"settings":{"httpProxy":"preserve","hardwareAcceleration":false,"worktreeRevision":3}});
        preference_change(&mut state,&json!({"operation":"worktreeSettings","worktreeRoot":"/isolated/trees","branchPrefix":"fixture","expectedRevision":3})).unwrap();
        assert_eq!(state["settings"]["httpProxy"], "preserve");
        assert_eq!(state["settings"]["hardwareAcceleration"], false);
        assert_eq!(state["settings"]["worktreeRevision"], 4);
        assert!(preference_change(&mut state,&json!({"operation":"worktreeSettings","worktreeRoot":"/isolated/trees","branchPrefix":"fixture","expectedRevision":3})).is_err());
        preference_change(&mut state,&json!({"operation":"worktreeEnvironmentSave","projectId":"p","expectedRevision":0,"environment":{"id":"env","name":"Environment","setup":{"default":"echo setup"},"cleanup":{"default":""},"actions":[]}})).unwrap();
        assert_eq!(state["projects"]["p"]["worktreeEnvironmentRevision"], 1);
        assert_eq!(
            state["projects"]["p"]["worktreeEnvironments"][0]["id"],
            "env"
        );
    }

    #[test]
    fn large_first_message_persists_compact_digest_well_under_catalog_limit() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        let id = uuid::Uuid::new_v4().to_string();
        let large_block = "x".repeat(61_000);
        let mcp_content: Vec<Value> = (0..6)
            .map(|i| json!({"type": "text", "text": format!("{i}:{large_block}")}))
            .collect();
        let request = json!({
            "requestId": id,
            "worktree": {"mode": "source"},
            "firstMessage": {
                "text": "large mcp payload",
                "mcpContent": mcp_content
            }
        });
        let sig = thread_signature(&request);
        assert!(sig.get("firstMessage").is_none());
        assert!(
            sig["firstMessageDigest"]
                .as_str()
                .is_some_and(|d| d.len() == 64)
        );

        let mut mutated = request.clone();
        mutated["firstMessage"]["text"] = json!("large mcp payload mutated");
        assert_ne!(sig, thread_signature(&mutated));

        let core_params = json!({
            "requestId": id,
            "cwd": "/tmp/project",
            "firstInput": (0..6).map(|i| json!({"type": "text", "text": format!("{i}:{large_block}")})).collect::<Vec<_>>()
        });
        let compact = compact_binding_params(&core_params);
        assert!(compact.get("firstInput").is_none());
        assert!(
            compact["firstInputDigest"]
                .as_str()
                .is_some_and(|d| d.len() == 64)
        );
        assert_eq!(compact, compact_binding_params(&compact));

        let mut record = json!({
            "kind": "thread",
            "requestId": id,
            "projectId": "project",
            "parameters": sig,
            "bindingParams": compact,
            "state": "binding",
            "executionProjectId": "project",
            "usesSource": true,
            "intent": "continue",
            "events": [],
            "createdAt": timestamp()
        });
        persist(home, home, &mut record).unwrap();
        let persisted_bytes = serde_json::to_vec(&operations(home, home).unwrap()[0]).unwrap();
        assert!(
            persisted_bytes.len() < 4096,
            "persisted catalog record must stay compact (got {} bytes)",
            persisted_bytes.len()
        );
        let rows = operations(home, home).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["requestId"], id);
    }

    #[test]
    fn platform_script_treats_whitespace_only_default_as_empty() {
        assert_eq!(platform_script(&json!({"default": ""})).unwrap(), "");
        assert_eq!(
            platform_script(&json!({"default": "   \n\t "})).unwrap(),
            ""
        );
        assert_eq!(
            platform_script(&json!({"default": "  ", "macos": "  ", "linux": ""})).unwrap(),
            ""
        );
        assert_eq!(
            platform_script(&json!({"default": "echo setup"})).unwrap(),
            "echo setup"
        );
    }
}
