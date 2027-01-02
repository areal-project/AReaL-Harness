//! User configuration. All process context is supplied by the caller.
pub mod cloud;
mod file;
pub mod headers;
pub mod models;
pub mod proxy;
mod resolve;
pub mod skills;
pub mod tool_presentation;
mod trajectory;
mod trajectory_control;

use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, ffi::OsString, fmt, net::SocketAddr, path::PathBuf};

pub use resolve::{
    config_home, is_config_environment_name, load_config, load_config_structure,
    load_management_config, load_read_config, load_service_config,
};
pub use trajectory::TrajectoryConfig;
pub use trajectory_control::set_trajectory_enabled;

/// 可信工具宿主继承连接所需的代理变量；不借此透传模型凭据或其他宿主环境。
pub const PROXY_ENV_VARS: [&str; 8] = [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
];

pub fn valid_soft_context_budget(
    trigger: usize,
    target: usize,
    input_limit: Option<usize>,
) -> bool {
    trigger == 0
        || (target > 0 && target < trigger && input_limit.is_none_or(|limit| trigger < limit))
}

/// Additional certificate roots for trusted network clients.
pub const TLS_ENV_VARS: [&str; 6] = [
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "GIT_SSL_CAINFO",
];

/// Contains secrets: deliberately does not implement Debug or Serialize.
#[derive(Clone, Default)]
pub struct ConfigInputs {
    pub cwd: PathBuf,
    pub homedir: Option<PathBuf>,
    pub env: BTreeMap<OsString, OsString>,
    pub config_file: Option<PathBuf>,
    pub overrides: ConfigOverrides,
}

/// 配置状态与启动装配共用凭据规则；密钥仅在可信调用方内解析。
pub fn credential_value<'a>(env: &'a BTreeMap<OsString, OsString>, name: &str) -> Option<&'a str> {
    env.get(std::ffi::OsStr::new(name))
        .and_then(|value| value.to_str())
        .filter(|value| {
            !value.trim().is_empty() && value.bytes().all(|byte| (0x20..=0x7e).contains(&byte))
        })
}

/// Only explicit CLI values belong here. Text is validated without echoing it.
#[derive(Clone, Default)]
pub struct ConfigOverrides {
    pub permissions: Option<String>,
    pub listen: Option<String>,
    pub data_dir: Option<PathBuf>,
    pub model: Option<String>,
    pub model_provider: Option<String>,
    pub model_endpoint: Option<String>,
    pub model_protocol: Option<String>,
    pub api_key_env: Option<String>,
    pub model_concurrency: Option<String>,
    pub max_threads: Option<String>,
    pub max_active_turns: Option<String>,
    pub max_children_per_turn: Option<String>,
    pub max_agent_depth: Option<String>,
    pub log_filter: Option<String>,
}

/// 目录与加载策略可重建；SQLite 按需模式只持久化元数据，运行时沿内存排序目录查询。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionCatalog {
    Memory,
    Sqlite,
    #[serde(rename = "memory-lazy")]
    MemoryLazy,
    #[default]
    #[serde(rename = "sqlite-lazy")]
    SqliteLazy,
}

impl SessionCatalog {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Memory => "memory",
            Self::Sqlite => "sqlite",
            Self::MemoryLazy => "memory-lazy",
            Self::SqliteLazy => "sqlite-lazy",
        }
    }

    pub fn is_lazy(self) -> bool {
        matches!(self, Self::MemoryLazy | Self::SqliteLazy)
    }

    pub fn is_sqlite(self) -> bool {
        matches!(self, Self::Sqlite | Self::SqliteLazy)
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum PermissionMode {
    #[default]
    #[serde(rename = "YOLO", alias = "yolo")]
    Yolo,
    #[serde(rename = "ASK_PERMISSIONS", alias = "ask_permissions")]
    AskPermissions,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PermissionReviewFailurePolicy {
    #[default]
    Ask,
    Deny,
}

/// 分析职责与执行权限分开；继承模式只由可信部署显式选择。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InspectionPermissions {
    #[default]
    ReadOnly,
    Inherit,
}

/// 持续恢复与有限恢复分开；显式 watchdog_disable 仍可完全关闭 Core 恢复。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NetworkRetryMode {
    #[default]
    Persistent,
    Bounded,
}

impl NetworkRetryMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Persistent => "persistent",
            Self::Bounded => "bounded",
        }
    }
}

impl InspectionPermissions {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::Inherit => "inherit",
        }
    }
}

impl PermissionMode {
    pub const fn requires_approval(self) -> bool {
        matches!(self, Self::AskPermissions)
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PermissionConfig {
    pub mode: PermissionMode,
    #[serde(default)]
    pub allow: Vec<String>,
    #[serde(default)]
    pub ask: Vec<String>,
    #[serde(default)]
    pub deny: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ConfigSource {
    Default,
    File {
        path: PathBuf,
        line: usize,
        column: usize,
    },
    Env {
        name: String,
    },
    Cli {
        flag: String,
    },
}

impl fmt::Display for ConfigSource {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Default => write!(f, "default"),
            Self::File { path, line, column } => write!(f, "{}:{line}:{column}", path.display()),
            Self::Env { name } => write!(f, "env {name}"),
            Self::Cli { flag } => write!(f, "CLI {flag}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigErrorKind {
    Io,
    Parse,
    UnknownField,
    UnsupportedVersion,
    InvalidValue,
    MissingValue,
    Conflict,
}

#[derive(Debug)]
pub struct ConfigError {
    pub kind: ConfigErrorKind,
    pub field: String,
    pub source: ConfigSource,
    pub message: &'static str,
}

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "{:?}: {} ({}): {}",
            self.kind, self.field, self.source, self.message
        )
    }
}
impl std::error::Error for ConfigError {}
pub type Result<T> = std::result::Result<T, ConfigError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModelProtocolConfig {
    ChatCompletions,
    Responses,
}

/// 历史思考的模型输入投影；不改变本轮生成、存档或训练 loss。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HistoryThinking {
    #[default]
    Preserve,
    Omit,
}
impl HistoryThinking {
    fn from_chat_replay(enabled: bool) -> Self {
        if enabled { Self::Preserve } else { Self::Omit }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Preserve => "preserve",
            Self::Omit => "omit",
        }
    }
}

// Raw endpoint/filter values may contain private query data: use diagnostic().
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SelectedModelConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<models::ModelCapabilities>,
    pub provider: String,
    pub name: String,
    pub endpoint: String,
    pub protocol: ModelProtocolConfig,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_header: Option<models::ApiKeyHeader>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_version: Option<String>,
    pub api_key_env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id_env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id_header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers_env: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, String>,
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_preserve_prefix: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_quoted_retry: Option<bool>,
    #[serde(default)]
    pub history_thinking: HistoryThinking,
    pub reasoning_summary: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub responses_websocket: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub responses_prompt_cache: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub chat_prompt_cache: bool,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub top_k: Option<i64>,
    pub min_p: Option<f64>,
    pub presence_penalty: Option<f64>,
    pub repetition_penalty: Option<f64>,
    pub max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window_tokens: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reported_context_window_tokens: Option<usize>,
    #[serde(default = "default_request_bytes")]
    pub max_request_bytes: usize,
    pub max_retries: usize,
}

fn default_request_bytes() -> usize {
    16 * 1024 * 1024
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl SelectedModelConfig {
    /// 导入已校验摘要的归档；原始字节和 revision 仍由归档所有者保留。
    pub fn import_archive(encoded: &str) -> anyhow::Result<Self> {
        let mut value: serde_json::Value = serde_json::from_str(encoded)?;
        if let Some(object) = value.as_object_mut()
            && let Some(previous) = object.remove("replay_chat_reasoning_content")
        {
            anyhow::ensure!(
                !object.contains_key("history_thinking"),
                "conflicting history thinking options in model archive"
            );
            if !previous.is_null() {
                let enabled = previous.as_bool().ok_or_else(|| {
                    anyhow::anyhow!("archived replay_chat_reasoning_content must be boolean")
                })?;
                object.insert(
                    "history_thinking".into(),
                    serde_json::to_value(HistoryThinking::from_chat_replay(enabled))?,
                );
            }
        }
        Ok(serde_json::from_value(value)?)
    }

    /// 只比较配置和凭据引用；密钥值不进入登记或历史。
    pub fn fingerprint(&self) -> String {
        use sha2::{Digest, Sha256};
        format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(self).expect("model config"))
        )
    }

    pub fn credential(&self, inputs: &ConfigInputs) -> Result<Option<String>> {
        self.api_key_env
            .as_ref()
            .map(|name| {
                credential_value(&inputs.env, name)
                    .map(str::to_owned)
                    .ok_or_else(|| ConfigError {
                        kind: ConfigErrorKind::MissingValue,
                        field: format!("model.providers.{}.api_key_env", self.provider),
                        source: ConfigSource::Env { name: name.clone() },
                        message: "credential must be set to a nonempty HTTP header value",
                    })
            })
            .transpose()
    }

    /// 合并静态配置与运行时环境变量中的会话亲和标识及自定义头部；环境变量异常仅产生脱敏告警。
    pub fn transport_headers(
        &self,
        env: &BTreeMap<OsString, OsString>,
    ) -> headers::ResolvedTransportHeaders {
        headers::resolve_transport_headers(self, env)
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct GoalConfig {
    pub max_turns: u64,
    pub max_active_seconds: u64,
    pub max_unreported_turns: u64,
    pub turn_model_rounds: usize,
}

pub struct ResolvedCoreConfig {
    pub session_catalog: SessionCatalog,
    pub inspection_permissions: InspectionPermissions,
    pub trajectory: TrajectoryConfig,
    pub model_catalog: Vec<models::ProviderConfig>,
    pub model_catalog_managed: bool,
    pub permissions: PermissionConfig,
    pub goals: GoalConfig,
    pub home: PathBuf,
    pub config_file: Option<PathBuf>,
    pub listen: SocketAddr,
    pub data_dir: PathBuf,
    pub tool_extensions_file: Option<PathBuf>,
    pub tool_presentation: tool_presentation::ToolPresentation,
    pub model: SelectedModelConfig,
    pub model_concurrency: usize,
    pub max_threads: usize,
    pub max_active_turns: usize,
    pub max_side_turns_per_source: usize,
    pub max_side_turns_per_deployment: usize,
    pub max_side_model_rounds: usize,
    pub max_side_tool_calls: usize,
    pub max_side_turn_seconds: u64,
    pub max_children_per_turn: usize,
    pub max_agent_depth: usize,
    pub model_request_timeout_seconds: u64,
    pub stream_idle_timeout_seconds: u64,
    pub max_history_bytes: usize,
    pub max_output_bytes: usize,
    pub max_tool_calls: usize,
    pub max_response_tool_calls: usize,
    pub max_response_bytes: usize,
    pub max_tool_buffer_bytes: usize,
    pub context_window_bytes: usize,
    pub context_compaction_enabled: bool,
    pub permission_review_model: Option<models::ModelRef>,
    pub permission_review_failure_policy: PermissionReviewFailurePolicy,
    pub context_auto_compaction: bool,
    pub context_recent_tokens: usize,
    pub context_window_tokens: usize,
    pub context_target_tokens: usize,
    pub context_soft_trigger_tokens: usize,
    pub context_soft_target_tokens: usize,
    pub context_output_reserve_tokens: usize,
    pub context_recent_bytes: usize,
    pub context_observation_tokens: usize,
    pub context_reference_tokens: usize,
    pub max_repeated_tool_failures: usize,
    pub command_stdin_closed: bool,
    pub max_empty_completion_retries: usize,
    pub max_completion_retries: usize,
    pub max_goal_report_rounds: usize,
    pub goal_recover_unknown_model_usage: bool,
    pub watchdog_disable: bool,
    pub network_retry_mode: NetworkRetryMode,
    pub log_filter: String,
    pub sources: BTreeMap<String, ConfigSource>,
    pub warnings: Vec<String>,
}

impl ResolvedCoreConfig {
    /// Resolve the credential separately, from the same environment snapshot.
    pub fn credential(&self, inputs: &ConfigInputs) -> Result<Option<String>> {
        self.model.credential(inputs)
    }

    /// Redacted, stable JSON shared by local diagnostics and the launcher.
    pub fn diagnostic(&self, sources: bool) -> serde_json::Value {
        // 管理模式允许尚未配置模型，此时没有可解析的 endpoint。
        let endpoint = if self.model.endpoint.is_empty() {
            String::new()
        } else {
            let mut endpoint = url::Url::parse(&self.model.endpoint).expect("validated endpoint");
            endpoint.set_query(None);
            endpoint.set_fragment(None);
            endpoint.to_string()
        };
        let mut result = serde_json::json!({
            "delegation": {"inspection_permissions":self.inspection_permissions},
            "trajectory": self.trajectory.diagnostic(),
            "permissions": self.permissions,
            "goals": self.goals,
            "home": self.home, "config_file": self.config_file,
            "server": { "listen": self.listen, "data_dir": self.data_dir },
            "tools": { "extensions_file": self.tool_extensions_file },
            "model": { "provider": self.model.provider, "name": self.model.name,
                "endpoint": endpoint.as_str(), "protocol": self.model.protocol,
                "api_key_env": self.model.api_key_env, "reasoning_effort": self.model.reasoning_effort, "service_tier": self.model.service_tier, "summary_reasoning_effort":self.model.summary_reasoning_effort,"summary_max_output_tokens":self.model.summary_max_output_tokens,"summary_preserve_prefix":self.model.summary_preserve_prefix,"summary_quoted_retry":self.model.summary_quoted_retry,
                "history_thinking": self.model.history_thinking,
                "reasoning_summary": self.model.reasoning_summary,
                "responses_websocket": self.model.responses_websocket,
                "responses_prompt_cache": self.model.responses_prompt_cache,
                "temperature": self.model.temperature,
                "top_p": self.model.top_p,
                "top_k": self.model.top_k,
                "min_p": self.model.min_p,
                "presence_penalty": self.model.presence_penalty,
                "repetition_penalty": self.model.repetition_penalty,
                "max_output_tokens": self.model.max_output_tokens, "context_window_tokens": self.model.context_window_tokens, "reported_context_window_tokens": self.model.reported_context_window_tokens, "max_request_bytes": self.model.max_request_bytes, "max_retries": self.model.max_retries },
            "budget": {"max_history_bytes":self.max_history_bytes,"max_output_bytes":self.max_output_bytes,"max_tool_calls":self.max_tool_calls},
            "resources": {"model_concurrency":self.model_concurrency,"max_threads":self.max_threads,"max_active_turns":self.max_active_turns,"max_children_per_turn":self.max_children_per_turn,"max_agent_depth":self.max_agent_depth,"max_response_tool_calls":self.max_response_tool_calls,"max_response_bytes":self.max_response_bytes,"max_tool_buffer_bytes":self.max_tool_buffer_bytes},
            "network": {"stream_idle_timeout_seconds":self.stream_idle_timeout_seconds,"retry_mode":self.network_retry_mode.as_str()},
            "context": {"mode":if !self.context_compaction_enabled {"disabled"} else if self.context_auto_compaction {"auto"} else {"manual"},"recent_tokens":self.context_recent_tokens,"target_tokens":self.context_target_tokens,"output_reserve_tokens":self.context_output_reserve_tokens},
            "limits": { "max_active_turns": self.max_active_turns, "max_side_turns_per_source": self.max_side_turns_per_source, "max_side_turns_per_deployment": self.max_side_turns_per_deployment, "max_side_model_rounds": self.max_side_model_rounds, "max_side_tool_calls": self.max_side_tool_calls, "max_side_turn_seconds": self.max_side_turn_seconds, "max_children_per_turn": self.max_children_per_turn, "max_agent_depth": self.max_agent_depth, "model_concurrency": self.model_concurrency, "max_threads": self.max_threads,
                "stream_idle_timeout_seconds": self.stream_idle_timeout_seconds,
                "max_history_bytes": self.max_history_bytes, "max_output_bytes": self.max_output_bytes, "max_tool_calls": self.max_tool_calls, "max_response_tool_calls": self.max_response_tool_calls, "max_response_bytes": self.max_response_bytes, "max_tool_buffer_bytes": self.max_tool_buffer_bytes,
                "context_window_bytes": self.context_window_bytes, "context_compaction_enabled": self.context_compaction_enabled, "context_mode": if !self.context_compaction_enabled { "disabled" } else if self.context_auto_compaction { "auto" } else { "manual" }, "context_recent_tokens": self.context_recent_tokens, "context_window_tokens":self.context_window_tokens,"context_target_tokens":self.context_target_tokens, "context_output_reserve_tokens":self.context_output_reserve_tokens, "context_recent_bytes": self.context_recent_bytes,
                "max_completion_retries": self.max_completion_retries, "watchdog_disable": self.watchdog_disable },
            "logging": { "filter": self.log_filter },
        });
        result["model"]["chat_prompt_cache"] = self.model.chat_prompt_cache.into();
        if self.model.session_id.is_some() {
            result["model"]["session_id_configured"] = serde_json::json!(true);
        }
        if let Some(env_name) = &self.model.session_id_env {
            result["model"]["session_id_env"] = serde_json::json!(env_name);
        }
        if let Some(header_name) = &self.model.session_id_header {
            result["model"]["session_id_header"] = serde_json::json!(header_name);
        }
        if let Some(env_name) = &self.model.headers_env {
            result["model"]["headers_env"] = serde_json::json!(env_name);
        }
        if !self.model.headers.is_empty() {
            // 仅报告自定义头部名称，防止私有路由凭据随诊断泄露。
            let names: Vec<&str> = self.model.headers.keys().map(String::as_str).collect();
            result["model"]["custom_header_names"] = serde_json::json!(names);
        }
        result["permission_review"] = serde_json::json!({"model":self.permission_review_model,"failure_policy":self.permission_review_failure_policy});
        result["network"]["model_request_timeout_seconds"] =
            serde_json::json!(self.model_request_timeout_seconds);
        result["limits"]["model_request_timeout_seconds"] =
            serde_json::json!(self.model_request_timeout_seconds);
        result["context"]["soft_trigger_tokens"] = self.context_soft_trigger_tokens.into();
        result["context"]["soft_target_tokens"] = self.context_soft_target_tokens.into();
        result["limits"]["context_soft_trigger_tokens"] = self.context_soft_trigger_tokens.into();
        result["limits"]["context_soft_target_tokens"] = self.context_soft_target_tokens.into();
        result["context"]["reference_tokens"] = serde_json::json!(self.context_reference_tokens);
        result["limits"]["context_reference_tokens"] =
            serde_json::json!(self.context_reference_tokens);
        result["limits"]["max_repeated_tool_failures"] =
            serde_json::json!(self.max_repeated_tool_failures);
        result["limits"]["command_stdin_closed"] = serde_json::json!(self.command_stdin_closed);
        result["context"]["observation_tokens"] =
            serde_json::json!(self.context_observation_tokens);
        result["storage"] = serde_json::json!({"session_catalog":self.session_catalog});
        result["limits"]["context_observation_tokens"] =
            serde_json::json!(self.context_observation_tokens);
        result["limits"]["max_empty_completion_retries"] =
            serde_json::json!(self.max_empty_completion_retries);
        result["limits"]["max_goal_report_rounds"] = serde_json::json!(self.max_goal_report_rounds);
        result["limits"]["goal_recover_unknown_model_usage"] =
            serde_json::json!(self.goal_recover_unknown_model_usage);
        if self.tool_presentation != tool_presentation::ToolPresentation::default() {
            result["tools"]["presentation"] = serde_json::json!(self.tool_presentation);
        }
        if sources {
            result["sources"] = serde_json::json!(self.sources);
        }
        result
    }
}

pub(crate) fn error(
    kind: ConfigErrorKind,
    field: &str,
    source: &ConfigSource,
    message: &'static str,
) -> ConfigError {
    ConfigError {
        kind,
        field: field.into(),
        source: source.clone(),
        message,
    }
}
