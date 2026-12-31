//! Host-owned sessions share the authenticated dispatcher and observation barriers
//! with standalone endpoints. No bearer token crosses the process boundary.
use super::*;
use areal_engine::{dispatch::ReclaimOutcome, tools::DynamicToolHost};
use tokio::sync::mpsc;

pub struct Session {
    pub requests: mpsc::Sender<Value>,
    output: connection_transport::OutboundReceiver,
    stop: CancellationToken,
}
impl Session {
    pub async fn recv(&mut self) -> Option<Value> {
        loop {
            let frame = tokio::select! {
                biased;
                _ = self.stop.cancelled() => return None,
                frame = self.output.recv() => frame?,
            };
            match frame {
                Outbound::Event { subscription, .. } if subscription.is_cancelled() => continue,
                Outbound::Message(value)
                | Outbound::Observation { value, .. }
                | Outbound::Event { value, .. } => return Some(value),
            }
        }
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

#[async_trait::async_trait]
pub trait EnginePort: Send + Sync {
    fn session(&self, tools: Option<Arc<dyn DynamicToolHost>>) -> Session;
    async fn status(&self) -> Value;
    async fn worktree_idle_guard(&self) -> Option<tokio::sync::MutexGuard<'_, ()>>;
    async fn reclaim_schedule_session(
        &self,
        registration: &str,
        run: &str,
        thread: &str,
    ) -> ReclaimOutcome;
    async fn drain(
        &self,
        strategy: String,
        timeout_ms: u64,
        idle: Option<u64>,
    ) -> anyhow::Result<Value>;
    async fn thread_blob(&self, thread: &str, id: &str) -> Result<Vec<u8>, RpcError>;
    async fn upload_blob(
        &self,
        thread: String,
        owner: Option<areal_protocol::blob::ToolBlobOwner>,
        mime: String,
        bytes: Vec<u8>,
    ) -> Result<areal_protocol::MediaRef, RpcError>;
    async fn side_start(&self, params: Value) -> Result<Value, RpcError>;
    async fn side_create(&self, params: Value) -> Result<Value, RpcError>;
    async fn close_thread(&self, params: Value) -> Result<Value, RpcError>;
    async fn snapshot_thread_evidence(&self, params: Value) -> Result<Value, RpcError>;
    async fn query_receipt(&self, params: Value) -> Result<Value, RpcError>;
    async fn submit_turn_with_config(&self, params: Value) -> Result<Value, RpcError>;
}

pub struct InProcess {
    owner: Arc<auth::Principal>,
    engine: Arc<Engine>,
    configuration: Option<Arc<dyn configuration::ModelConfigurationControl>>,
    stop: CancellationToken,
    tasks: TaskTracker,
}
impl InProcess {
    pub fn new(
        engine: Arc<Engine>,
        configuration: Option<Arc<dyn configuration::ModelConfigurationControl>>,
    ) -> Arc<Self> {
        // Host has already authenticated the connection and matched the project
        // generation. Keep its owner credential private to this Engine instance.
        // The dispatcher's anonymous embedded principal cannot manage schedules,
        // apply model configuration or stage native selections.
        let mut owner = auth::Principal::embedded();
        let principal = Arc::make_mut(&mut owner);
        principal.id = "desktop-owner".into();
        principal.token = uuid::Uuid::new_v4().simple().to_string();
        Arc::new(Self {
            owner,
            engine,
            configuration,
            stop: CancellationToken::new(),
            tasks: TaskTracker::new(),
        })
    }
    pub async fn shutdown(&self) {
        self.stop.cancel();
        self.tasks.close();
        self.tasks.wait().await;
    }
    async fn desktop(&self, method: &str, params: Value) -> Result<Value, RpcError> {
        if self.stop.is_cancelled() {
            return Err(RpcError::invalid("project closed"));
        }
        check_side_policy(&self.engine, method, &params).await?;
        desktop::dispatch(&self.engine, "desktop-owner", method, params).await
    }
}
#[async_trait::async_trait]
impl EnginePort for InProcess {
    fn session(&self, tools: Option<Arc<dyn DynamicToolHost>>) -> Session {
        let principal = self.owner.clone();
        let (tx, output) = connection_transport::outbound_channel(256);
        let stop = ConnectionStop::with_parent(self.stop.clone());
        let mut tool_host =
            dynamic_tools::ToolHost::authenticated(tx.clone(), stop.clone(), principal.id.clone());
        Arc::get_mut(&mut tool_host).unwrap().local = tools;
        let (requests, rx) = mpsc::channel(128);
        let stream = futures_util::stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|v| (Ok(Some(v)), rx))
        });
        let token = stop.token.clone();
        self.tasks.spawn(drive(
            stream,
            self.engine.clone(),
            principal,
            self.configuration.clone(),
            stop,
            tx,
            tool_host,
        ));
        Session {
            requests,
            output,
            stop: token,
        }
    }
    async fn worktree_idle_guard(&self) -> Option<tokio::sync::MutexGuard<'_, ()>> {
        self.engine.worktree_idle_guard().await
    }
    async fn reclaim_schedule_session(
        &self,
        registration: &str,
        run: &str,
        thread: &str,
    ) -> ReclaimOutcome {
        self.engine
            .reclaim_schedule_session(registration, run, thread)
            .await
    }
    async fn status(&self) -> Value {
        self.engine.server_status().await
    }
    async fn drain(
        &self,
        strategy: String,
        timeout_ms: u64,
        idle: Option<u64>,
    ) -> anyhow::Result<Value> {
        Ok(self
            .engine
            .drain_with_idle(strategy, timeout_ms, idle)
            .await?)
    }
    async fn thread_blob(&self, thread: &str, id: &str) -> Result<Vec<u8>, RpcError> {
        self.engine.thread_blob(thread, id).await.map_err(map_error)
    }
    async fn upload_blob(
        &self,
        thread: String,
        owner: Option<areal_protocol::blob::ToolBlobOwner>,
        mime: String,
        bytes: Vec<u8>,
    ) -> Result<areal_protocol::MediaRef, RpcError> {
        self.engine
            .upload_blob(thread, "desktop-owner".into(), owner, mime, bytes)
            .await
            .map_err(map_error)
    }
    async fn side_start(&self, params: Value) -> Result<Value, RpcError> {
        self.desktop("areal/side/start", params).await
    }
    async fn side_create(&self, params: Value) -> Result<Value, RpcError> {
        check_side_policy(&self.engine, "areal/side/create", &params).await?;
        desktop::create_side(&self.engine, "desktop-owner", params, true).await
    }
    async fn close_thread(&self, params: Value) -> Result<Value, RpcError> {
        self.desktop("areal/side/close", params).await
    }
    async fn snapshot_thread_evidence(&self, params: Value) -> Result<Value, RpcError> {
        self.desktop("areal/side/context/read", params).await
    }
    async fn query_receipt(&self, params: Value) -> Result<Value, RpcError> {
        self.desktop("areal/request/read", params).await
    }
    async fn submit_turn_with_config(&self, params: Value) -> Result<Value, RpcError> {
        self.desktop("areal/turn/submit", params).await
    }
}

pub fn drain_rejected(error: &anyhow::Error) -> bool {
    matches!(error.downcast_ref::<Error>(), Some(Error::Rejected(_)))
}
