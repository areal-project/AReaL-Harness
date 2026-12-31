//! ACP v1（Agent Client Protocol）stdio JSON-RPC 2.0 服务端入口。
mod backend;
pub(crate) mod history;
pub mod protocol;
mod server;
mod session_ops;
pub mod setup;
#[cfg(test)]
mod tests;

use anyhow::Result;
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, Default, clap::ValueEnum, PartialEq, Eq)]
pub enum ApprovalMode {
    #[default]
    Ask,
    Allow,
    Reject,
}

#[derive(clap::Args, Clone, Default)]
pub struct Options {
    /// 每次启动附加到会话的系统指令文件（不污染工作区文件）。
    #[arg(long)]
    pub append_system_prompt_file: Option<PathBuf>,
    /// 隔离会话与状态目录，避免在默认 ~/.areal 中留下历史记录。
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// 指定配置文件路径，默认读取 AREAL_HARNESS_HOME/config.toml。
    #[arg(long)]
    pub config: Option<PathBuf>,
    /// 覆盖默认权限模式（例如 ASK_PERMISSIONS 或 YOLO）。
    #[arg(long)]
    pub permissions: Option<String>,
    /// 审批请求默认交给客户端。allow 逐次批准，reject 本地拒绝。更高模式需同时显式指定 --permissions YOLO。
    #[arg(long, value_enum, default_value = "ask")]
    pub approval_mode: ApprovalMode,
    /// 仅允许指定的受信程序直调读取任务凭据。每个任务进程独占数据目录。
    #[arg(long, requires = "data_dir")]
    pub task_credential_command: Vec<PathBuf>,
    /// 在终端配置模型，然后退出。
    #[arg(long)]
    pub setup: bool,
    /// 关闭自动会话命名请求，保留历史与恢复能力。
    #[arg(long)]
    pub no_session_name: bool,
}

pub async fn run(mut options: Options) -> Result<()> {
    // 握手、会话索引与私有 Host 共用启动时解析的根目录。握手不创建目录，内部路径仍由各自的所有者校验。
    if let Some(dir) = &mut options.data_dir {
        *dir = areal_local_service::storage::canonical_pending(dir)?;
    }
    // 显式配置相对启动目录解析，与各会话的工作区无关。
    if let Some(path) = &mut options.config {
        *path = std::path::absolute(&*path)?;
    }
    if options.setup {
        return setup::run(
            setup::Options {
                config: options.config,
                ..Default::default()
            },
            options.data_dir.map(|dir| dir.join("host-home")),
        )
        .await;
    }
    server::serve_stdio(options).await
}
