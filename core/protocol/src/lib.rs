pub mod blob;
pub mod context;
pub mod delegation;
pub mod delta;
pub mod goals;
pub use areal_host_protocol as host;
pub mod local;
pub mod plugin_runtime;
pub mod service;
pub mod submissions;
pub mod tasks;
pub mod work;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub mod desktop;

pub const CODEX_PROTOCOL_VERSION: &str = "0.145.0";
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
/// Responses 的项与稀疏段共享结构预算；每个字符串槽按 64 位表示至少预留 24 字节。
pub const RESPONSE_STRUCTURE_BYTES: usize = 4 * 1024 * 1024;
pub const REASONING_PART_SLOT_BYTES: usize = 24;
pub const MAX_REASONING_PARTS: usize = RESPONSE_STRUCTURE_BYTES / REASONING_PART_SLOT_BYTES;
/// 工具的文本/结构化原文接收上限；模型可见页仍单独限制为 16 KiB。
pub const MAX_TOOL_RESULT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_REGISTERED_TOOLS: usize = 512;
pub const MAX_TOOL_DESCRIPTION_BYTES: usize = 8192;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReviewComment {
    pub id: String,
    pub path: String,
    pub root: String,
    pub scope: String,
    #[serde(rename = "ref")]
    pub ref_name: String,
    pub token: String,
    pub head: String,
    pub base: String,
    pub side: String,
    pub start: u32,
    pub end: u32,
    pub snippet: String,
    pub body: String,
}

impl ReviewComment {
    pub fn model_text(&self) -> String {
        format!(
            "审查反馈：{}\n\n位置：{}/{}\n{}第 {}{} 行\n原始代码：\n{}\n\n比较范围：{}（{}）\n基准版本：{}\n当前版本：{}\n审查版本：{}\n以上代码来自采集时的版本，请核对当前文件再修改。",
            self.body,
            self.root,
            self.path,
            if self.side == "additions" {
                "新版"
            } else {
                "旧版"
            },
            self.start,
            if self.end == self.start {
                String::new()
            } else {
                format!("–{}", self.end)
            },
            self.snippet,
            self.scope,
            self.ref_name,
            self.base,
            self.head,
            self.token,
        )
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum ContextPart {
    ReviewComment { comment: ReviewComment },
}

impl ContextPart {
    pub fn model_text(&self) -> String {
        match self {
            Self::ReviewComment { comment } => comment.model_text(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum TurnStatus {
    InProgress,
    Completed,
    Interrupted,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum TurnInterruption {
    UserPause,
    CoreRecovery,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TurnError {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<TurnOutcome>,
}

/// 终止原因由错误产生方提供；客户端不得从 message 反推分类。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TurnOutcome {
    pub code: String,
    pub class: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

/// 只把可公开的原因标识写进遥测和命令行；未知值留在原回执，不透传任意文本。
pub fn diagnostic_turn_reason(value: &Value) -> Option<&str> {
    let reason = value.as_str()?;
    matches!(
        reason,
        "stop_requested"
            | "managed_stop_requested"
            | "goal_pause_requested"
            | "server_drain_requested"
            | "task_worker_stop_requested"
            | "side_close_requested"
            | "scheduled_approval_expired"
            | "parent_cancellation_observed"
            | "stop_persistence_failed"
            | "core_shutdown_observed"
            | "cancellation_origin_unknown"
            | "unfinished_turn_on_recovery"
            | "response_timeout"
            | "provider_length_stop"
            | "empty_completion"
            | "invalid_tool_arguments"
            | "pending_verification"
            | "unknown_process_outcome"
            | "unknown_tool_outcome"
            | "unknown_hook_outcome"
            | "persist_failed"
            | "transport"
            | "rate_limited"
            | "unavailable"
            | "incomplete_stream"
            | "http_error"
            | "request_body_too_large"
            | "model_round_limit"
            | "final_handoff_requested_tools"
            | "report_phase_exhausted"
            | "report_tool_unavailable"
            | "unexpected_report_tool"
            | "unclassified"
            | "managed_process_cleanup_unconfirmed"
            | "workgroup_cleanup_unconfirmed"
            | "runtime_scope_cleanup_unconfirmed"
            | "child_cleanup_unconfirmed"
            | "goal_ledger_persist_failed"
            | "goal_dependency_failed"
            | "turn_execution_panicked"
    )
    .then_some(reason)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Input {
    Text {
        text: String,
        #[serde(default, rename = "text_elements")]
        text_elements: Vec<Value>,
        /// Original MCP attachment metadata for user history; excluded from model projection.
        #[serde(
            default,
            rename = "mcpContent",
            skip_serializing_if = "Option::is_none"
        )]
        mcp_content: Option<Value>,
        /// Structured context parts; rendered into model text only at the model boundary.
        #[serde(
            default,
            rename = "contextParts",
            skip_serializing_if = "Option::is_none"
        )]
        context_parts: Option<Vec<ContextPart>>,
    },
    Image {
        url: String,
        #[serde(default)]
        detail: Option<ImageDetail>,
    },
    LocalImage {
        path: String,
        #[serde(default)]
        detail: Option<ImageDetail>,
    },
    Audio {
        url: String,
    },
    LocalAudio {
        path: String,
    },
    File {
        url: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        mime_type: Option<String>,
    },
}

impl Input {
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text {
            text: text.into(),
            text_elements: Vec::new(),
            mcp_content: None,
            context_parts: None,
        }
    }

    pub fn with_context_parts(self, parts: Vec<ContextPart>) -> Self {
        match self {
            Self::Text {
                text,
                text_elements,
                mcp_content,
                ..
            } => Self::Text {
                text,
                text_elements,
                mcp_content,
                context_parts: Some(parts),
            },
            other => other,
        }
    }

    pub fn model_text(&self) -> String {
        match self {
            Self::Text {
                text,
                context_parts: Some(parts),
                ..
            } if !parts.is_empty() => {
                let comments = parts
                    .iter()
                    .map(ContextPart::model_text)
                    .collect::<Vec<_>>()
                    .join("\n\n");
                if text.is_empty() {
                    comments
                } else {
                    format!("{text}\n\n{comments}")
                }
            }
            _ => self.as_text().to_owned(),
        }
    }
    pub fn mcp_text(content: Value) -> Result<Self, String> {
        let text = mcp_content_text(&content)?;
        Ok(Self::Text {
            text,
            text_elements: Vec::new(),
            mcp_content: Some(content),
            context_parts: None,
        })
    }
    pub fn validate_mcp_content(&self) -> Result<(), String> {
        if let Self::Text {
            text,
            mcp_content: Some(content),
            ..
        } = self
            && mcp_content_text(content)? != *text
        {
            return Err("MCP content projection mismatch".into());
        }
        Ok(())
    }
    pub fn as_text(&self) -> &str {
        match self {
            Self::Text { text, .. } => text,
            _ => "",
        }
    }
    pub fn modality(&self) -> Modality {
        match self {
            Self::Text { .. } => Modality::Text,
            Self::Image { .. } | Self::LocalImage { .. } => Modality::Image,
            Self::Audio { .. } | Self::LocalAudio { .. } => Modality::Audio,
            Self::File { .. } => Modality::File,
        }
    }
}

/// MCP attachments are data. Only text/resources are translated; metadata never reaches models.
pub fn mcp_content_text(content: &Value) -> Result<String, String> {
    if serde_json::to_vec(content)
        .map_err(|_| "invalid MCP content")?
        .len()
        > 65536
    {
        return Err("MCP content exceeds 64 KiB".into());
    }
    let object = content.as_object().ok_or("MCP content must be an object")?;
    fn clean(value: &Value) -> Value {
        match value {
            Value::Object(v) => Value::Object(
                v.iter()
                    .filter(|(k, _)| *k != "_meta")
                    .map(|(k, v)| (k.clone(), clean(v)))
                    .collect(),
            ),
            Value::Array(v) => Value::Array(v.iter().map(clean).collect()),
            v => v.clone(),
        }
    }
    let kind = object
        .get("type")
        .and_then(Value::as_str)
        .ok_or("MCP content type is required")?;
    match kind {
        "text" => content["text"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "MCP text is required".into()),
        "resource_link" => {
            if !content["uri"]
                .as_str()
                .is_some_and(|s| !s.is_empty() && s.len() <= 8192 && !s.contains('\0'))
                || !content["name"].is_string()
            {
                return Err("invalid MCP resource link".into());
            }
            Ok(clean(content).to_string())
        }
        "resource" => {
            let resource = &content["resource"];
            if !resource.is_object()
                || !resource["uri"].is_string()
                || !(resource["text"].is_string() || resource["blob"].is_string())
            {
                return Err("invalid embedded MCP resource".into());
            }
            Ok(clean(content).to_string())
        }
        _ => Err("unsupported MCP message content type".into()),
    }
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum Modality {
    Text,
    Image,
    Audio,
    File,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ImageDetail {
    Auto,
    Low,
    High,
    Original,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MediaRef {
    pub uri: String,
    pub mime_type: String,
    pub size_bytes: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelUsage {
    pub input_tokens: u64,
    #[serde(default)]
    pub cached_input_tokens: u64,
    pub output_tokens: u64,
}

impl ModelUsage {
    pub fn add_assign(&mut self, other: &Self) {
        self.input_tokens = self.input_tokens.saturating_add(other.input_tokens);
        self.cached_input_tokens = self
            .cached_input_tokens
            .saturating_add(other.cached_input_tokens);
        self.output_tokens = self.output_tokens.saturating_add(other.output_tokens);
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AgentMessagePhase {
    Commentary,
    FinalAnswer,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Item {
    UserMessage {
        #[serde(default, rename = "createdAt", skip_serializing_if = "Option::is_none")]
        created_at: Option<i64>,
        #[serde(
            default,
            rename = "createdAtMs",
            skip_serializing_if = "Option::is_none"
        )]
        created_at_ms: Option<i64>,
        id: String,
        content: Vec<Input>,
    },
    AgentMessage {
        #[serde(default, rename = "createdAt", skip_serializing_if = "Option::is_none")]
        created_at: Option<i64>,
        #[serde(
            default,
            rename = "createdAtMs",
            skip_serializing_if = "Option::is_none"
        )]
        created_at_ms: Option<i64>,
        #[serde(
            default,
            rename = "completedAtMs",
            skip_serializing_if = "Option::is_none"
        )]
        completed_at_ms: Option<i64>,
        id: String,
        text: String,
        /// Core 按执行轮次确认正文阶段；旧快照缺失时客户端保留正文。
        #[serde(default, skip_serializing_if = "Option::is_none")]
        phase: Option<AgentMessagePhase>,
    },
    /// 模型显式返回的思考文本，独立于正文；历史回放由模型策略决定。
    Reasoning {
        #[serde(
            default,
            rename = "createdAtMs",
            skip_serializing_if = "Option::is_none"
        )]
        created_at_ms: Option<i64>,
        #[serde(
            default,
            rename = "completedAtMs",
            skip_serializing_if = "Option::is_none"
        )]
        completed_at_ms: Option<i64>,
        id: String,
        #[serde(default)]
        summary: Vec<String>,
        #[serde(default)]
        content: Vec<String>,
    },
    DynamicToolCall {
        id: String,
        tool: String,
        arguments: Value,
        status: ToolStatus,
        success: Option<bool>,
        #[serde(rename = "contentItems")]
        content_items: Option<Vec<Value>>,
        #[serde(rename = "callId")]
        call_id: String,
        execution: Box<ToolExecution>,
    },
    AgentMedia {
        #[serde(
            default,
            rename = "createdAtMs",
            skip_serializing_if = "Option::is_none"
        )]
        created_at_ms: Option<i64>,
        id: String,
        modality: Modality,
        media: MediaRef,
    },
    /// Provider-owned opaque context retained for subsequent model requests.
    ModelContext { id: String, value: Value },
}

impl Item {
    pub fn id(&self) -> &str {
        match self {
            Self::UserMessage { id, .. }
            | Self::AgentMessage { id, .. }
            | Self::Reasoning { id, .. }
            | Self::DynamicToolCall { id, .. }
            | Self::ModelContext { id, .. }
            | Self::AgentMedia { id, .. } => id,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum ToolStatus {
    InProgress,
    Completed,
    Failed,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum ToolOutcome {
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Unknown,
}

/// Durable journal carried alongside the upstream dynamic-tool item projection.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ToolExecution {
    /// Core 编排创建的叶子调用；保留完整审计，但由父工具统一向模型返回结果。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_call_id: Option<String>,
    #[serde(default)]
    pub started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_review: Option<Value>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub permission_scopes: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<plugin_runtime::PageExecution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interactive_result: Option<bool>,
    /// 当前调用准许暴露的原始结果，引用保留在权威历史中以支持恢复与 GC。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_snapshot: Option<MediaRef>,
    /// Exact file bytes captured before a conditional workspace write.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_before: Option<MediaRef>,
    /// 只记录转换度量，不持有另一份权威历史。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_projection: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    pub runtime_epoch: String,
    pub scope_id: String,
    pub operation_id: String,
    pub outcome: ToolOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inspection: Option<String>,
    /// Dispatch journal, tool/hooks execution and result preparation; excludes final commit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hooks: Vec<HookExecution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_arguments: Option<Value>,
    /// Post-hook arguments before resolving model-facing aliases into Runtime IDs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_arguments: Option<Value>,
    /// 模型返回的原始工具参数，仅在语义未被 hook 改写时用于历史回放。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub original_arguments: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<PluginExecution>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PluginExecution {
    pub plugin_id: String,
    pub generation: String,
    pub scope_id: String,
    pub operations: Vec<PluginOperation>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct PluginOperation {
    pub operation_id: String,
    pub kind: String,
    pub path: String,
    pub request_sha256: String,
    pub outcome: ToolOutcome,
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolDefinition {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_schema: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DynamicToolResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_mcp_result: Option<Value>,
    pub success: bool,
    pub content_items: Vec<ToolContent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum ToolContent {
    InputText {
        text: String,
    },
    ArealMedia {
        modality: Modality,
        media: MediaRef,
    },
    /// 只在受信任 MCP 适配器与 Engine 间使用，禁止通过公共 wire 注入。
    #[serde(skip)]
    InlineMedia {
        modality: Modality,
        mime_type: String,
        data_base64: String,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HookExecution {
    pub name: String,
    pub event: String,
    pub operation_id: String,
    pub outcome: ToolOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
}

/// 本地排查记录与上传副本独立；旧历史的缺失字段不补造时间。
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TurnTrace {
    pub started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    pub queued_at_ms: Option<i64>,
    pub queue_duration_ms: Option<u64>,
    #[serde(default)]
    pub activities: Vec<TraceActivity>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct TraceActivity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_delay_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_disposition: Option<String>,
    #[serde(default)]
    pub after_item_id: Option<String>,
    pub id: String,
    pub kind: String,
    pub label: String,
    pub call_id: Option<String>,
    pub logical_id: Option<String>,
    pub started_at_ms: i64,
    pub completed_at_ms: Option<i64>,
    pub duration_ms: Option<u64>,
    pub first_content_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_content_at_ms: Option<i64>,
    pub usage: Option<ModelUsage>,
    pub status: String,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "lowercase")]
pub enum ProcessReceiptState {
    Exited,
    Unknown,
}

/// Turn 收尾查询原 Runtime 得到的命令终态；不证明输出已读完或任务检查通过。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ProcessReceipt {
    pub process_id: String,
    pub runtime_process_id: String,
    pub scope_id: String,
    pub state: ProcessReceiptState,
    pub exit_code: Option<i32>,
    pub signal: Option<String>,
    pub stop_reason: Option<String>,
    pub cleanup_confirmed: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    #[serde(default)]
    pub trace: TurnTrace,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interruption: Option<TurnInterruption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continued_from_turn_id: Option<String>,
    /// Core 准入时的 Unix 秒；旧历史缺省，不从打开界面的时刻补造。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<i64>,
    /// 终态结算时的 Unix 秒；重启修复的未知结束时刻保持缺省。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
    /// 单调时钟测得的执行经过毫秒，包含模型、工具、审批与清理等待。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// 补齐工具最后一次观察尚未结束的命令；已结算工具结果保持原样。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub process_receipts: Vec<ProcessReceipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<goals::GoalTurn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction_snapshot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction_attribution: Option<context::InstructionAttribution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<context::GenerationStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configuration: Option<desktop::EffectiveConfig>,
    pub id: String,
    pub items: Vec<Item>,
    pub status: TurnStatus,
    pub error: Option<TurnError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<ModelUsage>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum ThreadStatus {
    Idle,
    Active {
        #[serde(rename = "activeFlags")]
        active_flags: Vec<String>,
    },
    SystemError,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ContextCheckpoint {
    pub through_item_id: String,
    pub summary: String,
    pub compactions: u64,
    #[serde(default)]
    pub total_duration_ms: u64,
    #[serde(default)]
    pub usage: ModelUsage,
    /// 保留的真实用户输入；缺省表示旧 checkpoint 的全量重放契约。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retained_inputs: Option<Vec<ContextInput>>,
    /// 压缩前缀是否包含 App 引用；缺省时从原始历史恢复并保存。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_reference_seen: Option<bool>,
    /// 有界的原始工具回执提示，不授予权限或恢复过期句柄。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub evidence: Vec<String>,
    /// 检查点提交时在保留后缀中已脱水的历史工具图像 Item ID；普通轮次保持不变以稳定前缀缓存。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dehydrated_tool_media: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ContextInput {
    pub item_id: String,
    pub content: Vec<Input>,
}

/// 不可变历史分段的链头；读取完整 Thread 时由 Core 展开，不要求客户端管理文件。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HistoryArchive {
    pub head: String,
    pub through_item_id: String,
    pub completed_turns: u64,
    pub items: u64,
    pub bytes: u64,
}

/// 不可变会话来源；未知角色反序列化失败，避免将新受限会话当作普通可写 Thread。
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Conversation {
    Fork {
        version: u32,
        origin: ConversationOrigin,
        #[serde(rename = "historySeed")]
        history_seed: HistorySeed,
        #[serde(rename = "workspaceMode")]
        workspace_mode: String,
    },
    Side {
        version: u32,
        origin: ConversationOrigin,
        #[serde(rename = "referenceSnapshot")]
        reference_snapshot: HistorySeed,
        policy: SidePolicy,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        selection: Option<SideReference>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SideReference {
    pub selection: desktop::SideSelection,
    pub text: String,
    pub verified: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(tag = "kind", deny_unknown_fields)]
pub enum SidePolicy {
    #[serde(rename = "sideReadOnlyV1")]
    ReadOnlyV1 {
        #[serde(rename = "workspaceAccess")]
        workspace_access: SideWorkspaceAccess,
    },
    #[serde(rename = "sideExecutableV2")]
    ExecutableV2,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub enum SideWorkspaceAccess {
    None,
    ReadOnly,
}

impl Thread {
    pub fn is_side(&self) -> bool {
        matches!(self.conversation, Some(Conversation::Side { .. }))
    }
    pub fn is_read_only_side(&self) -> bool {
        matches!(
            &self.conversation,
            Some(Conversation::Side {
                policy: SidePolicy::ReadOnlyV1 { .. },
                ..
            })
        )
    }
    pub fn is_executable_side(&self) -> bool {
        matches!(
            &self.conversation,
            Some(Conversation::Side {
                policy: SidePolicy::ExecutableV2,
                ..
            })
        )
    }
    pub fn side_workspace_read(&self) -> bool {
        matches!(
            &self.conversation,
            Some(Conversation::Side {
                policy: SidePolicy::ReadOnlyV1 {
                    workspace_access: SideWorkspaceAccess::ReadOnly
                },
                ..
            })
        )
    }
    pub fn model_history_seed(&self) -> Option<&HistorySeed> {
        match &self.conversation {
            Some(Conversation::Fork { history_seed, .. }) => Some(history_seed),
            Some(Conversation::Side {
                reference_snapshot,
                policy: SidePolicy::ExecutableV2,
                ..
            }) => Some(reference_snapshot),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct ConversationOrigin {
    pub source_thread_id: String,
    pub source_turn_id: String,
    pub boundary: String,
    pub snapshot_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct HistorySeed {
    pub snapshot_id: String,
    pub turn_count: usize,
    pub item_count: usize,
    pub logical_bytes: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase")]
pub struct Thread {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<Conversation>,
    #[serde(default, skip_serializing_if = "goals::GoalState::is_empty")]
    pub goals: goals::GoalState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal_owner: Option<goals::GoalOwner>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub desktop: Option<desktop::DesktopState>,
    pub id: String,
    pub session_id: String,
    pub parent_thread_id: Option<String>,
    pub preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    // 请求前持久化来源 Turn；失败、取消和重启均不再自动提交。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name_attempt_turn_id: Option<String>,
    pub model_provider: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub status: ThreadStatus,
    pub cwd: String,
    pub cli_version: String,
    pub source: String,
    pub ephemeral: bool,
    pub turns: Vec<Turn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_archive: Option<HistoryArchive>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_checkpoint: Option<ContextCheckpoint>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dynamic_tools: Vec<ToolDefinition>,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub toolset_revision: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "schema", derive(schemars::JsonSchema))]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

impl RpcError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: -32602,
            message: message.into(),
            data: None,
        }
    }
    pub fn method() -> Self {
        Self {
            code: -32601,
            message: "Method not found".into(),
            data: None,
        }
    }
}

pub fn notification(method: &str, params: Value) -> Value {
    json!({"method": method, "params": params})
}

pub fn response(id: Value, result: Result<Value, RpcError>) -> Value {
    match result {
        Ok(result) => json!({"id": id, "result": result}),
        Err(error) => json!({"id": id, "error": error}),
    }
}

#[cfg(test)]
mod turn_outcome_tests {
    use super::*;
    #[test]
    fn legacy_errors_remain_readable_and_structured_outcomes_roundtrip() {
        let legacy: TurnError = serde_json::from_value(json!({"message":"old error"})).unwrap();
        assert!(legacy.outcome.is_none());
        assert_eq!(
            serde_json::to_value(legacy).unwrap(),
            json!({"message":"old error"})
        );
        let value = json!({"message":"failed", "outcome":{
            "code":"LLM_CONTEXT_WINDOW_EXCEEDED", "class":"agent", "source":"core_context_budget",
            "details":{"estimatedTokens":188817,"tokenLimit":188416}
        }});
        let decoded: TurnError = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(serde_json::to_value(decoded).unwrap(), value);
    }
}

#[cfg(test)]
mod host_manage_read_tests {
    use serde_json::json;
    #[test]
    fn skills_reads_accept_a_thread_or_an_agent_profile() {
        for params in [
            json!({"projectId":"p","operation":"skills","threadId":"t"}),
            json!({"projectId":"p","operation":"skills","agentProfile":{"id":"standard","revision":"v1"}}),
            json!({"projectId":"p","operation":"skill","skill":{"id":"s","revision":"r"},"agentProfile":{"id":"standard","revision":"v1"}}),
        ] {
            let decoded: crate::host::WorkbenchManageReadParams =
                serde_json::from_value(params.clone()).unwrap();
            assert_eq!(serde_json::to_value(decoded).unwrap(), params);
        }
    }
}

#[cfg(test)]
mod review_comment_input_tests {
    use super::*;

    #[test]
    fn review_comments_round_trip_without_changing_visible_text() {
        let comment = ReviewComment {
            id: "comment".into(),
            path: "src/app.ts".into(),
            root: "/workspace".into(),
            scope: "branch".into(),
            ref_name: "main".into(),
            token: "token".into(),
            head: "head".into(),
            base: "base".into(),
            side: "additions".into(),
            start: 3,
            end: 3,
            snippet: "const value = 1;".into(),
            body: "Please extract this value.".into(),
        };
        let input =
            Input::text("please fix").with_context_parts(vec![ContextPart::ReviewComment {
                comment: comment.clone(),
            }]);
        let encoded = serde_json::to_value(&input).unwrap();
        let decoded: Input = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded.as_text(), "please fix");
        assert!(
            decoded
                .model_text()
                .contains("审查反馈：Please extract this value.")
        );
        assert_eq!(
            serde_json::to_value(decoded).unwrap(),
            serde_json::to_value(input).unwrap()
        );
    }
}

#[cfg(test)]
mod trace_timestamp_roundtrip_tests {
    use super::*;

    #[test]
    fn unrecorded_trace_and_items_omit_optional_timestamps_while_new_timestamps_roundtrip() {
        let earlier_turn: Turn = serde_json::from_value(json!({
            "id": "t-earlier",
            "status": "completed",
            "error": null,
            "trace": {
                "startedAtMs": 1000,
                "queuedAtMs": null,
                "queueDurationMs": 0,
                "activities": [{
                    "id": "a1",
                    "kind": "model",
                    "label": "fixture",
                    "callId": null,
                    "logicalId": "l1",
                    "startedAtMs": 1000,
                    "completedAtMs": 1200,
                    "durationMs": 200,
                    "firstContentMs": 50,
                    "usage": null,
                    "status": "completed",
                    "error": null
                }]
            },
            "items": [
                {"type": "userMessage", "id": "u1", "content": [{"type": "text", "text": "hi"}]},
                {"type": "reasoning", "id": "r1", "summary": ["think"], "content": []},
                {"type": "agentMessage", "id": "m1", "text": "done"},
                {
                    "type": "dynamicToolCall",
                    "id": "tc1",
                    "tool": "fs_read",
                    "callId": "c1",
                    "arguments": {},
                    "status": "completed",
                    "success": true,
                    "contentItems": [{"type": "inputText", "text": "ok"}],
                    "execution": {
                        "runtimeEpoch": "e",
                        "scopeId": "s",
                        "operationId": "op1",
                        "outcome": "succeeded",
                        "startedAtMs": 1100,
                        "durationMs": 40
                    }
                }
            ]
        }))
        .unwrap();

        assert!(earlier_turn.trace.completed_at_ms.is_none());
        assert!(
            earlier_turn.trace.activities[0]
                .first_content_at_ms
                .is_none()
        );
        let encoded_earlier = serde_json::to_value(&earlier_turn).unwrap();
        assert!(encoded_earlier["trace"].get("completedAtMs").is_none());
        assert!(
            encoded_earlier["trace"]["activities"][0]
                .get("firstContentAtMs")
                .is_none()
        );
        assert!(encoded_earlier["items"][0].get("createdAtMs").is_none());
        assert!(encoded_earlier["items"][1].get("createdAtMs").is_none());
        assert!(encoded_earlier["items"][2].get("completedAtMs").is_none());
        assert!(
            encoded_earlier["items"][3]["execution"]
                .get("completedAtMs")
                .is_none()
        );

        let stamped_turn: Turn = serde_json::from_value(json!({
            "id": "t-new",
            "status": "completed",
            "error": null,
            "trace": {
                "startedAtMs": 2000,
                "completedAtMs": 2500,
                "queuedAtMs": 1950,
                "queueDurationMs": 50,
                "activities": [{
                    "id": "a2",
                    "kind": "model",
                    "label": "fixture",
                    "callId": null,
                    "logicalId": "l2",
                    "startedAtMs": 2000,
                    "completedAtMs": 2300,
                    "durationMs": 300,
                    "firstContentMs": 80,
                    "firstContentAtMs": 2080,
                    "usage": null,
                    "status": "completed",
                    "error": null
                }]
            },
            "items": [
                {"type": "userMessage", "id": "u2", "createdAtMs": 2000, "content": [{"type": "text", "text": "hi"}]},
                {"type": "reasoning", "id": "r2", "createdAtMs": 2080, "completedAtMs": 2150, "summary": ["think"], "content": []},
                {"type": "agentMessage", "id": "m2", "createdAtMs": 2010, "completedAtMs": 2300, "text": "done"},
                {
                    "type": "dynamicToolCall",
                    "id": "tc2",
                    "tool": "fs_read",
                    "callId": "c2",
                    "arguments": {},
                    "status": "completed",
                    "success": true,
                    "contentItems": [{"type": "inputText", "text": "ok"}],
                    "execution": {
                        "runtimeEpoch": "e",
                        "scopeId": "s",
                        "operationId": "op2",
                        "outcome": "succeeded",
                        "startedAtMs": 2310,
                        "completedAtMs": 2350,
                        "durationMs": 40,
                        "hooks": [{
                            "name": "pre",
                            "event": "preToolUse",
                            "operationId": "h1",
                            "outcome": "succeeded",
                            "startedAtMs": 2310,
                            "completedAtMs": 2315,
                            "durationMs": 5
                        }]
                    }
                }
            ]
        }))
        .unwrap();

        assert_eq!(stamped_turn.trace.completed_at_ms, Some(2500));
        assert_eq!(
            stamped_turn.trace.activities[0].first_content_at_ms,
            Some(2080)
        );
        let reencoded = serde_json::to_value(&stamped_turn).unwrap();
        assert_eq!(reencoded["trace"]["completedAtMs"], 2500);
        assert_eq!(
            reencoded["trace"]["activities"][0]["firstContentAtMs"],
            2080
        );
        assert_eq!(reencoded["items"][0]["createdAtMs"], 2000);
        assert_eq!(reencoded["items"][1]["completedAtMs"], 2150);
        assert_eq!(reencoded["items"][2]["completedAtMs"], 2300);
        assert_eq!(reencoded["items"][3]["execution"]["completedAtMs"], 2350);
        assert_eq!(
            reencoded["items"][3]["execution"]["hooks"][0]["durationMs"],
            5
        );
    }
}
