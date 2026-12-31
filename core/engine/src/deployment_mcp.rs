//! 部署 MCP 共用工具总量和命名空间。握手、分页和 schema 校验全部通过后才发布本代目录。
use super::*;
use std::{ffi::OsString, path::PathBuf, sync::OnceLock};

pub(super) struct DeploymentRegistry {
    base: tools::Registry,
    ready: OnceLock<tools::Registry>,
    pending: OnceLock<watch::Receiver<()>>,
}

impl DeploymentRegistry {
    pub(super) fn deferred_tools_published(&self) -> bool {
        self.ready
            .get()
            .is_some_and(|registry| !registry.mcp_generations().is_empty())
    }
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
            let connected = areal_mcp::Connections::connect_with_options(
                &engine.extensions.mcp_servers,
                &areal_mcp::ConnectionOptions {
                    stdio: engine.extension_stdio(),
                    ..Default::default()
                },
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
                    let publish = async {
                        let registry =
                            engine.registry.base.clone().with_mcp(connections.tools())?;
                        match engine.refresh_plugins_with_registry(&registry).await {
                            Err(Error::Conflict) => {
                                engine.refresh_plugins_with_registry(&registry).await?
                            }
                            result => result?,
                        }
                        engine
                            .registry
                            .ready
                            .set(registry)
                            .unwrap_or_else(|_| unreachable!());
                        Ok::<_, anyhow::Error>(())
                    }
                    .await;
                    match publish {
                        Ok(()) => live = Some(connections),
                        Err(error) => {
                            tracing::error!(%error, "deployment MCP publication failed");
                            cleanup = connections.shutdown().await;
                        }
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
                let mut status = engine.model_configuration_status();
                status["restartRequired"] = json!(true);
                status["pendingApply"] = json!(false);
                status["error"] =
                    json!("MCP configuration is unavailable; history remains readable");
                status["readReady"] = json!(true);
                status["executionReady"] = json!(false);
                engine.set_configuration_status(status).await;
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

#[cfg(all(test, unix))]
#[path = "../tests/mcp_runtime_sandbox.rs"]
mod runtime_sandbox;
