//! 部署 MCP 共用工具总量和命名空间。握手、分页和 schema 校验全部通过后才发布本代目录。
use super::*;
use std::{ffi::OsString, path::PathBuf, sync::OnceLock};

pub(super) struct DeploymentRegistry {
    base: tools::Registry,
    ready: OnceLock<tools::Registry>,
    pending: OnceLock<watch::Receiver<()>>,
}

impl From<tools::Registry> for DeploymentRegistry {
    fn from(base: tools::Registry) -> Self {
        Self {
            base,
            ready: OnceLock::new(),
            pending: OnceLock::new(),
        }
    }
}

impl std::ops::Deref for DeploymentRegistry {
    type Target = tools::Registry;

    fn deref(&self) -> &Self::Target {
        self.ready.get().unwrap_or(&self.base)
    }
}

impl Engine {
    /// 仅供服务在开放请求前调用。服务持有连接至 Engine 停机，沿用原有清理回执。
    pub fn prewarm_deployment_mcp(
        self: &Arc<Self>,
        env: BTreeMap<OsString, OsString>,
        base: PathBuf,
    ) -> anyhow::Result<tokio::task::JoinHandle<anyhow::Result<Option<areal_mcp::Connections>>>>
    {
        let (finished, pending) = watch::channel(());
        anyhow::ensure!(
            !self.extensions.mcp_servers.is_empty()
                && self.registry.mcp_generations().is_empty()
                && self.registry.pending.set(pending).is_ok(),
            "invalid deployment MCP startup"
        );
        let engine = self.clone();
        Ok(self.tasks.spawn(async move {
            let started = std::time::Instant::now();
            let connected = areal_mcp::Connections::connect(
                &engine.extensions.mcp_servers,
                &env,
                &base,
                engine.shutdown.clone(),
            )
            .await;
            drop(env);
            let mut cleanup = Ok(());
            let mut live = None;
            match connected {
                Ok(mut connections) => {
                    if let Ok(registry) = engine.registry.base.clone().with_mcp(connections.tools())
                    {
                        engine
                            .registry
                            .ready
                            .set(registry)
                            .unwrap_or_else(|_| unreachable!());
                        live = Some(connections);
                    } else {
                        cleanup = connections.shutdown().await;
                    }
                }
                Err(error)
                    if error
                        .chain()
                        .any(|cause| cause.is::<areal_mcp::CleanupUnconfirmed>()) =>
                {
                    cleanup = Err(areal_mcp::CleanupUnconfirmed.into());
                }
                Err(_) => {}
            }
            tracing::debug!(
                mcp_ms = started.elapsed().as_secs_f64() * 1000.,
                success = live.is_some(),
                "Core startup MCP"
            );
            if live.is_none() && !engine.is_closed() {
                tracing::error!("Core execution unavailable: phase=mcp");
                engine.disable_execution();
                engine
                    .set_configuration_status(json!({
                        "restartRequired":true, "pendingApply":false,
                        "error":"MCP configuration is unavailable; history remains readable",
                        "modelRevision":"", "readReady":true, "executionReady":false
                    }))
                    .await;
            }
            drop(finished);
            cleanup?;
            Ok(live)
        }))
    }

    pub async fn wait_for_deployment_mcp(&self) -> Result<()> {
        let Some(pending) = self.registry.pending.get() else {
            return Ok(());
        };
        if self.registry.ready.get().is_none() {
            // 只等同一启动任务结束。每个服务的连接及分页共用其 startupTimeoutMs，取消单个请求不能取消共享任务。
            let mut pending = pending.clone();
            tokio::select! {
                _ = self.shutdown.cancelled() => return Err(Error::Closed),
                _ = pending.changed() => {}
            }
            if self.registry.ready.get().is_none() {
                return Err(Error::Invalid(
                    "EXECUTION_CONFIGURATION_UNAVAILABLE: MCP startup failed".into(),
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
