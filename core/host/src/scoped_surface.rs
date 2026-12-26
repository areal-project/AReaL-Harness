//! 限域授权只存在于当前监听器。每个条目在同一线程同步地从授权变为票据、再变为活连接。
use super::*;
use crate::server::{manage_service, shell_subscription::Subscription, workbench_route};
use protocol::SurfaceMintParamsFieldSurface as Kind;

#[path = "scoped_surface_settings.rs"]
mod settings;

const LIFETIME: Duration = Duration::from_secs(15);

#[derive(Clone, PartialEq)]
pub(in crate::server) enum Surface {
    Settings,
    Tasks,
    Bots,
    Trajectory { project: String, thread: String },
}

pub(super) fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
}

#[derive(Clone)]
pub(in crate::server) struct ScopedSurfacePrincipal {
    parent: String,
    pub(super) page_origin: Option<String>,
    manage: bool,
    read_only: bool,
    device: Option<String>,
    generation: String,
    window: String,
    document: u64,
    pub(in crate::server) surface: Surface,
    pub(in crate::server) source: Option<String>,
}

enum State {
    Grant(String, Instant),
    Ticket(String, Instant),
    Live(String, oneshot::Sender<()>),
}
struct Entry {
    principal: ScopedSurfacePrincipal,
    state: State,
}

#[derive(Default)]
pub(super) struct Registry(Vec<Entry>, BTreeMap<String, (u8, Instant)>);

fn page_origin(value: &str) -> bool {
    value.strip_prefix("http://127.0.0.1:").is_some_and(|port| {
        port.parse::<u16>()
            .is_ok_and(|n| n != 0 && n != 80 && n.to_string() == port)
    })
}

fn native_parent(host: &Host, id: &str) -> bool {
    host.gateway.workbench.desktop.parent(id)
        || host.loopback.native.borrow().get(id).is_some_and(|child| {
            child.surface_v2
                && !child.cancel.is_cancelled()
                && host.clients.borrow().contains_key(&child.parent)
        })
}

impl Registry {
    pub(super) fn expire(&mut self) {
        self.0.retain(|entry| match entry.state {
            State::Live(_, ref cancel) => !cancel.is_closed(),
            State::Grant(_, until) | State::Ticket(_, until) => until > Instant::now(),
        });
    }
    fn revoke(&mut self, matches: impl Fn(&ScopedSurfacePrincipal) -> bool) {
        // 移除 live 条目同步关闭取消通道，优先于处理已缓冲的下一条请求。
        self.0.retain(|entry| !matches(&entry.principal));
    }
    pub(super) fn disconnect(&mut self, connection: &str) {
        self.0.retain(|entry| {
            entry.principal.parent != connection
                && !matches!(&entry.state, State::Live(id, _) if id == connection)
        });
    }
    pub(super) fn retire(&mut self, device: &str) {
        self.revoke(|p| p.device.as_deref() == Some(device));
    }
    pub(super) fn has_pending_v2_ticket_for_origin(&mut self, host: &Host, origin: &str) -> bool {
        self.expire();
        self.0.iter().any(|e| {
            matches!(e.state, State::Ticket(..))
                && e.principal.page_origin.as_deref() == Some(origin)
                && e.principal.current(host)
        })
    }
    fn prune_breakers(&mut self) {
        let now = Instant::now();
        self.1
            .retain(|_, (count, until)| *count < 3 || *until > now);
    }
    pub(super) fn failure(&mut self, origin: &str) {
        self.prune_breakers();
        if !self.1.contains_key(origin) && self.1.len() >= MAX_TICKETS {
            self.1.retain(|key, (count, _)| {
                *count >= 3
                    || self
                        .0
                        .iter()
                        .any(|entry| entry.principal.page_origin.as_ref() == Some(key))
            });
        }
        let item = self.1.entry(origin.into()).or_insert((0, Instant::now()));
        if item.0 >= 3 {
            return;
        }
        item.0 += 1;
        if item.0 == 3 {
            item.1 = Instant::now() + LIFETIME;
            crate::fault_events::record_and_log(
                "surfaceHandshakeFailures",
                "host.loopback",
                "surface",
                "loopback",
                false,
            );
            self.0.retain(|e| {
                matches!(e.state, State::Live(..))
                    || e.principal.page_origin.as_deref() != Some(origin)
            });
        }
    }
    pub(super) fn consume(
        &mut self,
        host: &Host,
        origin: Option<&str>,
        secret: &str,
        connection: &str,
    ) -> Result<(ScopedSurfacePrincipal, oneshot::Receiver<()>)> {
        self.expire();
        let digest = storage::digest(secret.as_bytes());
        let entry = self
            .0
            .iter_mut()
            .find(|entry| matches!(&entry.state,State::Ticket(d,_) if d==&digest))
            .context("FORBIDDEN")?;
        ensure!(
            entry.principal.page_origin.as_deref() == origin && entry.principal.current(host),
            "FORBIDDEN"
        );
        if let Some(origin) = origin {
            self.1.remove(origin);
        }
        let (tx, rx) = oneshot::channel();
        entry.state = State::Live(connection.into(), tx);
        Ok((entry.principal.clone(), rx))
    }
}

fn expires_at() -> Result<u64> {
    Ok((SystemTime::now().duration_since(UNIX_EPOCH)? + LIFETIME).as_millis() as u64)
}

impl Loopback {
    pub(super) fn surface_control(
        &self,
        host: &Host,
        parent: &str,
        device: Option<&str>,
        method: &str,
        params: Value,
    ) -> Result<Value> {
        ensure!(
            device.is_none_or(|device| {
                self.browser_permits(device, "observe")
                    && self
                        .sessions
                        .borrow()
                        .get(parent)
                        .is_some_and(|(id, _)| id == device)
            }) && (device.is_some() || host.clients.borrow().contains_key(parent)),
            "FORBIDDEN"
        );
        if method == "web.redeemSurfaceBootstrap" {
            return self.redeem_surface(host, Some(parent), params);
        }
        let mut registry = self.surfaces.borrow_mut();
        registry.expire();
        if method == "web.revokeSurfaceBootstrap" {
            let input: protocol::SurfaceRevokeParams = serde_json::from_value(params)?;
            registry.revoke(|p| {
                p.parent == parent
                    && p.window == input.window_instance_id
                    && p.document <= input.committed_document_generation
            });
            return Ok(json!({"revoked":true}));
        }
        ensure!(method == "web.mintSurfaceBootstrap", "FORBIDDEN");
        ensure!(
            !params.get("pageOrigin").is_some_and(Value::is_null),
            "INVALID_PARAMS"
        );
        let input: protocol::SurfaceMintParams =
            serde_json::from_value(params).map_err(|_| anyhow::anyhow!("INVALID_PARAMS"))?;
        if let Some(origin) = &input.page_origin {
            ensure!(
                device.is_none()
                    && native_parent(host, parent)
                    && *origin != self.endpoint()?.origin,
                "FORBIDDEN"
            );
            ensure!(page_origin(origin), "INVALID_PARAMS");
            registry.prune_breakers();
            ensure!(
                !registry.1.get(origin).is_some_and(|(count, _)| *count >= 3),
                "FORBIDDEN"
            );
        }
        let manage = device.is_none_or(|d| self.browser_permits(d, "manage"));
        let read_only = input.read_only == Some(true);
        ensure!(manage || read_only, "FORBIDDEN");
        let window = uuid::Uuid::parse_str(&input.window_instance_id)?;
        ensure!(
            !window.is_nil()
                && window.to_string() == input.window_instance_id
                && (1..=9007199254740991).contains(&input.committed_document_generation),
            "FORBIDDEN"
        );
        let surface = match (input.surface, input.project_id, input.thread_id) {
            (Kind::Value1, None, None) => Surface::Settings,
            (Kind::Value2, None, None) => Surface::Tasks,
            (Kind::Value3, None, None) => Surface::Bots,
            (Kind::Value4, Some(project), Some(thread))
                if identifier(&project)
                    && identifier(&thread)
                    && host.slots.borrow().contains_key(&project) =>
            {
                Surface::Trajectory { project, thread }
            }
            _ => anyhow::bail!("FORBIDDEN"),
        };
        ensure!(
            input.read_only.is_none() || surface == Surface::Settings,
            "FORBIDDEN"
        );
        host.admission()?;
        host.gateway.workbench.restore_source(host)?;
        let principal = ScopedSurfacePrincipal {
            page_origin: input.page_origin,
            parent: parent.into(),
            manage,
            read_only,
            device: device.map(str::to_owned),
            generation: host.identity.generation.clone(),
            window: input.window_instance_id,
            document: input.committed_document_generation,
            surface,
            source: host.gateway.workbench.active_source(),
        };
        let same_window =
            |p: &ScopedSurfacePrincipal| p.parent == parent && p.window == principal.window;
        for entry in &registry.0 {
            let p = &entry.principal;
            ensure!(
                !same_window(p)
                    || p.document < principal.document
                    || (p.document == principal.document
                        && p.page_origin == principal.page_origin
                        && p.surface == principal.surface
                        && p.read_only == principal.read_only
                        && p.source == principal.source),
                "FORBIDDEN"
            );
        }
        registry.revoke(|p| same_window(p) && p.document < principal.document);
        ensure!(registry.0.len() < MAX_TICKETS, "LIMIT_EXCEEDED");
        let secret = random_secret()?;
        registry.0.push(Entry {
            principal,
            state: State::Grant(
                storage::digest(secret.as_bytes()),
                Instant::now() + LIFETIME,
            ),
        });
        Ok(json!({"bootstrapGrant":secret,"expiresAt":expires_at()?}))
    }
    pub(super) fn redeem_surface(
        &self,
        host: &Host,
        parent: Option<&str>,
        params: Value,
    ) -> Result<Value> {
        let input: protocol::SurfaceRedeemParams = serde_json::from_value(params)?;
        let endpoint = self.endpoint()?;
        let mut registry = self.surfaces.borrow_mut();
        registry.expire();
        let digest = storage::digest(input.bootstrap_grant.as_bytes());
        let entry = registry
            .0
            .iter_mut()
            .find(|entry| matches!(&entry.state,State::Grant(d,_) if d==&digest))
            .context("FORBIDDEN")?;
        let p = &entry.principal;
        ensure!(
            parent.map_or(p.page_origin.is_none(), |id| id == p.parent)
                && p.current(host)
                && p.window == input.window_instance_id
                && p.document == input.committed_document_generation,
            "FORBIDDEN"
        );
        let secret = random_secret()?;
        entry.state = State::Ticket(
            storage::digest(secret.as_bytes()),
            Instant::now() + LIFETIME,
        );
        Ok(serde_json::to_value(protocol::SurfaceRedeemResult {
            version: VERSION.into(),
            host_id: endpoint.host_id,
            generation: endpoint.generation,
            page_origin: p.page_origin.clone(),
            surface_protocol: p
                .page_origin
                .as_ref()
                .map(|_| protocol::SurfaceRedeemResultFieldSurfaceProtocol::Value2),
            origin: endpoint.origin,
            websocket_url: endpoint.websocket_url,
            scoped_ws_ticket: secret,
            expires_at: expires_at()?,
            preferred_source_id: p.source.clone(),
        })?)
    }
}

impl ScopedSurfacePrincipal {
    fn current(&self, host: &Host) -> bool {
        self.generation == host.identity.generation
            && (self.page_origin.is_none() || native_parent(host, &self.parent))
            && match self.device.as_deref() {
                Some(device) => {
                    host.loopback
                        .sessions
                        .borrow()
                        .get(&self.parent)
                        .is_some_and(|(id, _)| id == device)
                        && host
                            .loopback
                            .browser_permits(device, if self.manage { "manage" } else { "observe" })
                }
                None => host.clients.borrow().contains_key(&self.parent),
            }
            && self.source == host.gateway.workbench.active_source()
    }
    fn methods(&self) -> &'static [&'static str] {
        match self.surface {
            Surface::Settings => &[],
            Surface::Tasks => &[
                "tasks.read",
                "manage.read",
                "manage.command",
                "task.pause",
                "turn.stop",
            ],
            Surface::Bots => &["bots.read", "bots.command"],
            Surface::Trajectory { .. } => &["manage.read"],
        }
    }
    pub(super) fn allows(&self, host: &Host, raw: &Value) -> bool {
        let method = raw["method"].as_str().unwrap_or_default();
        let params = &raw["params"];
        let op = params["operation"].as_str().unwrap_or_default();
        if params.get("guiOwned").is_some()
            || params.get("windowEpoch").is_some()
            || params.get("clientInstanceId").is_some()
        {
            return false;
        }
        if self.surface == Surface::Settings {
            return self.settings_allows(host, raw);
        }
        if !self.methods().contains(&method)
            || self
                .device
                .as_deref()
                .is_some_and(|device| !host.loopback.browser_method_permitted(device, method))
            || workbench_route::manage_capability(method, params).is_some_and(|cap| {
                self.device
                    .as_deref()
                    .is_some_and(|device| !host.loopback.browser_permits(device, cap))
            })
            || params.get("sourceId").is_some()
                && params["sourceId"].as_str() != self.source.as_deref()
        {
            return false;
        }
        match self.surface {
            Surface::Settings => false,
            Surface::Tasks => match method {
                "tasks.read" => matches!(op, "observe" | "list" | "preview" | "inbox"),
                "manage.read" => matches!(
                    op,
                    "task"
                        | "taskScheduleContext"
                        | "taskSchedulePreview"
                        | "tasks"
                        | "taskInbox"
                        | "taskRuns"
                        | "taskRun"
                ),
                "manage.command" => matches!(
                    op,
                    "taskPause"
                        | "taskResume"
                        | "taskUpdate"
                        | "taskCancel"
                        | "taskDelete"
                        | "taskStopRun"
                        | "taskRunNow"
                        | "taskResumeRun"
                ),
                "task.pause" | "turn.stop" => true,
                _ => false,
            },
            Surface::Bots => op != "resolveWatchTarget",
            Surface::Trajectory { .. } => matches!(op, "executionTrace" | "executions"),
        }
    }
}

pub(in crate::server) fn setting(key: &str) -> bool {
    matches!(
        key,
        "preventSleep"
            | "terminalFontFamily"
            | "terminalInheritSystemProfile"
            | "browserFullAddress"
            | "browserLinkTarget"
            | "browserLocalTarget"
            | "busyEnter"
            | "turnNotifications"
            | "notificationSound"
            | "permissionNotifications"
            | "questionNotifications"
            | "taskNotifications"
    )
}

struct Client {
    principal: ScopedSurfacePrincipal,
    local: crate::server::gateway_owner::LocalSession,
    shell: Option<Subscription>,
    cursors: std::collections::BTreeSet<String>,
}

impl Client {
    async fn request(&mut self, host: &Rc<Host>, connection: &str, raw: &Value) -> Result<Value> {
        let p = &self.principal;
        ensure!(
            p.current(host)
                && raw["version"] == VERSION
                && raw["id"]
                    .as_str()
                    .is_some_and(|s| !s.is_empty() && s.len() <= 256),
            "FORBIDDEN"
        );
        let method = raw["method"].as_str().context("FORBIDDEN")?;
        let params = &raw["params"];
        let trace = matches!(p.surface, Surface::Trajectory { .. });
        let baseline = if trace {
            "web.surfaceSession"
        } else {
            "shell.subscribe"
        };
        if p.surface == Surface::Settings
            && matches!(method, "shell.subscribe" | "shell.unsubscribe")
        {
            ensure!(
                settings::fields(raw, &["version", "id", "method", "params"])
                    && (method != "shell.unsubscribe"
                        || (settings::fields(params, &["subscriptionId"])
                            && params["subscriptionId"].is_string())),
                "FORBIDDEN"
            );
        }
        if method == baseline {
            ensure!(
                params == &json!({}) && raw.get("context").is_none(),
                "FORBIDDEN"
            );
            let (subscription, result) =
                Subscription::open_surface(host, connection, p.clone()).await?;
            if !trace {
                self.shell = Some(subscription);
            }
            return Ok(result);
        }
        if !trace && method == "shell.unsubscribe" {
            ensure!(raw.get("context").is_none(), "FORBIDDEN");
            let closed = self
                .shell
                .as_ref()
                .is_some_and(|s| params["subscriptionId"] == s.id());
            if closed {
                self.shell = None;
            }
            return Ok(json!({"closed":closed}));
        }
        if p.surface == Surface::Settings {
            return self.settings_request(host, raw.clone()).await;
        }
        ensure!(p.allows(host, raw), "FORBIDDEN");
        if let Surface::Trajectory { project, thread } = &p.surface {
            ensure!(
                raw.get("context").is_none() && raw.get("commandId").is_none(),
                "FORBIDDEN"
            );
            return manage_service::scoped_trace(host, project, thread, params, &mut self.cursors)
                .await;
        }
        if p.surface == Surface::Tasks {
            let source = p.source.as_deref().context("FORBIDDEN")?;
            let supplied = if matches!(method, "turn.stop" | "task.pause") {
                &raw["context"]
            } else {
                params
            };
            if supplied.get("projectId").is_some() || method != "tasks.read" {
                let mut scope = supplied.clone();
                ensure!(scope.is_object(), "FORBIDDEN");
                scope["sourceId"] = json!(source);
                let project = crate::server::task_catalog::resolve_project(host, &scope)
                    .await
                    .context("FORBIDDEN")?;
                if method == "turn.stop" {
                    let thread = params["threadId"].as_str().context("FORBIDDEN")?;
                    ensure!(
                        crate::server::task_catalog::active_run_thread(host, &project, thread)
                            .await
                            .unwrap_or(false),
                        "FORBIDDEN"
                    );
                }
            }
        }
        ensure!(p.current(host), "FORBIDDEN");
        let mut envelope = raw.clone();
        envelope.as_object_mut().unwrap().remove("version");
        // 受限窗口即使未传来源也只读签发时的资料库，不继承本机主窗口跨资料库的目录视野。
        if p.surface == Surface::Tasks && method == "tasks.read" {
            envelope["params"]["sourceId"] = json!(p.source.as_deref().context("FORBIDDEN")?);
        }
        self.local.request(&envelope).await
    }
}

pub(super) async fn run(
    host: Rc<Host>,
    mut socket: Socket,
    connection: &str,
    id: &str,
    p: ScopedSurfacePrincipal,
) -> Result<()> {
    let token_key = crate::server::gateway_owner::LocalSession::random_token_key()?;
    let local = match &p.device {
        Some(device) => crate::server::gateway_owner::LocalSession::browser_with_key(
            host.clone(),
            connection.into(),
            device.clone(),
            token_key,
        )?,
        None => crate::server::gateway_owner::LocalSession::new_with_key(
            host.clone(),
            connection.into(),
            token_key,
        )?,
    };
    let mut methods = if matches!(p.surface, Surface::Trajectory { .. }) {
        vec!["web.surfaceSession"]
    } else {
        vec!["shell.subscribe", "shell.unsubscribe"]
    };
    let writes = if p.surface == Surface::Settings {
        methods.extend(settings::READS.iter().copied().filter(|m| p.offers(m)));
        // 工作台客户端用 writeMethods 发现经 LocalSession 承载的读方法。
        WRITE_METHODS
            .iter()
            .filter(|m| p.offers(m))
            .collect::<Vec<_>>()
    } else {
        p.methods()
            .iter()
            .filter(|m| {
                p.device
                    .as_deref()
                    .is_none_or(|device| host.loopback.browser_method_permitted(device, m))
            })
            .collect::<Vec<_>>()
    };
    // 其余页面不持有广播接收器，也不会加入普通工作台的推送分支。
    let mut bots = (p.surface == Surface::Bots).then(|| host.bots.subscribe_events());
    let mut result = json!({
        "version":VERSION,"hostId":host.identity.host_id,"generation":host.identity.generation,
        "executableVersion":host.identity.executable_version,"capabilities":[if p.page_origin.is_some() {"surface-v2"} else {"surface-v1"}],"methods":methods,"transport":"loopback","scopes":["observe"],
        "limits":{"maxFrameBytes":wire::MAX_FRAME},"connectionId":connection,"gatewayGeneration":host.identity.generation,
        "negotiatedCapabilities":["gui-read-v1","gui-write-v1"],"writeMethods":writes,"writeLimits":crate::server::gateway_owner::write_limits()
    });
    if p.surface == Surface::Settings {
        result["scopedSettingsCapabilities"] = p.settings_capabilities();
    }
    send(
        &mut socket,
        &json!({"version":VERSION,"id":id,"result":result}),
    )
    .await?;
    let mut client = Client {
        principal: p,
        local,
        shell: None,
        cursors: Default::default(),
    };
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            msg=socket.next()=>{
                let Some(msg)=msg else {return Ok(())};
                let text = match msg? {
                    Message::Text(text) => text,
                    Message::Ping(_) => {
                        tokio::time::timeout(TIMEOUT, socket.flush()).await??;
                        continue;
                    }
                    Message::Pong(_) => continue,
                    _ => return Ok(()),
                };
                let raw:Value=serde_json::from_str(&text)?;
                let reply=match client.request(&host,connection,&raw).await {
                    Ok(result)=>json!({"version":VERSION,"id":raw["id"],"result":result}),
                    Err(error)=>{
                        let mut error=loopback_error_with_host(Some(&host),&raw,&error);
                        if client.principal.surface == Surface::Settings {
                            error=settings::error(error)?;
                        }
                        json!({"version":VERSION,"id":raw["id"],"error":error})
                    },
                };
                ensure!(client.principal.current(&host),"FORBIDDEN");
                send(&mut socket,&reply).await?;
            }
            _=tick.tick(),if client.shell.is_some()=>{
                ensure!(client.principal.current(&host),"FORBIDDEN");
                if let Some(update) = client.shell.as_mut().unwrap().refresh(&host).await? {
                    ensure!(client.principal.current(&host),"FORBIDDEN");
                    notify(&mut socket,update).await?;
                }
            }
            event=async { bots.as_mut().unwrap().recv().await },if bots.is_some()=>{
                let event = match event {
                    Ok(event) => event,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => return Ok(()),
                };
                ensure!(client.principal.current(&host),"FORBIDDEN");
                send(&mut socket,&json!({"version":VERSION,"method":"bots.event","params":{"event":"bots.event","connectionId":connection,"gatewayGeneration":host.identity.generation,"notification":event}})).await?;
            }
        }
    }
}

#[cfg(test)]
impl Registry {
    pub(super) fn entry_count(&self) -> usize {
        self.0.len()
    }
    pub(super) fn expire_pending(&mut self) {
        for entry in &mut self.0 {
            if let State::Grant(_, until) | State::Ticket(_, until) = &mut entry.state {
                *until = Instant::now();
            }
        }
    }
}

#[test]
fn scoped_surface_failure_prunes_expired_breakers() {
    let mut registry = Registry::default();
    registry.1.insert("expired".into(), (3, Instant::now()));
    registry
        .1
        .insert("live".into(), (3, Instant::now() + LIFETIME));
    registry.failure("next");
    assert!(!registry.1.contains_key("expired"));
    assert_eq!(registry.1["live"].0, 3);
    assert_eq!(registry.1["next"].0, 1);
}
