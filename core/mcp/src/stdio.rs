//! Core owns Runtime scopes. MCP owns handshakes, the published catalog and idle leases.
use super::*;
use tokio::{
    io::DuplexStream,
    sync::{RwLock, RwLockReadGuard},
    time::Instant,
};

#[derive(Clone)]
pub struct StdioCommand {
    pub argv: Vec<String>,
    pub cwd: std::path::PathBuf,
    pub env: BTreeMap<String, String>,
    pub plugin_dirs: Vec<std::path::PathBuf>,
}

#[async_trait::async_trait]
pub trait StdioProcess: Send + Sync {
    async fn close(&mut self) -> Result<()>;
}

#[async_trait::async_trait]
pub trait StdioLauncher: Send + Sync {
    async fn start(&self, command: &StdioCommand) -> Result<(DuplexStream, Box<dyn StdioProcess>)>;
    fn active_turns(&self) -> bool;
}

pub(super) struct Launch {
    pub launcher: Arc<dyn StdioLauncher>,
    pub command: StdioCommand,
    pub process: Option<Box<dyn StdioProcess>>,
}

impl Launch {
    pub async fn start(&mut self) -> Result<DuplexStream> {
        let (io, process) = self.launcher.start(&self.command).await?;
        self.process = Some(process);
        Ok(io)
    }
    pub async fn stop(&mut self) -> Result<()> {
        if let Some(process) = &mut self.process {
            process.close().await?;
            self.process = None;
        }
        Ok(())
    }
}

struct State {
    launch: Launch,
    live: Option<RunningService<RoleClient, Handler>>,
}
impl State {
    async fn stop(&mut self) -> Result<()> {
        if let Some(mut service) = self.live.take() {
            let _ = service.close_with_timeout(Duration::from_secs(5)).await;
        }
        self.launch.stop().await
    }
}

pub(super) struct Local {
    handler: Handler,
    config: ServerConfig,
    schema: Vec<Tool>,
    state: RwLock<State>,
    last_use: std::sync::Mutex<Instant>,
}
impl std::fmt::Debug for Local {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Runtime stdio")
    }
}

pub(super) struct Lease<'a> {
    state: RwLockReadGuard<'a, State>,
    local: &'a Local,
}
impl Lease<'_> {
    pub fn peer(&self) -> &Peer<RoleClient> {
        self.state.live.as_ref().unwrap().peer()
    }
}
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        *self.local.last_use.lock().unwrap() = Instant::now();
    }
}

impl Local {
    pub fn new(
        launch: Launch,
        service: RunningService<RoleClient, Handler>,
        config: ServerConfig,
        tools: &[McpTool],
    ) -> Arc<Self> {
        let local = Arc::new(Self {
            handler: service.service().clone(),
            config,
            schema: tools.iter().map(|t| t.metadata.clone()).collect(),
            state: RwLock::new(State {
                launch,
                live: Some(service),
            }),
            last_use: std::sync::Mutex::new(Instant::now()),
        });
        let weak = Arc::downgrade(&local);
        let revoked = local.handler.revoked.clone();
        tokio::spawn(async move {
            const TTL: Duration = Duration::from_secs(60);
            loop {
                tokio::select! {
                    _ = revoked.cancelled() => {
                        if let Some(local) = weak.upgrade() {
                            let _ = local.stop().await;
                        }
                        break;
                    }
                    _ = tokio::time::sleep(TTL / 4) => {}
                }
                let Some(local) = weak.upgrade() else { break };
                let Ok(mut state) = local.state.try_write() else {
                    continue;
                };
                if state.live.is_none() {
                    continue;
                }
                if state.launch.launcher.active_turns() {
                    *local.last_use.lock().unwrap() = Instant::now();
                } else if local.last_use.lock().unwrap().elapsed() >= TTL
                    && state.stop().await.is_err()
                {
                    revoked.cancel();
                }
            }
        });
        local
    }

    pub async fn stop(&self) -> Result<()> {
        self.state.write().await.stop().await
    }

    async fn acquire(&self) -> Result<Lease<'_>> {
        let state = self.state.read().await;
        ensure!(
            !self.handler.revoked.is_cancelled(),
            "MCP connection generation revoked"
        );
        if state
            .live
            .as_ref()
            .is_some_and(|s| !s.peer().is_transport_closed())
        {
            return Ok(Lease { state, local: self });
        }
        drop(state);
        let mut state = self.state.write().await;
        ensure!(
            !self.handler.revoked.is_cancelled(),
            "MCP connection generation revoked"
        );
        if state
            .live
            .as_ref()
            .is_none_or(|s| s.peer().is_transport_closed())
        {
            state.stop().await?;
            let connect = async {
                let io = state.launch.start().await?;
                let service = self
                    .handler
                    .clone()
                    .serve_with_lifecycle(tokio::io::split(io), lifecycle())
                    .await
                    .map_err(|_| anyhow::anyhow!("MCP reinitialization failed"))?;
                let tools = discover(&self.handler.server, &self.config, &service).await?;
                if !tools.iter().map(|t| &t.metadata).eq(&self.schema) {
                    self.handler.changed.store(true, Ordering::Release);
                    bail!("MCP tool directory changed after idle");
                }
                Ok(service)
            };
            let result = tokio::select! {
                biased;
                _ = self.handler.revoked.cancelled() => Err(anyhow::anyhow!("MCP connection generation revoked")),
                result = tokio::time::timeout(Duration::from_millis(self.config.startup_timeout_ms), connect) => result.unwrap_or_else(|_| Err(anyhow::anyhow!("MCP reinitialization timed out"))),
            };
            if result.is_err() {
                state.stop().await?;
            }
            state.live = Some(result?);
        }
        Ok(Lease {
            state: state.downgrade(),
            local: self,
        })
    }
}

pub(super) async fn lease<'a>(
    local: &'a Option<Arc<Local>>,
    cancel: &CancellationToken,
) -> Result<Option<Lease<'a>>> {
    let Some(local) = local else { return Ok(None) };
    tokio::select! {
        biased;
        _ = cancel.cancelled() => bail!("MCP request cancelled"),
        result = local.acquire() => result.map(Some),
    }
}
