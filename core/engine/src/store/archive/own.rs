use super::*;
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::borrow::Cow;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    scope: String,
    fence: Option<String>,
    upper: Option<String>,
    before: Option<String>,
    item: Option<String>,
    offset: usize,
    version: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    conversation: bool,
}
impl Cursor {
    fn encoded(&self) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).expect("history cursor serializes"))
    }
    fn snapshot(&self) -> String {
        format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(&self.scope, &self.fence, &self.upper, self.conversation))
                    .unwrap()
            )
        )
    }
}
fn failure(thread: &Thread, reason: &'static str, restart_cursor: Option<String>) -> crate::Error {
    crate::Error::HistoryRead {
        reason,
        thread_id: thread.id.clone(),
        restart_cursor,
    }
}
fn storage(error: anyhow::Error) -> crate::Error {
    crate::Error::Storage(error.to_string())
}

fn walk(
    root: &Path,
    thread: &Thread,
    visit: impl FnMut(&Turn, &Item, bool) -> crate::Result<bool>,
) -> crate::Result<()> {
    walk_scoped(root, thread, true, visit)
}
fn walk_scoped(
    root: &Path,
    thread: &Thread,
    walk_archive: bool,
    mut visit: impl FnMut(&Turn, &Item, bool) -> crate::Result<bool>,
) -> crate::Result<()> {
    fn scan(
        turns: &[Turn],
        newer: Option<&Turn>,
        visit: &mut impl FnMut(&Turn, &Item, bool) -> crate::Result<bool>,
    ) -> crate::Result<bool> {
        let oldest_turn = turns.iter().position(|turn| !turn.items.is_empty());
        for (turn_index, turn) in turns.iter().enumerate().rev() {
            let authoritative = newer.filter(|header| header.id == turn.id).unwrap_or(turn);
            for (item_index, item) in turn.items.iter().enumerate().rev() {
                if visit(
                    authoritative,
                    item,
                    Some(turn_index) == oldest_turn && item_index == 0,
                )? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }
    if scan(&thread.turns, None, &mut visit)? || !walk_archive {
        return Ok(());
    }
    // 只有相邻段边界上的同一 Turn 能延续；最新切片即使没有 item 也持有权威终态。
    let mut boundary = thread.turns.first().map(Cow::Borrowed);
    let mut cursor = thread.history_archive.clone();
    let mut seen = std::collections::HashSet::new();
    while let Some(reference) = cursor {
        if !seen.insert(reference.head.clone()) {
            return Err(crate::Error::Storage("cyclic history archive".into()));
        }
        let segment = read_segment(root, &reference.head).map_err(storage)?;
        if scan(&segment.turns, boundary.as_deref(), &mut visit)? {
            break;
        }
        if let Some(mut oldest) = segment.turns.into_iter().next()
            && boundary
                .as_ref()
                .is_none_or(|header| header.id != oldest.id)
        {
            // 去掉冷段的正文再移动头部；小分页不应为读元数据复制整轮工具输出。
            oldest.items = Vec::new();
            boundary = Some(Cow::Owned(oldest));
        }
        cursor = segment.previous;
    }
    Ok(())
}
pub(crate) fn sealed_item(turn: &Turn, item: &Item) -> bool {
    turn.status != TurnStatus::InProgress
        || matches!(
            item,
            Item::UserMessage { .. }
                | Item::DynamicToolCall {
                    status: ToolStatus::Completed | ToolStatus::Failed,
                    ..
                }
        )
}
fn remap_trace_anchors(
    turn: &mut Value,
    turn_id: &str,
    hidden_anchors: &std::collections::HashMap<(String, String), Option<String>>,
) {
    if hidden_anchors.is_empty() {
        return;
    }
    let Some(activities) = turn
        .get_mut("trace")
        .and_then(|trace| trace.get_mut("activities"))
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    for activity in activities {
        let Some(after) = activity.get("afterItemId").and_then(Value::as_str) else {
            continue;
        };
        if let Some(mapped) = hidden_anchors.get(&(turn_id.to_owned(), after.to_owned())) {
            activity["afterItemId"] = match mapped {
                Some(public_id) => json!(public_id),
                None => Value::Null,
            };
        }
    }
}

const MAX_CONVERSATION_TRACE_ACTIVITIES: usize = 64;
const MAX_CONVERSATION_IN_PROGRESS_MODELS: usize = 16;
const MAX_CONVERSATION_SHORT_TURN_MODELS: usize = 4;

/// 对话阅读投影只保留时间线提示与无过程项回退步骤所需的轻量 trace，
/// 避免长周期轮次上百条 model/approvalWait 活动占满 128 KiB 页预算（执行轨迹视图 conversation=false 保留全量）。
fn conversation_turn_trace(turn: &Turn) -> Value {
    let raw = &turn.trace.activities;
    let retry_logical_ids: std::collections::HashSet<&str> = raw
        .iter()
        .filter(|activity| {
            activity.kind == "retryWait"
                || activity.retry_disposition.as_deref() == Some("exhausted")
        })
        .filter_map(|activity| activity.logical_id.as_deref())
        .collect();
    let model_count = raw
        .iter()
        .filter(|activity| activity.kind == "model")
        .count();
    let keep_short_models =
        turn.status != TurnStatus::InProgress && model_count <= MAX_CONVERSATION_SHORT_TURN_MODELS;
    // 长轮次的总用量累计了所有请求。历史阅读保留末次有用量的成功调用，避免中断后误用早期重试。
    let last_model = (turn.status != TurnStatus::InProgress)
        .then(|| {
            raw.iter().rposition(|activity| {
                activity.kind == "model"
                    && activity.status == "completed"
                    && activity.usage.is_some()
            })
        })
        .flatten();
    let mut kept_indices: Vec<usize> = Vec::new();
    let mut in_progress_model_indices: Vec<usize> = Vec::new();
    for (index, activity) in raw.iter().enumerate() {
        match activity.kind.as_str() {
            "compaction" | "retryWait" | "modelCapacityWait" => kept_indices.push(index),
            "model" => {
                if activity
                    .logical_id
                    .as_deref()
                    .is_some_and(|logical| retry_logical_ids.contains(logical))
                    || keep_short_models
                    || last_model == Some(index)
                {
                    kept_indices.push(index);
                } else if turn.status == TurnStatus::InProgress {
                    in_progress_model_indices.push(index);
                }
            }
            _ => {}
        }
    }
    if !in_progress_model_indices.is_empty() {
        let start = in_progress_model_indices
            .len()
            .saturating_sub(MAX_CONVERSATION_IN_PROGRESS_MODELS);
        kept_indices.extend_from_slice(&in_progress_model_indices[start..]);
        kept_indices.sort_unstable();
    }
    if kept_indices.len() > MAX_CONVERSATION_TRACE_ACTIVITIES {
        let mut essential: Vec<usize> = kept_indices
            .iter()
            .copied()
            .filter(|&index| raw[index].kind == "compaction")
            .collect();
        if essential.len() > MAX_CONVERSATION_TRACE_ACTIVITIES {
            essential = essential[essential.len() - MAX_CONVERSATION_TRACE_ACTIVITIES..].to_vec();
        }
        let essential_set: std::collections::HashSet<usize> = essential.iter().copied().collect();
        let remaining = MAX_CONVERSATION_TRACE_ACTIVITIES - essential.len();
        let mut other: Vec<usize> = kept_indices
            .into_iter()
            .filter(|index| !essential_set.contains(index))
            .collect();
        if other.len() > remaining {
            other = other[other.len() - remaining..].to_vec();
        }
        essential.extend(other);
        essential.sort_unstable();
        kept_indices = essential;
    }
    let activities: Vec<&areal_protocol::TraceActivity> =
        kept_indices.into_iter().map(|index| &raw[index]).collect();
    let mut projected = json!({
        "startedAtMs": turn.trace.started_at_ms,
        "queuedAtMs": turn.trace.queued_at_ms,
        "queueDurationMs": turn.trace.queue_duration_ms,
        "activities": activities,
    });
    if let Some(completed_at_ms) = turn.trace.completed_at_ms {
        projected["completedAtMs"] = json!(completed_at_ms);
    }
    projected
}

// 执行轨迹视图（conversation=false）默认保留完整原始 trace.activities；
// 仅当单轮原始 trace 本身逼近/超过 1 MiB 单页上限（> 768 KiB）时回退到有界会话 trace 投影，
// 既保证分片版本摘要与调用方 maxBytes 无关，又防止极端超长轮次因 Turn 头超预算陷入 HISTORY_BUDGET_TOO_SMALL。
const MAX_OWN_HISTORY_FULL_TRACE_BYTES: usize = 768 * 1024;

fn turn_presentation(turn: &Turn, conversation: bool) -> Value {
    let trace = if conversation {
        conversation_turn_trace(turn)
    } else {
        let full = json!(turn.trace);
        if bytes(&full) > MAX_OWN_HISTORY_FULL_TRACE_BYTES {
            conversation_turn_trace(turn)
        } else {
            full
        }
    };
    json!({"id":turn.id,"status":turn.status,"error":turn.error,
        "interruption":turn.interruption,"continuedFromTurnId":turn.continued_from_turn_id,
        "startedAt":turn.started_at,"completedAt":turn.completed_at,"durationMs":turn.duration_ms,
        "goal":turn.goal,"usage":turn.usage,"generation":turn.generation,"trace":trace,"configuration":turn.configuration})
}

fn entry_with_presentation(
    thread: &Thread,
    turn: &Turn,
    item: &Item,
    presentation: Value,
) -> Value {
    json!({"sourceThreadId":thread.id,"sourceTurnId":turn.id,"sourceItemId":item.id(),
        "sourceTurnStatus":turn.status,"turn":presentation,"item":item})
}

fn entry(thread: &Thread, turn: &Turn, item: &Item, conversation: bool) -> Value {
    entry_with_presentation(thread, turn, item, turn_presentation(turn, conversation))
}
fn projected(
    template: Option<&Value>,
    empty_active_turn: Option<&Turn>,
    snapshot: &str,
    newest_first: &[Value],
    next: Option<String>,
    conversation: bool,
) -> Value {
    let mut data: Vec<Value> = newest_first.iter().rev().cloned().collect();
    let window = json!({"snapshotId":snapshot,"nextCursor":next,"complete":next.is_none()});
    if let Some(mut result) = template.cloned() {
        let mut turns: Vec<Value> = Vec::new();
        for entry in data {
            if turns
                .last()
                .is_none_or(|turn| turn["id"] != entry["sourceTurnId"])
            {
                let mut turn = entry["turn"].clone();
                turn["items"] = json!([]);
                turns.push(turn);
            }
            let turn = turns.last_mut().unwrap();
            let items = turn["items"].take();
            *turn = entry["turn"].clone();
            turn["items"] = items;
            turn["items"]
                .as_array_mut()
                .unwrap()
                .push(entry["item"].clone());
        }
        if let Some(active) = empty_active_turn
            && !turns.iter().any(|turn| turn["id"] == active.id)
        {
            if conversation {
                let mut turn = turn_presentation(active, true);
                turn["items"] = json!([]);
                turns.push(turn);
            } else {
                turns.push(json!(active));
            }
        }
        result["thread"]["turns"] = json!(turns);
        result["history"] = window;
        result
    } else {
        let mut previous_turn = None;
        for entry in &mut data {
            let turn_id = entry["sourceTurnId"].clone();
            if previous_turn.as_ref() == Some(&turn_id) {
                entry["turn"] = json!({"id":turn_id,"status":entry["sourceTurnStatus"]});
            }
            previous_turn = Some(turn_id);
        }
        json!({"snapshotId":snapshot,"data":data,"nextCursor":next,"complete":next.is_none()})
    }
}
struct CountingWriter(usize);

impl std::io::Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct HashCountWriter {
    hasher: Sha256,
    bytes: usize,
}

impl HashCountWriter {
    fn new() -> Self {
        Self {
            hasher: Sha256::new(),
            bytes: 0,
        }
    }
    fn finish(self) -> (String, usize) {
        (format!("{:x}", self.hasher.finalize()), self.bytes)
    }
}

impl std::io::Write for HashCountWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.hasher.update(buf);
        self.bytes += buf.len();
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub(crate) fn bytes(value: &Value) -> usize {
    serialized_bytes(value)
}

fn serialized_bytes<T: Serialize>(value: &T) -> usize {
    let mut counter = CountingWriter(0);
    serde_json::to_writer(&mut counter, value).expect("display JSON serializes");
    counter.0
}

fn hash_and_count(value: &Value) -> (String, usize) {
    let mut writer = HashCountWriter::new();
    serde_json::to_writer(&mut writer, value).expect("display JSON serializes");
    writer.finish()
}

/// 保留不含长摘要与证据正文的轻量 checkpoint 元数据，供首屏/分支时间线与上下文用量刷新读取。
pub(crate) fn checkpoint_header(
    checkpoint: Option<&areal_protocol::ContextCheckpoint>,
) -> Option<areal_protocol::ContextCheckpoint> {
    checkpoint.map(|cp| areal_protocol::ContextCheckpoint {
        through_item_id: cp.through_item_id.clone(),
        summary: String::new(),
        compactions: cp.compactions,
        total_duration_ms: cp.total_duration_ms,
        usage: Default::default(),
        retained_inputs: None,
        app_reference_seen: None,
        evidence: Vec::new(),
        dehydrated_tool_media: Vec::new(),
    })
}

const CONVERSATION_INLINE_INTERACTION_ARGS_MAX_BYTES: usize = 4 * 1024;
const CONVERSATION_INLINE_INTERACTION_TOTAL_BYTES: usize = 8 * 1024;

/// 将待处理交互投影为对话首屏可安全承载的有界视图：
/// 剥离仅供 Core 内部 `respond` 使用的 `grant` 与 `runtime` 能力表，并对超大 `effectiveArguments` 与 `questions` 标记按需分页读取。
fn project_conversation_interaction(
    interaction: &areal_protocol::desktop::Interaction,
    remaining_inline_bytes: &mut usize,
) -> areal_protocol::desktop::Interaction {
    let mut projected = interaction.clone();
    let mut permissions = serde_json::Map::new();
    if let Some(raw) = interaction
        .effective_permissions
        .as_ref()
        .and_then(Value::as_object)
    {
        for key in ["readOnly", "rememberAllowed", "reviewFallback"] {
            if let Some(value) = raw.get(key) {
                permissions.insert(key.into(), value.clone());
            }
        }
    }
    if let Some(args) = interaction.effective_arguments.as_ref() {
        let size = bytes(args);
        if size <= CONVERSATION_INLINE_INTERACTION_ARGS_MAX_BYTES && size <= *remaining_inline_bytes
        {
            *remaining_inline_bytes -= size;
        } else {
            projected.effective_arguments = None;
            permissions.insert("argumentsDeferred".into(), Value::Bool(true));
            permissions.insert("argumentsBytes".into(), json!(size));
        }
    }
    if !interaction.questions.is_empty() {
        let size = serialized_bytes(&interaction.questions);
        if size <= CONVERSATION_INLINE_INTERACTION_ARGS_MAX_BYTES && size <= *remaining_inline_bytes
        {
            *remaining_inline_bytes -= size;
        } else {
            projected.questions.clear();
            permissions.insert("questionsDeferred".into(), Value::Bool(true));
            permissions.insert("questionsBytes".into(), json!(size));
        }
    }
    projected.effective_permissions =
        (!permissions.is_empty()).then_some(Value::Object(permissions));
    projected
}

/// 面向 `mode: "conversation"`、SQLite 首屏投影和只读持久历史的有界元数据投影：
/// 1. 清除已有独立读取入口的重型辅助表（`permission_grants`、`processes`、`executions`、`hook_runs`、`uploads`）；
/// 2. 在线模式仅保留 `status == "pending"` 的交互并剥离内部 `grant`/`runtime` 及超大内联参数/问题正文，避免单条或历史交互撑爆 128 KiB 首屏；
/// 3. 队列仅保留仍在排队/运行中的活跃项（`pending` / `running`），避免 128 条历史终态项占满预算。
///
/// `mode: "bounded"` 与无 mode 读取继续使用 `thread_metadata_without_turns` 履行原契约。
pub(crate) fn thread_metadata_for_conversation(thread: &Thread, sanitize_controls: bool) -> Thread {
    let mut metadata = thread_metadata_without_turns(thread, sanitize_controls);
    if let Some(data) = metadata.desktop.as_mut() {
        data.permission_grants.clear();
        data.processes.clear();
        data.executions.clear();
        data.hook_runs.clear();
        data.uploads.clear();
        if !sanitize_controls {
            let mut remaining_inline_bytes = CONVERSATION_INLINE_INTERACTION_TOTAL_BYTES;
            data.interactions = data
                .interactions
                .iter()
                .filter(|interaction| interaction.status == "pending")
                .map(|interaction| {
                    project_conversation_interaction(interaction, &mut remaining_inline_bytes)
                })
                .collect();
            data.queue
                .items
                .retain(|item| matches!(item.status.as_str(), "pending" | "running"));
        }
    }
    metadata
}

/// 剥离 turns 与非历史运行态，不深拷贝整个长会话的 turns。
pub(crate) fn thread_metadata_without_turns(thread: &Thread, sanitize_controls: bool) -> Thread {
    let mut desktop = thread.desktop.clone();
    if let Some(data) = desktop.as_mut() {
        data.receipts.clear();
        if sanitize_controls {
            data.queue = Default::default();
            data.interactions.clear();
            data.interaction_revision = 0;
            data.prompt_prediction = None;
        }
    }
    Thread {
        id: thread.id.clone(),
        session_id: thread.session_id.clone(),
        parent_thread_id: thread.parent_thread_id.clone(),
        preview: thread.preview.clone(),
        name: thread.name.clone(),
        name_attempt_turn_id: thread.name_attempt_turn_id.clone(),
        model_provider: thread.model_provider.clone(),
        created_at: thread.created_at,
        updated_at: thread.updated_at,
        status: thread.status.clone(),
        cwd: thread.cwd.clone(),
        cli_version: thread.cli_version.clone(),
        source: thread.source.clone(),
        ephemeral: thread.ephemeral,
        turns: Vec::new(),
        context_checkpoint: checkpoint_header(thread.context_checkpoint.as_ref()),
        dynamic_tools: thread.dynamic_tools.clone(),
        toolset_revision: thread.toolset_revision,
        conversation: thread.conversation.clone(),
        history_archive: thread.history_archive.clone(),
        goals: thread.goals.clone(),
        goal_owner: thread.goal_owner.clone(),
        desktop,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct BaselineBoundary {
    pub(crate) fence: Option<String>,
    pub(crate) upper: Option<String>,
    pub(crate) next_before: Option<String>,
    pub(crate) complete: bool,
    pub(crate) conversation: bool,
    /// 是否存在因 128 KiB 单条字节上限而被折叠成 `historyDeferred` 的普通条目（非工具详情默认折叠）。
    #[serde(default)]
    pub(crate) has_budget_deferred_item: bool,
}

pub(crate) const BASELINE_MAX_ITEMS: usize = 256;

const MAX_CACHED_ENTRY_BYTES: usize = 128 * 1024 * 1024;

fn serialized_entry(
    cache: &std::sync::Mutex<Option<Arc<CachedOwnHistoryEntry>>>,
    scope: &str,
    entry: Value,
) -> Arc<CachedOwnHistoryEntry> {
    let previous = cache.lock().unwrap().clone();
    if let Some(previous) = previous
        && previous.scope == scope
        && previous.entry == entry
    {
        return previous;
    }
    let serialized: Arc<str> = serde_json::to_string(&entry).unwrap().into();
    let version = format!("{:x}", Sha256::digest(serialized.as_bytes()));
    let encoded = Arc::new(CachedOwnHistoryEntry {
        scope: scope.into(),
        entry,
        serialized,
        version,
    });
    let retained = (encoded.serialized.len() <= MAX_CACHED_ENTRY_BYTES).then(|| encoded.clone());
    let evicted = {
        let mut held = cache.lock().unwrap();
        std::mem::replace(&mut *held, retained)
    };
    drop(evicted);
    encoded
}

impl Store {
    #[expect(
        clippy::too_many_arguments,
        reason = "观察和显示模式共用分页游标及字节预算"
    )]
    pub(crate) async fn own_history_page(
        &self,
        thread: Thread,
        identity: String,
        cursor: Option<String>,
        max_bytes: usize,
        template: Option<Value>,
        empty_active_turn: Option<Turn>,
        conversation: bool,
    ) -> crate::Result<Value> {
        let started = std::time::Instant::now();
        let permit = self
            .fork_reads
            .clone()
            .acquire_owned()
            .await
            .map_err(|e| crate::Error::Storage(e.to_string()))?;
        let queued = started.elapsed();
        let root = self.root.clone();
        let cached_entry = self.own_history_entry.clone();
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let assembled = std::time::Instant::now();
            let result = page(
                &root,
                &thread,
                &identity,
                cursor,
                max_bytes,
                template,
                empty_active_turn,
                conversation,
                &cached_entry,
            );
            tracing::debug!(
                target: "areal::session_load",
                thread_id = %thread.id,
                queue_ms = queued.as_secs_f64() * 1000.0,
                worker_ms = (assembled.duration_since(started) - queued).as_secs_f64() * 1000.0,
                assembly_ms = assembled.elapsed().as_secs_f64() * 1000.0,
                "conversation page"
            );
            result
        })
        .await
        .map_err(|e| crate::Error::Storage(e.to_string()))?
    }
}

#[expect(
    clippy::too_many_arguments,
    reason = "实时观察与只读快照复用分页缓存和游标校验"
)]
pub(crate) fn page(
    root: &Path,
    thread: &Thread,
    identity: &str,
    cursor: Option<String>,
    max_bytes: usize,
    template: Option<Value>,
    empty_active_turn: Option<Turn>,
    conversation: bool,
    cached_entry: &std::sync::Mutex<Option<Arc<CachedOwnHistoryEntry>>>,
) -> crate::Result<Value> {
    let scope = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(identity, &thread.id, &thread.session_id, "own")).unwrap()
        )
    );
    let mut cursor = if let Some(encoded) = cursor {
        if encoded.len() > 8192 {
            return Err(failure(thread, "HISTORY_CURSOR_STALE", None));
        }
        let decoded: Cursor = URL_SAFE_NO_PAD
            .decode(encoded)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .ok_or_else(|| failure(thread, "HISTORY_CURSOR_STALE", None))?;
        if decoded.scope != scope {
            return Err(failure(thread, "HISTORY_CURSOR_STALE", None));
        }
        let mut fence_found = decoded.fence.is_none();
        let mut upper_found = decoded.upper.is_none();
        walk(root, thread, |_, item, _| {
            fence_found |= decoded.fence.as_deref() == Some(item.id());
            upper_found |= decoded.upper.as_deref() == Some(item.id());
            Ok(fence_found && upper_found)
        })?;
        if !fence_found || !upper_found {
            return Err(failure(thread, "HISTORY_CURSOR_STALE", None));
        }
        decoded
    } else {
        let (fence, upper) = initial_bounds(root, thread)?;
        Cursor {
            scope,
            fence,
            upper,
            before: None,
            item: None,
            offset: 0,
            version: None,
            conversation,
        }
    };
    if cursor.item.is_some() {
        let snapshot = cursor.snapshot();
        let mut selected = None;
        walk(root, thread, |turn, item, _| {
            if cursor.item.as_deref() == Some(item.id()) {
                selected = Some(entry(thread, turn, item, cursor.conversation));
                return Ok(true);
            }
            Ok(false)
        })?;
        let entry = selected.ok_or_else(|| failure(thread, "HISTORY_CURSOR_STALE", None))?;
        let encoded = serialized_entry(cached_entry, &cursor.scope, entry);
        let serialized = &encoded.serialized;
        let version = &encoded.version;
        let entry = &encoded.entry;
        if cursor.version.as_deref() != Some(version.as_str()) {
            cursor.offset = 0;
            cursor.version = Some(version.clone());
            return Err(failure(
                thread,
                "HISTORY_ITEM_CHANGED",
                Some(cursor.encoded()),
            ));
        }
        if cursor.offset >= serialized.len() || !serialized.is_char_boundary(cursor.offset) {
            return Err(failure(thread, "HISTORY_CURSOR_STALE", None));
        }
        let remaining = &serialized[cursor.offset..];
        let fragment_page = |part: &str| {
            let mut next = cursor.clone();
            next.offset += part.len();
            let next_cursor = (next.offset < serialized.len()).then(|| next.encoded());
            json!({"snapshotId":snapshot,"data":[{"sourceThreadId":entry["sourceThreadId"],"sourceTurnId":entry["sourceTurnId"],"sourceItemId":entry["sourceItemId"],"sourceTurnStatus":entry["sourceTurnStatus"],"fragment":{"text":part,"offsetUtf8":cursor.offset,"nextOffsetUtf8":next.offset,"totalBytes":serialized.len(),"version":version}}],"nextCursor":next_cursor,"complete":next_cursor.is_none()})
        };
        return super::super::fit_history_fragment(remaining, max_bytes, fragment_page)
            .ok_or_else(|| failure(thread, "HISTORY_BUDGET_TOO_SMALL", None));
    }
    let assemble = |head: Option<&Value>| {
        assemble_page(
            root,
            thread,
            &cursor,
            max_bytes,
            None,
            head,
            empty_active_turn.as_ref(),
            true,
            false,
        )
        .map(|(value, _, _, _)| value)
    };
    let Some(mut head) = template else {
        return assemble(None);
    };
    let Some(count) = head["thread"]["dynamicTools"]
        .as_array()
        .map(Vec::len)
        .filter(|&count| conversation && count > 0)
    else {
        return assemble(Some(&head));
    };
    // 单是元数据已超限时不必用整表反复试排历史。原本放得下的阅读页仍给出完整定义。
    if bytes(&head) <= max_bytes {
        let result = assemble(Some(&head));
        if !matches!(
            result,
            Err(crate::Error::HistoryRead {
                reason: "HISTORY_BUDGET_TOO_SMALL",
                ..
            })
        ) {
            return result;
        }
    }
    head["thread"]
        .as_object_mut()
        .unwrap()
        .remove("dynamicTools");
    head["thread"]["deferredDynamicToolCount"] = json!(count);
    assemble(Some(&head))
}

/// 仅扫描内存热 turns 获取 `(fence, upper)`，供裁剪切片在丢弃更早热回合前先锚定权威边界。
pub(crate) fn hot_bounds(thread: &Thread) -> (Option<String>, Option<String>) {
    let mut fence = None;
    let mut upper = None;
    for turn in thread.turns.iter().rev() {
        for item in turn.items.iter().rev() {
            if fence.is_none() && matches!(item, Item::UserMessage { .. }) {
                fence = Some(item.id().to_owned());
            }
            if upper.is_none() && sealed_item(turn, item) {
                upper = Some(item.id().to_owned());
            }
            if fence.is_some() && upper.is_some() {
                return (fence, upper);
            }
        }
    }
    (fence, upper)
}

/// 仅扫描热 turns 获取初始游标边界；只要热 turns 已有封存条目，就不为了缺 UserMessage 扫完整条归档链。
fn initial_bounds(root: &Path, thread: &Thread) -> crate::Result<(Option<String>, Option<String>)> {
    let (mut fence, mut upper) = hot_bounds(thread);
    if upper.is_some() {
        return Ok((fence, upper));
    }
    let mut cursor = thread.history_archive.clone();
    let mut seen = std::collections::HashSet::new();
    while let Some(reference) = cursor {
        if !seen.insert(reference.head.clone()) {
            return Err(crate::Error::Storage("cyclic history archive".into()));
        }
        let segment = read_segment(root, &reference.head).map_err(storage)?;
        for turn in segment.turns.iter().rev() {
            for item in turn.items.iter().rev() {
                if fence.is_none() && matches!(item, Item::UserMessage { .. }) {
                    fence = Some(item.id().to_owned());
                }
                if upper.is_none() && sealed_item(turn, item) {
                    upper = Some(item.id().to_owned());
                }
                if fence.is_some() && upper.is_some() {
                    return Ok((fence, upper));
                }
            }
        }
        if upper.is_some() {
            return Ok((fence, upper));
        }
        cursor = segment.previous;
    }
    Ok((fence, upper))
}

/// 生成与读取身份解耦的纯历史首屏投影（不含可复用 wire cursor、队列、审批或收据）。
pub(crate) fn build_baseline(
    root: &Path,
    thread: &Thread,
    max_bytes: usize,
    max_items: Option<usize>,
    precomputed_bounds: Option<(Option<String>, Option<String>)>,
    clipped_hot_turns: bool,
    has_older_outside_slice: bool,
) -> crate::Result<(Value, BaselineBoundary)> {
    let metadata = thread_metadata_for_conversation(thread, true);
    let empty_active = thread
        .turns
        .last()
        .filter(|turn| turn.status == TurnStatus::InProgress && turn.items.is_empty())
        .cloned();
    let (fence, upper) = match precomputed_bounds {
        Some(bounds) => bounds,
        None => initial_bounds(root, thread)?,
    };
    // 用等长 64-hex 占位 scope 精确测量带游标后的字节预算，落盘前清除所有 wire cursor。
    let cursor = Cursor {
        scope: "0".repeat(64),
        fence: fence.clone(),
        upper: upper.clone(),
        before: None,
        item: None,
        offset: 0,
        version: None,
        conversation: true,
    };
    let mut head = json!({"cwd": metadata.cwd, "thread": metadata});
    let run = |template: &Value| {
        assemble_page(
            root,
            thread,
            &cursor,
            max_bytes,
            max_items,
            Some(template),
            empty_active.as_ref(),
            !clipped_hot_turns,
            has_older_outside_slice,
        )
    };
    let (mut result, has_next_page, next_before, has_budget_deferred_item) =
        match head["thread"]["dynamicTools"]
            .as_array()
            .map(Vec::len)
            .filter(|&count| count > 0)
        {
            None => run(&head)?,
            Some(count) => {
                let first = if bytes(&head) <= max_bytes {
                    Some(run(&head))
                } else {
                    None
                };
                match first {
                    Some(Ok(ok)) => ok,
                    Some(Err(error))
                        if !matches!(
                            error,
                            crate::Error::HistoryRead {
                                reason: "HISTORY_BUDGET_TOO_SMALL",
                                ..
                            }
                        ) =>
                    {
                        return Err(error);
                    }
                    _ => {
                        head["thread"]
                            .as_object_mut()
                            .unwrap()
                            .remove("dynamicTools");
                        head["thread"]["deferredDynamicToolCount"] = json!(count);
                        run(&head)?
                    }
                }
            }
        };
    // 落盘前剥离 wire cursor 与临时 history 对象，由各订阅在读取时按本次读取身份现签。
    if let Some(object) = result.as_object_mut() {
        object.remove("history");
    }
    if let Some(turns) = result["thread"]["turns"].as_array_mut() {
        for turn in turns {
            if let Some(items) = turn["items"].as_array_mut() {
                for item in items {
                    if item.get("type").and_then(Value::as_str) == Some("historyDeferred")
                        && let Some(object) = item.as_object_mut()
                    {
                        object.insert("cursor".into(), Value::String(String::new()));
                    }
                }
            }
        }
    }
    let boundary = BaselineBoundary {
        fence,
        upper,
        complete: !has_next_page,
        next_before,
        conversation: true,
        has_budget_deferred_item,
    };
    Ok((result, boundary))
}

/// 为当前订阅身份现签首屏与 deferred item 游标，不复用跨订阅 wire cursor。
pub(crate) fn stamp_baseline_cursors(
    payload: &mut Value,
    boundary: &BaselineBoundary,
    identity: &str,
    thread_id: &str,
    session_id: &str,
) -> String {
    let scope = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&(identity, thread_id, session_id, "own")).unwrap())
    );
    let base = Cursor {
        scope,
        fence: boundary.fence.clone(),
        upper: boundary.upper.clone(),
        before: None,
        item: None,
        offset: 0,
        version: None,
        conversation: boundary.conversation,
    };
    let snapshot_id = base.snapshot();
    // 进行中回合仅保留未封存条目时，next_before 合法为 None（下一页从 upper 开始），
    // 因此是否生成 nextCursor 必须由 !boundary.complete 决定，不能把 next_before=None 当成 complete=true。
    let next_cursor = (!boundary.complete).then(|| {
        let mut next = base.clone();
        next.before = boundary.next_before.clone();
        next.encoded()
    });
    if let Some(turns) = payload["thread"]["turns"].as_array_mut() {
        for turn in turns {
            if let Some(items) = turn["items"].as_array_mut() {
                for item in items {
                    if item.get("type").and_then(Value::as_str) == Some("historyDeferred")
                        && let (Some(item_id), Some(version)) = (
                            item.get("id").and_then(Value::as_str).map(str::to_owned),
                            item.get("version")
                                .and_then(Value::as_str)
                                .map(str::to_owned),
                        )
                    {
                        let mut fragment = base.clone();
                        fragment.item = Some(item_id);
                        fragment.version = Some(version);
                        fragment.offset = 0;
                        if let Some(object) = item.as_object_mut() {
                            object.insert("cursor".into(), Value::String(fragment.encoded()));
                        }
                    }
                }
            }
        }
    }
    payload["history"] = json!({
        "snapshotId": snapshot_id,
        "nextCursor": next_cursor,
        "complete": next_cursor.is_none(),
    });
    snapshot_id
}

fn build_tool_preview(item_value: &Value, max_bytes: usize) -> Option<Value> {
    if item_value["type"].as_str() != Some("dynamicToolCall") {
        return None;
    }
    let mut preview = item_value.clone();
    if let Some(arguments) = preview["arguments"].as_object_mut() {
        arguments.retain(|key, value| {
            matches!(
                key.as_str(),
                "path"
                    | "file_path"
                    | "command"
                    | "argv"
                    | "cwd"
                    | "query"
                    | "pattern"
                    | "processId"
                    | "skill"
                    | "resource"
                    | "operation"
                    | "url"
            ) && bytes(value) <= 4096
        });
    }
    if let Some(execution) = preview["execution"].as_object_mut() {
        execution.retain(|key, _| {
            matches!(
                key.as_str(),
                "runtimeEpoch"
                    | "scopeId"
                    | "operationId"
                    | "outcome"
                    | "startedAtMs"
                    | "completedAtMs"
                    | "durationMs"
                    | "backend"
                    | "interactiveResult"
            )
        });
    }
    if matches!(
        preview["tool"].as_str(),
        Some("run_command" | "verify_command" | "read_process" | "terminate_process")
    ) {
        if let Some(parts) = preview["contentItems"].as_array_mut() {
            for part in parts {
                if let Some(text) = part["text"].as_str()
                    && let Ok(Value::Object(mut result)) = serde_json::from_str::<Value>(text)
                {
                    result.remove("stdout");
                    result.remove("stderr");
                    part["text"] = json!(serde_json::to_string(&result).unwrap());
                }
            }
        }
    } else if preview["tool"].as_str() == Some("fs_stat") && preview["success"] == json!(false) {
        // 仅保留结构化错误码（如 NOT_FOUND），让折叠态预览与展开态在探测摘要计数上保持一致。
        let code = preview["contentItems"]
            .as_array()
            .and_then(|parts| parts.first())
            .filter(|part| matches!(part["type"].as_str(), Some("inputText" | "text")))
            .and_then(|part| part["text"].as_str())
            .and_then(|text| serde_json::from_str::<Value>(text).ok())
            .and_then(|value| value["error"]["code"].as_str().map(str::to_owned));
        preview["contentItems"] = match code {
            Some(code) => json!([{
                "type": "inputText",
                "text": json!({"error": {"code": code}}).to_string()
            }]),
            None => Value::Null,
        };
    } else {
        preview["contentItems"] = Value::Null;
    }
    (bytes(&preview) < max_bytes / 4).then_some(preview)
}

fn defer_entry(value: &mut Value, cursor: &Cursor, max_bytes: usize, include_preview: bool) {
    let preview = include_preview
        .then(|| build_tool_preview(&value["item"], max_bytes))
        .flatten();
    let (version, total_bytes) = hash_and_count(value);
    let item_id = value["sourceItemId"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let original_type = value["item"]["type"].clone();
    let mut fragment = cursor.clone();
    fragment.item = Some(item_id.clone());
    fragment.before = None;
    fragment.version = Some(version.clone());
    fragment.offset = 0;
    value["item"] = json!({
        "type": "historyDeferred",
        "id": item_id,
        "originalType": original_type,
        "cursor": fragment.encoded(),
        "version": version,
        "totalBytes": total_bytes
    });
    if let Some(preview) = preview {
        value["item"]["preview"] = preview;
    }
}

/// 当进行中回合的未封存尾部条目合计超过页预算时，不能在未封存条目间切页（下一页游标仅扫描已封存条目），
/// 改为优先将最大的未封存条目折叠为 `historyDeferred`，必要时再剥离 `preview`，直至未封存前缀可放入页预算。
fn shrink_unsealed_prefix(
    data: &mut [Value],
    checkpoints: &mut [(Option<String>, Option<String>, bool, bool)],
    unsealed_end: usize,
    cursor: &Cursor,
    max_bytes: usize,
    fits_unsealed: impl Fn(&[Value]) -> bool,
) -> bool {
    if unsealed_end == 0 {
        return false;
    }
    while !fits_unsealed(&data[..unsealed_end]) {
        if let Some((index, _)) = (0..unsealed_end)
            .filter(|&i| data[i]["item"]["type"].as_str() != Some("historyDeferred"))
            .map(|i| (i, bytes(&data[i]["item"])))
            .max_by_key(|&(_, size)| size)
        {
            defer_entry(&mut data[index], cursor, max_bytes, cursor.conversation);
            checkpoints[index].3 = true;
            continue;
        }
        if let Some((index, _)) = (0..unsealed_end)
            .filter(|&i| data[i]["item"].get("preview").is_some())
            .map(|i| (i, bytes(&data[i]["item"])))
            .max_by_key(|&(_, size)| size)
        {
            if let Some(object) = data[index]["item"].as_object_mut() {
                object.remove("preview");
            }
            checkpoints[index].3 = true;
            continue;
        }
        return false;
    }
    true
}

#[expect(
    clippy::too_many_arguments,
    reason = "归档遍历和热切片共享条数、字节及边界约束"
)]
fn assemble_page(
    root: &Path,
    thread: &Thread,
    cursor: &Cursor,
    max_bytes: usize,
    max_items: Option<usize>,
    template: Option<&Value>,
    empty_active_turn: Option<&Turn>,
    walk_archive: bool,
    has_older_outside_slice: bool,
) -> crate::Result<(Value, bool, Option<String>, bool)> {
    let snapshot = cursor.snapshot();
    let observing = template.is_some();
    let mut data = Vec::new();
    let mut checkpoints: Vec<(Option<String>, Option<String>, bool, bool)> = Vec::new();
    let mut fitted = 0;
    let mut check_at = 1;
    let mut singleton_overhead: Option<(String, usize)> = None;
    let mut cached_turn_presentation: Option<(String, Value)> = None;
    let mut found = cursor.before.is_none();
    let mut sealed = false;
    let mut next = None;
    let mut next_before = None;
    let mut truncated = false;
    // 对话投影会过滤 ModelContext；按倒序扫描把指向隐藏 ModelContext 的 afterItemId 映射到同轮最近的前置公开条目。
    let mut pending_hidden: Option<(String, Vec<String>)> = None;
    let mut hidden_anchors: std::collections::HashMap<(String, String), Option<String>> =
        std::collections::HashMap::new();
    walk_scoped(root, thread, walk_archive, |turn, item, at_segment_end| {
        if cursor.conversation {
            if let Some((prev_turn_id, _)) = &pending_hidden
                && prev_turn_id != &turn.id
            {
                let (prev_turn_id, ids) = pending_hidden.take().unwrap();
                for hidden_id in ids {
                    hidden_anchors.insert((prev_turn_id.clone(), hidden_id), None);
                }
            }
            if matches!(item, Item::ModelContext { .. }) {
                pending_hidden
                    .get_or_insert_with(|| (turn.id.clone(), Vec::new()))
                    .1
                    .push(item.id().to_owned());
            } else if let Some((prev_turn_id, ids)) = pending_hidden.take() {
                for hidden_id in ids {
                    hidden_anchors.insert(
                        (prev_turn_id.clone(), hidden_id),
                        Some(item.id().to_owned()),
                    );
                }
            }
        }
        if !sealed {
            sealed = cursor.upper.as_deref() == Some(item.id());
        }
        if !observing && !sealed {
            return Ok(false);
        }
        if !found {
            found = cursor.before.as_deref() == Some(item.id());
            return Ok(false);
        }
        if cursor.conversation && matches!(item, Item::ModelContext { .. }) {
            return Ok(false);
        }
        // 此处保持原始 turn 头不变，确保 defer_entry 计算的 historyDeferred.version 与分片回读一致；
        // 隐藏锚点重映射延后到全部折叠/预算裁剪完成后再应用到返回的公开 turn 头。
        let presentation = match cached_turn_presentation.as_ref() {
            Some((id, cached)) if id == &turn.id => cached.clone(),
            _ => {
                let built = turn_presentation(turn, cursor.conversation);
                cached_turn_presentation = Some((turn.id.clone(), built.clone()));
                built
            }
        };
        let mut value = entry_with_presentation(thread, turn, item, presentation);
        let mut after = cursor.clone();
        let before_id = sealed.then(|| item.id().to_owned());
        after.before = before_id.clone();
        let candidate_next = Some(after.encoded());
        let cursor_bytes = serde_json::to_vec(&candidate_next).unwrap().len();
        let overhead = match singleton_overhead.as_ref() {
            Some((id, overhead)) if id == &turn.id => *overhead,
            _ => {
                let item_val = value["item"].take();
                let source_item_id = if observing {
                    Value::Null
                } else {
                    value["sourceItemId"].take()
                };
                let single = projected(
                    template,
                    empty_active_turn,
                    &snapshot,
                    std::slice::from_ref(&value),
                    candidate_next.clone(),
                    cursor.conversation,
                );
                let null_placeholders = if observing {
                    bytes(&Value::Null)
                } else {
                    2 * bytes(&Value::Null)
                };
                let overhead = bytes(&single) - null_placeholders - cursor_bytes;
                value["item"] = item_val;
                if !observing {
                    value["sourceItemId"] = source_item_id;
                }
                singleton_overhead = Some((turn.id.clone(), overhead));
                overhead
            }
        };
        let variable_id_bytes = if observing {
            0
        } else {
            bytes(&value["sourceItemId"])
        };
        let single_bytes = overhead + variable_id_bytes + bytes(&value["item"]) + cursor_bytes;
        if at_segment_end {
            singleton_overhead = None;
            cached_turn_presentation = None;
        }
        // 对话正文直接渲染问答、子 Agent 交接及定时任务保存卡片，观察视图不能折叠为 historyDeferred。
        let deferred_detail = cursor.conversation
            && turn.status != TurnStatus::InProgress
            && matches!(item,
                    Item::DynamicToolCall { tool, status: ToolStatus::Completed, success: Some(true), execution, .. } if execution.outcome == areal_protocol::ToolOutcome::Succeeded && !matches!(tool.as_str(),
                        "ask_user_question"
                            | "agent_spawn"
                            | "agent_spawn_configured"
                            | "agent_wait"
                            | "agent_wait_any"
                            | "agent_wait_all"
                            | "scheduled_task_create"
                            | "scheduled_task_update"
                            | "scheduled_task_control"));
        let budget_deferred = single_bytes > max_bytes && !deferred_detail;
        if single_bytes > max_bytes || deferred_detail {
            defer_entry(
                &mut value,
                cursor,
                max_bytes,
                deferred_detail || cursor.conversation,
            );
            if value["item"].get("preview").is_some() {
                let deferred_single_bytes =
                    overhead + variable_id_bytes + bytes(&value["item"]) + cursor_bytes;
                if deferred_single_bytes > max_bytes
                    && let Some(object) = value["item"].as_object_mut()
                {
                    object.remove("preview");
                }
            }
        }
        data.push(value);
        checkpoints.push((candidate_next, before_id, sealed, budget_deferred));
        let hit_item_limit = max_items.is_some_and(|limit| data.len() > limit);
        if data.len() < check_at && !at_segment_end && !hit_item_limit {
            return Ok(false);
        }
        let fits_slice = |slice: &[Value], next_cursor: Option<String>| {
            max_items.is_none_or(|limit| slice.len() <= limit)
                && bytes(&projected(
                    template,
                    empty_active_turn,
                    &snapshot,
                    slice,
                    next_cursor,
                    cursor.conversation,
                )) <= max_bytes
        };
        if !fits_slice(&data, checkpoints[data.len() - 1].0.clone()) {
            let unsealed_end = checkpoints
                .iter()
                .position(|checkpoint| checkpoint.2)
                .unwrap_or(data.len());
            if unsealed_end > 0
                && max_items.is_none_or(|limit| unsealed_end <= limit)
                && !fits_slice(
                    &data[..unsealed_end],
                    checkpoints[unsealed_end - 1].0.clone(),
                )
            {
                let unsealed_next = checkpoints[unsealed_end - 1].0.clone();
                if shrink_unsealed_prefix(
                    &mut data,
                    &mut checkpoints,
                    unsealed_end,
                    cursor,
                    max_bytes,
                    |slice| fits_slice(slice, unsealed_next.clone()),
                ) {
                    if fits_slice(&data, checkpoints[data.len() - 1].0.clone()) {
                        fitted = data.len();
                        check_at = fitted.saturating_mul(2);
                        next = checkpoints[fitted - 1].0.clone();
                        next_before = checkpoints[fitted - 1].1.clone();
                        return Ok(false);
                    }
                    fitted = fitted.max(unsealed_end);
                }
            }
            let mut overflow = data.len();
            while overflow - fitted > 1 {
                let middle = fitted + (overflow - fitted) / 2;
                if fits_slice(&data[..middle], checkpoints[middle - 1].0.clone()) {
                    fitted = middle;
                } else {
                    overflow = middle;
                }
            }
            if fitted == 0 || !checkpoints[overflow - 1].2 {
                return Err(failure(thread, "HISTORY_BUDGET_TOO_SMALL", None));
            }
            if let Some(boundary) = (1..=fitted).rev().find(|&count| {
                data.get(count)
                    .is_some_and(|older| data[count - 1]["sourceTurnId"] != older["sourceTurnId"])
            }) {
                fitted = boundary;
            }
            data.truncate(fitted);
            next = checkpoints[fitted - 1].0.clone();
            next_before = checkpoints[fitted - 1].1.clone();
            truncated = true;
            return Ok(true);
        }
        fitted = data.len();
        check_at = fitted.saturating_mul(2);
        next = checkpoints[fitted - 1].0.clone();
        next_before = checkpoints[fitted - 1].1.clone();
        Ok(false)
    })?;
    if !found {
        return Err(failure(thread, "HISTORY_CURSOR_STALE", None));
    }
    // 某些回合最旧条目为被过滤的 ModelContext 时，循环末尾可能未触发 at_segment_end 的预算检查。
    if !truncated && !data.is_empty() && data.len() > fitted {
        let fits_slice = |slice: &[Value], next_cursor: Option<String>| {
            max_items.is_none_or(|limit| slice.len() <= limit)
                && bytes(&projected(
                    template,
                    empty_active_turn,
                    &snapshot,
                    slice,
                    next_cursor,
                    cursor.conversation,
                )) <= max_bytes
        };
        let full_tail_next = has_older_outside_slice
            .then(|| checkpoints[data.len() - 1].0.clone())
            .flatten();
        let mut tail_fits_as_is = fits_slice(&data, full_tail_next.clone());
        if !tail_fits_as_is {
            let unsealed_end = checkpoints
                .iter()
                .position(|checkpoint| checkpoint.2)
                .unwrap_or(data.len());
            let unsealed_next = (unsealed_end > 0
                && (unsealed_end < data.len() || has_older_outside_slice))
                .then(|| checkpoints[unsealed_end - 1].0.clone())
                .flatten();
            if unsealed_end > 0
                && max_items.is_none_or(|limit| unsealed_end <= limit)
                && !fits_slice(&data[..unsealed_end], unsealed_next.clone())
                && shrink_unsealed_prefix(
                    &mut data,
                    &mut checkpoints,
                    unsealed_end,
                    cursor,
                    max_bytes,
                    |slice| fits_slice(slice, unsealed_next.clone()),
                )
            {
                tail_fits_as_is = fits_slice(&data, full_tail_next.clone());
                if !tail_fits_as_is {
                    fitted = fitted.max(unsealed_end);
                }
            }
        }
        if !tail_fits_as_is {
            let mut overflow = data.len();
            while overflow - fitted > 1 {
                let middle = fitted + (overflow - fitted) / 2;
                if fits_slice(&data[..middle], checkpoints[middle - 1].0.clone()) {
                    fitted = middle;
                } else {
                    overflow = middle;
                }
            }
            if fitted == 0 || !checkpoints[overflow - 1].2 {
                return Err(failure(thread, "HISTORY_BUDGET_TOO_SMALL", None));
            }
            if let Some(boundary) = (1..=fitted).rev().find(|&count| {
                data.get(count)
                    .is_some_and(|older| data[count - 1]["sourceTurnId"] != older["sourceTurnId"])
            }) {
                fitted = boundary;
            }
            data.truncate(fitted);
            next = checkpoints[fitted - 1].0.clone();
            next_before = checkpoints[fitted - 1].1.clone();
            truncated = true;
        } else {
            fitted = data.len();
            next = checkpoints[fitted - 1].0.clone();
            next_before = checkpoints[fitted - 1].1.clone();
        }
    }
    if data.is_empty() {
        if has_older_outside_slice {
            return Err(failure(thread, "HISTORY_BUDGET_TOO_SMALL", None));
        }
        next = None;
        next_before = None;
    } else if !truncated {
        if has_older_outside_slice {
            // 裁剪切片已耗尽但更早的热回合或归档仍存在：必须保留续读游标，不能标为 complete=true。
            if next_before.is_none() {
                return Err(failure(thread, "HISTORY_BUDGET_TOO_SMALL", None));
            }
        } else {
            next = None;
            next_before = None;
        }
    }
    if cursor.conversation {
        if !truncated && let Some((prev_turn_id, ids)) = pending_hidden.take() {
            for hidden_id in ids {
                hidden_anchors.insert((prev_turn_id.clone(), hidden_id), None);
            }
        }
        if !hidden_anchors.is_empty() {
            for row in &mut data {
                if let Some(turn_id) = row["sourceTurnId"].as_str().map(str::to_owned) {
                    remap_trace_anchors(&mut row["turn"], &turn_id, &hidden_anchors);
                }
            }
        }
    }
    let has_next_page = next.is_some();
    let has_budget_deferred_item = checkpoints[..data.len()]
        .iter()
        .any(|checkpoint| checkpoint.3);
    let result = projected(
        template,
        empty_active_turn,
        &snapshot,
        &data,
        next,
        cursor.conversation,
    );
    if bytes(&result) > max_bytes {
        return Err(failure(thread, "HISTORY_BUDGET_TOO_SMALL", None));
    }
    Ok((result, has_next_page, next_before, has_budget_deferred_item))
}

#[cfg(test)]
mod conversation_projection_tests {
    use super::*;
    use areal_protocol::desktop::{DesktopState, Interaction, PermissionGrant};

    #[test]
    fn conversation_projection_keeps_final_request_usage_for_long_turns() {
        let activities: Vec<_> = (1..=30)
            .map(|i| {
                json!({
                    "id": format!("request-{i}"), "kind":"model", "label":"request",
                    "startedAtMs":i, "status":"completed",
                    "usage":{"inputTokens":i * 1000, "outputTokens":200}
                })
            })
            .collect();
        let turn: Turn = serde_json::from_value(json!({
            "id":"long","status":"completed","items":[], "trace":{"activities":activities}
        }))
        .unwrap();
        let trace = conversation_turn_trace(&turn);
        assert_eq!(trace["activities"].as_array().unwrap().len(), 1);
        assert_eq!(trace["activities"][0]["usage"]["inputTokens"], 30000);
    }

    #[test]
    fn settled_long_turn_keeps_last_measured_request_after_retry() {
        let mut activities: Vec<_> = (1..=20)
            .map(|i| {
                json!({
                    "id": format!("request-{i}"), "logicalId":format!("model-{i}"),
                    "kind":"model", "label":"request", "startedAtMs":i, "status":"completed",
                    "usage":{"inputTokens":i * 1000, "outputTokens":200}
                })
            })
            .collect();
        activities.insert(
            1,
            json!({
                "kind":"retryWait","id":"retry","logicalId":"model-2",
                "label":"retry","startedAtMs":1,"status":"completed"
            }),
        );
        activities.push(json!({
            "kind":"model","id":"unmeasured","label":"request",
            "startedAtMs":21,"status":"completed"
        }));
        activities.push(json!({
            "kind":"model","id":"error","label":"request",
            "startedAtMs":22,"status":"failed","usage":{"inputTokens":1,"outputTokens":0}
        }));
        for status in ["interrupted", "failed", "completed"] {
            let turn: Turn = serde_json::from_value(json!({
                "id":"long","status":status,"items":[], "trace":{"activities":activities}
            }))
            .unwrap();
            let trace = conversation_turn_trace(&turn);
            let models: Vec<_> = trace["activities"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|a| a["kind"] == "model")
                .map(|a| a["usage"]["inputTokens"].as_u64().unwrap_or_default())
                .collect();
            assert_eq!(models, [2000, 20000], "{status}");
        }
    }

    #[test]
    fn conversation_projection_defers_oversized_pending_and_bounds_empty_active_turn() {
        let big_args = json!({"files": [{"path": "book.json", "text": "x".repeat(60_000)}]});
        let small_args = json!({"command": "ls"});
        let mut desktop = DesktopState::default();
        desktop.permission_grants.push(PermissionGrant {
            key: "k".repeat(64),
            tool: "edit_files".into(),
            arguments: big_args.clone(),
        });
        desktop.interactions = vec![
            Interaction {
                request_id: "expired".into(),
                thread_id: "t".into(),
                turn_id: "turn-0".into(),
                call_id: "c0".into(),
                kind: "approval".into(),
                status: "expired".into(),
                settlement_reason: Some("timeout".into()),
                expires_at: 1,
                questions: vec![],
                tool: Some("edit_files".into()),
                generation: None,
                effective_permissions: Some(
                    json!({"rememberAllowed": true, "grant": {"arguments": big_args}}),
                ),
                effective_arguments: Some(big_args.clone()),
                arguments_digest: Some("d0".into()),
                response: None,
            },
            Interaction {
                request_id: "pending-small".into(),
                thread_id: "t".into(),
                turn_id: "turn-1".into(),
                call_id: "c1".into(),
                kind: "approval".into(),
                status: "pending".into(),
                settlement_reason: None,
                expires_at: 4_000_000_000,
                questions: vec![],
                tool: Some("run_command".into()),
                generation: None,
                effective_permissions: Some(
                    json!({"rememberAllowed": true, "reviewFallback": "timeout", "grant": {"key": "k"}, "runtime": {"caps": "r".repeat(5000)}}),
                ),
                effective_arguments: Some(small_args.clone()),
                arguments_digest: Some("d1".into()),
                response: None,
            },
            Interaction {
                request_id: "pending-big".into(),
                thread_id: "t".into(),
                turn_id: "turn-1".into(),
                call_id: "c2".into(),
                kind: "approval".into(),
                status: "pending".into(),
                settlement_reason: None,
                expires_at: 4_000_000_000,
                questions: vec![],
                tool: Some("edit_files".into()),
                generation: None,
                effective_permissions: Some(
                    json!({"rememberAllowed": true, "grant": {"arguments": big_args}, "runtime": {"caps": "r".repeat(5000)}}),
                ),
                effective_arguments: Some(big_args),
                arguments_digest: Some("d2".into()),
                response: None,
            },
        ];
        let activities: Vec<Value> = (0..90)
            .map(|i| {
                json!({
                    "id": format!("a-{i}"),
                    "kind": "model",
                    "label": format!("round {i}"),
                    "startedAtMs": i,
                    "completedAtMs": i + 1,
                    "durationMs": 1,
                    "status": "completed",
                })
            })
            .collect();
        let active_turn: Turn = serde_json::from_value(json!({
            "id": "turn-active",
            "status": "inProgress",
            "items": [],
            "startedAt": 1,
            "trace": { "startedAtMs": 1, "activities": activities },
            "instructionSnapshot": "s".repeat(40_000),
        }))
        .unwrap();
        let mut thread: Thread = serde_json::from_value(json!({
            "id": "t",
            "sessionId": "t",
            "parentThreadId": null,
            "preview": "preview",
            "modelProvider": "p",
            "createdAt": 1,
            "updatedAt": 1,
            "status": { "type": "idle" },
            "cwd": "/tmp/w",
            "cliVersion": "0.1.0",
            "source": "appServer",
            "ephemeral": false,
            "turns": [],
        }))
        .unwrap();
        thread.desktop = Some(desktop);

        let meta = thread_metadata_for_conversation(&thread, false);
        let projected_desktop = meta.desktop.as_ref().unwrap();
        assert!(projected_desktop.permission_grants.is_empty());
        assert_eq!(projected_desktop.interactions.len(), 2);
        let small = &projected_desktop.interactions[0];
        assert_eq!(small.request_id, "pending-small");
        assert_eq!(small.effective_arguments, Some(small_args));
        let small_perms = small.effective_permissions.as_ref().unwrap();
        assert_eq!(small_perms["rememberAllowed"], true);
        assert_eq!(small_perms["reviewFallback"], "timeout");
        assert!(small_perms.get("grant").is_none());
        assert!(small_perms.get("runtime").is_none());

        let big = &projected_desktop.interactions[1];
        assert_eq!(big.request_id, "pending-big");
        assert!(big.effective_arguments.is_none());
        let big_perms = big.effective_permissions.as_ref().unwrap();
        assert_eq!(big_perms["argumentsDeferred"], true);
        assert!(big_perms["argumentsBytes"].as_u64().unwrap() > 60_000);
        assert!(big_perms.get("grant").is_none());

        // 空活动 Turn 在 conversation 投影中也必须走轻量 turn 头（不含 instructionSnapshot，trace 裁剪）。
        let template = json!({"cwd": meta.cwd, "thread": meta});
        let page = projected(Some(&template), Some(&active_turn), "snap", &[], None, true);
        assert!(bytes(&page) < 16 * 1024);
        let turn_val = &page["thread"]["turns"][0];
        assert_eq!(turn_val["id"], "turn-active");
        assert!(turn_val.get("instructionSnapshot").is_none());
        assert!(turn_val["trace"]["activities"].as_array().unwrap().len() <= 64);
    }

    #[test]
    fn conversation_projection_defers_oversized_questions_and_retains_pending_queue_items() {
        use areal_protocol::desktop::{Question, QueueItem};

        let mut desktop = DesktopState::default();
        // 合法的 8 题同步提问（每题标题 <= 4096 B，8 个 <= 1024 B 需 JSON 转义的选项）总计可超 128 KiB，必须在首屏被标记延迟读取。
        let large_questions: Vec<Question> = (0..8)
            .map(|i| Question {
                id: format!("q-{i}"),
                title: "题".repeat(1_300),
                options: (0..8)
                    .map(|j| format!("opt-{j}-\"{}\"", "\\".repeat(1_000)))
                    .collect(),
                allow_free_text: true,
            })
            .collect();
        let small_questions = vec![Question {
            id: "q-small".into(),
            title: "选一个".into(),
            options: vec!["A".into(), "B".into()],
            allow_free_text: false,
        }];
        desktop.interactions = vec![
            Interaction {
                request_id: "q-small-req".into(),
                thread_id: "t".into(),
                turn_id: "turn-1".into(),
                call_id: "c1".into(),
                kind: "question".into(),
                status: "pending".into(),
                settlement_reason: None,
                expires_at: 4_000_000_000,
                questions: small_questions.clone(),
                tool: Some("ask_user_question".into()),
                generation: None,
                effective_permissions: None,
                effective_arguments: None,
                arguments_digest: None,
                response: None,
            },
            Interaction {
                request_id: "q-big-req".into(),
                thread_id: "t".into(),
                turn_id: "turn-1".into(),
                call_id: "c2".into(),
                kind: "question".into(),
                status: "pending".into(),
                settlement_reason: None,
                expires_at: 4_000_000_000,
                questions: large_questions,
                tool: Some("ask_user_question".into()),
                generation: None,
                effective_permissions: None,
                effective_arguments: None,
                arguments_digest: None,
                response: None,
            },
        ];
        let make_queue = |id: &str, status: &str| QueueItem {
            id: id.into(),
            input: vec![],
            configuration: Default::default(),
            submitted_by: "owner".into(),
            status: status.into(),
            turn_id: None,
            queued_at_ms: None,
        };
        desktop.queue.items = vec![
            make_queue("q-pending", "pending"),
            make_queue("q-running", "running"),
            make_queue("q-completed", "completed"),
            make_queue("q-cancelled", "cancelled"),
        ];
        let mut thread: Thread = serde_json::from_value(json!({
            "id": "t",
            "sessionId": "t",
            "parentThreadId": null,
            "preview": "preview",
            "modelProvider": "p",
            "createdAt": 1,
            "updatedAt": 1,
            "status": { "type": "idle" },
            "cwd": "/tmp/w",
            "cliVersion": "0.1.0",
            "source": "appServer",
            "ephemeral": false,
            "turns": [],
        }))
        .unwrap();
        thread.desktop = Some(desktop);

        let meta = thread_metadata_for_conversation(&thread, false);
        let projected_desktop = meta.desktop.as_ref().unwrap();
        let queue_ids: Vec<&str> = projected_desktop
            .queue
            .items
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(queue_ids, vec!["q-pending", "q-running"]);

        assert_eq!(projected_desktop.interactions.len(), 2);
        let small = &projected_desktop.interactions[0];
        assert_eq!(small.questions.len(), 1);
        assert!(
            small
                .effective_permissions
                .as_ref()
                .and_then(|v| v.get("questionsDeferred"))
                .is_none()
        );

        let big = &projected_desktop.interactions[1];
        assert!(big.questions.is_empty());
        let perms = big.effective_permissions.as_ref().unwrap();
        assert_eq!(perms["questionsDeferred"], true);
        assert!(perms["questionsBytes"].as_u64().unwrap() > 128 * 1024);
        assert!(serialized_bytes(&meta) < 8 * 1024);
    }
}
