use super::{
    Host,
    loopback::scoped::{ScopedSurfacePrincipal, Surface, setting},
};
use crate::shell::{self, ShellProject, ShellView};
use anyhow::{Context, Result, ensure};
use futures_util::{StreamExt, stream::FuturesUnordered};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    os::unix::fs::MetadataExt,
    rc::Rc,
    time::Duration,
};
use tokio::sync::Mutex;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct SharedConfigStamp {
    pub(super) dev: u64,
    pub(super) ino: u64,
    pub(super) len: u64,
    pub(super) mode: u32,
    pub(super) uid: u32,
    pub(super) mtime: i64,
    pub(super) mtime_nsec: i64,
    pub(super) ctime: i64,
    pub(super) ctime_nsec: i64,
}

#[derive(Default)]
pub(super) struct ReadModels {
    gate: Mutex<()>,
    requested: tokio::sync::Notify,
    used: Cell<bool>,
    epoch: Cell<u64>,
    #[cfg(test)]
    pub(super) read_started: tokio::sync::Notify,
    cached: RefCell<Option<(Value, ShellView)>>,
    swarm_navigation: RefCell<shell::SwarmNavigation>,
    online: RefCell<BTreeMap<String, Online>>,
    pub(super) native_projects: RefCell<super::project_inputs::NativeProjects>,
    /// 按项目缓存 `inputs.json` 是否使用共享配置，由文件元数据印记保证写/改/删立即失效。
    pub(super) shared_config_cache: RefCell<BTreeMap<(String, bool), (SharedConfigStamp, bool)>>,
    persisted_capacity: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>>,
    baseline_capacity: std::sync::OnceLock<std::sync::Arc<tokio::sync::Semaphore>>,
}
#[derive(Clone)]
struct Online {
    epoch: u64,
    revision: (String, String, u64),
    summaries: Vec<Value>,
    attention: Option<u64>,
}

fn source_stamp(path: &std::path::Path, directory: bool) -> Result<Value> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            ensure!(
                (if directory {
                    meta.is_dir()
                } else {
                    meta.is_file()
                }) && meta.uid() == unsafe { libc::geteuid() },
                "invalid navigation source"
            );
            Ok(json!([
                meta.dev(),
                meta.ino(),
                meta.len(),
                meta.mtime(),
                meta.mtime_nsec()
            ]))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(error) => Err(error.into()),
    }
}

impl ReadModels {
    pub(super) fn persisted_capacity(&self) -> std::sync::Arc<tokio::sync::Semaphore> {
        self.persisted_capacity
            .get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(6)))
            .clone()
    }

    pub(super) fn baseline_capacity(&self) -> std::sync::Arc<tokio::sync::Semaphore> {
        self.baseline_capacity
            .get_or_init(|| std::sync::Arc::new(tokio::sync::Semaphore::new(64)))
            .clone()
    }

    pub(super) async fn shell(&self, host: &Host) -> Result<ShellView> {
        self.read(host, false).await
    }

    async fn read(&self, host: &Host, fresh: bool) -> Result<ShellView> {
        let mut view = self.unfiltered(host, fresh).await?;
        // 仅过滤返回的导航副本，保留完整目录和资料库用于会话直达及恢复。
        let slots = host.slots.borrow();
        if self
            .swarm_navigation
            .borrow_mut()
            .filter(&host.home, &mut view, |id| {
                slots
                    .get(id)
                    .map(|slot| Host::service_id(&slot.registration))
            })
            .is_err()
        {
            crate::fault_events::record(
                "swarmNavigationFailed",
                "host.shell",
                "domain",
                "swarm",
                false,
            );
        }
        Ok(view)
    }

    async fn unfiltered(&self, host: &Host, fresh: bool) -> Result<ShellView> {
        #[cfg(test)]
        self.read_started.notify_one();
        let _guard = self.gate.lock().await;
        // 首包只读本地投影；新订阅要求后台再次核验，旧目录在此期间只能标记为缓存。
        if fresh {
            self.epoch.set(self.epoch.get() + 1);
            *self.cached.borrow_mut() = None;
        }
        if !self.used.replace(true) || fresh {
            self.requested.notify_one();
        }
        let status = host.status_snapshot();
        let registrations: Vec<_> = status
            .projects
            .iter()
            .map(|p| p.registration.clone())
            .collect();
        let sources = host.registry.navigation_sources(&registrations)?;
        let mut source_stamps = Vec::new();
        let mut provider_revisions = BTreeMap::new();
        for source in &sources {
            let library = source_stamp(&source.core_home.join("library.json"), false)
                .unwrap_or_else(|_| {
                    crate::fault_events::record(
                        "navigationSourceStampFailed",
                        "host.shell",
                        "library",
                        &source.source_id,
                        false,
                    );
                    json!("error")
                });
            let projects = source_stamp(&source.core_home.join("projects.json"), false)
                .unwrap_or_else(|_| {
                    crate::fault_events::record(
                        "navigationSourceStampFailed",
                        "host.shell",
                        "projects",
                        &source.source_id,
                        false,
                    );
                    json!("error")
                });
            let worktrees = source_stamp(&source.core_home.join("worktree-requests"), true)
                .unwrap_or_else(|_| {
                    crate::fault_events::record(
                        "navigationSourceStampFailed",
                        "host.shell",
                        "worktrees",
                        &source.source_id,
                        false,
                    );
                    json!("error")
                });
            let revision = if source
                .bindings
                .iter()
                .any(|b| b.logical_project_id.is_some())
            {
                crate::host_db::open(&host.home.join("host"))?.query_row("SELECT coalesce(sum(revision),0) FROM worktree_requests WHERE source_scope_key=?",
                    [source.core_home.canonicalize().unwrap_or_else(|_|source.core_home.clone()).to_string_lossy().as_ref()],|r|r.get::<_,i64>(0))?
            } else {
                0
            };
            let providers = host
                .gateway
                .workbench
                .provider_revision(host, &source.source_id);
            source_stamps.push(json!({
                "sourceId":source.source_id,"home":source.core_home,"bindings":source.bindings,
                "providers":providers,
                "library":library,
                "projects":projects,
                "worktrees":[worktrees,revision]
            }));
            provider_revisions.insert(&source.source_id, providers);
        }
        let mut revisions = BTreeMap::new();
        for project in &status.projects {
            if project.state == "ready"
                && let Ok(revision) = host
                    .schedules
                    .connections
                    .shell_revision(host, &project.registration.project_id)
            {
                revisions.insert(project.registration.project_id.clone(), revision);
            }
        }
        let model_revisions = revisions
            .keys()
            .map(|id| {
                (
                    id.clone(),
                    host.schedules
                        .connections
                        .model_catalog_revision(host, id)
                        .ok(),
                )
            })
            .collect::<BTreeMap<_, _>>();
        let cloud = host
            .gateway
            .workbench
            .cloud
            .sessions
            .catalog(host, &sources)?;
        // 目录存在性与 Core 运行状态独立。即使登记版本未变，目录移动也必须使投影失效。
        let roots: Vec<_> = status
            .projects
            .iter()
            .map(|p| {
                (
                    p.registration.project_id.clone(),
                    p.registration.workspace.clone(),
                )
            })
            .collect();
        let available = tokio::task::spawn_blocking(move || {
            roots
                .into_iter()
                .map(|(id, path)| (id, path.is_dir()))
                .collect::<BTreeMap<_, _>>()
        })
        .await?;
        let stamp = json!({"workspaceAvailable":available,"cloud":cloud,"projects":status.projects,"sources":source_stamps,"revisions":revisions,"models":model_revisions,"epoch":self.epoch.get(),
                "observations":self.online.borrow().iter().map(|(id,online)|json!([id,online.revision,online.epoch])).collect::<Vec<_>>()});
        if let Some((previous, view)) = &*self.cached.borrow()
            && *previous == stamp
        {
            return Ok(view.clone());
        }
        let mut view = shell::snapshot_resilient(&status.projects, &sources)?;
        for source in &mut view.navigation {
            source.provider_revision = provider_revisions.remove(&source.source_id).flatten();
        }
        self.online.borrow_mut().retain(|id, _| {
            status
                .projects
                .iter()
                .any(|project| project.registration.project_id == *id)
        });
        for project in &mut view.projects {
            project.workspace_available = available.get(&project.project_id).copied();
            project.execution_ready = Some(
                project.workspace_available == Some(true)
                    && project.state == "ready"
                    && project.service_generation.is_some(),
            );
            if revisions.contains_key(&project.project_id) {
                project.task_revision = host
                    .schedules
                    .connections
                    .task_revision(host, &project.project_id)
                    .ok();
                project.model_catalog_revision =
                    model_revisions.get(&project.project_id).cloned().flatten();
            }
            let cached = self.online.borrow().get(&project.project_id).cloned();
            if let Some(online) = cached {
                if online.epoch == self.epoch.get()
                    && revisions.get(&project.project_id) == Some(&online.revision)
                {
                    shell::apply_observation(
                        project,
                        &online.revision.1,
                        online.summaries,
                        online.attention,
                    )?;
                } else {
                    shell::apply_cached_observation(project, online.summaries)?;
                }
            }
        }
        view.projects.extend(cloud);
        *self.cached.borrow_mut() = Some((stamp, view.clone()));
        Ok(view)
    }

    async fn hydrate(&self, host: &Rc<Host>) -> Result<()> {
        let before = serde_json::to_value(host.status_snapshot().projects)?;
        let status = host.status().await;
        if before != serde_json::to_value(&status.projects)? {
            host.changed();
        }
        let epoch = self.epoch.get();
        // 空闲稳态下所有就绪项目均已命中当前 epoch/revision 时，跳过昂贵的导航快照磁盘读取。
        let needs_online_refresh = status.projects.iter().any(|project| {
            if project.state != "ready" {
                return false;
            }
            let Ok(revision) = host
                .schedules
                .connections
                .shell_revision(host, &project.registration.project_id)
            else {
                return false;
            };
            !self
                .online
                .borrow()
                .get(&project.registration.project_id)
                .is_some_and(|online| online.revision == revision && online.epoch == epoch)
        });
        if !needs_online_refresh {
            return Ok(());
        }
        let registrations: Vec<_> = status
            .projects
            .iter()
            .map(|project| project.registration.clone())
            .collect();
        let sources = host.registry.navigation_sources(&registrations)?;
        let view = shell::snapshot(&status.projects, &sources)?;
        let mut work = FuturesUnordered::new();
        for project in view.projects {
            if project.state != "ready" {
                continue;
            }
            let id = project.project_id.clone();
            let Ok(revision) = host.schedules.connections.shell_revision(host, &id) else {
                continue;
            };
            if self
                .online
                .borrow()
                .get(&id)
                .is_some_and(|online| online.revision == revision && online.epoch == epoch)
            {
                continue;
            }
            work.push(async move {
                let result = tokio::time::timeout(
                    Duration::from_secs(10),
                    read_online(host, &id, &revision, epoch),
                )
                .await;
                (id, revision, project, result)
            });
        }
        while let Some((id, revision, mut project, result)) = work.next().await {
            let Ok(Ok(online)) = result else {
                continue;
            };
            let _guard = self.gate.lock().await;
            if self.epoch.get() != epoch
                || host
                    .schedules
                    .connections
                    .shell_revision(host, &id)
                    .ok()
                    .as_ref()
                    != Some(&revision)
            {
                continue;
            }
            if shell::apply_observation(
                &mut project,
                &online.revision.1,
                online.summaries.clone(),
                online.attention,
            )
            .is_err()
            {
                continue;
            }
            if let Some(alias) = &project.alias
                && host.gateway.workbench.backend_has_source(&alias.source_id)
                && super::library_service::record_summaries(
                    host,
                    &alias.source_id,
                    &alias.project_id,
                    &online.summaries,
                )
                .is_err()
            {
                continue;
            }
            if project.logical_project_id.is_some()
                && !online.summaries.is_empty()
                && online
                    .summaries
                    .iter()
                    .all(|s| s["desktop"]["archived"] == true)
                && let Some(alias) = &project.alias
            {
                host.gateway
                    .workbench
                    .schedule_worktree_cleanup(host, &alias.source_id);
            }
            self.online.borrow_mut().insert(id, online);
            *self.cached.borrow_mut() = None;
            host.changed();
        }
        Ok(())
    }
}

pub(super) async fn run(host: Rc<Host>) {
    let mut changes = host.changes.subscribe();
    loop {
        tokio::select! {
            _ = host.read_models.requested.notified() => {},
            _ = changes.changed() => {},
            _ = tokio::time::sleep(Duration::from_secs(5)) => {},
        }
        if host.read_models.used.get() && host.admission().is_ok() {
            let _ = host.read_models.hydrate(&host).await;
        }
    }
}

async fn request(
    host: &Host,
    id: &str,
    generation: &str,
    method: &str,
    params: Value,
) -> Result<Value> {
    let (service, current, connection) = host.schedules.connections.shared_identity(host, id)?;
    ensure!(current == generation, "RESYNC_REQUIRED");
    host.schedules
        .connections
        .remote_request(
            host,
            id,
            (&service, generation, &connection),
            method,
            params,
        )
        .await
}

async fn pages(
    host: &Host,
    id: &str,
    generation: &str,
    method: &str,
    mut params: Value,
) -> Result<Vec<Value>> {
    let mut rows = Vec::new();
    let mut cursors = std::collections::BTreeSet::new();
    loop {
        let page = request(host, id, generation, method, params.clone()).await?;
        let data = page["data"].as_array().context("invalid Core directory")?;
        ensure!(
            rows.len() + data.len() <= 65_536,
            "directory exceeds read budget"
        );
        rows.extend(data.iter().cloned());
        let Some(cursor) = page["nextCursor"].as_str() else {
            ensure!(page["complete"] != false, "incomplete Core directory");
            return Ok(rows);
        };
        ensure!(
            !cursor.is_empty() && cursor.len() <= 16_384 && cursors.insert(cursor.to_owned()),
            "invalid Core directory cursor"
        );
        params["cursor"] = json!(cursor);
    }
}

async fn read_online(
    host: &Host,
    id: &str,
    revision: &(String, String, u64),
    epoch: u64,
) -> Result<Online> {
    let summaries = pages(
        host,
        id,
        &revision.1,
        "areal/conversation/list",
        json!({"view":"main","includeArchived":true,"limit":100}),
    )
    .await?
    .into_iter()
    .filter(|thread| {
        !thread["desktop"]["configuration"]["options"]["appendInstructions"]
            .as_str()
            .is_some_and(|text| text.starts_with("AREAL_TASK_DRAFT_V1\n"))
    })
    .collect();
    let attention = match pages(
        host,
        id,
        &revision.1,
        "areal/work/overview",
        json!({"filter":"attention","limit":100}),
    )
    .await
    {
        Ok(rows) if rows.iter().all(|row| row["attentionComplete"] == true) => {
            rows.iter().try_fold(0u64, |sum, row| {
                sum.checked_add(row["attentionCount"].as_u64()?)
            })
        }
        _ => None,
    };
    ensure!(
        host.schedules.connections.shell_revision(host, id)? == *revision,
        "RESYNC_REQUIRED"
    );
    Ok(Online {
        epoch,
        revision: revision.clone(),
        summaries,
        attention,
    })
}

async fn surface_view(host: &Host, p: &ScopedSurfacePrincipal) -> Result<ShellView> {
    let mut view = ShellView {
        projects: vec![],
        navigation: vec![],
    };
    match &p.surface {
        Surface::Bots => {}
        Surface::Settings => {
            if let Some(source) = p.settings_source() {
                let library = super::library_store::read_source(host, source)?;
                let settings = library["settings"]
                    .as_object()
                    .context("INVALID_RESPONSE")?
                    .iter()
                    .filter(|(k, _)| setting(k))
                    .filter_map(|(k, v)| {
                        super::library_commands::validate_non_navigation_setting(k, v)
                            .ok()
                            .map(|value| (k.clone(), value))
                    })
                    .collect();
                view.navigation.push(shell::SourceNavigation {
                    source_id: source.to_owned(),
                    state: shell::NavigationState::Available,
                    provider_revision: None,
                    bindings: vec![],
                    projects: Default::default(),
                    threads: Default::default(),
                    project_order: vec![],
                    sections: vec![],
                    sidebar_thread_order: vec![],
                    sidebar_revision: 0,
                    preferences: Default::default(),
                    settings,
                });
            }
        }
        Surface::Tasks => {
            let mut all = host.read_models.shell(host).await?;
            all.projects.retain(|project| {
                p.source.as_deref().is_some_and(|source| {
                    source == "host"
                        || all.navigation.iter().any(|n| {
                            n.source_id == source
                                && n.bindings.iter().any(|b| {
                                    b.project_id == project.project_id && b.alias == b.project_id
                                })
                        })
                        || project
                            .alias
                            .as_ref()
                            .is_some_and(|a| a.source_id == source)
                })
            });
            for mut project in all.projects {
                if project.kind.as_deref() == Some("cloud") {
                    continue;
                }
                if p.source.as_deref() == Some("host") {
                    project.alias = None;
                }
                project.workspace = project
                    .workspace
                    .file_name()
                    .map(std::path::PathBuf::from)
                    .unwrap_or_default();
                project.worktree = None;
                project.model_catalog_revision = None;
                project.summaries = shell::Summaries::Unknown { items: vec![] };
                project.attention = shell::Attention::Unknown;
                view.projects.push(project);
            }
            if let Some(source) = &p.source {
                for mut nav in all
                    .navigation
                    .into_iter()
                    .filter(|n| n.source_id == *source)
                {
                    nav.projects.clear();
                    nav.threads.clear();
                    nav.settings.clear();
                    nav.preferences = Default::default();
                    nav.project_order.clear();
                    nav.sidebar_thread_order.clear();
                    nav.sidebar_revision = 0;
                    nav.sections.clear();
                    nav.provider_revision = None;
                    nav.bindings
                        .retain(|b| view.projects.iter().any(|p| p.project_id == b.project_id));
                    view.navigation.push(nav);
                }
            }
        }
        Surface::Trajectory { project, thread } => {
            let (_, generation, _) = host.schedules.connections.shared_identity(host, project)?;
            let result = super::session_commands::shared_rpc(
                host,
                project,
                "thread/read",
                json!({"threadId":thread,"includeTurns":false}),
            )
            .await?;
            ensure!(result["thread"]["id"] == *thread, "FORBIDDEN");
            let summary = serde_json::from_value(
                json!({"id":thread,"name":result["thread"]["name"].as_str()}),
            )?;
            view.projects.push(ShellProject {
                project_id: project.clone(),
                alias: None,
                logical_project_id: None,
                worktree: None,
                worktree_removed: false,
                projectless: false,
                workspace: Default::default(),
                workspace_available: None,
                execution_ready: None,
                state: "ready".into(),
                schedule_activation_suppressed: false,
                service_generation: Some(generation),
                summaries: shell::Summaries::Fresh {
                    items: vec![summary],
                },
                attention: shell::Attention::Unknown,
                task_revision: None,
                model_catalog_revision: None,
                kind: None,
            });
        }
    }
    Ok(view)
}

pub(super) struct Subscription {
    surface: Option<ScopedSurfacePrincipal>,
    id: String,
    connection: String,
    generation: String,
    sequence: u64,
    view: ShellView,
    scope: Option<(std::collections::BTreeSet<String>, String)>,
}
impl Subscription {
    pub(super) async fn open(host: &Host, connection: &str) -> Result<(Self, Value)> {
        let view = host.read_models.read(host, true).await?;
        let sub = Self {
            id: uuid::Uuid::new_v4().to_string(),
            connection: connection.into(),
            generation: host.identity.generation.clone(),
            sequence: 0,
            view,
            scope: None,
            surface: None,
        };
        let mut result = sub.keys();
        result["snapshot"] = serde_json::to_value(&sub.view)?;
        result["snapshot"]["browserProviderEffective"] = host.browsers().router.effective(host);
        Ok((sub, result))
    }
    pub(super) async fn open_surface(
        host: &Rc<Host>,
        connection: &str,
        principal: ScopedSurfacePrincipal,
    ) -> Result<(Self, Value)> {
        if let Surface::Trajectory { project, .. } = &principal.surface {
            super::session_commands::wait_running_project(host, project).await?;
        }
        let view = surface_view(host, &principal).await?;
        let sub = Self {
            id: uuid::Uuid::new_v4().to_string(),
            connection: connection.into(),
            generation: host.identity.generation.clone(),
            sequence: 0,
            view,
            scope: None,
            surface: Some(principal),
        };
        let mut result = sub.keys();
        result["snapshot"] = serde_json::to_value(&sub.view)?;
        if let Some(p) = &sub.surface
            && p.surface == Surface::Settings
        {
            result["snapshot"]["scopedSettingsCapabilities"] = p.settings_capabilities();
            result["snapshot"]["browserProviderEffective"] = host.browsers().router.effective(host);
        }
        Ok((sub, result))
    }
    pub(super) fn id(&self) -> &str {
        &self.id
    }
    pub(super) async fn open_remote(
        host: &Host,
        connection: &str,
        generation: &str,
        projects: std::collections::BTreeSet<String>,
        source: &str,
    ) -> Result<(Self, Value)> {
        let (mut sub, _) = Self::open(host, connection).await?;
        sub.generation = generation.into();
        sub.scope = Some((projects, source.into()));
        sub.view = restrict(sub.view, sub.scope.as_ref().unwrap());
        let mut result = sub.keys();
        result["snapshot"] = serde_json::to_value(&sub.view)?;
        Ok((sub, result))
    }
    fn keys(&self) -> Value {
        json!({"connectionId":self.connection,"gatewayGeneration":self.generation,"subscriptionId":self.id,"sequence":self.sequence})
    }
    pub(super) fn invalidated(&self) -> Value {
        let mut event = self.keys();
        event["event"] = json!("shell.invalidated");
        event["sequence"] = json!(self.sequence + 1);
        event
    }
    pub(super) async fn refresh(&mut self, host: &Host) -> Result<Option<Value>> {
        let mut view = if let Some(p) = &self.surface {
            surface_view(host, p).await?
        } else {
            host.read_models.shell(host).await?
        };
        if let Some(scope) = &self.scope {
            view = restrict(view, scope);
        }
        if view == self.view {
            return Ok(None);
        }
        let old_projects: BTreeMap<_, _> = self
            .view
            .projects
            .iter()
            .map(|p| (&p.project_id, p))
            .collect();
        let new_projects: BTreeMap<_, _> =
            view.projects.iter().map(|p| (&p.project_id, p)).collect();
        let old_nav: BTreeMap<_, _> = self
            .view
            .navigation
            .iter()
            .map(|n| (&n.source_id, n))
            .collect();
        let new_nav: BTreeMap<_, _> = view.navigation.iter().map(|n| (&n.source_id, n)).collect();
        let upsert: Vec<&ShellProject> = new_projects
            .iter()
            .filter(|(id, p)| old_projects.get(*id).copied() != Some(*p))
            .map(|(_, p)| *p)
            .collect();
        let removed: Vec<_> = old_projects
            .keys()
            .filter(|id| !new_projects.contains_key(*id))
            .collect();
        let nav_upsert: Vec<_> = new_nav
            .iter()
            .filter(|(id, n)| old_nav.get(*id).copied() != Some(*n))
            .map(|(_, n)| *n)
            .collect();
        let nav_removed: Vec<_> = old_nav
            .keys()
            .filter(|id| !new_nav.contains_key(*id))
            .collect();
        let delta = json!({"projects":{"upsert":upsert,"remove":removed},"navigation":{"upsert":nav_upsert,"remove":nav_removed}});
        self.view = view;
        self.sequence += 1;
        let mut result = self.keys();
        result["event"] = json!("shell.updated");
        result["delta"] = delta;
        Ok(Some(result))
    }
}

fn restrict(
    mut view: ShellView,
    (projects, source): &(std::collections::BTreeSet<String>, String),
) -> ShellView {
    view.projects.retain(|project| {
        projects.contains(&project.project_id)
            || (super::cloud_sessions::CloudSessions::is_virtual(&project.project_id)
                && project
                    .logical_project_id
                    .as_ref()
                    .is_some_and(|logical| projects.contains(logical))
                && project
                    .alias
                    .as_ref()
                    .is_some_and(|alias| alias.source_id == *source))
    });
    view.navigation
        .retain(|navigation| navigation.source_id == *source);
    for navigation in &mut view.navigation {
        // 应用偏好只给本机不限范围的连接；按范围收窄的远程视图不带。
        navigation.settings.clear();
        navigation
            .bindings
            .retain(|binding| projects.contains(&binding.project_id));
        let aliases: std::collections::BTreeSet<_> = navigation
            .bindings
            .iter()
            .map(|binding| binding.alias.clone())
            .collect();
        navigation
            .projects
            .retain(|alias, _| aliases.contains(alias));
        let belongs = |key: &str| {
            key.split_once(':')
                .is_some_and(|(alias, _)| aliases.contains(alias))
        };
        navigation.threads.retain(|key, _| belongs(key));
        navigation
            .project_order
            .retain(|alias| aliases.contains(alias));
        navigation.sidebar_thread_order.retain(|key| belongs(key));
        let sections: std::collections::BTreeSet<_> = navigation
            .projects
            .values()
            .chain(navigation.threads.values())
            .filter_map(|metadata| metadata.section_id.as_deref())
            .collect();
        navigation
            .sections
            .retain(|section| sections.contains(section.id.as_str()));
    }
    view
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn removed_worktree_stays_archived_after_online_observation() -> Result<()> {
        use super::super::{Slot, worktree_catalog};
        use areal_local_service::storage;

        let root = tempfile::tempdir()?;
        let host = super::super::schedules::tests::fixture(root.path());
        let home = host.home.join("workbench/native");
        storage::private_dir(&home)?;
        storage::write(
            &host.home.join("host/identity.json"),
            &host.identity.host_id,
        )?;
        let source = host.slots.borrow()["project"].registration.clone();
        let mut tree = source.clone();
        tree.project_id = "tree".into();
        tree.workspace = host.home.join("checkout");
        tree.data_dir = host.home.join("tree-data");
        storage::private_dir(&tree.workspace)?;
        let id = uuid::Uuid::new_v4().to_string();
        let thread = uuid::Uuid::new_v4().to_string();
        storage::write(
            &home.join("projects.json"),
            &json!([
                {"id":"project","root":source.workspace},
                {"id":"tree","root":tree.workspace,"logicalProjectId":"project","worktreeRequestId":id}
            ]),
        )?;
        let mut operation = json!({"requestId":id,"projectId":"project","executionProjectId":"tree",
            "threadId":thread,"state":"ready","record":{"directory":tree.workspace,
            "target":source.workspace,"branch":"feature","base":"main"}});
        worktree_catalog::persist(&host.home, &home, &mut operation)?;
        host.slots
            .borrow_mut()
            .insert("tree".into(), Slot::imported(tree));
        let models = &host.read_models;
        models.online.borrow_mut().insert(
            "tree".into(),
            Online {
                epoch: models.epoch.get(),
                revision: ("core".into(), "generation".into(), 1),
                summaries: vec![
                    json!({"id":thread,"desktop":{"archived":false},"status":{"type":"active"}}),
                ],
                attention: None,
            },
        );
        let summary = |view: ShellView| {
            let project = view
                .projects
                .into_iter()
                .find(|p| p.project_id == "tree")
                .unwrap();
            assert!(project.worktree.is_some());
            let shell::Summaries::Cached { mut items } = project.summaries else {
                panic!("expected the retained online observation");
            };
            assert_eq!(items.len(), 1);
            assert_eq!(items[0].id, thread);
            items.remove(0)
        };
        let before = summary(models.shell(&host).await?);
        assert!(!before.desktop.archived);
        assert_eq!(before.activity.as_deref(), Some("working"));
        operation["deleted"] = json!(true);
        worktree_catalog::persist(&host.home, &home, &mut operation)?;
        let after = summary(models.shell(&host).await?);
        assert!(after.desktop.archived);
        assert_eq!(after.activity, None);
        Ok(())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn new_subscription_reads_threads_created_on_another_core_connection() {
        use futures_util::{SinkExt, StreamExt};
        use std::{cell::Cell, rc::Rc};
        use tokio_tungstenite::tungstenite::Message;
        tokio::task::LocalSet::new().run_until(async {
            let root = tempfile::tempdir().unwrap();
            let host = Rc::new(super::super::schedules::tests::fixture(root.path()));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let registration = host.slots.borrow()["project"].registration.clone();
            let service = areal_protocol::service::Service {
                identity: areal_protocol::service::Identity {
                    protocol_version: 1, service_id: "fixture".into(), generation: "first".into(),
                    workspace: registration.workspace, data_dir: registration.data_dir,
                    config_fingerprint: "fixture".into(),
                },
                owner: Some(host.owner()), endpoint: format!("ws://{}/", listener.local_addr().unwrap()),
                web_url: String::new(), auth_file: host.home.join("core-auth.json"), log_file: host.home.join("core.log"),
                host_pid: 1, core_pid: 2, state: areal_protocol::service::State::Ready,
            };
            areal_local_service::storage::write(&service.auth_file, &json!({"principals":[{"id":"desktop-owner","token":"fixture"}]})).unwrap();
            let gate = host.slots.borrow()["project"].gate.clone();
            // 本测试只控制目录回复，保留已就绪项目状态，不启动项目监督进程。
            let _guard = gate.write().await;
            {
                let mut slots = host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.state = "ready".into();
                slot.service = Some(service.clone());
                let (writer, lifetime) = areal_local_service::OwnerLifetime::pair().unwrap();
                slot.writer = Some(writer);
                slot.lifetime = Some(Rc::new(lifetime));
            }
            let added = Rc::new(Cell::new(false));
            let reads = Rc::new(Cell::new(0));
            let invalid = Rc::new(Cell::new(false));
            let server_invalid = invalid.clone();
            let hold = Rc::new(Cell::new(false));
            let entered = Rc::new(tokio::sync::Notify::new());
            let released = Rc::new(tokio::sync::Notify::new());
            let (server_hold, server_entered, server_released) = (hold.clone(), entered.clone(), released.clone());
            let (server_added, server_reads) = (added.clone(), reads.clone());
            let server = tokio::task::spawn_local(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(Message::Text(text))) = socket.next().await {
                    let request: Value = serde_json::from_str(&text).unwrap();
                    if request.get("id").is_none() { continue; }
                    let result = match request["method"].as_str().unwrap() {
                        "initialize" => json!({}),
                        "areal/conversation/list" => {
                            server_reads.set(server_reads.get() + 1);
                            if server_hold.get() {
                                server_entered.notify_one();
                                server_released.notified().await;
                            }
                            let mut items = vec![json!({"id":"first","createdAt":1,"updatedAt":1,"desktop":{"archived":false}})];
                            if server_added.get() { items.push(json!({"id":"second","createdAt":2,"updatedAt":2,"desktop":{"archived":false}})); }
                            if server_invalid.get() { items.push(items[0].clone()); }
                            json!({"data":items,"nextCursor":null})
                        },
                        "areal/work/overview" => json!({"data":[],"nextCursor":null}),
                        method => panic!("unexpected method {method}"),
                    };
                    socket.send(Message::Text(json!({"id":request["id"],"result":result}).to_string().into())).await.unwrap();
                }
            });
            let close = host.schedules.connections.connect_test_core(host.clone(), "project", service).await.unwrap();
            let (mut original, first) = Subscription::open(&host, "first-browser").await.unwrap();
            assert_ne!(first["snapshot"]["projects"][0]["summaries"]["state"], "fresh");
            assert_eq!(reads.get(), 0, "the first snapshot does not wait for a Core directory");
            host.read_models.hydrate(&host).await.unwrap();
            let updated = original.refresh(&host).await.unwrap().unwrap();
            assert_eq!(updated["delta"]["projects"]["upsert"][0]["summaries"]["state"], "fresh");
            assert_eq!(updated["delta"]["projects"]["upsert"][0]["summaries"]["items"].as_array().unwrap().len(), 1);
            assert!(original.refresh(&host).await.unwrap().is_none());
            assert_eq!(reads.get(), 1, "unchanged subscriptions reuse their observation");
            added.set(true);
            hold.set(true);
            let (mut second, reopened) = Subscription::open(&host, "second-browser").await.unwrap();
            assert_eq!(reopened["snapshot"]["projects"][0]["summaries"]["state"], "cached");
            assert_eq!(reopened["snapshot"]["projects"][0]["summaries"]["items"].as_array().unwrap().len(), 1);
            let reading = host.clone();
            let hydration = tokio::task::spawn_local(async move {reading.read_models.hydrate(&reading).await.unwrap();});
            entered.notified().await;
            let (mut third, immediate) = tokio::time::timeout(Duration::from_millis(100),
                Subscription::open(&host, "third-browser")).await.expect("a blocked Core read must not delay another subscriber").unwrap();
            assert_eq!(immediate["snapshot"]["projects"][0]["summaries"]["state"], "cached");
            assert_eq!(immediate["snapshot"]["projects"][0]["summaries"]["items"].as_array().unwrap().len(), 1);
            hold.set(false);
            released.notify_one();
            hydration.await.unwrap();
            assert!(third.refresh(&host).await.unwrap().is_none(), "an earlier subscription epoch cannot publish a fresh result");
            host.read_models.hydrate(&host).await.unwrap();
            let updated = second.refresh(&host).await.unwrap().unwrap();
            assert_eq!(updated["delta"]["projects"]["upsert"][0]["summaries"]["state"], "fresh");
            assert_eq!(updated["delta"]["projects"]["upsert"][0]["summaries"]["items"].as_array().unwrap().len(), 2);
            assert_eq!(reads.get(), 3);
            let latest = third.refresh(&host).await.unwrap().unwrap();
            assert_eq!(latest["delta"]["projects"]["upsert"][0]["summaries"]["state"], "fresh");
            assert_eq!(latest["delta"]["projects"]["upsert"][0]["summaries"]["items"].as_array().unwrap().len(), 2);
            invalid.set(true);
            let (mut fourth, cached) = Subscription::open(&host, "fourth-browser").await.unwrap();
            assert_eq!(cached["snapshot"]["projects"][0]["summaries"]["state"], "cached");
            host.read_models.hydrate(&host).await.unwrap();
            assert!(fourth.refresh(&host).await.unwrap().is_none(), "an invalid Core directory must not poison the retained cache");
            invalid.set(false);
            host.read_models.hydrate(&host).await.unwrap();
            assert_eq!(fourth.refresh(&host).await.unwrap().unwrap()["delta"]["projects"]["upsert"][0]["summaries"]["state"], "fresh");
            close();
            server.abort();
        }).await;
    }

    #[tokio::test(start_paused = true)]
    async fn first_shell_snapshot_does_not_wait_for_a_project_lifecycle_lock() {
        let root = tempfile::tempdir().unwrap();
        let host = super::super::schedules::tests::fixture(root.path());
        let gate = host.slots.borrow()["project"].gate.clone();
        let _guard = gate.write().await;
        let result = tokio::time::timeout(
            std::time::Duration::from_millis(10),
            Subscription::open(&host, "window"),
        )
        .await;
        let (_, snapshot) = result
            .expect("the local shell snapshot must not wait for Core lifecycle readiness")
            .unwrap();
        assert_eq!(snapshot["snapshot"]["projects"][0]["projectId"], "project");
        assert!(!host.bin.exists());
    }

    #[tokio::test]
    async fn stopped_project_suppression_changes_publish_without_waking_core() {
        let root = tempfile::tempdir().unwrap();
        let host = super::super::schedules::tests::fixture(root.path());
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();
        let (mut subscription, first) = Subscription::open(&host, "connection").await.unwrap();
        assert_eq!(
            first["snapshot"]["projects"][0]["scheduleActivationSuppressed"],
            false
        );
        host.schedules.suppress("project", true).unwrap();
        let changed = subscription.refresh(&host).await.unwrap().unwrap();
        assert_eq!(
            changed["delta"]["projects"]["upsert"][0]["state"],
            "stopped"
        );
        assert_eq!(
            changed["delta"]["projects"]["upsert"][0]["scheduleActivationSuppressed"],
            true
        );
        assert!(!host.bin.exists());
    }

    #[tokio::test]
    async fn stopped_project_shell_reads_do_not_launch_core_and_deltas_only_include_changes() {
        let root = tempfile::tempdir().unwrap();
        let host = super::super::schedules::tests::fixture(root.path());
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();
        let data = host.slots.borrow()["project"].registration.data_dir.clone();
        let (mut subscription, first) = Subscription::open(&host, "connection").await.unwrap();
        assert_eq!(first["snapshot"]["projects"][0]["projectId"], "project");
        assert_eq!(
            first["snapshot"]["projects"][0]["workspaceAvailable"],
            host.slots.borrow()["project"]
                .registration
                .workspace
                .is_dir()
        );
        assert_eq!(first["snapshot"]["projects"][0]["executionReady"], false);
        assert_eq!(
            first["snapshot"]["projects"][0]["summaries"],
            json!({"state":"unknown","items":[]})
        );
        assert!(subscription.refresh(&host).await.unwrap().is_none());
        host.changed();
        assert!(subscription.refresh(&host).await.unwrap().is_none());
        let renamed = root.path().join("renamed-workspace");
        areal_local_service::storage::private_dir(&renamed).unwrap();
        host.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration
            .workspace = renamed.clone();
        let changed = subscription.refresh(&host).await.unwrap().unwrap();
        assert_eq!(changed["sequence"], 1);
        assert_eq!(
            changed["delta"]["projects"]["upsert"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        assert_eq!(
            changed["delta"]["projects"]["upsert"][0]["workspace"],
            json!(renamed)
        );
        assert_eq!(
            changed["delta"]["navigation"],
            json!({"upsert":[],"remove":[]})
        );
        assert!(changed.get("snapshot").is_none());
        assert!(subscription.refresh(&host).await.unwrap().is_none());
        assert_eq!(subscription.invalidated()["sequence"], 2);
        host.slots.borrow_mut().remove("project");
        let removed = subscription.refresh(&host).await.unwrap().unwrap();
        assert_eq!(removed["sequence"], 2);
        assert_eq!(
            removed["delta"]["projects"],
            json!({"upsert":[],"remove":["project"]})
        );
        assert!(!data.exists(), "shell must not materialize a stopped Store");
        assert!(
            !host.bin.exists(),
            "no Core executable was available to launch"
        );
    }

    #[tokio::test]
    async fn remote_shell_scope_filters_both_projects_and_source_navigation() {
        let root = tempfile::tempdir().unwrap();
        let host = super::super::schedules::tests::fixture(root.path());
        let status = host.status().await.projects;
        let source = root.path().join("source");
        let other = root.path().join("other");
        for path in [&source, &other] {
            areal_local_service::storage::private_dir(path).unwrap();
            areal_local_service::storage::write(&path.join("library.json"), &json!({
                "projects":{"alias":{"title":"Visible","sectionId":"public"},"hidden":{"title":"Private"}},
                "threads":{"alias:thread":{"title":"Visible thread","sectionId":"public"},"hidden:thread":{"title":"Private thread"}},
                "projectOrder":["alias","hidden"],"sidebarThreadOrder":["alias:thread","hidden:thread"],
                "sections":[{"id":"public","title":"Visible"},{"id":"private","title":"Private"}],
                "settings":{"fileOpenTarget":"/Applications/Private.app"}
            })).unwrap();
        }
        let sources: Vec<_> = [("selected", source), ("other", other)]
            .into_iter()
            .map(|(id, home)| shell::NavigationSource {
                host_home: None,
                source_id: id.into(),
                core_home: home,
                conflicting_aliases: Default::default(),
                bindings: vec![shell::NavigationBinding {
                    project_id: "project".into(),
                    alias: "alias".into(),
                    owned: id == "selected",
                    logical_project_id: None,
                    projectless: false,
                }],
            })
            .collect();
        let mut view = shell::snapshot(&status, &sources).unwrap();
        view.navigation
            .iter_mut()
            .find(|source| source.source_id == "selected")
            .unwrap()
            .provider_revision = Some("opaque-provider-revision".into());
        let scoped = serde_json::to_value(restrict(
            view.clone(),
            &(
                std::collections::BTreeSet::from(["project".into()]),
                "selected".into(),
            ),
        ))
        .unwrap();
        assert_eq!(scoped["projects"].as_array().unwrap().len(), 1);
        assert_eq!(scoped["navigation"].as_array().unwrap().len(), 1);
        assert_eq!(scoped["navigation"][0]["sourceId"], "selected");
        assert_eq!(
            scoped["navigation"][0]["providerRevision"],
            "opaque-provider-revision"
        );
        assert_eq!(
            serde_json::to_value(&view).unwrap()["navigation"][0]["settings"]["fileOpenTarget"],
            "/Applications/Private.app"
        );
        assert_eq!(scoped["navigation"][0]["settings"], json!({}));
        assert_eq!(
            scoped["navigation"][0]["sections"],
            json!([{"id":"public","title":"Visible"}])
        );
        let empty =
            serde_json::to_value(restrict(view, &(Default::default(), "selected".into()))).unwrap();
        assert_eq!(empty["projects"], json!([]));
        for key in ["bindings", "projectOrder", "sidebarThreadOrder", "sections"] {
            assert_eq!(empty["navigation"][0][key], json!([]));
        }
        for key in ["projects", "threads"] {
            assert_eq!(empty["navigation"][0][key], json!({}));
        }
    }
}
