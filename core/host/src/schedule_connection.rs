use super::*;
#[path = "connection_catalog.rs"]
mod connection_catalog;
#[path = "model_application.rs"]
mod model_application;
#[path = "workbench_core.rs"]
mod workbench_core;
#[path = "workbench_frontend.rs"]
mod workbench_frontend;
use crate::schedule_admission::{self, AdmissionProject, AdmissionRpc};
use crate::schedule_resources::{self, PreparedResources};
use futures_util::{SinkExt, StreamExt};
use std::cell::Cell;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio::task::{AbortHandle, JoinSet};
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

// 只标记发送队列接收请求之前的失败。入队后的断线和超时仍须查询原请求。
#[derive(Debug)]
pub(super) struct PreDispatchError {
    message: String,
    pub retry: bool,
}
impl std::fmt::Display for PreDispatchError {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str(&self.message)
    }
}
impl PreDispatchError {
    pub(super) fn wrap(error: anyhow::Error, retry: bool) -> anyhow::Error {
        let message = error.to_string();
        error.context(Self { message, retry })
    }
}

#[derive(Debug)]
pub(crate) struct RpcFailure(pub Value);
impl std::fmt::Display for RpcFailure {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        output.write_str("Core request failed")
    }
}
impl std::error::Error for RpcFailure {}

#[derive(Debug)]
struct MissingBrowser;
impl std::fmt::Display for MissingBrowser {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Browser runtime missing. Run areal-harness browser runtime install locally.")
    }
}
impl std::error::Error for MissingBrowser {}
fn callback_error(error: &anyhow::Error) -> Value {
    if error.is::<MissingBrowser>() {
        json!({"code":-32001,"message":MissingBrowser.to_string(),"data":{"code":"dependency_missing","dependency":"browser","action":"prefetch","command":"areal-harness browser runtime install"}})
    } else {
        json!({"code":-32001,"message":"Host scheduled preparation or desktop tool unavailable"})
    }
}
#[test]
fn schedule_browser_prefetch_does_not_expose_other_errors() {
    let missing = callback_error(&MissingBrowser.into());
    assert_eq!(
        missing["data"]["command"],
        "areal-harness browser runtime install"
    );
    assert_eq!(missing["data"]["code"], "dependency_missing");
    assert!(
        !callback_error(&anyhow::anyhow!("secret"))
            .to_string()
            .contains("secret")
    );
}

#[derive(Clone)]
pub(super) struct CoreEvent {
    pub sequence: u64,
    pub value: Value,
}
struct CoreReply {
    value: Value,
    sequence: u64,
}
struct PendingReply {
    reply: oneshot::Sender<Result<CoreReply>>,
    snapshot_thread: Option<String>,
    snapshot_lease: Option<String>,
    workbench_owned: bool,
}
pub(super) struct CoreObservation {
    pub events: broadcast::Receiver<CoreEvent>,
    session: Rc<CoreSession>,
    thread_id: String,
    options: areal_protocol::desktop::ObserveThread,
}
impl CoreObservation {
    pub(super) fn service(&self) -> &Service {
        &self.session.service
    }
    pub(super) async fn remote_media(
        &self,
        host: &Host,
        reference: &super::conversation_media::MediaReference,
    ) -> Result<Option<Vec<u8>>> {
        use base64::Engine;
        let Some(token) = &self.session.remote_token else {
            return Ok(None);
        };
        let result = super::conversation_media::remote_blob(
            &self.session.service.endpoint,
            token,
            &json!({"operation":"read","threadId":reference.source_thread_id,"uri":reference.uri}),
            || {
                ensure!(self.current(host), "RESYNC_REQUIRED");
                Ok(())
            },
        )
        .await?;
        let encoded = result["base64"].as_str().context("RESOURCE_UNAVAILABLE")?;
        Ok(Some(
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .context("RESOURCE_UNAVAILABLE")?,
        ))
    }
    pub fn current(&self, host: &Host) -> bool {
        self.session.shared_current(host)
    }
    pub fn features(&self) -> Value {
        self.session.capabilities.borrow()["features"].clone()
    }
    pub async fn snapshot(&self, host: &Host) -> Result<(Value, u64)> {
        ensure!(self.session.shared_current(host), unavailable());
        let reply = self
            .session
            .request_with_barrier("areal/thread/observe", serde_json::to_value(&self.options)?)
            .await;
        ensure!(self.session.shared_current(host), unavailable());
        let reply = reply?;
        Ok((reply.value, reply.sequence))
    }
    pub async fn history(
        &self,
        host: &Host,
        view: &str,
        cursor: Option<&str>,
        max_bytes: usize,
    ) -> Result<Value> {
        ensure!(self.session.shared_current(host), unavailable());
        let result = self.session.request("areal/conversation/history", json!({
            "threadId": self.thread_id, "view": view, "cursor": cursor, "maxBytes": max_bytes
        })).await;
        ensure!(self.session.shared_current(host), unavailable());
        result
    }
}
impl Drop for CoreObservation {
    fn drop(&mut self) {
        let mut observed = self.session.observed.borrow_mut();
        let Some(count) = observed.get_mut(&self.thread_id) else {
            return;
        };
        *count -= 1;
        if *count != 0 {
            return;
        }
        observed.remove(&self.thread_id);
        drop(observed);
        if !self
            .session
            .workbench_observed
            .borrow()
            .contains_key(&self.thread_id)
        {
            self.session
                .remove_subscriptions(vec![self.thread_id.clone()]);
        }
    }
}

const MAX_PENDING: usize = 64;

pub(super) struct Connections {
    pub browsers: super::browser_service::BrowserService,
    sessions: RefCell<BTreeMap<String, Rc<CoreSession>>>,
    terminals: RefCell<BTreeMap<String, Rc<CoreSession>>>,
    terminal_connecting: Cell<usize>,
    pub changed: Notify,
}
impl Default for Connections {
    fn default() -> Self {
        Self {
            browsers: Default::default(),
            sessions: RefCell::new(BTreeMap::new()),
            terminals: RefCell::new(BTreeMap::new()),
            terminal_connecting: Cell::new(0),
            changed: Notify::new(),
        }
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum ConnectionObservation {
    /// 当前代际已有存活的实时 Core 连接：探测超时不得撤销其权威身份。
    Live,
    /// 尚未建立过实时 Core 连接：允许有限次瞬态超时宽限，连续超限后标为不可用。
    NeverConnected,
    /// 原实时 Core 连接已失效或关闭：不得沿用缓存 ready 状态。
    Closed,
}

impl Connections {
    #[cfg(test)]
    pub(super) async fn wait_for_test_refresh(&self, id: &str) {
        let session = self.sessions.borrow()[id].clone();
        tokio::time::timeout(Duration::from_secs(5), session.refresh.notified())
            .await
            .expect("Core refresh requested");
        assert!(session.refresh_requested.get());
    }

    #[cfg(test)]
    pub(super) async fn connect_test_core(
        &self,
        host: Rc<Host>,
        id: &str,
        service: Service,
    ) -> Result<Box<dyn Fn()>> {
        {
            let mut slots = host.slots.borrow_mut();
            let slot = slots.get_mut(id).context("test project missing")?;
            if slot.writer.is_none() {
                let (writer, lifetime) = areal_local_service::OwnerLifetime::pair()?;
                slot.writer = Some(writer);
                slot.lifetime = Some(Rc::new(lifetime));
            }
        }
        let session = connect(host.clone(), id, service).await?;
        session.ready.set(true);
        if let Some(previous) = self
            .sessions
            .borrow_mut()
            .insert(id.into(), session.clone())
        {
            previous.close();
            host.gateway.invalidate_capabilities(id);
        }
        Ok(Box::new(move || session.close()))
    }

    /// 原会话只请求更新，项目连接任务拥有持久化排空、停止、重启和插件恢复。
    pub(super) async fn refresh_gui(&self, host: &Rc<Host>, id: &str) -> Result<()> {
        let registration = host
            .slots
            .borrow()
            .get(id)
            .context("RESOURCE_UNAVAILABLE")?
            .registration
            .clone();
        let Some(candidate) = super::project_inputs::refresh_inputs(host, &registration).await?
        else {
            return Ok(());
        };
        let session = self
            .sessions
            .borrow()
            .get(id)
            .cloned()
            .context("RESOURCE_UNAVAILABLE")?;
        ensure!(session.shared_current(host), unavailable());
        // 以在线 Core 实时回报的 executionReady 为权威状态：即使 inputs.json 与候选相等，
        // 只要当前代际处于降级（executionReady != true），就不得提前返回成功，必须触发换代恢复。
        let status = session.request("areal/server/status", json!({})).await?;
        ensure!(session.shared_current(host), unavailable());
        if status["executionReady"] == true {
            let current_inputs = inputs(host, id)?;
            if super::project_inputs::same_inputs(&current_inputs, &candidate)? {
                return Ok(());
            }
        }
        ensure!(
            !host.schedules.suppressed(id) && !host.schedules.import_blocked(id),
            unavailable()
        );
        session.require_current(host)?;
        ensure!(
            status["restartSafe"] == true,
            "配置已保存，请在当前任务和终端结束后创建新任务"
        );
        session.request_refresh_inputs(candidate.clone())?;
        tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let changed = self.changed.notified();
                host.admission()?;
                ensure!(
                    !host.schedules.suppressed(id) && !host.schedules.import_blocked(id),
                    unavailable()
                );
                let next = self.sessions.borrow().get(id).cloned();
                if let Some(next) = next
                    && next.shared_current(host)
                    && next.service.identity.generation != session.service.identity.generation
                {
                    let next_status = next.request("areal/server/status", json!({})).await?;
                    next.require_current(host)?;
                    ensure!(
                        next_status["executionReady"] == true,
                        "EXECUTION_CONFIGURATION_UNAVAILABLE"
                    );
                    let restarted_inputs = inputs(host, id)?;
                    ensure!(
                        super::project_inputs::same_inputs(&restarted_inputs, &candidate)?,
                        "RESYNC_REQUIRED"
                    );
                    return Ok(());
                }
                // 被动目录扫描不参与本次换代。只由项目连接任务报告准备失败。
                if let Some(error) = host.schedules.preparation_error(id) {
                    anyhow::bail!("{error}");
                }
                changed.await;
            }
        })
        .await
        .context("CORE_CONNECTION_TIMEOUT")?
    }

    pub(super) fn observation_state(&self, host: &Host, id: &str) -> ConnectionObservation {
        match self.sessions.borrow().get(id) {
            Some(session) if session.shared_current(host) => ConnectionObservation::Live,
            Some(_) => ConnectionObservation::Closed,
            None => ConnectionObservation::NeverConnected,
        }
    }

    pub(super) fn shared_identity(
        &self,
        host: &Host,
        id: &str,
    ) -> Result<(String, String, String)> {
        let session = self
            .sessions
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(unavailable)?;
        ensure!(session.shared_current(host), unavailable());
        Ok((
            session.service.identity.service_id.clone(),
            session.service.identity.generation.clone(),
            session.connection_id.clone(),
        ))
    }
    pub(super) fn shell_revision(&self, host: &Host, id: &str) -> Result<(String, String, u64)> {
        let sessions = self.sessions.borrow();
        let session = sessions.get(id).ok_or_else(unavailable)?;
        ensure!(session.shared_current(host), unavailable());
        Ok((
            session.connection_id.clone(),
            session.service.identity.generation.clone(),
            session.shell_revision.get(),
        ))
    }
    /// 共享连接上的任务更新计数；连接换代后值随连接 ID 一起变化。
    pub(super) fn task_revision(&self, host: &Host, id: &str) -> Result<String> {
        let sessions = self.sessions.borrow();
        let session = sessions.get(id).ok_or_else(unavailable)?;
        ensure!(session.shared_current(host), unavailable());
        Ok(format!(
            "{}:{}",
            session.connection_id,
            session.task_revision.get()
        ))
    }
    pub(super) fn model_catalog_revision(&self, host: &Host, id: &str) -> Result<String> {
        let sessions = self.sessions.borrow();
        let session = sessions.get(id).ok_or_else(unavailable)?;
        ensure!(session.shared_current(host), unavailable());
        Ok(format!(
            "{}:{}:{}:{}",
            session.connection_id,
            session.model_revision.get(),
            session.catalog.published.get(),
            session.model_application.revision.get()
        ))
    }
    pub(super) async fn request_model_application(
        &self,
        host: &Host,
        project: &str,
        source: &str,
        command: &str,
        target: &str,
    ) -> Result<()> {
        model_application::intent(host, project, source, command, target).await
    }
    pub(super) fn model_application(&self, host: &Host, id: &str) -> Result<Value> {
        let sessions = self.sessions.borrow();
        let session = sessions.get(id).ok_or_else(unavailable)?;
        ensure!(session.shared_current(host), unavailable());
        Ok(session.model_application.read())
    }
    pub(super) fn model_metadata(&self, host: &Host, id: &str) -> Result<Option<Value>> {
        let sessions = self.sessions.borrow();
        let session = sessions.get(id).ok_or_else(unavailable)?;
        ensure!(session.shared_current(host), unavailable());
        session.catalog.request(session.model_revision.get());
        Ok(session.catalog.snapshot())
    }
    pub(super) fn model_capabilities(&self, host: &Host, id: &str) -> Result<Option<Value>> {
        let sessions = self.sessions.borrow();
        let session = sessions.get(id).ok_or_else(unavailable)?;
        ensure!(session.shared_current(host), unavailable());
        if let Some(cached) = session.catalog.latest_capabilities() {
            return Ok(Some(cached));
        }
        let caps = session.capabilities.borrow().clone();
        Ok((caps["methods"].is_array() && caps["features"].is_object()).then_some(caps))
    }
    pub(super) async fn remote_request(
        &self,
        host: &Host,
        id: &str,
        (service_id, generation, connection_id): (&str, &str, &str),
        method: &str,
        params: Value,
    ) -> Result<Value> {
        let session = self
            .sessions
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(unavailable)?;
        ensure!(
            session.shared_current(host)
                && session.service.identity.service_id == service_id
                && session.service.identity.generation == generation
                && session.connection_id == connection_id,
            unavailable()
        );
        let result = session.request(method, params).await?;
        ensure!(session.shared_current(host), unavailable());
        ensure!(
            session.service.identity.generation == generation,
            unavailable()
        );
        Ok(result)
    }
    pub(super) async fn remote_observe(
        &self,
        host: &Host,
        id: &str,
        generation: &str,
        thread_id: &str,
    ) -> Result<(Value, u64, CoreObservation)> {
        self.observe(
            host,
            id,
            generation,
            areal_protocol::desktop::ObserveThread {
                thread_id: thread_id.into(),
                mode: None,
                max_bytes: None,
            },
        )
        .await
    }
    pub(super) async fn conversation_observe(
        &self,
        host: &Host,
        id: &str,
        generation: &str,
        thread_id: &str,
        max_bytes: usize,
    ) -> Result<(Value, u64, CoreObservation)> {
        self.observe(
            host,
            id,
            generation,
            areal_protocol::desktop::ObserveThread {
                thread_id: thread_id.into(),
                mode: Some(areal_protocol::desktop::ObservationMode::Conversation),
                max_bytes: Some(max_bytes),
            },
        )
        .await
    }
    async fn observe(
        &self,
        host: &Host,
        id: &str,
        generation: &str,
        options: areal_protocol::desktop::ObserveThread,
    ) -> Result<(Value, u64, CoreObservation)> {
        let session = self
            .sessions
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(unavailable)?;
        ensure!(
            session.shared_current(host) && session.service.identity.generation == generation,
            unavailable()
        );
        self.observe_session(host, session, options).await
    }
    pub(super) async fn cloud_observe(
        &self,
        host: &Host,
        id: &str,
        lease: &str,
        generation: &str,
        thread: &str,
        max_bytes: usize,
    ) -> Result<(Value, u64, CoreObservation)> {
        let session = self.workbench_session(host, id, lease).map_err(|cause| {
            crate::wire::staged_error(
                "CLOUD_CONNECTION_CLOSED",
                "cloud_observe",
                "云端连接已断开，请重新连接。",
                Some(cause.to_string()),
                true,
            )
        })?;
        ensure!(
            session.host_owned.get()
                && session.remote_source.is_some()
                && session.service.identity.generation == generation,
            "RESYNC_REQUIRED"
        );
        self.observe_session(
            host,
            session,
            areal_protocol::desktop::ObserveThread {
                thread_id: thread.into(),
                mode: Some(areal_protocol::desktop::ObservationMode::Conversation),
                max_bytes: Some(max_bytes),
            },
        )
        .await
        .map_err(|cause| {
            let is_closed = cause
                .downcast_ref::<crate::wire::Error>()
                .is_some_and(|err| err.code == "scheduleHostUnavailable");
            if is_closed {
                crate::wire::staged_error(
                    "CLOUD_CONNECTION_CLOSED",
                    "cloud_observe",
                    "云端连接在读取对话时中断，请重新连接。",
                    Some(cause.to_string()),
                    true,
                )
            } else {
                cause
            }
        })
    }
    async fn observe_session(
        &self,
        host: &Host,
        session: Rc<CoreSession>,
        mut options: areal_protocol::desktop::ObserveThread,
    ) -> Result<(Value, u64, CoreObservation)> {
        if options.mode.is_some() {
            let capabilities = session
                .conversation_capabilities
                .get_or_try_init(|| async {
                    session.request("areal/capabilities", json!({})).await
                })
                .await?;
            ensure!(session.shared_current(host), unavailable());
            if capabilities["features"]["conversationObservation"] == true {
                // 远端和本机均优先使用 conversation 观察模式。
            } else if session.remote_source.is_some()
                && capabilities["features"]["boundedObservation"] == true
            {
                // 远端 Cloud 沙箱镜像版本独立发布，未声明 conversationObservation 时按能力回退到 bounded 观察。
                options.mode = Some(areal_protocol::desktop::ObservationMode::Bounded);
            } else {
                anyhow::bail!("CORE_INCOMPATIBLE");
            }
        }
        let events = session.events.subscribe();
        *session
            .observed
            .borrow_mut()
            .entry(options.thread_id.clone())
            .or_default() += 1;
        let observation = CoreObservation {
            events,
            session: session.clone(),
            thread_id: options.thread_id.clone(),
            options,
        };
        let (value, sequence) = observation.snapshot(host).await?;
        Ok((value, sequence, observation))
    }
    /// 插件登记由 Host 写入后，让在线的项目 Core 立即重读：撤销已卸载或停用插件的连接与技能。
    /// 不在线的 Core 下次启动或下一轮开始时自己会读到，这里尽力而为。
    pub(super) async fn refresh_plugins(&self, host: &Host) {
        let sessions: Vec<_> = self
            .sessions
            .borrow()
            .values()
            .filter(|session| session.remote_source.is_none() && session.shared_current(host))
            .cloned()
            .collect();
        for session in sessions {
            if let Err(error) = session.request("areal/plugin/list", json!({})).await {
                eprintln!(
                    "plugin refresh skipped for project {}: {error:#}",
                    session.project_id
                );
            }
        }
    }
    pub(crate) fn supports_interaction_read(&self, host: &Host, id: &str) -> bool {
        self.sessions.borrow().get(id).is_some_and(|session| {
            session.shared_current(host)
                && (session.interaction_read.get()
                    || session
                        .conversation_capabilities
                        .get()
                        .is_some_and(|caps| caps["features"]["interactionRead"] == true))
        })
    }
    #[cfg(test)]
    pub(crate) fn enable_interaction_read_for_test(&self, id: &str) {
        if let Some(session) = self.sessions.borrow().get(id) {
            session.interaction_read.set(true);
        }
    }
    pub async fn ready(&self, host: &Host, id: &str, generation: &str) -> Result<()> {
        self.ready_until(
            host,
            id,
            generation,
            tokio::time::Instant::now() + Duration::from_secs(15),
        )
        .await
    }
    pub async fn ready_until(
        &self,
        host: &Host,
        id: &str,
        generation: &str,
        deadline: tokio::time::Instant,
    ) -> Result<()> {
        tokio::time::timeout_at(deadline, async {
            let mut host_changes = host.changes.subscribe();
            loop {
                let changed = self.changed.notified();
                let needs_preparation =
                    !host.schedules.suppressed(id) && !host.schedules.import_blocked(id);
                if self.sessions.borrow().get(id).is_some_and(|session| {
                    session.service.identity.generation == generation
                        && session.shared_current(host)
                        && (!needs_preparation || session.ready.get())
                }) {
                    return Ok(());
                }
                host.admission()?;
                ensure!(
                    host.slots.borrow().get(id).is_some_and(|slot| {
                        !matches!(slot.state.as_str(), "stopping" | "stopped" | "unavailable")
                            && slot
                                .service
                                .as_ref()
                                .is_some_and(|service| service.identity.generation == generation)
                    }),
                    unavailable()
                );
                tokio::select! {
                    _ = changed => {}
                    _ = host_changes.changed() => {}
                }
            }
        })
        .await
        .map_err(|_| {
            crate::wire::staged_error(
                "CORE_CONNECTION_TIMEOUT",
                "core_connect",
                "等待项目连接超时，请稍后重试。",
                Some(format!(
                    "timed out waiting for project {id} generation {generation}"
                )),
                true,
            )
        })?
    }
}
fn terminal_input_unconfirmed() -> anyhow::Error {
    crate::wire::error("SUBMISSION_UNKNOWN", "原终端输入没有收到可核实的回执。")
}

fn unavailable() -> anyhow::Error {
    error(
        "scheduleHostUnavailable",
        "scheduled preparation connection is unavailable",
    )
}

fn task_connection_ready(host: &Rc<Host>, session: &Rc<CoreSession>) {
    super::swarm::rebind(host, &session.project_id);
    host.resume_deferred(Some(&session.project_id));
    host.schedules
        .connections
        .frontend_project_ready(host, &session.project_id);
    if host.gateway.workbench.active_source().is_some() {
        let host = host.clone();
        let project = session.project_id.clone();
        let connection = session.connection_id.clone();
        // ready 在共享连接安装后调用；异步读取不能占住安装/通知的同步路径。
        tokio::task::spawn_local(async move {
            if super::task_catalog::library_baseline(&host, &project, &connection)
                .await
                .is_err()
            {
                eprintln!("Host library scheduled baseline failed");
            }
        });
    }
    super::task_catalog::accept_event(
        host,
        &session.project_id,
        &session.connection_id,
        &json!({"method":"host/connectionReady","params":{}}),
    );
}

fn publish_event(host: &Rc<Host>, connection: &Rc<CoreSession>, value: Value) {
    if connection.shared_current(host)
        && let Some(slot) = host.slots.borrow_mut().get_mut(&connection.project_id)
    {
        slot.idle.reset();
    }
    if value["method"] == "areal/model/catalogChanged" && connection.shared_current(host) {
        host.gateway.invalidate_capabilities(&connection.project_id);
        connection
            .model_revision
            .set(connection.model_revision.get() + 1);
        if connection.terminal
            && let Some(shared) = host
                .schedules
                .connections
                .sessions
                .borrow()
                .get(&connection.project_id)
            && shared.service.identity == connection.service.identity
        {
            shared.model_revision.set(shared.model_revision.get() + 1);
        }
    }
    let method = value["method"].as_str();
    let notice_event = matches!(
        method,
        Some("areal/owner/invalidated" | "areal/owner/resetRequired")
    );
    let turn_event = matches!(method, Some("turn/started" | "turn/completed"));
    let current_shared = (notice_event || turn_event)
        && connection.shared_current(host)
        && host
            .schedules
            .connections
            .sessions
            .borrow()
            .get(&connection.project_id)
            .is_some_and(|current| Rc::ptr_eq(current, connection));
    // 目录观察覆盖所有任务，逐任务订阅只覆盖已打开的任务。
    let task_directory_changed = current_shared
        && (method == Some("areal/owner/resetRequired")
            || (method == Some("areal/owner/invalidated")
                && value["params"]["changedTasks"]
                    .as_array()
                    .is_some_and(|tasks| !tasks.is_empty())));
    if method == Some("areal/task/updated") || task_directory_changed {
        connection
            .task_revision
            .set(connection.task_revision.get() + 1);
        if connection.terminal
            && let Some(shared) = host
                .schedules
                .connections
                .sessions
                .borrow()
                .get(&connection.project_id)
        {
            shared.task_revision.set(shared.task_revision.get() + 1);
        }
    }
    if changes_shell(&value) || task_directory_changed {
        connection
            .shell_revision
            .set(connection.shell_revision.get() + 1);
        if connection.terminal
            && let Some(shared) = host
                .schedules
                .connections
                .sessions
                .borrow()
                .get(&connection.project_id)
        {
            shared.shell_revision.set(shared.shell_revision.get() + 1);
        }
        host.changed();
    }
    let sequence = connection.event_sequence.get() + 1;
    connection.event_sequence.set(sequence);
    if connection.terminal {
        // Host 持有的 Cloud 会话复用 terminal 连接池，同时由 ConversationReader 经 connection.events 订阅实时事件。
        if connection.host_owned.get() {
            let _ = connection.events.send(CoreEvent { sequence, value });
        }
        return;
    }
    let current_turn = current_shared && turn_event;
    if current_turn
        && value["method"] == "turn/started"
        && let (Some(thread), Some(turn)) = (
            value["params"]["threadId"].as_str(),
            value["params"]["turn"]["id"].as_str(),
        )
    {
        connection.observe_running(thread, turn);
    }
    if current_turn && value["method"] == "turn/completed" {
        // Core 先结算再发终态；这里只唤醒原生命周期权威重读，不把通知直接当作停止回执。
        if let Some(thread) = value["params"]["threadId"].as_str()
            && let Some(progress) = connection.observed_progress.borrow_mut().get_mut(thread)
            && value["params"]["turn"]["id"] == progress.turn
        {
            progress.terminal_hinted = true;
        }
        host.changed();
    }
    if super::library_service::core_event(host, &connection.project_id, &value).is_err() {
        eprintln!("Host library Core event update failed");
    } else if current_turn
        && value["method"] == "turn/completed"
        && let Some(thread) = value["params"]["threadId"].as_str()
    {
        let terminal = connection
            .observed_progress
            .borrow()
            .get(thread)
            .is_some_and(|progress| value["params"]["turn"]["id"] == progress.turn);
        if terminal {
            connection.observed_progress.borrow_mut().remove(thread);
        }
    }
    super::task_catalog::accept_event(
        host,
        &connection.project_id,
        &connection.connection_id,
        &value,
    );
    if current_shared && notice_event {
        host.schedules
            .connections
            .frontend_notice(host, &connection.project_id, &value);
        if value["method"] == "areal/owner/resetRequired" {
            host.schedules
                .connections
                .frontend_watch_notices(host, &connection.project_id);
        }
    }
    host.gateway
        .workbench
        .core_event(&host.home, &connection.project_id, &value);
    let _ = connection.events.send(CoreEvent { sequence, value });
}

fn changes_shell(event: &Value) -> bool {
    matches!(
        event["method"].as_str(),
        Some(
            "thread/started"
                | "turn/started"
                | "turn/completed"
                | "areal/thread/configured"
                | "areal/thread/edited"
                | "areal/thread/archived"
                | "areal/thread/unarchived"
                | "areal/task/updated"
                | "areal/model/catalogChanged"
                | "areal/queue/updated"
                | "areal/interaction/requested"
                | "areal/interaction/resolved"
                | "areal/goal/updated"
                | "areal/goal/cleared"
        )
    )
}

struct ObservedProgress {
    turn: String,
    terminal_hinted: bool,
}

pub(super) struct CoreSession {
    swarm: Cell<bool>,
    project_id: String,
    connection_id: String,
    service: Service,
    outgoing: mpsc::Sender<Value>,
    pending: RefCell<BTreeMap<String, PendingReply>>,
    observed_progress: RefCell<BTreeMap<String, ObservedProgress>>,
    sequence: Cell<u64>,
    closed: Cell<bool>,
    ready: Cell<bool>,
    events: broadcast::Sender<CoreEvent>,
    event_sequence: Cell<u64>,
    shell_revision: Cell<u64>,
    task_revision: Cell<u64>,
    model_revision: Cell<u64>,
    catalog: connection_catalog::Catalog,
    model_application: model_application::State,
    observed: RefCell<BTreeMap<String, usize>>,
    workbench_observed: RefCell<BTreeMap<String, (String, u64)>>,
    workbench_claim_sequence: Cell<u64>,
    workbench_creations: Cell<usize>,
    deferred_removals: RefCell<BTreeSet<String>>,
    capabilities: RefCell<Value>,
    workbench_lease: RefCell<Option<String>>,
    terminal: bool,
    observer: Cell<bool>,
    desktop: Cell<bool>,
    remote_source: Option<String>,
    remote_token: Option<String>,
    remote_revision: Cell<Option<u64>>,
    host_owned: Cell<bool>,
    conversation_capabilities: tokio::sync::OnceCell<Value>,
    interaction_read: Cell<bool>,
    refresh: Notify,
    refresh_requested: Cell<bool>,
    refresh_inputs: RefCell<Option<LaunchInputs>>,
    driver: RefCell<Option<AbortHandle>>,
}
impl CoreSession {
    fn request_refresh_inputs(&self, candidate: LaunchInputs) -> Result<()> {
        if let Some(pending) = self.refresh_inputs.borrow().as_ref() {
            ensure!(
                super::project_inputs::same_inputs(pending, &candidate)?,
                "configuration update already pending"
            );
        }
        *self.refresh_inputs.borrow_mut() = Some(candidate);
        self.refresh_requested.set(true);
        self.refresh.notify_one();
        Ok(())
    }

    fn defer_removals(&self, threads: Vec<String>) -> Vec<String> {
        if self.workbench_creations.get() == 0 {
            return threads;
        }
        let mut deferred = self.deferred_removals.borrow_mut();
        deferred.extend(threads);
        if deferred.len() > areal_protocol::desktop::MAX_SUBSCRIPTIONS {
            drop(deferred);
            self.close_reason("deferred_subscription_capacity");
        }
        Vec::new()
    }
    fn remove_subscriptions(&self, threads: Vec<String>) {
        let threads = self.defer_removals(threads);
        if threads.is_empty() {
            return;
        }
        let sequence = self.sequence.get() + 1;
        self.sequence.set(sequence);
        if self.outgoing.try_send(json!({"id":format!("host-{sequence}"),"method":"areal/subscription/remove","params":{"threadIds":threads}})).is_err() {
            self.close_reason("subscription_outgoing_capacity");
        }
    }
    fn release_workbench(&self, lease: &str) {
        let mut owned = self.workbench_observed.borrow_mut();
        let threads: Vec<_> = owned
            .iter()
            .filter(|(_, (owner, _))| owner.as_str() == lease)
            .map(|(thread, _)| thread.clone())
            .collect();
        for thread in &threads {
            owned.remove(thread);
        }
        drop(owned);
        let observed = self.observed.borrow();
        self.remove_subscriptions(
            threads
                .into_iter()
                .filter(|thread| !observed.contains_key(thread))
                .collect(),
        );
    }
    fn current(&self, host: &Host) -> bool {
        self.shared_current(host)
            && !host.schedules.suppressed(&self.project_id)
            && !host.schedules.import_blocked(&self.project_id)
    }
    pub(super) fn shared_current(&self, host: &Host) -> bool {
        !self.closed.get()
            && host.admission().is_ok()
            && self.remote_revision.get().is_none_or(|revision| {
                self.remote_source.as_deref().is_some_and(|source| {
                    host.registry.vault.cloud_revision(source).ok() == Some(revision)
                })
            })
            && (self.remote_source.is_some()
                || host
                    .slots
                    .borrow()
                    .get(&self.project_id)
                    .is_some_and(|slot| {
                        slot.state == "ready"
                            && !slot.uncertain_start
                            && slot.writer.is_some()
                            && slot.service.as_ref().is_some_and(|service| {
                                service.identity == self.service.identity
                                    && service.owner == self.service.owner
                            })
                    }))
    }
    fn require_current(&self, host: &Host) -> Result<()> {
        ensure!(self.current(host), unavailable());
        Ok(())
    }
    fn invalidate(&self) {
        self.invalidate_reason("driver_dropped");
    }
    fn invalidate_reason(&self, reason: &str) {
        if self.closed.replace(true) {
            return;
        }
        eprintln!(
            "Host Core connection closed: project={} generation={} connection={} reason={reason}",
            self.project_id, self.service.identity.generation, self.connection_id
        );
        let sequence = self.event_sequence.get() + 1;
        self.event_sequence.set(sequence);
        let _ = self.events.send(CoreEvent {
            sequence,
            value: json!({"method":"host/connectionClosed","params":{}}),
        });
        self.ready.set(false);
        self.observed_progress.borrow_mut().clear();
        for (_, reply) in std::mem::take(&mut *self.pending.borrow_mut()) {
            let _ = reply.reply.send(Err(unavailable()));
        }
        self.refresh.notify_one();
    }
    pub(super) fn close(&self) {
        self.close_reason("owner_closed");
    }
    fn close_reason(&self, reason: &str) {
        self.invalidate_reason(reason);
        if let Some(driver) = self.driver.borrow_mut().take() {
            driver.abort();
        }
    }
    fn observe_running(&self, thread: &str, turn: &str) {
        let mut progress = self.observed_progress.borrow_mut();
        if progress
            .get(thread)
            .is_none_or(|previous| previous.turn != turn)
        {
            progress.insert(
                thread.into(),
                ObservedProgress {
                    turn: turn.into(),
                    terminal_hinted: false,
                },
            );
        }
    }

    fn snapshot_progress(
        self: &Rc<Self>,
        host: &Rc<Host>,
        thread: &str,
        snapshot: &Value,
        lease: Option<&str>,
    ) -> Result<()> {
        if self.terminal {
            return Ok(());
        }
        self.require_snapshot_owner(host)?;
        ensure!(
            self.workbench_lease.borrow().as_deref() == lease,
            unavailable()
        );
        ensure!(snapshot["thread"]["id"] == thread, "INVALID_RESPONSE");
        self.publish_snapshot_progress(host, thread, snapshot)
    }
    fn require_snapshot_owner(self: &Rc<Self>, host: &Host) -> Result<()> {
        ensure!(
            self.shared_current(host)
                && host
                    .schedules
                    .connections
                    .sessions
                    .borrow()
                    .get(&self.project_id)
                    .is_some_and(|current| Rc::ptr_eq(current, self)),
            unavailable()
        );
        Ok(())
    }
    fn accept_snapshot(
        self: &Rc<Self>,
        host: &Rc<Host>,
        thread: &str,
        snapshot: &Value,
        lease: Option<&str>,
        workbench_owned: bool,
    ) -> Result<()> {
        if !self.terminal && !workbench_owned && self.workbench_lease.borrow().as_deref() != lease {
            // 工作台换租不撤销 Host 读者；旧快照仍不能写入新工作台的投影。
            self.require_snapshot_owner(host)?;
            ensure!(snapshot["thread"]["id"] == thread, "INVALID_RESPONSE");
            return Ok(());
        }
        self.snapshot_progress(host, thread, snapshot, lease)
    }
    fn publish_snapshot_progress(
        self: &Rc<Self>,
        host: &Rc<Host>,
        thread: &str,
        snapshot: &Value,
    ) -> Result<()> {
        if let Some(source) = host.gateway.workbench.active_source() {
            super::library_store::source_home(host, &source)?;
        }
        for turn in snapshot["thread"]["turns"].as_array().into_iter().flatten() {
            let Some(id) = turn["id"].as_str() else {
                continue;
            };
            let progressing = self
                .observed_progress
                .borrow()
                .get(thread)
                .is_some_and(|previous| previous.turn == id);
            match turn["status"].as_str() {
                Some("inProgress") => {
                    self.observe_running(thread, id);
                }
                Some("completed" | "failed" | "interrupted") if progressing => {
                    // 与旧页面投影相同：只补已见执行中的轮次，不把首次历史快照标成新完成。
                    let first_hint = {
                        let mut progress = self.observed_progress.borrow_mut();
                        let progress = progress.get_mut(thread).unwrap();
                        let first_hint = !progress.terminal_hinted;
                        progress.terminal_hinted = true;
                        first_hint
                    };
                    // 共享订阅被另一消费者的快照替换时，终态事件可能只存在于该快照中。
                    // 复用事件分发补齐所有投影，不能只结算资料库而留下工作台的进行中状态。
                    if first_hint {
                        publish_event(
                            host,
                            self,
                            json!({"method":"turn/completed","params":{"threadId":thread,"turn":turn}}),
                        );
                        continue;
                    }
                    if super::library_service::record_thread_activity(
                        host,
                        &self.project_id,
                        thread,
                        Some(id),
                    )
                    .is_ok()
                    {
                        self.observed_progress.borrow_mut().remove(thread);
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    pub(super) async fn request(&self, method: &str, params: Value) -> Result<Value> {
        Ok(self.request_with_barrier(method, params).await?.value)
    }
    async fn request_with_barrier(&self, method: &str, params: Value) -> Result<CoreReply> {
        self.request_owned(method, params, false).await
    }
    async fn request_owned(
        &self,
        method: &str,
        params: Value,
        workbench_owned: bool,
    ) -> Result<CoreReply> {
        ensure!(
            !self.closed.get() && self.pending.borrow().len() < MAX_PENDING,
            PreDispatchError::wrap(unavailable(), true)
        );
        let sequence = self.sequence.get() + 1;
        self.sequence.set(sequence);
        let id = format!("host-{sequence}");
        let (sender, receiver) = oneshot::channel();
        let snapshot_thread = matches!(method, "areal/thread/observe" | "thread/resume")
            .then(|| params["threadId"].as_str().map(str::to_owned))
            .flatten();
        self.pending.borrow_mut().insert(
            id.clone(),
            PendingReply {
                reply: sender,
                snapshot_thread,
                snapshot_lease: self.workbench_lease.borrow().clone(),
                workbench_owned,
            },
        );
        let _pending = Pending {
            session: self,
            id: id.clone(),
        };
        self.outgoing
            .try_send(json!({"id":id,"method":method,"params":params}))
            .map_err(|_| PreDispatchError::wrap(unavailable(), true))?;
        let result = tokio::time::timeout(Duration::from_secs(62), async {
            receiver.await.map_err(|_| unavailable())?
        })
        .await
        .map_err(|_| {
            if self.remote_source.is_some() {
                crate::wire::staged_error(
                    "CLOUD_GATEWAY_UNAVAILABLE",
                    "cloud_observe",
                    "云端会话响应超时，请稍后重试。",
                    Some(format!("remote RPC {method} timed out")),
                    true,
                )
            } else {
                unavailable()
            }
        })
        .and_then(|result| result);
        // 击键和调整窗口没有持久回执；入队后只有原 Core 响应能证明结果。
        result.map_err(|error| {
            if matches!(method, "areal/process/write" | "areal/process/resize")
                && !error.is::<RpcFailure>()
            {
                terminal_input_unconfirmed()
            } else {
                error
            }
        })
    }
}
struct Pending<'a> {
    session: &'a CoreSession,
    id: String,
}
impl Drop for Pending<'_> {
    fn drop(&mut self) {
        self.session.pending.borrow_mut().remove(&self.id);
    }
}
struct SessionGuard {
    host: Rc<Host>,
    session: Rc<CoreSession>,
}
impl Drop for SessionGuard {
    fn drop(&mut self) {
        self.session.close();
        // 迟到退出的旧连接只清理自己持有的共享会话，绝不能误删后继代际已安装的新会话。
        let removed = {
            let mut sessions = self.host.schedules.connections.sessions.borrow_mut();
            if sessions
                .get(&self.session.project_id)
                .is_some_and(|current| Rc::ptr_eq(current, &self.session))
            {
                sessions.remove(&self.session.project_id);
                true
            } else {
                false
            }
        };
        if removed {
            self.host
                .gateway
                .invalidate_capabilities(&self.session.project_id);
            self.host.schedules.connections.changed.notify_waiters();
            self.host.changed();
        }
    }
}
struct DriverGuard(Rc<CoreSession>, std::rc::Weak<Host>);
impl Drop for DriverGuard {
    fn drop(&mut self) {
        self.0.invalidate();
        if let Some(host) = self.1.upgrade() {
            host.gateway.invalidate_capabilities(&self.0.project_id);
            if let Some(lease) = self.0.workbench_lease.borrow().as_deref() {
                host.browsers().router.revoke_lease(lease);
            }
        }
    }
}

async fn connect(host: Rc<Host>, id: &str, service: Service) -> Result<Rc<CoreSession>> {
    connect_owned(host, id, service, false).await
}

async fn connect_owned(
    host: Rc<Host>,
    id: &str,
    service: Service,
    terminal: bool,
) -> Result<Rc<CoreSession>> {
    let auth: Value = storage::read(&service.auth_file)?;
    let principal = auth["principals"]
        .as_array()
        .and_then(|principals| {
            principals
                .iter()
                .find(|principal| principal["id"] == "desktop-owner")
        })
        .context("schedule host requires the desktop-owner principal")?;
    let token = principal["token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .context("schedule host principal has no token")?;
    // 连接已归 Host 管理，启动跟踪只关联本地服务代际，不记录端点或凭据。
    let generation = uuid::Uuid::parse_str(&service.identity.generation).ok();
    let started = std::time::Instant::now();
    let result = connect_authorized(host, id, service, terminal, token.to_owned(), None).await;
    eprintln!(
        "[startup] {}",
        json!({
            "event": "startup", "scope": "core.connect", "kind": "finish",
            "pid": std::process::id(), "coreGeneration": generation.map(|id| id.to_string()),
            "elapsedMs": started.elapsed().as_secs_f64() * 1000.0,
            "outcome": if result.is_ok() { "ok" } else { "error" },
        })
    );
    result
}
fn tls_connector_for_endpoint(endpoint: &str) -> Result<Option<tokio_tungstenite::Connector>> {
    if !endpoint.starts_with("wss://") {
        return Ok(None);
    }
    // 完整二进制同时链接 ring 和 aws-lc，wss:// 必须显式传入连接级 Rustls provider，避免进程默认 provider 冲突。
    let certificates = rustls_native_certs::load_native_certs();
    let mut roots = rustls::RootCertStore::empty();
    roots.add_parsable_certificates(certificates.certs);
    ensure!(!roots.is_empty(), "no system TLS trust roots available");
    let config = rustls::ClientConfig::builder_with_provider(std::sync::Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(Some(tokio_tungstenite::Connector::Rustls(
        std::sync::Arc::new(config),
    )))
}

async fn connect_authorized(
    host: Rc<Host>,
    id: &str,
    service: Service,
    terminal: bool,
    token: String,
    remote_source: Option<String>,
) -> Result<Rc<CoreSession>> {
    let connector = tls_connector_for_endpoint(&service.endpoint)?;
    // 远端 Cloud 沙箱冷启动可能需要数十秒完成 WebSocket 握手，网关在冷启动交界期可能返回 409/502/503/504；
    // 在总唤醒预算内退避重试，本机回环仍保持单次 10 秒上限。
    let is_remote = remote_source.is_some();
    let deadline = tokio::time::Instant::now()
        + if is_remote {
            Duration::from_secs(120)
        } else {
            Duration::from_secs(10)
        };
    let mut backoff = Duration::from_secs(2);
    let mut http_retries = 0usize;
    let socket = loop {
        let mut request = service.endpoint.as_str().into_client_request()?;
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {token}").parse()?);
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            if is_remote {
                return Err(crate::wire::staged_error(
                    "CLOUD_HANDSHAKE_TIMEOUT",
                    "cloud_connect",
                    "连接云端沙箱超时，请稍后重试。",
                    Some("WebSocket handshake timed out".into()),
                    true,
                ));
            }
            anyhow::bail!("WebSocket connect timed out");
        }
        let ws_config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default()
            .max_message_size(Some(areal_protocol::MAX_RESPONSE_BYTES))
            .max_frame_size(Some(areal_protocol::MAX_RESPONSE_BYTES));
        let attempt = tokio::time::timeout(
            remaining,
            // 握手状态不能嵌入每层打开会话的 future；本机 Host 也在小栈上运行。
            Box::pin(tokio_tungstenite::connect_async_tls_with_config(
                request,
                Some(ws_config),
                false,
                connector.clone(),
            )),
        )
        .await
        .map_err(|_| {
            if is_remote {
                crate::wire::staged_error(
                    "CLOUD_HANDSHAKE_TIMEOUT",
                    "cloud_connect",
                    "连接云端沙箱超时，请稍后重试。",
                    Some("WebSocket handshake timed out".into()),
                    true,
                )
            } else {
                anyhow::anyhow!("WebSocket connect timed out")
            }
        })?;
        match attempt {
            Ok((socket, _)) => break socket,
            Err(tokio_tungstenite::tungstenite::Error::Http(resp)) if is_remote => {
                let status = resp.status().as_u16();
                let non_retryable_409 = status == 409
                    && resp
                        .body()
                        .as_deref()
                        .and_then(|bytes| std::str::from_utf8(bytes).ok())
                        .is_some_and(|body| {
                            body.to_ascii_lowercase()
                                .contains("reconciliation required")
                        });
                let retryable = !non_retryable_409 && matches!(status, 409 | 502 | 503 | 504);
                if retryable && http_retries < 2 && tokio::time::Instant::now() + backoff < deadline
                {
                    http_retries += 1;
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(5));
                    continue;
                }
                let (code, message, can_retry) = match status {
                    401 | 403 => (
                        "CLOUD_AUTH_REJECTED",
                        "云端凭据验证未通过，请检查 Cloud 设置中的地址与令牌。",
                        false,
                    ),
                    404 | 410 => (
                        "CLOUD_SANDBOX_EXPIRED",
                        "云端沙箱已过期或不存在，请新建云端会话。",
                        false,
                    ),
                    _ => (
                        "CLOUD_GATEWAY_UNAVAILABLE",
                        "云端网关暂时不可用，请稍后重试。",
                        true,
                    ),
                };
                return Err(crate::wire::staged_error(
                    code,
                    "cloud_connect",
                    message,
                    Some(format!("remote gateway HTTP {status}")),
                    can_retry,
                ));
            }
            Err(_err) if is_remote => {
                return Err(crate::wire::staged_error(
                    "CLOUD_GATEWAY_UNAVAILABLE",
                    "cloud_connect",
                    "无法连接到云端服务，请检查网络与 Cloud 设置后重试。",
                    Some("remote gateway TLS or network connection failed".into()),
                    true,
                ));
            }
            Err(err) => return Err(err.into()),
        }
    };
    let (outgoing, mut messages) = mpsc::channel::<Value>(MAX_PENDING);
    let session = Rc::new(CoreSession {
        swarm: Cell::new(false),
        project_id: id.into(),
        connection_id: uuid::Uuid::new_v4().to_string(),
        service,
        outgoing,
        pending: RefCell::new(BTreeMap::new()),
        observed_progress: RefCell::new(BTreeMap::new()),
        sequence: Cell::new(0),
        closed: Cell::new(false),
        ready: Cell::new(false),
        events: broadcast::channel(512).0,
        event_sequence: Cell::new(0),
        shell_revision: Cell::new(0),
        task_revision: Cell::new(0),
        model_revision: Cell::new(0),
        catalog: Default::default(),
        model_application: Default::default(),
        observed: RefCell::new(BTreeMap::new()),
        workbench_observed: RefCell::new(BTreeMap::new()),
        workbench_claim_sequence: Cell::new(0),
        workbench_creations: Cell::new(0),
        deferred_removals: RefCell::new(BTreeSet::new()),
        capabilities: RefCell::new(Value::Null),
        workbench_lease: RefCell::new(None),
        terminal,
        observer: Cell::new(false),
        desktop: Cell::new(false),
        remote_token: remote_source.as_ref().map(|_| token.clone()),
        remote_revision: Cell::new(None),
        host_owned: Cell::new(false),
        remote_source,
        conversation_capabilities: tokio::sync::OnceCell::new(),
        interaction_read: Cell::new(false),
        refresh: Notify::new(),
        refresh_requested: Cell::new(false),
        refresh_inputs: RefCell::new(None),
        driver: RefCell::new(None),
    });
    let connection = session.clone();
    let driver = tokio::task::spawn_local(async move {
        let _guard = DriverGuard(connection.clone(), Rc::downgrade(&host));
        let (mut writer, mut reader) = socket.split();
        let mut callbacks = JoinSet::new();
        // 远端 Cloud 网关在模型长思考期间若无帧往来会主动回收空闲连接，每 30 秒发一次 Ping 保活。
        let keepalive_enabled = connection.remote_source.is_some();
        let mut keepalive = tokio::time::interval_at(
            tokio::time::Instant::now() + Duration::from_secs(30),
            Duration::from_secs(30),
        );
        keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let reason = loop {
            tokio::select! {
                _ = keepalive.tick(), if keepalive_enabled => {
                    if writer.send(Message::Ping(Vec::new().into())).await.is_err() {
                        break "socket_keepalive_error";
                    }
                }
                outgoing = messages.recv() => {
                    let Some(value) = outgoing else { break "outgoing_closed"; };
                    if writer.send(Message::Text(value.to_string().into())).await.is_err() { break "socket_write_error"; }
                }
                incoming = reader.next() => {
                    let Some(Ok(message)) = incoming else { break "socket_eof_or_error"; };
                    match message {
                        Message::Text(text) => {
                            let Ok(value) = serde_json::from_str::<Value>(&text) else { break "invalid_core_frame"; };
                            if let Some(method) = value["method"].as_str() {
                                if value.get("id").is_none() {
                                    if connection.swarm.get() {
                                        super::swarm::invalidate(&host, &connection, &value);
                                    } else {
                                        publish_event(&host, &connection, value);
                                    }
                                    continue;
                                }
                                if callbacks.len() >= MAX_PENDING { break "callback_capacity"; }
                                let host = host.clone();
                                let connection = connection.clone();
                                let method = method.to_owned();
                                callbacks.spawn_local(async move {
                                    let result = if connection.swarm.get() {
                                        super::swarm::callback(&host, &connection, &method, &value["params"]).await
                                    } else {
                                        callback(&host, &connection, &method, &value["params"]).await.and_then(|result| { if method == "areal/host/status" { ensure!(connection.shared_current(&host), unavailable()); } else if !(method=="item/tool/call" && value["params"]["tool"]=="browser_v1") { connection.require_current(&host)?; } Ok(result) })
                                    };
                                    let response = match result {
                                        Ok(result) => json!({"id":value["id"],"result":result}),
                                        Err(e) => json!({"id":value["id"],"error":callback_error(&e)}),
                                    };
                                    if connection.outgoing.try_send(response).is_err() { connection.close_reason("callback_outgoing_capacity"); }
                                });
                            } else if let Some(id) = value["id"].as_str()
                                && let Some(reply) = connection.pending.borrow_mut().remove(id) {
                                    let result = if let Some(error) = value.get("error") { Err(RpcFailure(error.clone()).into()) } else { value.get("result").cloned().map(|value| CoreReply { value, sequence: connection.event_sequence.get() }).ok_or_else(unavailable) };
                                    let result = result.and_then(|result| {
                                        if !connection.swarm.get() && let Some(thread) = reply.snapshot_thread.as_deref() {
                                            connection.accept_snapshot(&host, thread, &result.value, reply.snapshot_lease.as_deref(), reply.workbench_owned)?;
                                        }
                                        Ok(result)
                                    });
                                    let _ = reply.reply.send(result);
                                }
                        }
                        Message::Ping(bytes) => if writer.send(Message::Pong(bytes)).await.is_err() { break "socket_pong_error"; },
                        Message::Close(_) => break "core_close_frame",
                        _ => {}
                    }
                }
                _ = callbacks.join_next(), if !callbacks.is_empty() => {}
                _ = connection.catalog.requested.notified(), if !connection.catalog.loading.get() && callbacks.len() < MAX_PENDING => {
                    let host = host.clone();
                    let connection = connection.clone();
                    connection.catalog.loading.set(true);
                    callbacks.spawn_local(async move {
                        connection_catalog::hydrate(&host, &connection).await;
                    });
                }
            }
        };
        connection.invalidate_reason(reason);
        if connection.swarm.get() {
            super::swarm::disconnected(&host, &connection);
        }
    });
    *session.driver.borrow_mut() = Some(driver.abort_handle());
    // 驱动已启动但尚未完成握手移交：若调用方在 initialize 期间被取消（如切换会话或断连），
    // 必须立刻关闭上游连接并中止驱动，避免遗留无主 WebSocket 与 30s Ping 保活循环。
    struct InitGuard(Option<Rc<CoreSession>>);
    impl Drop for InitGuard {
        fn drop(&mut self) {
            if let Some(session) = self.0.take() {
                session.close();
            }
        }
    }
    let mut init_guard = InitGuard(Some(session.clone()));
    let initialized = session
        .request(
            "initialize",
            json!({"clientInfo":{"name":"areal_host_scheduler","version":env!("CARGO_PKG_VERSION")}}),
        )
        .await?;
    *session.capabilities.borrow_mut() = initialized["capabilities"].clone();
    session
        .interaction_read
        .set(initialized["interactionRead"] == true);
    let mut ready = json!({"method":"initialized"});
    if initialized["toolCallbackItemId"] == true {
        ready["params"] = json!({"toolCallbackItemId":true});
    }
    session
        .outgoing
        .send(ready)
        .await
        .map_err(|_| unavailable())?;
    init_guard.0 = None;
    Ok(session)
}

pub(super) fn inputs(host: &Host, id: &str) -> Result<LaunchInputs> {
    storage::read(
        &host
            .home
            .join("host/launch")
            .join(storage::digest(id.as_bytes()))
            .join("inputs.json"),
    )
}
fn admission_project(host: &Host, registration: ProjectRegistration) -> Result<AdmissionProject> {
    let (metadata_home, legacy_project_id) = host
        .registry
        .scheduling_metadata(&registration)?
        .unwrap_or_else(|| (host.home.clone(), registration.project_id.clone()));
    Ok(AdmissionProject {
        registration,
        metadata_home,
        legacy_project_id,
        scope: None,
    })
}
struct Admission<'a> {
    host: &'a Host,
    connection: &'a CoreSession,
}
impl AdmissionRpc for Admission<'_> {
    async fn request(&self, project_id: &str, method: &str, params: Value) -> Result<Value> {
        self.connection.require_current(self.host)?;
        let result = if project_id == self.connection.project_id {
            self.connection.request(method, params).await?
        } else if let Some(page) = self
            .host
            .cold_peer_catalog(project_id, method, &params)
            .await?
        {
            page
        } else {
            let status = self.host.project_status(project_id).await;
            let service = status
                .service
                .context("peer project is unavailable for schedule admission")?;
            areal_local_service::rpc(&service, method, params).await?
        };
        self.connection.require_current(self.host)?;
        Ok(result)
    }
}
pub(super) async fn browser_callback(
    host: &Host,
    project: &str,
    generation: &str,
    lease: Option<&str>,
    method: &str,
    params: &Value,
    current: impl Fn() -> bool,
) -> Result<Value> {
    use super::browser_service::BrowserProvider::*;
    ensure!(params["tool"] == "browser_v1", "CAPABILITY_UNAVAILABLE");
    let browsers = host.browsers();
    let provider = browsers.router.bound(
        project,
        generation,
        params["threadId"].as_str().context("INVALID_PARAMS")?,
    );
    // 无租约的后台请求仍报告缺少依赖。缺少绑定不能作为选择 Chromium 的依据。
    if provider.is_none() && lease.is_none() && browsers.runtime_status().dependency.is_some() {
        return Err(MissingBrowser.into());
    }
    let provider = provider.context("CAPABILITY_UNAVAILABLE")?;
    match &provider {
        DisabledForExternalMcp => {
            return Ok(if method == "areal/browser/prepare" {
                json!({"error":"PROVIDER_DISABLED_BY_USER"})
            } else {
                json!({"success":false,"contentItems":[],"structuredContent":{"code":"PROVIDER_DISABLED_BY_USER"}})
            });
        }
        HostChromium if browsers.runtime_status().dependency.is_some() => {
            return Err(MissingBrowser.into());
        }
        _ => {}
    }
    let lease = lease.context("desktop tool host unavailable")?;
    browsers.check_provider(project, &provider)?;
    if let NativeWebView(page) = provider {
        return page
            .tool(host, generation, lease, method, params, current)
            .await;
    }
    let result = browsers.tool(host, project, lease, method, params).await?;
    ensure!(current(), unavailable());
    Ok(result)
}

async fn callback(
    host: &Host,
    connection: &CoreSession,
    method: &str,
    params: &Value,
) -> Result<Value> {
    ensure!(connection.remote_source.is_none(), unavailable());
    if method == "areal/host/status" {
        ensure!(connection.shared_current(host), unavailable());
        ensure!(
            params.as_object().is_some_and(|p| p.is_empty()),
            "expected empty Host status request"
        );
        let status = host.update_status()?;
        return Ok(serde_json::to_value(
            areal_protocol::desktop::HostUpdateStatus {
                host_id: host.identity.host_id.clone(),
                generation: host.identity.generation.clone(),
                executable_version: host.identity.executable_version.clone(),
                capabilities: vec!["updates".into()],
                restart_pending: status["restartPending"] == true,
                target_version: status["targetVersion"].as_str().map(str::to_owned),
            },
        )?);
    }
    connection.require_current(host)?;
    if matches!(method, "item/tool/call" | "areal/browser/prepare") {
        let lease = connection.workbench_lease.borrow().clone();
        if params["tool"] == "browser_v1" || method == "areal/browser/prepare" {
            return browser_callback(
                host,
                &connection.project_id,
                &connection.service.identity.generation,
                lease.as_deref(),
                method,
                params,
                || {
                    connection.require_current(host).is_ok()
                        && *connection.workbench_lease.borrow() == lease
                },
            )
            .await;
        }
        anyhow::bail!("desktop tool host unavailable");
    }
    ensure!(method == "areal/task/prepare", unavailable());
    if params["intent"] == "scheduleControl" {
        ensure!(connection.shared_current(host), unavailable());
        return host.agent_schedule(&connection.project_id, params);
    }
    let registrations = host
        .slots
        .borrow()
        .values()
        .map(|slot| slot.registration.clone())
        .collect::<Vec<_>>();
    let peers = registrations
        .into_iter()
        .map(|registration| admission_project(host, registration))
        .collect::<Result<Vec<_>>>()?;
    let project = peers
        .iter()
        .find(|project| project.registration.project_id == connection.project_id)
        .context("schedule project missing")?;
    let bound_model =
        schedule_admission::prepare(project, &peers, params, &Admission { host, connection })
            .await?;
    connection.require_current(host)?;
    if params["intent"] == "resume" || params["intent"] == "create" {
        return Ok(json!({}));
    }
    let inputs = inputs(host, &connection.project_id)?;
    if let Some(candidate) =
        super::project_inputs::refresh_inputs(host, &project.registration).await?
        && !super::project_inputs::same_inputs(&inputs, &candidate)?
    {
        connection.require_current(host)?;
        connection.request_refresh_inputs(candidate)?;
        return std::future::pending().await;
    }
    let mut result = json!({"dynamicTools":[]});
    match &inputs.schedule_preparation {
        Some(crate::SchedulePreparation::External {
            default_profile: None,
        }) if inputs.deployment_path.is_none() => {}
        Some(_) => {
            let prepared =
                schedule_resources::materialize(&host.home, &project.registration, &inputs)?;
            if let Some(profile) = prepared.profile {
                let profiles = connection.request("areal/profile/list", json!({})).await?;
                connection.require_current(host)?;
                let available = profiles["data"].as_array().is_some_and(|profiles| {
                    profiles.iter().any(|value| {
                        value["id"] == profile["id"] && value["revision"] == profile["revision"]
                    })
                });
                if !available {
                    ensure!(
                        prepared.fingerprint != "external",
                        error(
                            "configurationConflict",
                            "configured schedule profile is unavailable"
                        )
                    );
                    connection.refresh_requested.set(true);
                    connection.refresh.notify_one();
                    // 旧连接关闭由 Core 保留原 queued Run，错误响应会把该 Run 结算为 blocked。
                    return std::future::pending().await;
                }
                result["agentProfile"] = profile;
            }
        }
        None => {
            ensure!(
                matches!(project.registration.source, crate::ProjectSource::Cli),
                error(
                    "configurationConflict",
                    "GUI schedule preparation inputs are missing"
                )
            );
        }
    }
    if let Some(model) = bound_model {
        result["model"] = json!(model);
        return Ok(result);
    }
    let models = connection.request("areal/model/list", json!({})).await?;
    connection.require_current(host)?;
    let model = unbound_schedule_model(&models)?;
    if model["providerId"].is_string() {
        result["model"] = json!({"providerId":model["providerId"],"modelId":model["modelId"]});
    }
    if model["parameters"].is_object() {
        result["parameters"] = model["parameters"].clone();
    }
    Ok(result)
}

fn unbound_schedule_model(models: &Value) -> Result<&Value> {
    let entries = models["data"].as_array().context("invalid model catalog")?;
    let available: Vec<_> = areal_protocol::desktop::model_candidates(entries)
        .filter(|model| model["available"] != false)
        .collect();
    let [model] = available.as_slice() else {
        anyhow::bail!("scheduled task requires an explicit model");
    };
    Ok(model)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Refresh {
    request_id: String,
    stop_request_id: String,
    previous_generation: String,
    drained: bool,
    submitted: std::collections::BTreeSet<String>,
    inputs: LaunchInputs,
    plugins: Vec<Value>,
}
pub(super) fn refresh_path(host: &Host, id: &str) -> PathBuf {
    host.home
        .join("host/launch")
        .join(storage::digest(id.as_bytes()))
        .join("schedule-refresh.json")
}
pub(super) async fn activation_pending(host: &Host, id: &str) -> Result<bool> {
    let Some(refresh): Option<Refresh> = storage::read_optional(&refresh_path(host, id))? else {
        return Ok(false);
    };
    Ok(host
        .reconcile(&refresh.request_id)
        .await?
        .is_none_or(|receipt| receipt["state"] != "completed"))
}

async fn capture_refresh(host: &Host, session: &CoreSession) -> Result<Refresh> {
    session.require_current(host)?;
    let mut inputs = session
        .refresh_inputs
        .borrow()
        .clone()
        .map(Ok)
        .unwrap_or_else(|| inputs(host, &session.project_id))?;
    let registration = host.slots.borrow()[&session.project_id]
        .registration
        .clone();
    let PreparedResources {
        deployment_path, ..
    } = schedule_resources::materialize(&host.home, &registration, &inputs)?;
    ensure!(
        session.request("areal/server/status", json!({})).await?["restartSafe"] == true,
        unavailable()
    );
    let plugins = session.request("areal/plugin/mcp/list", json!({})).await?;
    session.require_current(host)?;
    inputs.deployment_path = Some(deployment_path);
    let refresh = Refresh {
        request_id: uuid::Uuid::new_v4().to_string(),
        stop_request_id: uuid::Uuid::new_v4().to_string(),
        previous_generation: session.service.identity.generation.clone(),
        drained: false,
        submitted: Default::default(),
        inputs,
        plugins: plugins["data"]
            .as_array()
            .context("invalid plugin snapshot")?
            .iter()
            .filter(|row| {
                row["trusted"] == true
                    && matches!(row["state"].as_str(), Some("connected" | "partial"))
            })
            .map(|row| json!({"pluginId":row["pluginId"],"installedDigest":row["installedDigest"]}))
            .collect(),
    };
    storage::write(&refresh_path(host, &session.project_id), &refresh)?;
    ensure!(
        session
            .request(
                "areal/server/drain",
                json!({"strategy":"wait","timeoutMs":5000})
            )
            .await?["restartSafe"]
            == true,
        unavailable()
    );
    session.require_current(host)?;
    let mut refresh = refresh;
    refresh.drained = true;
    storage::write(&refresh_path(host, &session.project_id), &refresh)?;
    Ok(refresh)
}
async fn restart(host: &Host, id: &str, refresh: &mut Refresh) -> Result<()> {
    if let Some(receipt) = host.reconcile(&refresh.request_id).await? {
        ensure!(
            receipt["state"] == "completed",
            error(
                "scheduleAdmissionUnknown",
                "reconcile original schedule resource activation"
            )
        );
        ensure!(
            host.project_status(id).await.service.is_some(),
            unavailable()
        );
        return Ok(());
    }
    if !refresh.drained {
        host.admission()?;
        ensure!(!host.schedules.suppressed(id), unavailable());
        let instance = Host::service_id(&host.slots.borrow()[id].registration);
        let service = areal_local_service::status(&host.home, &instance).await?;
        ensure!(
            service.identity.generation == refresh.previous_generation,
            unavailable()
        );
        match service.state {
            State::Ready => {
                ensure!(
                    areal_local_service::rpc(
                        &service,
                        "areal/server/drain",
                        json!({"strategy":"wait","timeoutMs":5000})
                    )
                    .await?["restartSafe"]
                        == true,
                    unavailable()
                );
            }
            State::Stopped => (),
            _ => return Err(unavailable()),
        }
        refresh.drained = true;
        storage::write(&refresh_path(host, id), refresh)?;
    }
    let stopped = match host.reconcile(&refresh.stop_request_id).await? {
        Some(receipt) => receipt,
        None => {
            host.stop_project(Stop {
                request_id: refresh.stop_request_id.clone(),
                expected_generation: host.identity.generation.clone(),
                strategy: StopStrategy::Cancel,
                suppress_scheduling: false,
                project_id: Some(id.into()),
                service_generation: Some(refresh.previous_generation.clone()),
            })
            .await?
        }
    };
    ensure!(
        stopped["state"] == "completed",
        error(
            "scheduleAdmissionUnknown",
            "reconcile original schedule resource stop"
        )
    );
    host.ensure_generation(
        Ensure {
            request_id: refresh.request_id.clone(),
            expected_generation: host.identity.generation.clone(),
            project_id: id.into(),
            no_auto_restart: false,
            resume_scheduling: false,
            launch_inputs: Some(refresh.inputs.clone()),
            credentials: BTreeMap::new(),
        },
        true,
        Some(&refresh.previous_generation),
    )
    .await?;
    Ok(())
}
async fn restore_mutation(
    host: &Host,
    session: &CoreSession,
    refresh: &mut Refresh,
    method: &str,
    params: Value,
) -> Result<Value> {
    let request_id = params["requestId"]
        .as_str()
        .context("restore request identity missing")?;
    let receipts = session
        .request("areal/request/read", json!({"requestId":request_id}))
        .await?;
    let records = receipts["data"]
        .as_array()
        .context("restore receipt coverage unavailable")?;
    if let Some(receipt) = records
        .iter()
        .find(|receipt| receipt["operation"]["method"] == method)
    {
        ensure!(
            receipt["status"] == "completed",
            error(
                "scheduleRestoreUnknown",
                "original resource restore must be reconciled"
            )
        );
        return receipt
            .get("result")
            .cloned()
            .context("restore result unavailable");
    }
    ensure!(
        !refresh.submitted.contains(request_id),
        error(
            "scheduleRestoreUnknown",
            "original resource restore has no conclusive receipt"
        )
    );
    refresh.submitted.insert(request_id.to_owned());
    storage::write(&refresh_path(host, &session.project_id), refresh)?;
    session.request(method, params).await
}

async fn restore(host: &Host, session: &CoreSession, refresh: &mut Refresh) -> Result<()> {
    for request_id in &refresh.submitted {
        let receipts = session
            .request("areal/request/read", json!({"requestId":request_id}))
            .await?;
        ensure!(
            receipts["data"]
                .as_array()
                .is_some_and(|rows| rows.len() == 1 && rows[0]["status"] == "completed"),
            error(
                "scheduleRestoreUnknown",
                "original resource restore must be reconciled before reconnecting"
            )
        );
        session.require_current(host)?;
    }
    for (index, plugin) in refresh.plugins.clone().iter().enumerate() {
        restore_mutation(host, session, refresh, "areal/plugin/connection", json!({"requestId":format!("{}-{}-plugin-{index}", refresh.request_id, session.service.identity.generation),"id":plugin["pluginId"],"expectedDigest":plugin["installedDigest"],"connect":true})).await?;
        let restored = session.request("areal/plugin/mcp/list", json!({})).await?;
        session.require_current(host)?;
        ensure!(
            restored["data"]
                .as_array()
                .is_some_and(
                    |rows| rows.iter().any(|row| row["pluginId"] == plugin["pluginId"]
                        && row["installedDigest"] == plugin["installedDigest"]
                        && row["trusted"] == true
                        && matches!(row["state"].as_str(), Some("connected" | "partial")))
                ),
            error("scheduleRestoreFailed", "plugin connection did not restore")
        );
    }
    Ok(())
}

enum WorkerExit {
    /// 正常休眠/停止、准备模式切换或被新代际替代引起的预期退役，不设故障退避也不写准备错误。
    Retired,
    /// 当前代际连接或准备失败，退避与错误记录均绑定本次实际代际与准备模式。
    Failed {
        generation: Option<String>,
        preparation: bool,
        error: anyhow::Error,
    },
}

fn is_expected_retirement(
    host: &Host,
    id: &str,
    preparation: bool,
    generation: Option<&str>,
) -> bool {
    if refresh_path(host, id).exists() {
        return false;
    }
    if host.admission().is_err() {
        return true;
    }
    let current_preparation = !host.schedules.suppressed(id) && !host.schedules.import_blocked(id);
    if current_preparation != preparation {
        return true;
    }
    let slots = host.slots.borrow();
    let Some(slot) = slots.get(id) else {
        return true;
    };
    if matches!(slot.state.as_str(), "stopped" | "stopping") {
        return true;
    }
    if let Some(generation) = generation
        && slot.state == "ready"
        && slot
            .service
            .as_ref()
            .is_some_and(|service| service.identity.generation != generation)
    {
        return true;
    }
    false
}

async fn project(host: Rc<Host>, id: String) -> WorkerExit {
    let preparation = !host.schedules.suppressed(&id) && !host.schedules.import_blocked(&id);
    let mut current_generation = host
        .slots
        .borrow()
        .get(&id)
        .and_then(|slot| slot.service.as_ref())
        .map(|service| service.identity.generation.clone());
    match project_inner(host.clone(), &id, preparation, &mut current_generation).await {
        Ok(()) => WorkerExit::Retired,
        Err(error) => {
            if is_expected_retirement(&host, &id, preparation, current_generation.as_deref()) {
                WorkerExit::Retired
            } else {
                WorkerExit::Failed {
                    generation: current_generation,
                    preparation,
                    error,
                }
            }
        }
    }
}

async fn project_inner(
    host: Rc<Host>,
    id: &str,
    preparation: bool,
    current_generation: &mut Option<String>,
) -> Result<()> {
    let registration = host
        .slots
        .borrow()
        .get(id)
        .context("project slot missing")?
        .registration
        .clone();
    ensure!(
        !preparation
            || matches!(registration.source, crate::ProjectSource::Cli)
            || inputs(&host, id)?.schedule_preparation.is_some(),
        error(
            "configurationConflict",
            "GUI schedule preparation inputs are missing"
        )
    );
    let mut refresh: Option<Refresh> = if preparation {
        storage::read_optional(&refresh_path(&host, id))?
    } else {
        None
    };
    loop {
        if preparation && let Some(refresh) = &mut refresh {
            restart(&host, id, refresh).await?;
        }
        host.admission()?;
        ensure!(
            preparation == (!host.schedules.suppressed(id) && !host.schedules.import_blocked(id)),
            unavailable()
        );
        let status = host.project_status(id).await;
        ensure!(!host.slots.borrow()[id].uncertain_start, unavailable());
        let service = status.service.context("scheduled Core unavailable")?;
        *current_generation = Some(service.identity.generation.clone());
        let session = connect(host.clone(), id, service).await?;
        let _guard = SessionGuard {
            host: host.clone(),
            session: session.clone(),
        };
        if !preparation {
            host.schedules
                .connections
                .sessions
                .borrow_mut()
                .insert(id.to_owned(), session.clone());
            host.schedules.connections.changed.notify_waiters();
            host.changed();
            task_connection_ready(&host, &session);
            let mut changes = host.changes.subscribe();
            loop {
                ensure!(
                    session.shared_current(&host)
                        && (host.schedules.suppressed(id) || host.schedules.import_blocked(id)),
                    unavailable()
                );
                tokio::select! {
                    _ = session.refresh.notified() => {},
                    _ = changes.changed() => {},
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {},
                }
            }
        }
        if let Some(refresh) = &mut refresh {
            restore(&host, &session, refresh).await?;
            session.require_current(&host)?;
            std::fs::remove_file(refresh_path(&host, id))?;
        }
        session.require_current(&host)?;
        let capabilities = session.request("areal/capabilities", json!({})).await?;
        session.require_current(&host)?;
        let mut ready = if capabilities["features"]["taskPrepareCreate"] == true
            && !matches!(
                registration.source,
                crate::ProjectSource::InternalGlobal { .. }
            )
            && host.registry.scheduling_metadata(&registration)?.is_some()
        {
            json!({"prepareCreate":true})
        } else {
            json!({})
        };
        ready["recoveredAt"] = json!(host.schedules.recovered_at.get());
        session.request("areal/task/host/ready", ready).await?;
        session.require_current(&host)?;
        session.ready.set(true);
        host.schedules.preparation_result(id, Ok(()))?;
        host.schedules
            .connections
            .sessions
            .borrow_mut()
            .insert(id.to_owned(), session.clone());
        host.schedules.connections.changed.notify_waiters();
        host.changed();
        task_connection_ready(&host, &session);
        let mut application = Box::pin(model_application::run(host.clone(), session.clone()));
        let mut changes = host.changes.subscribe();
        loop {
            if !session.current(&host) {
                if is_expected_retirement(&host, id, preparation, current_generation.as_deref()) {
                    session.close_reason("project_retired_or_mode_changed");
                    return Ok(());
                }
                session.close_reason("project_identity_or_admission_changed");
                return Err(unavailable());
            }
            if session.refresh_requested.replace(false) {
                // 回调等待旧连接关闭，重启由项目连接任务完成，不随旧 socket 取消。
                refresh = Some(capture_refresh(&host, &session).await?);
                break;
            }
            tokio::select! {
                _ = &mut application => return Err(unavailable()),
                _ = session.refresh.notified() => {},
                _ = changes.changed() => {},
                _ = tokio::time::sleep(Duration::from_secs(1)) => {},
            }
        }
        session.close();
    }
}

#[path = "schedule_connection_runner.rs"]
mod runner;
pub(super) use runner::run;

#[cfg(test)]
#[path = "schedule_connection_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "schedule_connection_recovery_tests.rs"]
mod recovery_tests;

impl CoreSession {
    pub(super) async fn for_swarm(host: &Rc<Host>, id: &str) -> Result<Rc<Self>> {
        let service = host
            .slots
            .borrow()
            .get(id)
            .and_then(|s| s.service.clone())
            .ok_or_else(unavailable)?;
        let session = connect(host.clone(), id, service).await?;
        session.swarm.set(true);
        Ok(session)
    }
    pub(super) fn swarm_identity(&self) -> (&str, &str, &str) {
        (
            &self.project_id,
            &self.service.identity.service_id,
            &self.service.identity.generation,
        )
    }
}
