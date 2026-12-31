use super::{
    Host,
    conversation_media::{self, MediaCache, MediaParams, MediaReference},
    schedule_connection::{CoreEvent, CoreObservation},
};
use anyhow::{Context, Result, ensure};
use areal_local_service::storage;
use areal_protocol::service::Service;
use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::{path::PathBuf, sync::Arc};

#[cfg(test)]
thread_local! {
    static PAUSE_AFTER_BASELINE_READ: std::cell::RefCell<
        Option<(
            tokio::sync::oneshot::Sender<()>,
            tokio::sync::oneshot::Receiver<()>,
        )>,
    > = const { std::cell::RefCell::new(None) };
}

struct FullHistoryLease {
    snapshot: Arc<areal_engine::PersistedConversation>,
    _capacity: tokio::sync::OwnedSemaphorePermit,
}

enum PersistedSource {
    Full(Box<areal_engine::PersistedConversation>),
    Baseline {
        baseline: Box<areal_engine::PersistedBaseline>,
        /// 本份基线是否在项目 `starting`/`stopping` 过渡期采样；离开过渡期后须核对磁盘源未漂移。
        opened_during_transition: bool,
        full: std::sync::Mutex<Option<FullHistoryLease>>,
    },
}

struct PersistedRead {
    source: PersistedSource,
    data_dir: PathBuf,
    workspace: PathBuf,
    _capacity: tokio::sync::OwnedSemaphorePermit,
}

impl PersistedRead {
    fn materialize_full_for_baseline(
        &self,
        baseline: &areal_engine::PersistedBaseline,
        full: &std::sync::Mutex<Option<FullHistoryLease>>,
        persisted_capacity: Arc<tokio::sync::Semaphore>,
        thread_id: &str,
    ) -> Result<Arc<areal_engine::PersistedConversation>> {
        let mut guard = full.lock().unwrap();
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.snapshot.clone());
        }
        // 懒物化全文前必须核对源文件仍与首屏基线一致，避免将 V2 内容混拼到 V1 snapshotId。
        ensure!(
            baseline.matches_current_source(&self.data_dir)?,
            "RESYNC_REQUIRED"
        );
        // 升级为全文内存快照时必须计入 persisted_capacity（6 并发配额），防止绕过上限。
        let full_capacity = persisted_capacity
            .try_acquire_owned()
            .map_err(|_| super::error("RESOURCE_BUSY", "close another persisted history view"))?;
        let loaded = Arc::new(areal_engine::PersistedConversation::read(
            &self.data_dir,
            &self.workspace,
            thread_id,
        )?);
        ensure!(
            baseline.matches_current_source(&self.data_dir)?,
            "RESYNC_REQUIRED"
        );
        *guard = Some(FullHistoryLease {
            snapshot: loaded.clone(),
            _capacity: full_capacity,
        });
        Ok(loaded)
    }

    fn history(
        &self,
        persisted_capacity: Arc<tokio::sync::Semaphore>,
        thread_id: &str,
        cursor: Option<String>,
        max_bytes: usize,
    ) -> Result<Value> {
        match &self.source {
            PersistedSource::Full(snapshot) => Ok(snapshot.history(cursor, max_bytes)?),
            PersistedSource::Baseline { baseline, full, .. } => {
                let snapshot = self.materialize_full_for_baseline(
                    baseline,
                    full,
                    persisted_capacity,
                    thread_id,
                )?;
                Ok(snapshot.history_with_identity(baseline.snapshot_id(), cursor, max_bytes)?)
            }
        }
    }

    fn blob(&self, uri: &str) -> Result<Vec<u8>> {
        match &self.source {
            PersistedSource::Full(snapshot) => snapshot.blob(&self.data_dir, uri),
            PersistedSource::Baseline { baseline, .. } => baseline.blob(&self.data_dir, uri),
        }
    }
}

fn existing_lock(path: &std::path::Path) -> Result<std::fs::File> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)?;
    let metadata = file.metadata()?;
    ensure!(
        metadata.is_file()
            && metadata.uid() == unsafe { libc::geteuid() }
            && metadata.mode() & 0o022 == 0,
        "PERSISTED_HISTORY_UNAVAILABLE"
    );
    file.try_lock_exclusive()
        .map_err(|_| super::error("RESOURCE_BUSY", "project history is currently owned"))?;
    Ok(file)
}

// 仅已发布、从未建立服务的导入来源可补建互斥锁；仍使用同一服务与 Store 锁顺序。
fn imported_history_lock(path: &std::path::Path) -> Result<std::fs::File> {
    let file = storage::open_private(path, true)?;
    file.try_lock_exclusive()
        .map_err(|_| super::error("RESOURCE_BUSY", "project history is currently owned"))?;
    Ok(file)
}

pub(super) const PAGE_BYTES: usize = 128 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    project_id: String,
    thread_id: String,
    service_generation: String,
    subscription_id: String,
    sequence: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct HistoryParams {
    thread_id: String,
    subscription_id: String,
    view: HistoryView,
    cursor: Option<String>,
    max_bytes: Option<usize>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum HistoryView {
    Own,
    Inherited,
    Reference,
}

pub(super) struct ConversationReader {
    identity: Identity,
    observation: Option<CoreObservation>,
    persisted: Option<Arc<PersistedRead>>,
    barrier: u64,
    pending_delta: Option<(tokio::time::Instant, CoreEvent)>,
    snapshot: Value,
    history_media: std::cell::RefCell<Vec<MediaReference>>,
    media_cache: std::collections::VecDeque<MediaCache>,
    /// 经 hello 能力协商 `conversationTextAppendV1` 后启用，仅对纯文本后缀追加发 `textAppend`。
    text_append: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum OpenMode {
    Auto,
    Live,
    Persisted,
}

impl ConversationReader {
    /// 统一会话打开入口：由 Host 原子决策 Cloud 连接与观察、本地实时读取或持久化快照回退，
    /// 并在单个端到端总预算内结算（严格小于客户端超时，避免超时后遗留孤立订阅）。
    #[expect(
        clippy::too_many_arguments,
        reason = "打开会话需同时校验项目代际、重连模式和云端授权"
    )]
    pub(super) async fn open_auto(
        host: &std::rc::Rc<Host>,
        project: &str,
        expected_generation: Option<&str>,
        thread_id: &str,
        mode: OpenMode,
        reconnect: bool,
        allow_persisted: bool,
        cloud_auth: &super::cloud_sessions::CloudActivationAuth,
    ) -> Result<(Self, Value)> {
        let is_cloud = super::cloud_sessions::CloudSessions::is_virtual(project);
        let budget = if is_cloud {
            std::time::Duration::from_secs(135)
        } else {
            std::time::Duration::from_secs(25)
        };
        tokio::time::timeout(
            budget,
            Self::open_auto_inner(
                host,
                project,
                expected_generation,
                thread_id,
                mode,
                reconnect,
                allow_persisted,
                cloud_auth,
            ),
        )
        .await
        .map_err(|_| {
            if is_cloud {
                crate::wire::staged_error(
                    "CLOUD_HANDSHAKE_TIMEOUT",
                    "cloud_connect",
                    "连接云端沙箱超时，请稍后重试。",
                    Some("cloud session open exceeded end-to-end deadline".into()),
                    true,
                )
            } else {
                crate::wire::staged_error(
                    "CORE_CONNECTION_TIMEOUT",
                    "core_connect",
                    "等待项目连接超时，请稍后重试。",
                    Some("local session open exceeded end-to-end deadline".into()),
                    true,
                )
            }
        })?
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "本地与云端读取共用项目代际和重连约束"
    )]
    async fn open_auto_inner(
        host: &std::rc::Rc<Host>,
        project: &str,
        expected_generation: Option<&str>,
        thread_id: &str,
        mode: OpenMode,
        reconnect: bool,
        allow_persisted: bool,
        cloud_auth: &super::cloud_sessions::CloudActivationAuth,
    ) -> Result<(Self, Value)> {
        ensure!(
            !thread_id.is_empty() && thread_id.len() <= 256,
            "INVALID_PARAMS"
        );
        if super::cloud_sessions::CloudSessions::is_virtual(project) {
            ensure!(
                mode != OpenMode::Persisted,
                super::error(
                    "PERSISTED_HISTORY_UNAVAILABLE",
                    "cloud session history is stored on the remote sandbox"
                )
            );
            host.gateway
                .workbench
                .cloud
                .sessions
                .bound_thread(host, project, thread_id)?;
            if mode == OpenMode::Live {
                let generation = expected_generation.context("INVALID_PARAMS")?;
                return Self::open(host, project, generation, thread_id).await;
            }
            let policy = if reconnect {
                super::cloud_sessions::CloudReconnect::Force
            } else {
                super::cloud_sessions::CloudReconnect::Reuse
            };
            let (scope, reused) = host
                .gateway
                .workbench
                .cloud
                .sessions
                .ensure_connected(host, project, policy, cloud_auth)
                .await?;
            match Self::open(host, project, &scope.identity.1, thread_id).await {
                Ok(opened) => {
                    host.gateway.workbench.cloud.sessions.clear_failure_for(
                        host,
                        project,
                        Some(&scope.lease),
                    );
                    return Ok(opened);
                }
                Err(first_error) if reused && !reconnect => {
                    let retryable = first_error
                        .downcast_ref::<crate::wire::Error>()
                        .is_some_and(|err| {
                            matches!(
                                err.code,
                                "CLOUD_CONNECTION_CLOSED"
                                    | "CLOUD_DISCONNECTED"
                                    | "scheduleHostUnavailable"
                            )
                        })
                        || first_error.to_string() == "RESYNC_REQUIRED";
                    if !retryable {
                        host.gateway.workbench.cloud.sessions.record_failure_for(
                            host,
                            project,
                            Some(&scope.lease),
                            &first_error,
                        );
                        return Err(first_error);
                    }
                    // 仅当当前安装租约仍是本次失败的旧租约时才重连；若另一请求已建立继任租约则直接复用。
                    let (fresh_scope, _) = host
                        .gateway
                        .workbench
                        .cloud
                        .sessions
                        .ensure_connected(
                            host,
                            project,
                            super::cloud_sessions::CloudReconnect::IfLease(scope.lease.clone()),
                            cloud_auth,
                        )
                        .await?;
                    match Self::open(host, project, &fresh_scope.identity.1, thread_id).await {
                        Ok(opened) => {
                            host.gateway.workbench.cloud.sessions.clear_failure_for(
                                host,
                                project,
                                Some(&fresh_scope.lease),
                            );
                            return Ok(opened);
                        }
                        Err(error) => {
                            host.gateway.workbench.cloud.sessions.record_failure_for(
                                host,
                                project,
                                Some(&fresh_scope.lease),
                                &error,
                            );
                            return Err(error);
                        }
                    }
                }
                Err(error) => {
                    host.gateway.workbench.cloud.sessions.record_failure_for(
                        host,
                        project,
                        Some(&scope.lease),
                        &error,
                    );
                    return Err(error);
                }
            }
        }
        match mode {
            OpenMode::Persisted => {
                ensure!(
                    allow_persisted,
                    crate::wire::error("methodNotFound", "persisted history was not negotiated")
                );
                Self::open_persisted(host, project, expected_generation, thread_id).await
            }
            OpenMode::Live => {
                let generation = expected_generation.context("INVALID_PARAMS")?;
                Self::open(host, project, generation, thread_id).await
            }
            OpenMode::Auto => {
                let ready_gen = host.ready_generation(project);
                if let Some(generation) = ready_gen {
                    match Self::open(host, project, &generation, thread_id).await {
                        Ok(opened) => return Ok(opened),
                        Err(error) if allow_persisted => {
                            let is_transient = error
                                .downcast_ref::<crate::wire::Error>()
                                .is_some_and(|err| {
                                    matches!(
                                        err.code,
                                        "scheduleHostUnavailable" | "CORE_CONNECTION_TIMEOUT"
                                    )
                                })
                                || matches!(
                                    error.to_string().as_str(),
                                    "RESYNC_REQUIRED" | "CORE_UNAVAILABLE"
                                );
                            if !is_transient {
                                return Err(error);
                            }
                            if let Ok(persisted) =
                                Self::open_persisted(host, project, None, thread_id).await
                            {
                                return Ok(persisted);
                            }
                            if let Some(next_gen) = host.ready_generation(project) {
                                return Self::open(host, project, &next_gen, thread_id).await;
                            }
                            return Err(error);
                        }
                        Err(error) => return Err(error),
                    }
                }
                if allow_persisted {
                    match Self::open_persisted(host, project, None, thread_id).await {
                        Ok(opened) => return Ok(opened),
                        Err(error) => {
                            // 仅 Core 持有事实文件锁时才等待其 ready 接管；持久只读名额满不得误判为 Core 启动而空等 10s。
                            let busy =
                                error
                                    .downcast_ref::<crate::wire::Error>()
                                    .is_some_and(|err| {
                                        err.code == "RESOURCE_BUSY"
                                            && err.message == "project history is currently owned"
                                    });
                            if busy {
                                // Core 正接管 Store 锁：等待当前 ready 代际建立后切入实时观察。
                                let deadline = tokio::time::Instant::now()
                                    + std::time::Duration::from_secs(10);
                                let mut changes = host.changes.subscribe();
                                while tokio::time::Instant::now() < deadline {
                                    if let Some(generation) = host.ready_generation(project) {
                                        return Self::open(host, project, &generation, thread_id)
                                            .await;
                                    }
                                    let wait =
                                        tokio::time::timeout_at(deadline, changes.changed()).await;
                                    if wait.is_err() {
                                        break;
                                    }
                                }
                            }
                            return Err(error);
                        }
                    }
                }
                Err(crate::wire::staged_error(
                    "CORE_UNAVAILABLE",
                    "conversation_observe",
                    "项目服务尚未就绪，请稍后重试。",
                    Some("local project service is not ready".into()),
                    true,
                ))
            }
        }
    }

    pub(super) async fn open(
        host: &Host,
        project: &str,
        generation: &str,
        thread_id: &str,
    ) -> Result<(Self, Value)> {
        ensure!(
            !thread_id.is_empty() && thread_id.len() <= 256,
            "INVALID_PARAMS"
        );
        let (snapshot, barrier, observation) =
            if super::cloud_sessions::CloudSessions::is_virtual(project) {
                host.gateway
                    .workbench
                    .cloud
                    .sessions
                    .bound_thread(host, project, thread_id)?;
                let scope = host.gateway.workbench.cloud.sessions.scope(host, project)?;
                ensure!(scope.identity.1 == generation, "RESYNC_REQUIRED");
                host.schedules
                    .connections
                    .cloud_observe(
                        host,
                        project,
                        &scope.lease,
                        generation,
                        thread_id,
                        PAGE_BYTES,
                    )
                    .await?
            } else {
                host.schedules
                    .connections
                    .ready(host, project, generation)
                    .await?;
                host.schedules
                    .connections
                    .conversation_observe(host, project, generation, thread_id, PAGE_BYTES)
                    .await?
            };
        check_size(&snapshot)?;
        let reader = Self {
            identity: Identity {
                project_id: project.into(),
                thread_id: thread_id.into(),
                service_generation: generation.into(),
                subscription_id: uuid::Uuid::new_v4().to_string(),
                sequence: 0,
            },
            observation: Some(observation),
            persisted: None,
            barrier,
            snapshot,
            history_media: Default::default(),
            media_cache: Default::default(),
            pending_delta: None,
            text_append: false,
        };
        let mut result = reader.keys();
        result["snapshot"] = reader.snapshot.clone();
        Ok((reader, result))
    }

    /// 绕过项目生命周期写锁 gate，以只读 WAL 模式直接点查 Core 发布的 SQLite 首屏投影。
    /// 若数据库缺失/损坏、未生成投影或干净停机下源文件已变更，则返回 Ok(None) 回退到原事实路径。
    async fn try_open_persisted_baseline(
        host: &Host,
        project: &str,
        expected_generation: Option<&str>,
        thread_id: &str,
    ) -> Result<Option<(Self, Value)>> {
        ensure!(
            !host.registry.unpublished_reserved(project)?,
            super::error(
                "PERSISTED_HISTORY_UNAVAILABLE",
                "project source is not published"
            )
        );
        let (registration, slot_state, slot_has_service) = {
            let slots = host.slots.borrow();
            let slot = slots
                .get(project)
                .context("PERSISTED_HISTORY_UNAVAILABLE")?;
            (
                slot.registration.clone(),
                slot.state.clone(),
                slot.service.is_some(),
            )
        };
        let imported_without_service = !slot_has_service
            && host
                .registry
                .published()?
                .iter()
                .any(|published| published == &registration);
        let Ok(capacity) = host.read_models.baseline_capacity().try_acquire_owned() else {
            return Ok(None);
        };
        let home = host.home.clone();
        let current_owner = host.owner();
        let id = thread_id.to_owned();
        let expected = expected_generation.map(str::to_owned);
        let copied = registration.clone();
        let allow_stale = matches!(slot_state.as_str(), "starting" | "stopping");
        let opened = tokio::task::spawn_blocking(move || -> Result<Option<_>> {
            let directory = storage::registry(&home, &Host::service_id(&copied))?;
            let descriptor = directory.join("service.json");
            let service: Option<Service> = storage::read_optional(&descriptor)?;
            let binding: Option<PathBuf> =
                storage::read_optional(&copied.data_dir.join("service-workspace"))?;
            let imported = service.is_none() && imported_without_service && expected.is_none();
            if let Some(service) = &service {
                if service.identity.protocol_version != 1
                    || service.identity.service_id != Host::service_id(&copied)
                    || service.identity.data_dir != copied.data_dir
                    || service.identity.workspace != copied.workspace
                    || binding.as_ref() != Some(&copied.workspace)
                    || service.state == areal_protocol::service::State::Unavailable
                    || service
                        .owner
                        .as_ref()
                        .is_some_and(|owner| owner != &current_owner)
                    || expected
                        .as_ref()
                        .is_some_and(|generation| generation != &service.identity.generation)
                {
                    return Ok(None);
                }
            } else if !imported || binding.is_some() {
                return Ok(None);
            }
            let Some(baseline_read) = areal_engine::PersistedBaseline::read_readonly(
                &copied.data_dir,
                &copied.workspace,
                &id,
                allow_stale,
            )?
            else {
                return Ok(None);
            };
            let Some(baseline_value) = baseline_read.materialize_snapshot(PAGE_BYTES - 256)? else {
                return Ok(None);
            };
            let generation = service
                .map(|service| service.identity.generation)
                .unwrap_or_else(|| format!("persisted:{}", baseline_read.snapshot_id()));
            Ok(Some((generation, baseline_read, baseline_value)))
        })
        .await?
        .map_err(|cause| {
            if cause.downcast_ref::<super::wire::Error>().is_some() {
                cause
            } else {
                super::error(
                    "PERSISTED_HISTORY_UNAVAILABLE",
                    format!("cannot inspect persisted baseline: {cause:#}"),
                )
            }
        })?;
        let Some((generation, baseline_read, mut baseline_value)) = opened else {
            return Ok(None);
        };
        #[cfg(test)]
        {
            let hook = PAUSE_AFTER_BASELINE_READ.with(|cell| cell.borrow_mut().take());
            if let Some((entered, resume)) = hook {
                let _ = entered.send(());
                let _ = resume.await;
            }
        }
        // 异步读盘返回后重新核验发布权限、项目状态与源新鲜度：
        // 若期间已从 starting/stopping 进入 stopped 等稳态，不得再交付过期基线，回退原事实路径读取最新正文。
        ensure!(
            !host.registry.unpublished_reserved(project)?,
            super::error(
                "PERSISTED_HISTORY_UNAVAILABLE",
                "project source is not published"
            )
        );
        let delivery_state = host
            .slots
            .borrow()
            .get(project)
            .map(|slot| slot.state.clone());
        let still_allows_stale = delivery_state
            .as_deref()
            .is_some_and(|state| matches!(state, "starting" | "stopping"));
        if !still_allows_stale
            && (!baseline_read.is_fresh()
                || !baseline_read.matches_current_source(&registration.data_dir)?)
        {
            return Ok(None);
        }
        // 只要采样或交付任一时刻不在稳态 stopped（例如 ready/starting/stopping），Core 仍可能在停机收尾写入新版本；
        // 进入 stopped 后必须在 current() 复核源文件是否漂移。
        let opened_during_transition =
            slot_state != "stopped" || delivery_state.as_deref() != Some("stopped");
        let access =
            json!({"kind":"persisted","readOnly":true,"snapshotId":baseline_read.snapshot_id()});
        baseline_value["access"] = access.clone();
        check_size(&baseline_value)?;
        let reader = Self {
            identity: Identity {
                project_id: project.into(),
                thread_id: thread_id.into(),
                service_generation: generation,
                subscription_id: uuid::Uuid::new_v4().to_string(),
                sequence: 0,
            },
            observation: None,
            persisted: Some(Arc::new(PersistedRead {
                source: PersistedSource::Baseline {
                    baseline: Box::new(baseline_read),
                    opened_during_transition,
                    full: std::sync::Mutex::new(None),
                },
                data_dir: registration.data_dir,
                workspace: registration.workspace,
                _capacity: capacity,
            })),
            barrier: 0,
            snapshot: baseline_value,
            history_media: Default::default(),
            media_cache: Default::default(),
            pending_delta: None,
            text_append: false,
        };
        ensure!(reader.current(host), "RESYNC_REQUIRED");
        let mut result = reader.keys();
        result["snapshot"] = reader.snapshot.clone();
        result["access"] = access;
        Ok(Some((reader, result)))
    }

    pub(super) async fn open_persisted(
        host: &Host,
        project: &str,
        expected_generation: Option<&str>,
        thread_id: &str,
    ) -> Result<(Self, Value)> {
        if let Some(opened) =
            Self::try_open_persisted_baseline(host, project, expected_generation, thread_id).await?
        {
            return Ok(opened);
        }
        let gate = host.gate(project)?;
        let _guard = gate.read().await;
        ensure!(
            !host.registry.unpublished_reserved(project)?,
            super::error(
                "PERSISTED_HISTORY_UNAVAILABLE",
                "project source is not published"
            )
        );
        let registration = host
            .slots
            .borrow()
            .get(project)
            .context("PERSISTED_HISTORY_UNAVAILABLE")?
            .registration
            .clone();
        let removed = super::worktree_catalog::lifecycle::registration_state(host, &registration)?
            .as_deref()
            == Some("removed");
        let imported_without_service = host
            .slots
            .borrow()
            .get(project)
            .is_some_and(|slot| slot.service.is_none())
            && (removed
                || host
                    .registry
                    .published()?
                    .iter()
                    .any(|published| published == &registration));
        let capacity = host
            .read_models
            .persisted_capacity()
            .try_acquire_owned()
            .map_err(|_| super::error("RESOURCE_BUSY", "close another persisted history view"))?;
        let home = host.home.clone();
        let id = thread_id.to_owned();
        let expected = expected_generation.map(str::to_owned);
        let copied = registration.clone();
        let (generation, snapshot, mut baseline, capacity) =
            tokio::task::spawn_blocking(move || -> Result<_> {
                let capacity = capacity;
                let directory = storage::registry(&home, &Host::service_id(&copied))?;
                let descriptor = directory.join("service.json");
                let descriptor_absent = match std::fs::symlink_metadata(&descriptor) {
                    Ok(_) => false,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
                    Err(error) => return Err(error.into()),
                };
                let imported = descriptor_absent && imported_without_service && expected.is_none();
                if imported {
                    ensure!(
                        copied.data_dir.canonicalize()? == copied.data_dir,
                        "PERSISTED_HISTORY_UNAVAILABLE"
                    );
                    storage::private_dir(&directory)?;
                    ensure!(
                        directory.canonicalize()? == directory,
                        "PERSISTED_HISTORY_UNAVAILABLE"
                    );
                }
                let lock = |path: &std::path::Path| {
                    if imported {
                        imported_history_lock(path)
                    } else {
                        existing_lock(path)
                    }
                };
                let _startup = lock(&directory.join("start.lock"))?;
                // 在启动锁内重读；已存在服务绝不降级为无代际读取。
                let service: Option<Service> = storage::read_optional(&descriptor)?;
                ensure!(
                    service.is_some() || imported,
                    "PERSISTED_HISTORY_UNAVAILABLE"
                );
                let data_lock = |path: &std::path::Path| {
                    if service.is_none() {
                        imported_history_lock(path)
                    } else {
                        existing_lock(path)
                    }
                };
                let _service = data_lock(&copied.data_dir.join("service.lock"))?;
                let _store = data_lock(&copied.data_dir.join("owner.lock"))?;
                let binding: Option<PathBuf> =
                    storage::read_optional(&copied.data_dir.join("service-workspace"))?;
                if let Some(service) = &service {
                    ensure!(
                        service.identity.protocol_version == 1
                            && service.identity.service_id == Host::service_id(&copied)
                            && service.identity.data_dir == copied.data_dir
                            && service.identity.workspace == copied.workspace
                            && expected
                                .as_ref()
                                .is_none_or(|generation| generation == &service.identity.generation)
                            && binding.as_ref() == Some(&copied.workspace),
                        "PERSISTED_HISTORY_UNAVAILABLE"
                    );
                } else {
                    ensure!(
                        binding.is_none()
                            || (removed && binding.as_ref() == Some(&copied.workspace)),
                        "PERSISTED_HISTORY_UNAVAILABLE"
                    );
                }
                let snapshot = areal_engine::PersistedConversation::read(
                    &copied.data_dir,
                    &copied.workspace,
                    &id,
                )?;
                let baseline = snapshot.snapshot(PAGE_BYTES - 256)?;
                ensure!(
                    serde_json::to_value(storage::read_optional::<Service>(&descriptor)?)?
                        == serde_json::to_value(&service)?,
                    "PERSISTED_HISTORY_UNAVAILABLE"
                );
                for (path, file) in [
                    (directory.join("start.lock"), &_startup),
                    (copied.data_dir.join("service.lock"), &_service),
                    (copied.data_dir.join("owner.lock"), &_store),
                ] {
                    let held = file.metadata()?;
                    let named = std::fs::symlink_metadata(path)?;
                    ensure!(
                        named.is_file() && named.dev() == held.dev() && named.ino() == held.ino(),
                        "PERSISTED_HISTORY_UNAVAILABLE"
                    );
                }
                // 无服务的只读订阅使用快照身份，不写服务描述，也不授予执行代际。
                let generation = service
                    .map(|service| service.identity.generation)
                    .unwrap_or_else(|| format!("persisted:{}", snapshot.snapshot_id()));
                Ok((generation, snapshot, baseline, capacity))
            })
            .await?
            .map_err(|cause| {
                if cause.downcast_ref::<super::wire::Error>().is_some()
                    || matches!(
                        cause.downcast_ref::<areal_engine::Error>(),
                        Some(areal_engine::Error::HistoryRead { .. })
                    )
                {
                    cause
                } else if cause.to_string() == "PERSISTED_HISTORY_LIMIT" {
                    super::error(
                        "LIMIT_EXCEEDED",
                        "persisted history exceeds the snapshot limit",
                    )
                } else {
                    super::error(
                        "PERSISTED_HISTORY_UNAVAILABLE",
                        format!("cannot inspect persisted history: {cause:#}"),
                    )
                }
            })?;
        let access =
            json!({"kind":"persisted","readOnly":true,"snapshotId":snapshot.snapshot_id()});
        baseline["access"] = access.clone();
        check_size(&baseline)?;
        let reader = Self {
            identity: Identity {
                project_id: project.into(),
                thread_id: thread_id.into(),
                service_generation: generation,
                subscription_id: uuid::Uuid::new_v4().to_string(),
                sequence: 0,
            },
            observation: None,
            persisted: Some(Arc::new(PersistedRead {
                source: PersistedSource::Full(Box::new(snapshot)),
                data_dir: registration.data_dir,
                workspace: registration.workspace,
                _capacity: capacity,
            })),
            barrier: 0,
            snapshot: baseline,
            history_media: Default::default(),
            media_cache: Default::default(),
            pending_delta: None,
            text_append: false,
        };
        ensure!(reader.current(host), "RESYNC_REQUIRED");
        let mut result = reader.keys();
        result["snapshot"] = reader.snapshot.clone();
        result["access"] = access;
        Ok((reader, result))
    }

    pub(super) fn project(&self) -> &str {
        &self.identity.project_id
    }
    pub(super) fn thread(&self) -> &str {
        &self.identity.thread_id
    }
    pub(super) fn generation(&self) -> &str {
        &self.identity.service_generation
    }
    pub(super) fn subscription(&self) -> &str {
        &self.identity.subscription_id
    }
    pub(super) fn current(&self, host: &Host) -> bool {
        if let Some(observation) = &self.observation {
            return observation.current(host);
        }
        let Some(persisted) = &self.persisted else {
            return false;
        };
        host.slots.borrow().get(self.project()).is_some_and(|slot| {
            let transitional = matches!(slot.state.as_str(), "starting" | "stopping");
            if let PersistedSource::Baseline {
                baseline,
                opened_during_transition,
                ..
            } = &persisted.source
                && !transitional
                && (!baseline.is_fresh()
                    || (*opened_during_transition
                        && !baseline
                            .matches_current_source(&persisted.data_dir)
                            .unwrap_or(false)))
            {
                // 过渡期交付的基线（无论采样时是否新鲜）在项目进入 stopped/ready 后，若已过期或磁盘源已漂移则立刻失效。
                return false;
            }
            slot.registration.data_dir == persisted.data_dir
                && slot.registration.workspace == persisted.workspace
                && (transitional
                    || slot
                        .service
                        .as_ref()
                        .is_none_or(|service| service.identity.generation == self.generation()))
        })
    }
    pub(super) fn model(&self) -> Option<Value> {
        self.snapshot["thread"]["desktop"]["configuration"]
            .get("model")
            .cloned()
    }
    pub(super) fn set_text_append(&mut self, enabled: bool) {
        self.text_append = enabled;
    }

    fn keys(&self) -> Value {
        let mut value = serde_json::to_value(&self.identity).unwrap();
        value["view"] = json!("conversation");
        value
    }
    pub(super) async fn next_event(&mut self) -> Result<Option<CoreEvent>> {
        let Some(observation) = self.observation.as_mut() else {
            return std::future::pending().await;
        };
        use tokio::sync::broadcast::error::RecvError;
        loop {
            // select 可被别的订阅、命令或心跳取消，已消费的 delta 与原截止时间须留在 reader 中。
            let received = if let Some((deadline, _)) = &self.pending_delta {
                tokio::select! {
                    biased;
                    _ = tokio::time::sleep_until(*deadline) => return Ok(self.pending_delta.take().map(|(_,event)|event)),
                    event = observation.events.recv() => event,
                }
            } else {
                observation.events.recv().await
            };
            match received {
                Ok(event)
                    if event.sequence > self.barrier
                        && event.value["method"] == "item/agentMessage/delta"
                        && event.value["params"]["threadId"].as_str()
                            == Some(&self.identity.thread_id) =>
                {
                    let deadline = self
                        .pending_delta
                        .as_ref()
                        .map(|(at, _)| *at)
                        .unwrap_or_else(|| {
                            tokio::time::Instant::now() + std::time::Duration::from_millis(40)
                        });
                    self.pending_delta = Some((deadline, event));
                }
                Ok(event) => {
                    if event.sequence > self.barrier
                        && event_thread(&event) == Some(&self.identity.thread_id)
                    {
                        self.pending_delta = None;
                    }
                    return Ok(Some(event));
                }
                Err(RecvError::Lagged(_)) => {
                    self.pending_delta = None;
                    return Ok(None);
                }
                Err(RecvError::Closed) => anyhow::bail!("RESYNC_REQUIRED"),
            }
        }
    }
    pub(super) async fn event(
        &mut self,
        host: &Host,
        event: Option<CoreEvent>,
    ) -> Result<Option<Value>> {
        ensure!(self.current(host), "RESYNC_REQUIRED");
        if let Some(event) = event {
            if event.sequence <= self.barrier {
                return Ok(None);
            }
            if event_thread(&event) != Some(&self.identity.thread_id) {
                return Ok(None);
            }
        }
        let (snapshot, barrier) = self
            .observation
            .as_ref()
            .context("RESYNC_REQUIRED")?
            .snapshot(host)
            .await?;
        ensure!(barrier >= self.barrier, "RESYNC_REQUIRED");
        check_size(&snapshot)?;
        let patch = difference_with_mode(&self.snapshot, &snapshot, self.text_append)?;
        self.snapshot = snapshot;
        self.barrier = barrier;
        let Some(patch) = patch else {
            return Ok(None);
        };
        self.identity.sequence += 1;
        let mut result = self.keys();
        result["event"] = json!("session.updated");
        result["patch"] = patch;
        Ok(Some(result))
    }
    pub(super) async fn history(&self, host: &Host, params: HistoryParams) -> Result<Value> {
        ensure!(
            params.thread_id == self.identity.thread_id
                && params.subscription_id == self.identity.subscription_id,
            "INVALID_PARAMS"
        );
        let max_bytes = params.max_bytes.unwrap_or(PAGE_BYTES);
        ensure!((1024..=PAGE_BYTES).contains(&max_bytes), "INVALID_PARAMS");
        ensure!(
            params
                .cursor
                .as_ref()
                .is_none_or(|cursor| !cursor.is_empty() && cursor.len() <= 16384),
            "INVALID_PARAMS"
        );
        ensure!(self.current(host), "RESYNC_REQUIRED");
        let view = serde_json::to_value(params.view)?;
        let page = if let Some(persisted) = &self.persisted {
            ensure!(
                view == "own",
                super::error(
                    "PERSISTED_HISTORY_VIEW_UNAVAILABLE",
                    "only own history is available in this snapshot"
                )
            );
            let persisted = persisted.clone();
            let persisted_capacity = host.read_models.persisted_capacity();
            let thread_id = self.identity.thread_id.clone();
            tokio::task::spawn_blocking(move || {
                persisted.history(persisted_capacity, &thread_id, params.cursor, max_bytes)
            })
            .await??
        } else {
            self.observation
                .as_ref()
                .context("RESYNC_REQUIRED")?
                .history(
                    host,
                    view.as_str().unwrap(),
                    params.cursor.as_deref(),
                    max_bytes,
                )
                .await?
        };
        ensure!(self.current(host), "RESYNC_REQUIRED");
        check_size(&page)?;
        *self.history_media.borrow_mut() = conversation_media::page_references(&page);
        let mut result = self.keys();
        result["page"] = page;
        Ok(result)
    }
    pub(super) async fn media(&mut self, host: &Host, value: &Value) -> Result<Value> {
        let params: MediaParams =
            serde_json::from_value(value.clone()).map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
        ensure!(
            params.view == "conversation"
                && params.thread_id == self.identity.thread_id
                && params.subscription_id == self.identity.subscription_id
                && params.service_generation == self.identity.service_generation,
            "INVALID_PARAMS"
        );
        let offset = params.offset.unwrap_or(0);
        let length = params.length.unwrap_or(32 * 1024);
        ensure!(
            (1..=64 * 1024).contains(&length) && offset < conversation_media::MAX_BYTES,
            "INVALID_PARAMS"
        );
        ensure!(self.current(host), "RESYNC_REQUIRED");
        let requested = MediaReference::requested(&params)?;
        if let Some(index) = self
            .media_cache
            .iter()
            .position(|cache| cache.reference.matches(&params))
        {
            let hit = self.media_cache.remove(index).unwrap();
            self.media_cache.push_front(hit);
        } else {
            let reference = if let Some(persisted) = &self.persisted {
                let persisted = persisted.clone();
                let thread = self.identity.thread_id.clone();
                let snapshot_refs = conversation_media::snapshot_references(&self.snapshot);
                let history_refs = self.history_media.borrow().clone();
                if let Some(found) = snapshot_refs
                    .into_iter()
                    .chain(history_refs)
                    .find(|reference| reference.matches(&params))
                {
                    found
                } else {
                    let persisted_capacity = host.read_models.persisted_capacity();
                    tokio::task::spawn_blocking(move || match &persisted.source {
                        PersistedSource::Full(snapshot) => snapshot
                            .thread()
                            .turns
                            .iter()
                            .flat_map(|turn| {
                                turn.items.iter().flat_map(|item| {
                                    conversation_media::item_references(
                                        &thread,
                                        &turn.id,
                                        &serde_json::to_value(item).unwrap(),
                                    )
                                })
                            })
                            .find(|reference| reference.matches(&params))
                            .context("RESOURCE_UNAVAILABLE"),
                        PersistedSource::Baseline { baseline, full, .. } => {
                            // 重开持久化基线 reader 后，若客户端保留的旧页直接请求媒体引用，
                            // 复用与 history() 相同的源版本复核与 persisted_capacity 配额按需加载全文。
                            let snapshot = persisted.materialize_full_for_baseline(
                                baseline,
                                full,
                                persisted_capacity,
                                &thread,
                            )?;
                            snapshot
                                .thread()
                                .turns
                                .iter()
                                .flat_map(|turn| {
                                    turn.items.iter().flat_map(|item| {
                                        conversation_media::item_references(
                                            &thread,
                                            &turn.id,
                                            &serde_json::to_value(item).unwrap(),
                                        )
                                    })
                                })
                                .find(|reference| reference.matches(&params))
                                .context("RESOURCE_UNAVAILABLE")
                        }
                    })
                    .await??
                }
            } else {
                conversation_media::snapshot_references(&self.snapshot)
                    .into_iter()
                    .chain(self.history_media.borrow().iter().cloned())
                    .find(|reference| reference.matches(&params))
                    .unwrap_or(requested)
            };
            let cache = if let Some(persisted) = &self.persisted {
                let persisted = persisted.clone();
                let uri = reference.uri.clone();
                let bytes = tokio::task::spawn_blocking(move || persisted.blob(&uri))
                    .await?
                    .map_err(|_| anyhow::anyhow!("RESOURCE_UNAVAILABLE"))?;
                conversation_media::from_bytes(reference, bytes)
            } else if let Some(bytes) = self
                .observation
                .as_ref()
                .context("RESYNC_REQUIRED")?
                .remote_media(host, &reference)
                .await?
            {
                conversation_media::from_bytes(reference, bytes)
            } else {
                conversation_media::fetch(
                    self.observation
                        .as_ref()
                        .context("RESYNC_REQUIRED")?
                        .service(),
                    &self.identity.thread_id,
                    reference,
                    || {
                        ensure!(self.current(host), "RESYNC_REQUIRED");
                        Ok(())
                    },
                )
                .await
            };
            ensure!(self.current(host), "RESYNC_REQUIRED");
            self.media_cache.push_front(cache?);
            while self.media_cache.len() > 8
                || self.media_cache.iter().map(MediaCache::len).sum::<usize>()
                    > 2 * conversation_media::MAX_BYTES
            {
                self.media_cache.pop_back();
            }
        }
        ensure!(self.current(host), "RESYNC_REQUIRED");
        let chunk = self.media_cache.front().unwrap().chunk(offset, length)?;
        let mut result = self.keys();
        result
            .as_object_mut()
            .unwrap()
            .extend(chunk.as_object().unwrap().clone());
        Ok(result)
    }
    pub(super) fn invalidated(&self, error: &anyhow::Error) -> Value {
        let mut result = self.keys();
        result["event"] = json!("session.invalidated");
        result["sequence"] = json!(self.identity.sequence + 1);
        if let Some(classified) = crate::read_errors::classify_read_error("session.open", error) {
            let mut err = json!({
                "code": classified.code,
                "message": classified.message,
                "retryable": classified.retryable,
            });
            if let Some(native) =
                error.downcast_ref::<crate::server::schedule_connection::RpcFailure>()
            {
                err["coreError"] = native.0.clone();
            } else if let Some(core_error) = classified.synthesized_core_error {
                err["coreError"] = core_error;
            }
            result["error"] = err;
            return result;
        }
        let code = if error.to_string() == "RESOURCE_UNAVAILABLE" {
            "RESOURCE_UNAVAILABLE"
        } else {
            "RESYNC_REQUIRED"
        };
        result["error"] = json!({"code":code,"message":"观察连接已变化；请重新打开会话"});
        result
    }
}

fn event_thread(event: &CoreEvent) -> Option<&str> {
    let params = &event.value["params"];
    params
        .get("threadId")
        .or_else(|| params["interaction"].get("threadId"))
        .or_else(|| params["thread"].get("id"))
        .and_then(Value::as_str)
}

fn check_size(value: &Value) -> Result<()> {
    ensure!(
        serde_json::to_vec(value)?.len() <= PAGE_BYTES,
        "RESOURCE_UNAVAILABLE"
    );
    Ok(())
}

fn without(value: &Value, key: &str) -> Result<Value> {
    let mut head = value.as_object().context("CORE_INCOMPATIBLE")?.clone();
    head.remove(key);
    Ok(Value::Object(head))
}
fn order(values: &[Value]) -> Result<Vec<&str>> {
    values
        .iter()
        .map(|value| value["id"].as_str().context("CORE_INCOMPATIBLE"))
        .collect()
}
fn text_append_delta<'a>(old_item: &Value, new_item: &'a Value) -> Option<&'a str> {
    let old_obj = old_item.as_object()?;
    let new_obj = new_item.as_object()?;
    if old_obj.len() != new_obj.len() {
        return None;
    }
    let old_text = old_obj.get("text")?.as_str()?;
    let new_text = new_obj.get("text")?.as_str()?;
    if new_text.len() <= old_text.len() || !new_text.starts_with(old_text) {
        return None;
    }
    for (key, new_val) in new_obj {
        if key == "text" {
            continue;
        }
        if old_obj.get(key) != Some(new_val) {
            return None;
        }
    }
    Some(&new_text[old_text.len()..])
}

#[cfg(test)]
fn difference(before: &Value, after: &Value) -> Result<Option<Value>> {
    difference_with_mode(before, after, false)
}

fn difference_with_mode(
    before: &Value,
    after: &Value,
    allow_text_append: bool,
) -> Result<Option<Value>> {
    if before == after {
        return Ok(None);
    }
    let mut patch = json!({"turns":[]});
    let head = |value: &Value| -> Result<Value> {
        let mut head = value.clone();
        head["thread"] = without(&value["thread"], "turns")?;
        Ok(head)
    };
    let after_head = head(after)?;
    if head(before)? != after_head {
        patch["head"] = after_head;
    }
    let old_turns = before["thread"]["turns"]
        .as_array()
        .context("CORE_INCOMPATIBLE")?;
    let new_turns = after["thread"]["turns"]
        .as_array()
        .context("CORE_INCOMPATIBLE")?;
    if order(old_turns)? != order(new_turns)? {
        patch["order"] = json!(order(new_turns)?);
    }
    for turn in new_turns {
        let previous = old_turns.iter().find(|old| old["id"] == turn["id"]);
        if previous == Some(turn) {
            continue;
        }
        let mut change = json!({"id":turn["id"],"items":[]});
        let turn_head = without(turn, "items")?;
        if previous
            .map(|old| without(old, "items"))
            .transpose()?
            .as_ref()
            != Some(&turn_head)
        {
            change["head"] = turn_head;
        }
        let items = turn["items"].as_array().context("CORE_INCOMPATIBLE")?;
        let old_items = previous
            .and_then(|old| old["items"].as_array())
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if previous.is_none() || order(old_items)? != order(items)? {
            change["order"] = json!(order(items)?);
        }
        for item in items {
            let old_item = old_items.iter().find(|old| old["id"] == item["id"]);
            if old_item != Some(item) {
                let entry = if allow_text_append
                    && let Some(delta) = old_item.and_then(|old| text_append_delta(old, item))
                {
                    json!({"id": item["id"], "textAppend": delta})
                } else {
                    json!({"id": item["id"], "value": item})
                };
                change["items"].as_array_mut().unwrap().push(entry);
            }
        }
        patch["turns"].as_array_mut().unwrap().push(change);
    }
    Ok(Some(patch))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "current_thread")]
    async fn conversation_media_binds_subscription_and_reuses_alternating_downloads() {
        use base64::{Engine, engine::general_purpose::STANDARD};
        use futures_util::{SinkExt, StreamExt};
        use sha2::{Digest, Sha256};
        use std::rc::Rc;
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        use tokio_tungstenite::tungstenite::Message;

        tokio::task::LocalSet::new().run_until(async {
            let root = tempfile::tempdir().unwrap();
            let host = Rc::new(super::super::schedules::tests::fixture(root.path()));
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let registration = host.slots.borrow()["project"].registration.clone();
            let service: areal_protocol::service::Service = serde_json::from_value(json!({
                "protocolVersion":1,"serviceId":"core","generation":"first","workspace":registration.workspace,"dataDir":registration.data_dir,"configFingerprint":"test",
                "owner":null,"endpoint":format!("ws://{}/",listener.local_addr().unwrap()),"webUrl":"","authFile":root.path().join("auth.json"),"logFile":root.path().join("core.log"),"hostPid":1,"corePid":2,"state":"ready"
            })).unwrap();
            areal_local_service::storage::write(&service.auth_file, &json!({"principals":[{"id":"desktop-owner","token":"private-owner"}]})).unwrap();
            {
                let mut slots = host.slots.borrow_mut();
                let slot = slots.get_mut("project").unwrap();
                slot.service = Some(service.clone());
                slot.state = "ready".into();
            }
            let bytes = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aKsAAAAASUVORK5CYII=").unwrap();
            let uri = format!("areal://blob/{:x}", Sha256::digest(&bytes));
            let other_bytes = b"%PDF-1.7 fixture";
            let other_uri = format!("areal://blob/{:x}", Sha256::digest(other_bytes));
            let observed = json!({"thread":{"id":"selected","turns":[{"id":"turn","items":[
                {"id":"image","type":"agentMedia","media":{"uri":uri,"mimeType":"image/png","sizeBytes":bytes.len()}},
                {"id":"second","type":"agentMedia","media":{"uri":other_uri,"mimeType":"application/pdf","sizeBytes":other_bytes.len()}}
            ]}]}});
            let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
            let expected_bytes = bytes.clone();
            let server = tokio::task::spawn_local(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
                for expected in ["initialize", "areal/capabilities", "areal/thread/observe"] {
                    loop {
                        let message = socket.next().await.unwrap().unwrap();
                        let Message::Text(text) = message else { continue; };
                        let request: Value = serde_json::from_str(&text).unwrap();
                        if request["method"] == "initialized" { continue; }
                        assert_eq!(request["method"], expected);
                        let result = match expected { "initialize" => json!({}), "areal/capabilities" => json!({"features":{"conversationObservation":true}}), _ => observed.clone() };
                        socket.send(Message::Text(json!({"id":request["id"],"result":result}).to_string().into())).await.unwrap();
                        break;
                    }
                }
                for body in [bytes.as_slice(), other_bytes.as_slice()] {
                    let (mut http, _) = listener.accept().await.unwrap();
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        let mut byte = [0];
                        http.read_exact(&mut byte).await.unwrap();
                        request.push(byte[0]);
                        assert!(request.len() < 8192);
                    }
                    let request = String::from_utf8(request).unwrap();
                    assert!(request.lines().next().unwrap().ends_with("?threadId=selected HTTP/1.1"));
                    assert!(request.to_ascii_lowercase().contains("authorization: bearer private-owner\r\n"));
                    http.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).await.unwrap();
                    http.write_all(body).await.unwrap();
                    drop(http);
                }
                tokio::select! {
                    _ = stop_rx => {},
                    _ = listener.accept() => panic!("a cached image chunk must not download the blob again"),
                }
                drop(socket);
            });
            let close = host.schedules.connections.connect_test_core(host.clone(), "project", service).await.unwrap();
            let (mut reader, _) = ConversationReader::open(&host, "project", "first", "selected").await.unwrap();
            let params = json!({"view":"conversation","threadId":"selected","subscriptionId":reader.subscription(),"serviceGeneration":"first","turnId":"turn","itemId":"image","uri":uri,"length":32});
            for field in ["threadId", "subscriptionId", "serviceGeneration"] {
                let mut wrong = params.clone();
                wrong[field] = json!("foreign");
                assert_eq!(reader.media(&host, &wrong).await.unwrap_err().to_string(), "INVALID_PARAMS");
            }
            let mut wrong = params.clone();
            wrong["uri"] = json!("file:///private/secret");
            assert_eq!(reader.media(&host, &wrong).await.unwrap_err().to_string(), "RESOURCE_UNAVAILABLE");
            let first = reader.media(&host, &params).await.unwrap();
            let mut other = params.clone();
            other["itemId"] = json!("second");
            other["uri"] = json!(other_uri);
            reader.media(&host, &other).await.unwrap();
            let mut next = params.clone();
            next["offset"] = first["nextOffset"].clone();
            next["length"] = json!(65536);
            let second = reader.media(&host, &next).await.unwrap();
            assert_eq!(first["subscriptionId"], params["subscriptionId"]);
            assert_eq!(first["sourceThreadId"], "selected");
            let mut result = STANDARD.decode(first["base64"].as_str().unwrap()).unwrap();
            result.extend(STANDARD.decode(second["base64"].as_str().unwrap()).unwrap());
            assert_eq!(result, expected_bytes);
            host.slots.borrow_mut().get_mut("project").unwrap().service.as_mut().unwrap().identity.generation = "second".into();
            assert_eq!(reader.media(&host, &params).await.unwrap_err().to_string(), "RESYNC_REQUIRED");
            stop_tx.send(()).unwrap();
            server.await.unwrap();
            close();
        }).await;
    }

    fn apply(mut snapshot: Value, patch: &Value) -> Value {
        if let Some(head) = patch.get("head") {
            let turns = snapshot["thread"]["turns"].take();
            snapshot = head.clone();
            snapshot["thread"]["turns"] = turns;
        }
        for change in patch["turns"].as_array().unwrap() {
            let turns = snapshot["thread"]["turns"].as_array_mut().unwrap();
            let index = turns
                .iter()
                .position(|turn| turn["id"] == change["id"])
                .unwrap_or_else(|| {
                    turns.push(json!({"id":change["id"],"items":[]}));
                    turns.len() - 1
                });
            let turn = &mut turns[index];
            if let Some(head) = change.get("head") {
                let items = turn["items"].take();
                *turn = head.clone();
                turn["items"] = items;
            }
            for item in change["items"].as_array().unwrap() {
                let items = turn["items"].as_array_mut().unwrap();
                if let Some(append) = item.get("textAppend").and_then(Value::as_str) {
                    let old = items
                        .iter_mut()
                        .find(|old| old["id"] == item["id"])
                        .expect("textAppend target item must exist");
                    let next = format!("{}{}", old["text"].as_str().unwrap(), append);
                    old["text"] = Value::String(next);
                } else if let Some(old) = items.iter_mut().find(|old| old["id"] == item["id"]) {
                    *old = item["value"].clone();
                } else {
                    items.push(item["value"].clone());
                }
            }
            if let Some(order) = change.get("order") {
                turn["items"] = order
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|id| {
                        turn["items"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|item| item["id"] == *id)
                            .unwrap()
                            .clone()
                    })
                    .collect();
            }
        }
        if let Some(order) = patch.get("order") {
            snapshot["thread"]["turns"] = order
                .as_array()
                .unwrap()
                .iter()
                .map(|id| {
                    snapshot["thread"]["turns"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|turn| turn["id"] == *id)
                        .unwrap()
                        .clone()
                })
                .collect();
        }
        snapshot
    }

    #[test]
    fn conversation_patch_preserves_native_fields_and_only_sends_changed_item() {
        let before = json!({"thread":{"id":"thread","updatedAt":1,"desktop":{"configuration":{"model":{"contextWindow":100000}}},"turns":[
            {"id":"inherited","sourceTurnId":"original","status":"completed","items":[{"id":"old","sourceItemId":"source-old","text":"unchanged".repeat(3000)}]},
            {"id":"active","status":"inProgress","items":[{"id":"image","type":"image","media":{"source":"fixture.png","width":720}},{"id":"answer","type":"agentMessage","text":"one"}]}
        ]},"ownership":{"kind":"main"},"history":{"view":"own","complete":false,"nextCursor":"native-cursor"}});
        let mut after = before.clone();
        after["thread"]["updatedAt"] = json!(2);
        after["thread"]["turns"][1]["items"][1]["text"] = json!("one two");
        let patch = difference(&before, &after).unwrap().unwrap();
        assert_eq!(patch["turns"].as_array().unwrap().len(), 1);
        assert_eq!(patch["turns"][0]["items"].as_array().unwrap().len(), 1);
        assert_eq!(patch["turns"][0]["items"][0]["id"], "answer");
        assert!(patch.get("order").is_none());
        assert_eq!(apply(before.clone(), &patch), after);
        let baseline = serde_json::to_vec(&after).unwrap().len();
        let delta = serde_json::to_vec(&patch).unwrap().len();
        eprintln!("conversation streaming serialized bytes snapshot={baseline} patch={delta}");
        assert!(delta < baseline / 10);
        assert!(difference(&after, &after).unwrap().is_none());

        let mut changed = after.clone();
        changed["thread"]["turns"].as_array_mut().unwrap().remove(0);
        changed["thread"]["turns"][0]["items"]
            .as_array_mut()
            .unwrap()
            .remove(0);
        changed["thread"]["turns"][0]["status"] = json!("completed");
        changed["thread"]["turns"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"new","customMetadata":{"source":"native"},"items":[]}));
        assert_eq!(
            apply(
                after.clone(),
                &difference(&after, &changed).unwrap().unwrap()
            ),
            changed
        );
        assert_eq!(
            apply(
                changed.clone(),
                &difference(&changed, &after).unwrap().unwrap()
            ),
            after
        );
    }

    #[test]
    fn conversation_streaming_long_item_budget_and_patch_correctness() {
        // Stage 0 跨框架流式基线：量化活动 Item 在 4/16/64 KiB 增长过程中的整项替换放大系数与 diff 耗时。
        let fixture_block = "## Analysis\n\n| Metric | Value |\n| --- | --- |\n| Latency | 12ms |\n\n```rust\nfn step(x: usize) -> usize { x * 2 + 1 }\n```\n\nInline math $E = mc^2$ and streaming prose.\n\n";
        let steps = 200usize;
        for target_bytes in [4 * 1024usize, 16 * 1024, 64 * 1024] {
            let chunk_size = (target_bytes / steps).max(1);
            let mut full_body = String::with_capacity(target_bytes + fixture_block.len());
            while full_body.len() < target_bytes {
                full_body.push_str(fixture_block);
            }
            let mut current = json!({
                "thread": {
                    "id": "thread-stream-bench",
                    "updatedAt": 0,
                    "turns": [
                        {
                            "id": "history-0",
                            "status": "completed",
                            "items": [{"id": "old-msg", "type": "agentMessage", "text": "h".repeat(32 * 1024)}]
                        },
                        {
                            "id": "active",
                            "status": "inProgress",
                            "items": [{"id": "answer", "type": "agentMessage", "text": ""}]
                        }
                    ]
                },
                "ownership": {"kind": "main"},
                "history": {"view": "own", "complete": false, "nextCursor": "c-1"}
            });
            let mut total_full_bytes = 0usize;
            let mut total_append_bytes = 0usize;
            let mut total_diff_us = Vec::with_capacity(steps);
            let mut cursor = 0usize;
            for step in 1..=steps {
                cursor = (cursor + chunk_size).min(full_body.len());
                while !full_body.is_char_boundary(cursor) {
                    cursor += 1;
                }
                let mut next = current.clone();
                next["thread"]["updatedAt"] = json!(step);
                next["thread"]["turns"][1]["items"][0]["text"] = json!(&full_body[..cursor]);
                let full_patch = difference_with_mode(&current, &next, false)
                    .unwrap()
                    .unwrap();
                total_full_bytes += serde_json::to_vec(&full_patch).unwrap().len();
                assert_eq!(apply(current.clone(), &full_patch), next);

                let start = std::time::Instant::now();
                let append_patch = difference_with_mode(&current, &next, true)
                    .unwrap()
                    .unwrap();
                total_diff_us.push(start.elapsed().as_micros());
                total_append_bytes += serde_json::to_vec(&append_patch).unwrap().len();
                assert_eq!(append_patch["turns"].as_array().unwrap().len(), 1);
                assert!(
                    append_patch["turns"][0]["items"][0]
                        .get("textAppend")
                        .is_some()
                );
                assert!(append_patch["turns"][0]["items"][0].get("value").is_none());
                assert_eq!(apply(current, &append_patch), next);
                current = next;
            }
            // 验证非纯后缀追加（如新增字段 phase）自动安全退回完整 value 替换。
            let mut completed = current.clone();
            completed["thread"]["turns"][1]["items"][0]["phase"] = json!("final_answer");
            let fallback_patch = difference_with_mode(&current, &completed, true)
                .unwrap()
                .unwrap();
            assert!(
                fallback_patch["turns"][0]["items"][0]
                    .get("value")
                    .is_some()
            );
            assert!(
                fallback_patch["turns"][0]["items"][0]
                    .get("textAppend")
                    .is_none()
            );
            assert_eq!(apply(current, &fallback_patch), completed);

            total_diff_us.sort_unstable();
            let p95_us = total_diff_us[(steps * 95 / 100).min(steps - 1)];
            let total_ms: f64 = total_diff_us.iter().sum::<u128>() as f64 / 1000.0;
            let ideal_bytes = cursor;
            let full_amp = total_full_bytes as f64 / ideal_bytes as f64;
            let append_amp = total_append_bytes as f64 / ideal_bytes as f64;
            let reduction_pct =
                (1.0 - (total_append_bytes as f64 / total_full_bytes as f64)) * 100.0;
            eprintln!(
                "stage1_stream_compare target_kib={} steps={} ideal_bytes={} full_bytes={} ({:.1}x) text_append_bytes={} ({:.1}x) reduction={:.1}% total_diff_ms={:.2} p95_diff_us={}",
                target_bytes / 1024,
                steps,
                ideal_bytes,
                total_full_bytes,
                full_amp,
                total_append_bytes,
                append_amp,
                reduction_pct,
                total_ms,
                p95_us
            );
            assert!(total_append_bytes < total_full_bytes / 4);
            if target_bytes >= 64 * 1024 {
                assert!(reduction_pct > 95.0);
            }
        }
    }

    #[tokio::test(flavor = "current_thread")]
    async fn imported_missing_workspace_opens_persisted_history_without_service() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let host = super::super::schedules::tests::fixture(&root);
        let source = crate::workbench_owner::Source {
            profile: root.join("profile"),
            core_home: root.join("old-core"),
            // 过渡：到 0.2.0 删；旧版服务目录一次性导入测试。
            legacy_service_home: root.join("old-services"),
        };
        for directory in [
            &source.profile,
            &source.core_home,
            // 过渡：到 0.2.0 删；旧版服务目录一次性导入测试。
            &source.legacy_service_home,
        ] {
            storage::private_dir(directory).unwrap();
        }
        let workspace = root.join("workspace");
        let project = "a".repeat(24);
        storage::write(
            &source.core_home.join("projects.json"),
            &json!([{"id":project,"root":workspace}]),
        )
        .unwrap();
        let data = source.core_home.join(&project).join("state");
        storage::private_dir(&data).unwrap();
        let thread = uuid::Uuid::new_v4().to_string();
        let path = data.join(format!("{thread}.json"));
        storage::write(&path, &json!({"version":17,"thread":{"id":thread,"sessionId":thread,"parentThreadId":null,"preview":"fixture","modelProvider":"fixture","createdAt":1,"updatedAt":2,"status":{"type":"idle"},"cwd":workspace,"cliVersion":"fixture","source":"cli","ephemeral":false,"turns":[{"id":"original-turn","status":"completed","items":[{"id":"original-item","type":"agentMessage","text":"original history"}]}]}})).unwrap();
        let original = std::fs::read(&path).unwrap();
        std::fs::remove_dir(&workspace).unwrap();
        // 旧服务已完成清理；新 Host 尚未启动该项目，不能伪造新服务身份。
        let service_id = storage::digest(data.as_os_str().as_encoded_bytes())[..24].to_owned();
        // 过渡：到 0.2.0 删；旧版服务目录一次性导入测试。
        let prior_service_dir =
            storage::registry(&source.legacy_service_home, &service_id).unwrap();
        storage::private_dir(&prior_service_dir).unwrap();
        let service: areal_protocol::service::Service = serde_json::from_value(json!({
            "protocolVersion": 1,
            "serviceId": service_id,
            "generation": uuid::Uuid::new_v4().to_string(),
            "workspace": workspace,
            "dataDir": data,
            "configFingerprint": "fixture",
            "endpoint": "http://127.0.0.1:1",
            "webUrl": "http://127.0.0.1:1",
            "authFile": prior_service_dir.join("auth.json"),
            "logFile": prior_service_dir.join("host.log"),
            "hostPid": 1,
            "corePid": 1,
            "state": "stopped"
        }))
        .unwrap();
        storage::write(&prior_service_dir.join("service.json"), &service).unwrap();
        storage::write(
            &prior_service_dir.join("cleanup.json"),
            &storage::CleanupReceipt {
                version: 1,
                identity: service.identity.clone(),
                owner: service.owner.clone(),
                components: Default::default(),
                cleanup_confirmed: true,
            },
        )
        .unwrap();
        host.registry.publication_fixture(
            &source,
            &[crate::workbench_owner::tests::gui_registration(
                &source, &project, &workspace,
            )],
            false,
        );
        let registration = host
            .registry
            .published()
            .unwrap()
            .into_iter()
            .find(|r| r.project_id == project)
            .unwrap();
        let directory = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
        host.slots
            .borrow_mut()
            .insert(project.clone(), super::super::Slot::imported(registration));
        assert!(
            ConversationReader::open_persisted(&host, &project, Some("old-generation"), &thread)
                .await
                .is_err()
        );
        assert!(
            ConversationReader::open_persisted(&host, "project", None, &thread)
                .await
                .is_err(),
            "unimported registrations cannot use the no-service path"
        );
        let owner = storage::open_private(&data.join("owner.lock"), true).unwrap();
        owner.try_lock_exclusive().unwrap();
        assert!(
            ConversationReader::open_persisted(&host, &project, None, &thread)
                .await
                .is_err(),
            "a live Store owner blocks history inspection"
        );
        drop(owner);
        let (reader, opened) = ConversationReader::open_persisted(&host, &project, None, &thread)
            .await
            .unwrap();
        assert!(reader.current(&host));
        assert_eq!(opened["access"]["readOnly"], true);
        assert_eq!(opened["snapshot"]["thread"]["id"], thread);
        assert_eq!(
            opened["snapshot"]["thread"]["turns"][0]["items"][0]["text"],
            "original history"
        );
        assert!(
            opened["serviceGeneration"]
                .as_str()
                .unwrap()
                .starts_with("persisted:")
        );
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert!(!workspace.exists());
        assert!(!directory.join("service.json").exists());
        assert!(!data.join("service-workspace").exists());
        assert!(
            ConversationReader::open_persisted(&host, &project, Some(reader.generation()), &thread)
                .await
                .is_err(),
            "snapshot identity must not be accepted as a service generation"
        );
        host.slots
            .borrow_mut()
            .get_mut(&project)
            .unwrap()
            .registration
            .data_dir = root.join("unrelated");
        assert!(!reader.current(&host));
        assert!(
            ConversationReader::open_persisted(&host, &project, None, &thread)
                .await
                .is_err(),
            "import publication must match the entire registration"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn removed_worktree_keeps_v17_history_read_only_and_blocks_activation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let host = std::rc::Rc::new(super::super::schedules::tests::fixture(tmp.path()));
        let registration = host.slots.borrow()["project"].registration.clone();
        let data = &registration.data_dir;
        storage::private_dir(data)?;
        storage::write(&data.join("service-workspace"), &registration.workspace)?;
        let thread = uuid::Uuid::new_v4().to_string();
        let path = data.join(format!("{thread}.json"));
        storage::write(
            &path,
            &json!({"version":17,"thread":{"id":thread,"sessionId":thread,"parentThreadId":null,"preview":"fixture","modelProvider":"fixture","createdAt":1,"updatedAt":2,"status":{"type":"idle"},"cwd":registration.workspace,"cliVersion":"fixture","source":"cli","ephemeral":false,"turns":[{"id":"original-turn","status":"completed","items":[{"id":"original-item","type":"agentMessage","text":"archived history"}]}]}}),
        )?;
        let original = std::fs::read(&path)?;
        let mut v = json!({"requestId":uuid::Uuid::new_v4().to_string(),"projectId":"parent","executionProjectId":"project","state":"ready","deleted":true,"record":{"directory":registration.workspace,"branch":"wt-123456789abc","base":"base","target":tmp.path()}});
        super::super::worktree_catalog::persist(
            &host.home,
            &host.home.join("workbench/native"),
            &mut v,
        )?;
        std::fs::remove_dir(&registration.workspace)?;
        let (reader, opened) =
            ConversationReader::open_persisted(&host, "project", None, &thread).await?;
        assert!(reader.current(&host));
        assert_eq!(opened["access"]["readOnly"], true);
        assert_eq!(
            opened["snapshot"]["thread"]["turns"][0]["items"][0]["text"],
            "archived history"
        );
        assert!(
            host.activate_project_normal(
                "project",
                tokio::time::Instant::now() + std::time::Duration::from_secs(1)
            )
            .await
            .is_err()
        );
        assert_eq!(host.slots.borrow()["project"].registration, registration);
        assert_eq!(std::fs::read(path)?, original);
        assert!(!registration.workspace.exists());
        Ok(())
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_reader_stays_current_while_slot_is_starting_and_invalidates_after_ready() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let host = super::super::schedules::tests::fixture(&root);
        let registration = host.slots.borrow()["project"].registration.clone();
        storage::private_dir(&registration.data_dir).unwrap();
        let directory = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
        storage::private_dir(&directory).unwrap();
        for path in [
            directory.join("start.lock"),
            registration.data_dir.join("service.lock"),
            registration.data_dir.join("owner.lock"),
        ] {
            storage::open_private(&path, true).unwrap();
        }
        storage::write(
            &registration.data_dir.join("service-workspace"),
            &registration.workspace,
        )
        .unwrap();
        let service: areal_protocol::service::Service = serde_json::from_value(json!({
            "protocolVersion": 1,
            "serviceId": Host::service_id(&registration),
            "generation": "first",
            "workspace": registration.workspace,
            "dataDir": registration.data_dir,
            "configFingerprint": "old",
            "endpoint": "http://127.0.0.1:1",
            "webUrl": "http://127.0.0.1:1",
            "authFile": directory.join("auth.json"),
            "logFile": directory.join("host.log"),
            "hostPid": 1,
            "corePid": 2,
            "state": "stopped"
        }))
        .unwrap();
        storage::write(&directory.join("service.json"), &service).unwrap();
        let thread = uuid::Uuid::new_v4().to_string();
        storage::write(
            &registration.data_dir.join(format!("{thread}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread,
                    "sessionId": thread,
                    "parentThreadId": null,
                    "preview": "fixture",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 2,
                    "status": { "type": "idle" },
                    "cwd": registration.workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": []
                }
            }),
        )
        .unwrap();
        let (reader, _) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread)
                .await
                .unwrap();
        assert!(reader.current(&host));
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            let mut next = service.clone();
            next.identity.generation = "second".into();
            slot.service = Some(next);
            slot.state = "starting".into();
        }
        assert!(
            reader.current(&host),
            "persisted history should remain valid while Core activation is in progress"
        );
        host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
        assert!(
            !reader.current(&host),
            "persisted reader must invalidate once replacement generation is ready"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_sqlite_baseline_bypasses_project_write_gate_while_starting_or_stopping() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let host = super::super::schedules::tests::fixture(&root);
        let registration = host.slots.borrow()["project"].registration.clone();
        storage::private_dir(&registration.data_dir).unwrap();
        let directory = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
        storage::private_dir(&directory).unwrap();
        for path in [
            directory.join("start.lock"),
            registration.data_dir.join("service.lock"),
            registration.data_dir.join("owner.lock"),
        ] {
            storage::open_private(&path, true).unwrap();
        }
        storage::write(
            &registration.data_dir.join("service-workspace"),
            &registration.workspace,
        )
        .unwrap();
        let service: areal_protocol::service::Service = serde_json::from_value(json!({
            "protocolVersion": 1,
            "serviceId": Host::service_id(&registration),
            "generation": "first",
            "workspace": registration.workspace,
            "dataDir": registration.data_dir,
            "configFingerprint": "old",
            "endpoint": "http://127.0.0.1:1",
            "webUrl": "http://127.0.0.1:1",
            "authFile": directory.join("auth.json"),
            "logFile": directory.join("host.log"),
            "hostPid": 1,
            "corePid": 2,
            "state": "stopped"
        }))
        .unwrap();
        storage::write(&directory.join("service.json"), &service).unwrap();

        // 通过真实 Core Engine 创建并落盘一条会话，自动生成 baseline.sqlite3。
        let thread_id = {
            let engine = areal_engine::Engine::open(
                &registration.data_dir,
                std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
                areal_engine::Limits::default(),
            )
            .unwrap();
            let thread = engine
                .create(registration.workspace.to_string_lossy().into_owned())
                .await
                .unwrap();
            let id = thread.id.clone();
            engine.shutdown().await;
            id
        };
        assert!(
            registration
                .data_dir
                .join("baselines/baseline.sqlite3")
                .exists(),
            "Core persist must publish SQLite baseline"
        );

        // 模拟项目正在启动（持有独占写锁 gate.write_owned 与 owner.lock）：
        // 绕过 gate 的 SQLite 只读基线必须在 200ms 内直接返回，不得死等项目启动完成。
        let _owner_lock =
            storage::open_private(&registration.data_dir.join("owner.lock"), true).unwrap();
        _owner_lock.try_lock_exclusive().unwrap();
        let _write_gate = host.gate("project").unwrap().write_owned().await;
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.service = Some(service.clone());
            slot.state = "starting".into();
        }
        let started = std::time::Instant::now();
        let (reader, opened) = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id),
        )
        .await
        .expect("baseline read must not block behind project write gate")
        .expect("baseline read must succeed while starting");
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
        assert_eq!(opened["access"]["readOnly"], true);
        assert_eq!(opened["snapshot"]["thread"]["id"], thread_id);
        assert!(reader.current(&host));

        // 切换为 stopping 时在独占写锁仍持有下重新打开同样即时成功。
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopping".into();
        assert!(reader.current(&host));
        let (stopping_reader, stopping_opened) = tokio::time::timeout(
            std::time::Duration::from_millis(500),
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id),
        )
        .await
        .expect("baseline reopen while stopping must not block behind project write gate")
        .expect("baseline reopen must succeed while stopping");
        assert_eq!(stopping_opened["snapshot"]["thread"]["id"], thread_id);
        assert!(stopping_reader.current(&host));

        // 解除阻塞前替换注册工作区/归属，旧 reader 立即失效且再次打开失败。
        let replacement_workspace = root.join("replaced-workspace");
        std::fs::create_dir(&replacement_workspace).unwrap();
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut("project").unwrap();
            slot.registration.workspace = replacement_workspace;
        }
        assert!(
            !reader.current(&host),
            "old baseline reader must invalidate when registration workspace changes"
        );
        assert!(
            !stopping_reader.current(&host),
            "stopping baseline reader must invalidate when registration workspace changes"
        );
        // 解除项目写锁与 owner.lock 后，替换注册期间的新打开必须被拒绝（不得命中旧基线）。
        drop(_write_gate);
        drop(_owner_lock);
        assert!(
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .is_err(),
            "new persisted open must be rejected while registration workspace is replaced"
        );
        // 恢复原 workspace 以验证删除源文件后绝不从 SQLite 复活。
        host.slots
            .borrow_mut()
            .get_mut("project")
            .unwrap()
            .registration
            .workspace = registration.workspace.clone();
        std::fs::remove_file(registration.data_dir.join(format!("{thread_id}.json"))).unwrap();
        assert!(
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .is_err()
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn unadopted_host_persisted_read_skips_baseline_wal_mutation() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let host = super::super::schedules::tests::fixture(&root);
        let registration = host.slots.borrow()["project"].registration.clone();
        storage::private_dir(&registration.data_dir).unwrap();
        let directory = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
        storage::private_dir(&directory).unwrap();
        for path in [
            directory.join("start.lock"),
            registration.data_dir.join("service.lock"),
            registration.data_dir.join("owner.lock"),
        ] {
            storage::open_private(&path, true).unwrap();
        }
        storage::write(
            &registration.data_dir.join("service-workspace"),
            &registration.workspace,
        )
        .unwrap();

        let thread_id = {
            let engine = areal_engine::Engine::open(
                &registration.data_dir,
                std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
                areal_engine::Limits::default(),
            )
            .unwrap();
            let thread = engine
                .create(registration.workspace.to_string_lossy().into_owned())
                .await
                .unwrap();
            let id = thread.id.clone();
            engine.shutdown().await;
            id
        };
        let baselines_dir = registration.data_dir.join("baselines");
        assert!(
            baselines_dir.join("baseline.sqlite3").exists(),
            "Core persist must publish SQLite baseline"
        );
        for sidecar in ["baseline.sqlite3-wal", "baseline.sqlite3-shm"] {
            let path = baselines_dir.join(sidecar);
            if path.exists() {
                std::fs::remove_file(&path).unwrap();
            }
        }

        let old_host_generation = uuid::Uuid::new_v4().to_string();
        for state in ["unavailable", "ready"] {
            let service: areal_protocol::service::Service = serde_json::from_value(json!({
                "protocolVersion": 1,
                "serviceId": Host::service_id(&registration),
                "generation": uuid::Uuid::new_v4().to_string(),
                "workspace": registration.workspace,
                "dataDir": registration.data_dir,
                "configFingerprint": "old",
                "owner": {
                    "kind": "host",
                    "hostId": host.identity.host_id,
                    "generation": old_host_generation
                },
                "endpoint": "http://127.0.0.1:1",
                "webUrl": "http://127.0.0.1:1",
                "authFile": directory.join("auth.json"),
                "logFile": directory.join("host.log"),
                "hostPid": 1,
                "corePid": 2,
                "state": state
            }))
            .unwrap();
            storage::write(&directory.join("service.json"), &service).unwrap();

            let before = std::fs::metadata(&baselines_dir).unwrap();
            let before_mtime = (before.mtime(), before.mtime_nsec());
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;

            let (reader, opened) =
                ConversationReader::open_persisted(&host, "project", None, &thread_id)
                    .await
                    .expect("unadopted Host persisted read must succeed via JSON fallback");
            assert_eq!(opened["access"]["readOnly"], true);
            assert_eq!(opened["snapshot"]["thread"]["id"], thread_id);
            assert!(reader.current(&host));
            assert!(
                !baselines_dir.join("baseline.sqlite3-wal").exists(),
                "unadopted Host ({state}) persisted read must not create baseline.sqlite3-wal"
            );
            assert!(
                !baselines_dir.join("baseline.sqlite3-shm").exists(),
                "unadopted Host ({state}) persisted read must not create baseline.sqlite3-shm"
            );
            let after = std::fs::metadata(&baselines_dir).unwrap();
            assert_eq!(
                (after.mtime(), after.mtime_nsec()),
                before_mtime,
                "unadopted Host ({state}) persisted read must not change baselines/ mtime"
            );
        }
    }

    async fn setup_multipage_baseline_fixture(
        root: &std::path::Path,
        old_turn_text: &str,
    ) -> (Host, String, std::path::PathBuf, std::path::PathBuf) {
        let host = super::super::schedules::tests::fixture(root);
        let registration = host.slots.borrow()["project"].registration.clone();
        storage::private_dir(&registration.data_dir).unwrap();
        let directory = storage::registry(&host.home, &Host::service_id(&registration)).unwrap();
        storage::private_dir(&directory).unwrap();
        for path in [
            directory.join("start.lock"),
            registration.data_dir.join("service.lock"),
            registration.data_dir.join("owner.lock"),
        ] {
            storage::open_private(&path, true).unwrap();
        }
        storage::write(
            &registration.data_dir.join("service-workspace"),
            &registration.workspace,
        )
        .unwrap();
        let service: areal_protocol::service::Service = serde_json::from_value(json!({
            "protocolVersion": 1,
            "serviceId": Host::service_id(&registration),
            "generation": "first",
            "workspace": registration.workspace,
            "dataDir": registration.data_dir,
            "configFingerprint": "old",
            "endpoint": "http://127.0.0.1:1",
            "webUrl": "http://127.0.0.1:1",
            "authFile": directory.join("auth.json"),
            "logFile": directory.join("host.log"),
            "hostPid": 1,
            "corePid": 2,
            "state": "stopped"
        }))
        .unwrap();
        storage::write(&directory.join("service.json"), &service).unwrap();

        let thread_id = uuid::Uuid::new_v4().to_string();
        let write_turns = |body: &str| {
            // 6 个大回合（每回合 ~32 KiB），使首屏 128 KiB 必然产生 nextCursor，turn-0 落在更早页。
            let filler = "x".repeat(32 * 1024);
            let turns: Vec<Value> = (0..6)
                .map(|idx| {
                    let text = if idx == 0 {
                        format!("{body}-{filler}")
                    } else {
                        format!("turn-{idx}-{filler}")
                    };
                    json!({
                        "id": format!("turn-{idx}"),
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": format!("u-{idx}"), "content": [{ "type": "text", "text": format!("q-{idx}") }] },
                            { "type": "agentMessage", "id": format!("a-{idx}"), "text": text }
                        ]
                    })
                })
                .collect();
            storage::write(
                &registration.data_dir.join(format!("{thread_id}.json")),
                &json!({
                    "version": 17,
                    "thread": {
                        "id": thread_id,
                        "sessionId": thread_id,
                        "parentThreadId": null,
                        "preview": "multipage",
                        "modelProvider": "fixture",
                        "createdAt": 1,
                        "updatedAt": 2,
                        "status": { "type": "idle" },
                        "cwd": registration.workspace,
                        "cliVersion": "fixture",
                        "source": "cli",
                        "ephemeral": false,
                        "turns": turns
                    }
                }),
            )
            .unwrap();
        };
        write_turns(old_turn_text);

        // 通过真实 Engine::open 启动回填以生成合法 SQLite baseline。
        let engine = areal_engine::Engine::open(
            &registration.data_dir,
            std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
            areal_engine::Limits::default(),
        )
        .unwrap();
        let baseline_db = registration.data_dir.join("baselines/baseline.sqlite3");
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if baseline_db.exists()
                && areal_engine::PersistedBaseline::read_readonly(
                    &registration.data_dir,
                    &registration.workspace,
                    &thread_id,
                    false,
                )
                .ok()
                .flatten()
                .is_some()
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        engine.shutdown().await;
        (
            host,
            thread_id,
            registration.data_dir,
            registration.workspace,
        )
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_baseline_lazy_history_rejects_version_drift_with_resync_required() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, workspace) =
            setup_multipage_baseline_fixture(&root, "v1-old-body").await;

        let (reader, opened) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .unwrap();
        let cursor = opened["snapshot"]["history"]["nextCursor"]
            .as_str()
            .expect("multipage baseline must have nextCursor")
            .to_owned();

        // 保留完全相同的 fence/upper/before ID，仅替换 turn-0 正文为 V2，模拟同 Thread 恢复新版本。
        let filler = "y".repeat(32 * 1024);
        let turns: Vec<Value> = (0..6)
            .map(|idx| {
                let text = if idx == 0 {
                    format!("v2-mutated-old-body-{filler}")
                } else {
                    format!("turn-{idx}-{filler}")
                };
                json!({
                    "id": format!("turn-{idx}"),
                    "status": "completed",
                    "items": [
                        { "type": "userMessage", "id": format!("u-{idx}"), "content": [{ "type": "text", "text": format!("q-{idx}") }] },
                        { "type": "agentMessage", "id": format!("a-{idx}"), "text": text }
                    ]
                })
            })
            .collect();
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "multipage",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 3,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": turns
                }
            }),
        )
        .unwrap();

        let err = reader
            .history(
                &host,
                HistoryParams {
                    thread_id: thread_id.clone(),
                    subscription_id: reader.subscription().to_owned(),
                    view: HistoryView::Own,
                    cursor: Some(cursor),
                    max_bytes: Some(PAGE_BYTES),
                },
            )
            .await
            .expect_err(
                "lazy history upgrade must reject drifted source instead of splicing V1+V2",
            );
        assert_eq!(err.to_string(), "RESYNC_REQUIRED");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_baseline_lazy_history_enforces_persisted_capacity() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, _data_dir, _workspace) =
            setup_multipage_baseline_fixture(&root, "v1-body").await;

        // 7 个并发只读首屏视图都能打开（baseline_capacity = 64）。
        let mut readers = Vec::new();
        let mut cursors = Vec::new();
        for _ in 0..7 {
            let (reader, opened) =
                ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                    .await
                    .unwrap();
            let cursor = opened["snapshot"]["history"]["nextCursor"]
                .as_str()
                .expect("multipage baseline must have nextCursor")
                .to_owned();
            readers.push(reader);
            cursors.push(cursor);
        }

        // 前 6 个翻页升级为全文快照均应成功（占用 6 个 persisted_capacity 名额）。
        for idx in 0..6 {
            readers[idx]
                .history(
                    &host,
                    HistoryParams {
                        thread_id: thread_id.clone(),
                        subscription_id: readers[idx].subscription().to_owned(),
                        view: HistoryView::Own,
                        cursor: Some(cursors[idx].clone()),
                        max_bytes: Some(PAGE_BYTES),
                    },
                )
                .await
                .unwrap_or_else(|error| {
                    panic!("reader {idx} should fit persisted_capacity: {error}")
                });
        }

        // 第 7 个视图触发全文升级必须被 persisted_capacity 拒绝为 RESOURCE_BUSY。
        let err = readers[6]
            .history(
                &host,
                HistoryParams {
                    thread_id: thread_id.clone(),
                    subscription_id: readers[6].subscription().to_owned(),
                    view: HistoryView::Own,
                    cursor: Some(cursors[6].clone()),
                    max_bytes: Some(PAGE_BYTES),
                },
            )
            .await
            .expect_err("7th full history upgrade must hit persisted_capacity");
        assert_eq!(
            err.downcast_ref::<crate::wire::Error>().map(|e| e.code),
            Some("RESOURCE_BUSY")
        );

        // 释放第 1 个视图后，第 7 个视图即可升级成功。
        readers.remove(0);
        cursors.remove(0);
        readers
            .last()
            .unwrap()
            .history(
                &host,
                HistoryParams {
                    thread_id: thread_id.clone(),
                    subscription_id: readers.last().unwrap().subscription().to_owned(),
                    view: HistoryView::Own,
                    cursor: Some(cursors.last().unwrap().clone()),
                    max_bytes: Some(PAGE_BYTES),
                },
            )
            .await
            .expect("after releasing one reader, 7th upgrade must succeed");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_baseline_falls_back_when_stopping_finishes_before_delivery() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, workspace) =
            setup_multipage_baseline_fixture(&root, "v1-stale-baseline").await;

        // 源文件更新为 V2，但 SQLite baseline 仍为 V1；此时处于 stopping 态允许读取旧基线。
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "v2-updated",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 99,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": [{
                        "id": "turn-v2",
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": "u-v2", "content": [{ "type": "text", "text": "q-v2" }] },
                            { "type": "agentMessage", "id": "a-v2", "text": "v2-fresh-after-stop" }
                        ]
                    }]
                }
            }),
        )
        .unwrap();
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopping".into();

        // 在阻塞读盘返回与交付之间固定交错：读完旧基线后项目进入 stopped。
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        PAUSE_AFTER_BASELINE_READ.with(|cell| {
            *cell.borrow_mut() = Some((entered_tx, resume_rx));
        });

        let open_fut =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id);
        tokio::pin!(open_fut);
        let transitioned = async {
            entered_rx.await.unwrap();
            host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();
            let _ = resume_tx.send(());
        };
        let (opened_res, ()) = tokio::join!(open_fut, transitioned);
        let (_reader, opened) =
            opened_res.expect("should fall back to current facts after stopped");
        assert_eq!(
            opened["snapshot"]["thread"]["turns"][0]["items"][1]["text"], "v2-fresh-after-stop",
            "stopping -> stopped transition before delivery must not deliver stale V1 baseline"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_stale_baseline_delivered_while_stopping_invalidates_once_stopped() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, workspace) =
            setup_multipage_baseline_fixture(&root, "v1-stale").await;

        // 源文件已更新为 V2，但项目仍在 stopping 态：先交付过期基线 V1。
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "v2",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 100,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": [{
                        "id": "turn-v2",
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": "u-v2", "content": [{ "type": "text", "text": "q-v2" }] },
                            { "type": "agentMessage", "id": "a-v2", "text": "v2-after-stop" }
                        ]
                    }]
                }
            }),
        )
        .unwrap();
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopping".into();

        let (reader, _) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .expect("stale baseline should open while stopping");
        assert!(reader.current(&host));

        // 同代际进入 stopped 后，过期基线订阅必须立刻失效，重新打开则返回最新 V2。
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();
        assert!(
            !reader.current(&host),
            "stale baseline delivered during stopping must invalidate once slot reaches stopped"
        );
        let (_fresh_reader, fresh_opened) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .expect("reopen after stopped must fall back to current V2 facts");
        assert_eq!(
            fresh_opened["snapshot"]["thread"]["turns"][0]["items"][1]["text"],
            "v2-after-stop"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_open_falls_back_when_thread_json_has_hard_link_backup() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, _workspace) =
            setup_multipage_baseline_fixture(&root, "hardlinked-v1").await;

        let backup = data_dir.join("hardlink-backup.json.bak");
        std::fs::hard_link(data_dir.join(format!("{thread_id}.json")), &backup).unwrap();

        let (_reader, opened) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .expect(
                    "hard-linked session JSON must fall back to authoritative persisted reader",
                );
        assert_eq!(opened["snapshot"]["thread"]["id"], thread_id);
        assert_eq!(opened["access"]["readOnly"], true);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_fresh_baseline_opened_during_stopping_invalidates_if_source_changes_before_stopped()
     {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, workspace) =
            setup_multipage_baseline_fixture(&root, "v1-fresh-at-sample").await;

        // stopping 期间打开时，V1 基线与磁盘完全一致（is_fresh() == true）。
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopping".into();
        let (reader, _) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .expect("fresh baseline should open during stopping");
        assert!(reader.current(&host));

        // 随后停机收尾向磁盘写入 V2，并同代际进入 stopped。
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "v2-flushed",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 101,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": [{
                        "id": "turn-v2",
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": "u-v2", "content": [{ "type": "text", "text": "q-v2" }] },
                            { "type": "agentMessage", "id": "a-v2", "text": "v2-written-before-stop" }
                        ]
                    }]
                }
            }),
        )
        .unwrap();
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();

        // 尽管采样时 is_fresh()==true，离开过渡期后发现磁盘源已漂移，reader.current 必须失效。
        assert!(
            !reader.current(&host),
            "baseline opened during stopping must invalidate once stopped if source drifted"
        );
        let (_reopened, fresh) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .expect("reopen after stopped must return V2");
        assert_eq!(
            fresh["snapshot"]["thread"]["turns"][0]["items"][1]["text"],
            "v2-written-before-stop"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_baseline_started_during_ready_delivered_in_stopping_invalidates_after_stopped()
     {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, workspace) =
            setup_multipage_baseline_fixture(&root, "v1-from-ready").await;

        // 从 ready 发起持久化读取（allow_stale == false），读盘取得新鲜 V1 后暂停；
        // 交付前项目切入 stopping，再恢复交付。
        host.slots.borrow_mut().get_mut("project").unwrap().state = "ready".into();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        PAUSE_AFTER_BASELINE_READ.with(|cell| {
            *cell.borrow_mut() = Some((entered_tx, resume_rx));
        });

        let open_fut =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id);
        tokio::pin!(open_fut);
        let transition_to_stopping = async {
            entered_rx.await.unwrap();
            host.slots.borrow_mut().get_mut("project").unwrap().state = "stopping".into();
            let _ = resume_tx.send(());
        };
        let (opened_res, ()) = tokio::join!(open_fut, transition_to_stopping);
        let (reader, _) =
            opened_res.expect("baseline sampled in ready and delivered in stopping should succeed");
        assert!(reader.current(&host));

        // 随后停机写入 V2 并同代际进入 stopped：reader 必须失效，不能继续把 V1 判为有效。
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "v2-after-ready-stopping",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 102,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": [{
                        "id": "turn-v2",
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": "u-v2", "content": [{ "type": "text", "text": "q-v2" }] },
                            { "type": "agentMessage", "id": "a-v2", "text": "v2-after-ready-stopping" }
                        ]
                    }]
                }
            }),
        )
        .unwrap();
        host.slots.borrow_mut().get_mut("project").unwrap().state = "stopped".into();

        assert!(
            !reader.current(&host),
            "baseline started in ready and delivered in stopping must invalidate once stopped after source drift"
        );
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_baseline_media_lazily_materializes_full_snapshot_for_older_page_image() {
        use sha2::{Digest, Sha256};
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, workspace) =
            setup_multipage_baseline_fixture(&root, "older-media-turn").await;

        // 写入一个内容寻址图片 blob，并在 turn-0（位于首屏 128 KiB 之外）引用该图片。
        let png_bytes = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aKsAAAAASUVORK5CYII=",
        )
        .unwrap();
        let digest = format!("{:x}", Sha256::digest(&png_bytes));
        let blobs_dir = data_dir.join("blobs");
        std::fs::create_dir_all(&blobs_dir).unwrap();
        let blob_path = blobs_dir.join(&digest);
        std::fs::write(&blob_path, &png_bytes).unwrap();
        std::fs::set_permissions(&blob_path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let media_uri = format!("areal://blob/{digest}");

        let filler = "x".repeat(32 * 1024);
        let turns: Vec<Value> = (0..6)
            .map(|idx| {
                let items = if idx == 0 {
                    vec![
                        json!({
                            "type": "agentMedia",
                            "id": "u-0",
                            "modality": "image",
                            "media": {
                                "uri": media_uri,
                                "mimeType": "image/png",
                                "sizeBytes": png_bytes.len()
                            }
                        }),
                        json!({ "type": "agentMessage", "id": "a-0", "text": format!("turn-0-{filler}") }),
                    ]
                } else {
                    vec![
                        json!({ "type": "userMessage", "id": format!("u-{idx}"), "content": [{ "type": "text", "text": format!("q-{idx}") }] }),
                        json!({ "type": "agentMessage", "id": format!("a-{idx}"), "text": format!("turn-{idx}-{filler}") }),
                    ]
                };
                json!({ "id": format!("turn-{idx}"), "status": "completed", "items": items })
            })
            .collect();
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "multipage-media",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 10,
                    "status": { "type": "idle" },
                    "cwd": workspace,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": turns
                }
            }),
        )
        .unwrap();

        // 刷新 SQLite baseline 使新打开命中基线（full 初始为 None，turn-0 不在首屏）。
        {
            let engine = areal_engine::Engine::open(
                &data_dir,
                std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
                areal_engine::Limits::default(),
            )
            .unwrap();
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            while tokio::time::Instant::now() < deadline {
                if areal_engine::PersistedBaseline::read_readonly(
                    &data_dir, &workspace, &thread_id, false,
                )
                .ok()
                .flatten()
                .is_some()
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            engine.shutdown().await;
        }

        let (mut reader, opened) =
            ConversationReader::open_persisted(&host, "project", Some("first"), &thread_id)
                .await
                .unwrap();
        // 确认 turn-0 不在首屏，且未调用 history() 就直接请求旧页图片媒体。
        let first_turn_ids: Vec<&str> = opened["snapshot"]["thread"]["turns"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["id"].as_str())
            .collect();
        assert!(!first_turn_ids.contains(&"turn-0"));

        let chunk = reader
            .media(
                &host,
                &json!({
                    "view": "conversation",
                    "threadId": thread_id,
                    "subscriptionId": reader.subscription(),
                    "serviceGeneration": reader.generation(),
                    "sourceThreadId": thread_id,
                    "turnId": "turn-0",
                    "itemId": "u-0",
                    "uri": media_uri,
                    "offset": 0,
                    "length": 1024
                }),
            )
            .await
            .expect("reopened baseline reader must lazily load full snapshot to serve retained older-page media");
        let decoded = base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            chunk["base64"].as_str().unwrap(),
        )
        .unwrap();
        assert_eq!(decoded, png_bytes);
    }

    #[tokio::test(flavor = "current_thread")]
    async fn persisted_open_falls_back_when_stale_baseline_row_has_old_workspace() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path().canonicalize().unwrap();
        let (host, thread_id, data_dir, workspace_b) =
            setup_multipage_baseline_fixture(&root, "workspace-b-initial").await;

        // 先以旧工作区 A 写入并经真实 Engine 回填生成 SQLite 基线行，
        // 再将当前磁盘 JSON 恢复为工作区 B（file_stamp 变化，使 SQLite 行过期且记录旧工作区 A）。
        let workspace_a = root.join("old-workspace-a");
        std::fs::create_dir(&workspace_a).unwrap();
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "old-on-a",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 150,
                    "status": { "type": "idle" },
                    "cwd": workspace_a,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": [{
                        "id": "turn-a",
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": "u-a", "content": [{ "type": "text", "text": "q-a" }] },
                            { "type": "agentMessage", "id": "a-a", "text": "stale-workspace-a-body" }
                        ]
                    }]
                }
            }),
        )
        .unwrap();
        {
            let engine = areal_engine::Engine::open(
                &data_dir,
                std::sync::Arc::new(areal_engine::model::UnconfiguredModel),
                areal_engine::Limits::default(),
            )
            .unwrap();
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            while tokio::time::Instant::now() < deadline {
                if areal_engine::PersistedBaseline::read_readonly(
                    &data_dir,
                    &workspace_a,
                    &thread_id,
                    false,
                )
                .ok()
                .flatten()
                .is_some()
                {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
            engine.shutdown().await;
        }

        // 更新磁盘 JSON 为工作区 B 的新内容（file_stamp 变化，使 SQLite 行过期）。
        storage::write(
            &data_dir.join(format!("{thread_id}.json")),
            &json!({
                "version": 17,
                "thread": {
                    "id": thread_id,
                    "sessionId": thread_id,
                    "parentThreadId": null,
                    "preview": "restored-on-b",
                    "modelProvider": "fixture",
                    "createdAt": 1,
                    "updatedAt": 200,
                    "status": { "type": "idle" },
                    "cwd": workspace_b,
                    "cliVersion": "fixture",
                    "source": "cli",
                    "ephemeral": false,
                    "turns": [{
                        "id": "turn-b",
                        "status": "completed",
                        "items": [
                            { "type": "userMessage", "id": "u-b", "content": [{ "type": "text", "text": "q-b" }] },
                            { "type": "agentMessage", "id": "a-b", "text": "restored-workspace-b-body" }
                        ]
                    }]
                }
            }),
        )
        .unwrap();

        let (_reader, opened) = ConversationReader::open_persisted(
            &host,
            "project",
            Some("first"),
            &thread_id,
        )
        .await
        .expect("stale SQLite row with old workspace must fall back to authoritative JSON reader");
        assert_eq!(
            opened["snapshot"]["thread"]["turns"][0]["items"][1]["text"],
            "restored-workspace-b-body"
        );
    }
}
