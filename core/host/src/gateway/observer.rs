use super::*;
use crate::server::conversation_read::{ConversationReader, HistoryParams};
use crate::server::schedule_connection::{CoreEvent, CoreObservation};
use tokio::sync::broadcast::error::{RecvError, TryRecvError};

const REMOTE_DELTA_COALESCE_WINDOW: Duration = Duration::from_millis(80);

pub(super) enum ViewerEvent {
    Core(CoreEvent),
    Lagged,
    FlushDelta,
}

fn classify_remote_event(viewer: &RemoteViewer, event: &CoreEvent) -> Option<bool> {
    if event.sequence <= viewer.barrier {
        return None;
    }
    let params = &event.value["params"];
    let thread = params
        .get("threadId")
        .or_else(|| params["interaction"].get("threadId"))
        .or_else(|| params["thread"].get("id"));
    if thread.and_then(Value::as_str) != Some(viewer.thread_id.as_str()) {
        return None;
    }
    let method = event.value["method"].as_str().unwrap_or_default();
    if !method.starts_with("item/")
        && !method.starts_with("turn/")
        && !method.starts_with("areal/")
        && !method.starts_with("thread/")
    {
        return None;
    }
    let is_delta = method.ends_with("/delta") || method.ends_with("Delta");
    Some(!is_delta)
}

pub(super) enum Viewer {
    Remote(RemoteViewer),
    Conversation {
        project: String,
        reader: ConversationReader,
    },
}
impl Viewer {
    fn project(&self) -> &str {
        match self {
            Self::Remote(viewer) => &viewer.project,
            Self::Conversation { project, .. } => project,
        }
    }
    fn id(&self) -> &str {
        match self {
            Self::Remote(viewer) => &viewer.id,
            Self::Conversation { reader, .. } => reader.subscription(),
        }
    }
}
pub(super) struct RemoteViewer {
    project: String,
    thread_id: String,
    generation: String,
    id: String,
    scope: Vec<String>,
    sequence: u64,
    barrier: u64,
    observation: CoreObservation,
    model: Option<Value>,
    body: Option<FrozenBody>,
    last_pushed: Option<Instant>,
    pending_delta_flush: Option<tokio::time::Instant>,
}
struct FrozenBody {
    id: String,
    encoded: String,
    turn_id: String,
    item_id: String,
    expires: Instant,
}
impl RemoteViewer {
    fn keys(&self, session: &Session) -> Value {
        json!({"connectionId":session.connection,"gatewayGeneration":session.generation,"projectId":self.project,"serviceGeneration":self.generation,"subscriptionId":self.id})
    }
}
impl Session {
    pub(super) fn observed_model(&self, project: &str) -> Result<Option<Value>> {
        let Some(viewer) = self
            .viewer
            .as_ref()
            .filter(|viewer| viewer.project() == project)
        else {
            return Ok(None);
        };
        match viewer {
            Viewer::Remote(viewer) => {
                ensure!(viewer.observation.current(&self.host), "RESYNC_REQUIRED");
                Ok(viewer.model.clone())
            }
            Viewer::Conversation { reader, .. } => {
                ensure!(reader.current(&self.host), "RESYNC_REQUIRED");
                Ok(reader.model())
            }
        }
    }
    pub(super) async fn next_event(&mut self) -> Result<ViewerEvent> {
        match &mut self.viewer {
            Some(Viewer::Remote(viewer)) => {
                if let Some(deadline) = viewer.pending_delta_flush {
                    tokio::select! {
                        biased;
                        _ = tokio::time::sleep_until(deadline) => Ok(ViewerEvent::FlushDelta),
                        received = viewer.observation.events.recv() => match received {
                            Ok(event) => Ok(ViewerEvent::Core(event)),
                            Err(RecvError::Lagged(_)) => Ok(ViewerEvent::Lagged),
                            Err(RecvError::Closed) => anyhow::bail!("RESYNC_REQUIRED"),
                        },
                    }
                } else {
                    match viewer.observation.events.recv().await {
                        Ok(event) => Ok(ViewerEvent::Core(event)),
                        Err(RecvError::Lagged(_)) => Ok(ViewerEvent::Lagged),
                        Err(RecvError::Closed) => anyhow::bail!("RESYNC_REQUIRED"),
                    }
                }
            }
            Some(Viewer::Conversation { reader, .. }) => match reader.next_event().await? {
                Some(event) => Ok(ViewerEvent::Core(event)),
                None => Ok(ViewerEvent::Lagged),
            },
            None => std::future::pending().await,
        }
    }
    fn conversation_keys(&self, mut value: Value, project: &str) -> Value {
        value["connectionId"] = json!(self.connection);
        value["gatewayGeneration"] = json!(self.generation);
        let _ = project;
        value
    }
    pub(super) fn conversation_active(&self) -> bool {
        matches!(self.viewer, Some(Viewer::Conversation { .. }))
    }
    pub(super) async fn conversation_media(
        &mut self,
        project: &str,
        generation: &str,
        params: &Value,
    ) -> Result<Value> {
        self.authorize(Some(project), "observe")?;
        let (id, current) = self.project(project)?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        let Some(Viewer::Conversation { reader, .. }) = &mut self.viewer else {
            anyhow::bail!("RESYNC_REQUIRED")
        };
        ensure!(
            reader.project() == id && reader.generation() == generation,
            "RESYNC_REQUIRED"
        );
        let value = reader.media(&self.host, params).await;
        self.authorize(Some(project), "observe")?;
        Ok(self.conversation_keys(value?, project))
    }
    pub(super) async fn event(&mut self, incoming: ViewerEvent) -> Result<Option<Value>> {
        if let Some(Viewer::Conversation { project, .. }) = &self.viewer {
            let project = project.clone();
            self.authorize(Some(&project), "observe")?;
            let Some(Viewer::Conversation { reader, .. }) = &mut self.viewer else {
                unreachable!()
            };
            let core_event = match incoming {
                ViewerEvent::Core(event) => Some(event),
                ViewerEvent::Lagged | ViewerEvent::FlushDelta => None,
            };
            let value = reader.event(&self.host, core_event).await?;
            self.authorize(Some(&project), "observe")?;
            return Ok(value.map(|value| self.conversation_keys(value, &project)));
        }
        let (project, generation) = {
            let Some(Viewer::Remote(viewer)) = self.viewer.as_mut() else {
                return Ok(None);
            };
            ensure!(viewer.observation.current(&self.host), "RESYNC_REQUIRED");
            let project = viewer.project.clone();
            let generation = viewer.generation.clone();
            let (mut relevant, mut immediate) = match incoming {
                ViewerEvent::Lagged => (true, true),
                ViewerEvent::FlushDelta => {
                    viewer.pending_delta_flush = None;
                    (true, true)
                }
                ViewerEvent::Core(event) => match classify_remote_event(viewer, &event) {
                    Some(imm) => (true, imm),
                    None => (false, false),
                },
            };
            loop {
                match viewer.observation.events.try_recv() {
                    Ok(extra) => {
                        if let Some(imm) = classify_remote_event(viewer, &extra) {
                            relevant = true;
                            immediate |= imm;
                        }
                    }
                    Err(TryRecvError::Lagged(_)) => {
                        relevant = true;
                        immediate = true;
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Closed) => anyhow::bail!("RESYNC_REQUIRED"),
                }
            }
            if !relevant {
                return Ok(None);
            }
            if !immediate
                && let Some(last) = viewer.last_pushed
                && last.elapsed() < REMOTE_DELTA_COALESCE_WINDOW
            {
                let remaining = REMOTE_DELTA_COALESCE_WINDOW.saturating_sub(last.elapsed());
                viewer
                    .pending_delta_flush
                    .get_or_insert_with(|| tokio::time::Instant::now() + remaining);
                return Ok(None);
            }
            viewer.pending_delta_flush = None;
            (project, generation)
        };
        self.authorize(Some(&project), "observe")?;
        let (native, barrier) = {
            let Some(Viewer::Remote(viewer)) = self.viewer.as_ref() else {
                anyhow::bail!("RESYNC_REQUIRED")
            };
            viewer.observation.snapshot(&self.host).await?
        };
        self.authorize(Some(&project), "observe")?;
        ensure!(
            serde_json::to_vec(&native)?.len() <= 4 * 1024 * 1024,
            "RESOURCE_UNAVAILABLE"
        );
        let goal_control_allowed = self
            .goal_control_allowed(&project, &native["thread"])
            .await?;
        let models = self
            .model_catalog(&project, &generation, || {
                Ok(native["thread"]["desktop"]["configuration"]
                    .get("model")
                    .cloned())
            })
            .await?;
        let Some(Viewer::Remote(viewer)) = self.viewer.as_mut() else {
            anyhow::bail!("RESYNC_REQUIRED")
        };
        ensure!(viewer.observation.current(&self.host), "RESYNC_REQUIRED");
        let mut snapshot = projection::snapshot(
            &native["thread"],
            &native["ownership"],
            &viewer.scope,
            &viewer.observation.features(),
        )?;
        snapshot["goalControlAllowed"] = json!(goal_control_allowed);
        snapshot = projection::with_models(snapshot, &models["models"])?;
        viewer.sequence += 1;
        viewer.model = native["thread"]["desktop"]["configuration"]
            .get("model")
            .cloned();
        viewer.barrier = barrier;
        viewer.last_pushed = Some(Instant::now());
        let sequence = viewer.sequence;
        let Some(Viewer::Remote(viewer)) = self.viewer.as_ref() else {
            unreachable!()
        };
        let mut value = viewer.keys(self);
        value["event"] = json!("session.updated");
        value["sequence"] = json!(sequence);
        value["snapshot"] = snapshot;
        Ok(Some(value))
    }
    pub(super) fn invalidate_session(&mut self, error: &anyhow::Error) -> Option<Value> {
        let viewer = self.viewer.take()?;
        let viewer = match viewer {
            Viewer::Conversation { project, reader } => {
                return Some(self.conversation_keys(reader.invalidated(error), &project));
            }
            Viewer::Remote(viewer) => viewer,
        };
        let mut value = viewer.keys(self);
        let code = if error.to_string() == "RESOURCE_UNAVAILABLE" {
            "RESOURCE_UNAVAILABLE"
        } else {
            "RESYNC_REQUIRED"
        };
        value["event"] = json!("session.invalidated");
        value["sequence"] = json!(viewer.sequence + 1);
        value["error"] = json!({"code":code,"message":"观察连接已变化；请重新打开会话"});
        value["history"] = json!({"truncated":true,"unavailable":true});
        Some(value)
    }
}

pub(super) struct PreparedConversationOpen {
    pub(super) project_alias: String,
    pub(super) project_id: String,
    pub(super) expected_generation: Option<String>,
    pub(super) thread_id: String,
    pub(super) mode: crate::server::conversation_read::OpenMode,
    pub(super) reconnect: bool,
    pub(super) cloud_auth: crate::server::cloud_sessions::CloudActivationAuth,
}

impl Session {
    pub(super) fn cloud_activation_auth(
        &self,
    ) -> crate::server::cloud_sessions::CloudActivationAuth {
        if self.local {
            match &self.browser_device {
                Some(device_id) => {
                    crate::server::cloud_sessions::CloudActivationAuth::BrowserDevice {
                        device_id: device_id.clone(),
                    }
                }
                None => crate::server::cloud_sessions::CloudActivationAuth::DesktopLocal,
            }
        } else {
            crate::server::cloud_sessions::CloudActivationAuth::RemotePeer {
                peer: self.peer.clone(),
                grant_revision: self.grant["revision"].clone(),
                transport: self.transport.clone(),
                kind: self.kind,
            }
        }
    }

    pub(super) fn prepare_conversation_open(
        &mut self,
        request: &Value,
    ) -> Result<PreparedConversationOpen> {
        ensure!(
            self.gui_read
                && exact(request, &["id", "method", "params", "commandId", "context"])
                && request["method"] == "session.open"
                && request["id"].as_str().is_some_and(|id| !id.is_empty()),
            "INVALID_PARAMS"
        );
        let params = request["params"].as_object().context("INVALID_PARAMS")?;
        let params = Value::Object(params.clone());
        ensure!(
            params["view"] == "conversation"
                && exact(&params, &["threadId", "view", "mode", "reconnect"]),
            "INVALID_PARAMS"
        );
        // 未协商 sessionOpenAutoV1 时严格拒绝 mode/reconnect 字段，保持旧契约一致。
        if params.get("mode").is_some() || params.get("reconnect").is_some() {
            ensure!(self.session_open_auto, "INVALID_PARAMS");
        }
        let thread_id = text(&params, "threadId")?.to_owned();
        let mode = match params.get("mode").and_then(Value::as_str) {
            None | Some("live") => crate::server::conversation_read::OpenMode::Live,
            Some("auto") => crate::server::conversation_read::OpenMode::Auto,
            _ => anyhow::bail!("INVALID_PARAMS"),
        };
        let reconnect = params
            .get("reconnect")
            .map(|value| value.as_bool().context("INVALID_PARAMS"))
            .transpose()?
            .unwrap_or(false);
        let supplied = text(&request["context"], "projectId")?;
        let project_alias = if crate::server::cloud_sessions::CloudSessions::is_virtual(supplied) {
            self.authorize(Some(supplied), "observe")?;
            self.host
                .gateway
                .workbench
                .cloud
                .sessions
                .bound_thread(&self.host, supplied, &thread_id)?;
            supplied.to_owned()
        } else {
            let alias = self.native_alias(supplied)?;
            self.authorize(Some(&alias), "observe")?;
            alias
        };
        let (project_id, expected_generation) =
            if mode == crate::server::conversation_read::OpenMode::Auto {
                (self.project_id(&project_alias)?, None)
            } else {
                // 保持旧线契约：原生远程 session.open 允许只传 context.projectId，由网关解析当前代际；
                // 若同时传入 serviceGeneration，则要求与当前代际一致。
                let (id, current) = self.project(&project_alias)?;
                if let Some(provided) = request["context"].get("serviceGeneration") {
                    let provided = provided.as_str().context("INVALID_PARAMS")?;
                    ensure!(current == provided, "RESYNC_REQUIRED");
                }
                (id, Some(current))
            };
        let cloud_auth = self.cloud_activation_auth();
        self.viewer = None;
        Ok(PreparedConversationOpen {
            project_alias,
            project_id,
            expected_generation,
            thread_id,
            mode,
            reconnect,
            cloud_auth,
        })
    }

    pub(super) fn install_conversation_open(
        &mut self,
        prepared: &PreparedConversationOpen,
        opened: Result<(ConversationReader, Value)>,
    ) -> Result<Value> {
        self.authorize(Some(&prepared.project_alias), "observe")?;
        let (mut reader, result) = opened?;
        // 安装前再次核验代际归属：若打开期间项目已换代或断开，丢弃陈旧基线并要求重同步。
        ensure!(reader.current(&self.host), "RESYNC_REQUIRED");
        reader.set_text_append(self.conversation_text_append);
        if prepared.mode == crate::server::conversation_read::OpenMode::Live
            && let Some(expected) = prepared.expected_generation.as_deref()
        {
            ensure!(
                self.project(&prepared.project_alias)?.1 == expected,
                "RESYNC_REQUIRED"
            );
        }
        self.viewer = Some(Viewer::Conversation {
            project: prepared.project_alias.clone(),
            reader,
        });
        let mut value = self.conversation_keys(result, &prepared.project_alias);
        if self.capabilities_v1 {
            value["sessionCapabilities"] = json!(self.effective(
                &prepared.project_alias,
                adapter::CORE,
                &NativeCoreAdapter
            )?);
        }
        Ok(value)
    }

    pub(super) async fn open_session_auto(
        &mut self,
        project: &str,
        params: &Value,
    ) -> Result<Value> {
        ensure!(
            self.gui_read
                && self.session_open_auto
                && params["view"] == "conversation"
                && exact(params, &["threadId", "view", "mode", "reconnect"]),
            "INVALID_PARAMS"
        );
        let thread_id = text(params, "threadId")?;
        let reconnect = params
            .get("reconnect")
            .map(|value| value.as_bool().context("INVALID_PARAMS"))
            .transpose()?
            .unwrap_or(false);
        self.viewer = None;
        self.authorize(Some(project), "observe")?;
        let id = self.project_id(project)?;
        let cloud_auth = self.cloud_activation_auth();
        let opened = ConversationReader::open_auto(
            &self.host,
            &id,
            None,
            thread_id,
            crate::server::conversation_read::OpenMode::Auto,
            reconnect,
            false,
            &cloud_auth,
        )
        .await;
        self.authorize(Some(project), "observe")?;
        let (mut reader, result) = opened?;
        ensure!(reader.current(&self.host), "RESYNC_REQUIRED");
        reader.set_text_append(self.conversation_text_append);
        self.viewer = Some(Viewer::Conversation {
            project: project.into(),
            reader,
        });
        Ok(self.conversation_keys(result, project))
    }
    pub(super) async fn open_session(
        &mut self,
        project: &str,
        generation: &str,
        params: &Value,
    ) -> Result<Value> {
        if params.get("view").is_some() {
            ensure!(
                self.gui_read
                    && params["view"] == "conversation"
                    && exact(params, &["threadId", "view", "mode", "reconnect"]),
                "INVALID_PARAMS"
            );
            if params.get("mode").is_some() || params.get("reconnect").is_some() {
                ensure!(self.session_open_auto, "INVALID_PARAMS");
            }
            let thread_id = text(params, "threadId")?;
            let mode = match params.get("mode").and_then(Value::as_str) {
                None | Some("live") => crate::server::conversation_read::OpenMode::Live,
                Some("auto") => crate::server::conversation_read::OpenMode::Auto,
                _ => anyhow::bail!("INVALID_PARAMS"),
            };
            let reconnect = params
                .get("reconnect")
                .map(|value| value.as_bool().context("INVALID_PARAMS"))
                .transpose()?
                .unwrap_or(false);
            self.viewer = None;
            self.authorize(Some(project), "observe")?;
            let (id, current) = self.project(project)?;
            ensure!(current == generation, "RESYNC_REQUIRED");
            let cloud_auth = self.cloud_activation_auth();
            let opened = ConversationReader::open_auto(
                &self.host,
                &id,
                Some(generation),
                thread_id,
                mode,
                reconnect,
                false,
                &cloud_auth,
            )
            .await;
            self.authorize(Some(project), "observe")?;
            let (mut reader, result) = opened?;
            ensure!(reader.current(&self.host), "RESYNC_REQUIRED");
            reader.set_text_append(self.conversation_text_append);
            self.viewer = Some(Viewer::Conversation {
                project: project.into(),
                reader,
            });
            return Ok(self.conversation_keys(result, project));
        }
        ensure!(exact(params, &["threadId"]), "INVALID_PARAMS");
        let thread_id = text(params, "threadId")?.to_owned();
        self.viewer = None;
        let (id, _) = self.project(project)?;
        let (service_id, current, _) = self
            .host
            .schedules
            .connections
            .shared_identity(&self.host, &id)?;
        ensure!(current == generation, "RESYNC_REQUIRED");
        let (native, barrier, observation) = self
            .host
            .schedules
            .connections
            .remote_observe(&self.host, &id, generation, &thread_id)
            .await?;
        self.authorize(Some(project), "observe")?;
        ensure!(
            serde_json::to_vec(&native)?.len() <= 4 * 1024 * 1024,
            "RESOURCE_UNAVAILABLE"
        );
        let scope = vec![
            project.into(),
            service_id,
            generation.into(),
            thread_id.clone(),
        ];
        let models = self
            .model_catalog(project, generation, || {
                Ok(native["thread"]["desktop"]["configuration"]
                    .get("model")
                    .cloned())
            })
            .await?;
        ensure!(observation.current(&self.host), "RESYNC_REQUIRED");
        let mut snapshot = projection::snapshot(
            &native["thread"],
            &native["ownership"],
            &scope,
            &observation.features(),
        )?;
        snapshot["goalControlAllowed"] = json!(
            self.goal_control_allowed(project, &native["thread"])
                .await?
        );
        snapshot = projection::with_models(snapshot, &models["models"])?;
        let viewer = RemoteViewer {
            project: project.into(),
            thread_id,
            generation: generation.into(),
            id: uuid::Uuid::new_v4().to_string(),
            scope,
            sequence: 0,
            barrier,
            observation,
            model: native["thread"]["desktop"]["configuration"]
                .get("model")
                .cloned(),
            body: None,
            last_pushed: None,
            pending_delta_flush: None,
        };
        let mut result = viewer.keys(self);
        result["sequence"] = json!(0);
        result["snapshot"] = snapshot;
        self.viewer = Some(Viewer::Remote(viewer));
        Ok(result)
    }
    pub(super) fn close_session(&mut self, project: &str, params: &Value) -> Result<Value> {
        ensure!(exact(params, &["subscriptionId"]), "INVALID_PARAMS");
        let id = text(params, "subscriptionId")?;
        ensure!(
            self.viewer
                .as_ref()
                .is_none_or(|viewer| viewer.project() == project),
            "FORBIDDEN"
        );
        let closed = self.viewer.as_ref().is_some_and(|viewer| viewer.id() == id);
        if closed {
            self.viewer = None;
        }
        Ok(json!({"closed":closed}))
    }
    pub(super) async fn session_history(
        &self,
        project: &str,
        generation: &str,
        params: &Value,
    ) -> Result<Value> {
        if let Some(Viewer::Conversation {
            project: alias,
            reader,
        }) = &self.viewer
        {
            ensure!(
                self.gui_read && alias == project && reader.generation() == generation,
                "INVALID_PARAMS"
            );
            self.authorize(Some(project), "observe")?;
            let params: HistoryParams = serde_json::from_value(params.clone())
                .map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
            let result = reader.history(&self.host, params).await;
            self.authorize(Some(project), "observe")?;
            return Ok(self.conversation_keys(result?, project));
        }
        ensure!(
            exact(params, &["threadId", "cursor", "limit"]),
            "INVALID_PARAMS"
        );
        let viewer = self
            .viewer
            .as_ref()
            .and_then(|viewer| match viewer {
                Viewer::Remote(viewer) => Some(viewer),
                _ => None,
            })
            .filter(|viewer| {
                viewer.project == project
                    && viewer.thread_id == params["threadId"]
                    && viewer.generation == generation
            })
            .context("INVALID_PARAMS")?;
        ensure!(viewer.observation.current(&self.host), "RESYNC_REQUIRED");
        let result = self
            .rpc(
                project,
                generation,
                "thread/read",
                json!({"threadId":viewer.thread_id,"includeTurns":true}),
            )
            .await?;
        let cursor = params
            .get("cursor")
            .map(|cursor| cursor.as_str().context("INVALID_PARAMS"))
            .transpose()?;
        let limit = params
            .get("limit")
            .map(|limit| limit.as_u64().context("INVALID_PARAMS"))
            .transpose()?
            .unwrap_or(100) as usize;
        let page = projection::history(&result["thread"], &viewer.scope, cursor, limit)?;
        let mut result = viewer.keys(self);
        result["threadId"] = json!(viewer.thread_id);
        result
            .as_object_mut()
            .unwrap()
            .extend(page.as_object().unwrap().clone());
        Ok(result)
    }
    pub(super) async fn session_body(
        &mut self,
        project: &str,
        generation: &str,
        params: &Value,
    ) -> Result<Value> {
        ensure!(
            exact(params, &["threadId", "turnId", "itemId", "cursor"]),
            "INVALID_PARAMS"
        );
        let thread_id = text(params, "threadId")?;
        let turn_id = text(params, "turnId")?;
        let item_id = text(params, "itemId")?;
        let viewer = self
            .viewer
            .as_ref()
            .and_then(|viewer| match viewer {
                Viewer::Remote(viewer) => Some(viewer),
                _ => None,
            })
            .filter(|viewer| {
                viewer.project == project
                    && viewer.thread_id == thread_id
                    && viewer.generation == generation
            })
            .context("INVALID_PARAMS")?;
        ensure!(viewer.observation.current(&self.host), "RESYNC_REQUIRED");
        if params.get("cursor").is_none() {
            let native = self
                .rpc(
                    project,
                    generation,
                    "thread/read",
                    json!({"threadId":thread_id,"includeTurns":true}),
                )
                .await?;
            let item = native["thread"]["turns"]
                .as_array()
                .and_then(|turns| turns.iter().find(|turn| turn["id"] == turn_id))
                .and_then(|turn| turn["items"].as_array())
                .and_then(|items| items.iter().find(|item| item["id"] == item_id))
                .context("FORBIDDEN")?;
            let body = projection::body(item).context("FORBIDDEN")?;
            let encoded = serde_json::to_string(&body)?;
            ensure!(encoded.len() <= 4 * 1024 * 1024, "RESOURCE_UNAVAILABLE");
            let Some(Viewer::Remote(viewer)) = self.viewer.as_mut() else {
                unreachable!()
            };
            viewer.body = Some(FrozenBody {
                id: uuid::Uuid::new_v4().to_string(),
                encoded,
                turn_id: turn_id.into(),
                item_id: item_id.into(),
                expires: Instant::now() + Duration::from_secs(45),
            });
        }
        let Some(Viewer::Remote(viewer)) = self.viewer.as_ref() else {
            anyhow::bail!("RESYNC_REQUIRED")
        };
        let body = viewer.body.as_ref().context("RESYNC_REQUIRED")?;
        let cursor = params
            .get("cursor")
            .map(|cursor| cursor.as_str().context("INVALID_PARAMS"))
            .transpose()?;
        let offset = if let Some(cursor) = cursor {
            let (id, offset) = cursor.split_once(':').context("RESYNC_REQUIRED")?;
            ensure!(id == body.id, "RESYNC_REQUIRED");
            offset.parse::<usize>().context("RESYNC_REQUIRED")?
        } else {
            0
        };
        ensure!(
            body.expires > Instant::now()
                && body.turn_id == turn_id
                && body.item_id == item_id
                && offset < body.encoded.len()
                && body.encoded.is_char_boundary(offset),
            "RESYNC_REQUIRED"
        );
        let mut end = (offset + 32768).min(body.encoded.len());
        while !body.encoded.is_char_boundary(end) {
            end -= 1;
        }
        let mut result = viewer.keys(self);
        result["threadId"] = json!(thread_id);
        result["turnId"] = json!(turn_id);
        result["itemId"] = json!(item_id);
        result["body"] = json!({"version":body.id,"offset":offset,"totalBytes":body.encoded.len(),"chunk":&body.encoded[offset..end]});
        let complete = end == body.encoded.len();
        result["nextCursor"] = if complete {
            Value::Null
        } else {
            json!(format!("{}:{end}", body.id))
        };
        if complete {
            let Some(Viewer::Remote(viewer)) = self.viewer.as_mut() else {
                unreachable!()
            };
            viewer.body = None;
        }
        Ok(result)
    }
}
