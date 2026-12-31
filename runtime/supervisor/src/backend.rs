use areal_runtime_protocol::{OutputStream, Result};
use async_trait::async_trait;
use std::{collections::BTreeMap, path::PathBuf};
use tokio::sync::mpsc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScopeAccess {
    Restricted,
    Unrestricted,
}

#[derive(Clone, Debug, Default)]
pub struct ControlMask {
    pub denied: Vec<PathBuf>,
    pub plugin_dirs: Vec<PathBuf>,
}

/// 只由已通过准入的 Supervisor 构造，执行后端不能接收公开请求中的 sandbox 对象。
#[derive(Clone, Debug)]
pub struct Execution {
    pub process_id: String,
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub read_roots: Vec<PathBuf>,
    pub write_roots: Vec<PathBuf>,
    /// 可信部署固定的只读输入，所有子 Scope 和 full-access 命令都必须保护。
    pub read_only_paths: Vec<PathBuf>,
    pub control_mask: ControlMask,
    /// Scope 的部署授权；操作级只读不能覆盖这里记录的未收窄授权。
    pub scope_access: ScopeAccess,
    /// Fixed deployment helper, never supplied through the public process API.
    pub trusted_executable: Option<PathBuf>,
    /// 允许命令的子进程执行这些精确文件，不授予其目录内容读取权。
    pub builtin_executables: Vec<PathBuf>,
    /// 可信部署已接入的软件与动态库，只读执行，不由公开进程请求指定。
    pub toolchain_roots: Vec<PathBuf>,
    pub tty: bool,
    pub pipe_stdin: bool,
    pub detach: bool,
    pub network: areal_runtime_protocol::NetworkRequest,
}

#[derive(Debug)]
pub enum Event {
    Output(OutputStream, Vec<u8>),
    /// 后端不能确认执行或清理；保留原因，不以正常退出回执代替。
    Failed {
        error: areal_runtime_protocol::Error,
        cleanup_confirmed: bool,
    },
    Exited {
        exit_code: Option<i32>,
        signal: Option<i32>,
        sandbox_denied: bool,
        background_descendants_signalled: bool,
    },
    Closed,
}

/// start 的明确拒绝返回普通错误；UNAVAILABLE / CLEANUP_FAILED 表示执行事实未知。
#[async_trait]
pub trait Backend: Send + Sync {
    /// 标识实际执行端的 OS 策略；测试/嵌入后端默认不宣称隔离能力。
    fn sandbox_profile(&self) -> &'static str {
        "unverified"
    }
    /// False unless restricted filesystem and network Scopes are enforced by the backend.
    fn restricted_scope_isolation(&self) -> bool {
        false
    }
    /// 检查收窄后的执行路径；不得启动任务程序或把不可用隔离降级为宿主执行。
    fn check_scope(&self, _access: ScopeAccess, _has_read_only_paths: bool) -> Result<()> {
        Ok(())
    }
    fn supports_input(&self) -> bool {
        false
    }
    async fn write(&self, _process_id: &str, _write_id: &str, _bytes: &[u8]) -> Result<()> {
        Err(areal_runtime_protocol::Error::new(
            areal_runtime_protocol::ErrorCode::Unsupported,
            "backend does not support process input",
        ))
    }
    fn supports_terminal_control(&self) -> bool {
        false
    }
    async fn resize(&self, _process_id: &str, _cols: u16, _rows: u16) -> Result<()> {
        Err(areal_runtime_protocol::Error::new(
            areal_runtime_protocol::ErrorCode::Unsupported,
            "backend does not support PTY resize",
        ))
    }
    async fn close_stdin(&self, _process_id: &str) -> Result<()> {
        Err(areal_runtime_protocol::Error::new(
            areal_runtime_protocol::ErrorCode::Unsupported,
            "backend does not support closing stdin",
        ))
    }
    async fn start(&self, execution: Execution) -> Result<mpsc::Receiver<Event>>;
    async fn terminate(&self, process_id: &str) -> Result<()>;
    async fn shutdown(&self) -> Result<()>;
}
