use super::*;
use areal_protocol::{ToolExecution, ToolOutcome, ToolStatus};
use areal_runtime_client::Client;
use areal_runtime_protocol as rt;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use model::ToolCall;
use serde::Deserialize;
use std::path::PathBuf;

pub(crate) const BACKGROUND_CLEANUP_WARNING: &str = "Runtime sent a cleanup signal to background descendants after the command leader exited. Inspect partial outputs before restarting. For long-running work, start the executable directly with yieldMs and poll its processId with read_process within this Turn.";

pub(crate) const MAX_RESULT: usize = 16 * 1024;

fn result_limit(name: &str) -> usize {
    // read_file 的 46 KiB 页另留路径、版本、原文引用和传输包装空间。
    if name == "read_file" {
        48 * 1024
    } else {
        MAX_RESULT
    }
}
// 原始进程页、二进制表示和原生验证回执各自有界；额外按最终 JSON 长度限制程序机器结果。
const MAX_PROGRAM_PROCESS_PAGE: usize = rt::MAX_FILE_CHUNK + 2 * MAX_RESULT;
pub(super) const MIN_TOOL_OUTPUT_BUDGET: usize = MAX_RESULT * 2 + 4096;
pub(super) const HANDOFF_OUTPUT_RESERVE: usize = 8 * 1024;
// Leave room for process metadata and JSON framing after stdout/stderr are
// escaped. Control-heavy output can expand several times in the model payload.
pub(crate) const MODEL_OUTPUT_HEADROOM: usize = 4096;

fn unexecuted_workspace_conflict(item: &Item) -> bool {
    let Item::DynamicToolCall {
        status: ToolStatus::Failed,
        success: Some(false),
        execution,
        content_items: Some(content),
        ..
    } = item
    else {
        return false;
    };
    execution.outcome == ToolOutcome::Failed
        && execution.backend.as_deref() == Some("core")
        && content.iter().any(|part| {
            part["text"]
                .as_str()
                .and_then(|text| serde_json::from_str::<Value>(text).ok())
                .is_some_and(|result| {
                    result["error"]["code"] == "CONFLICT"
                        && result["error"]["message"].as_str().is_some_and(|message| {
                            message.starts_with("WORKSPACE_CHANGED_BEFORE_EXECUTION:")
                        })
                })
        })
}

fn repeat_arguments(call: &ToolCall) -> Value {
    serde_json::from_str(&call.arguments).unwrap_or_else(|_| Value::String(call.arguments.clone()))
}

fn previous_matching_failures(items: &[Item], call: &ToolCall, current_id: &str) -> usize {
    let arguments = repeat_arguments(call);
    // 只比较本 Turn 的原始调用；观察其他状态不会证明原调用已经恢复。
    // 同一调用的成功、未知或未完成结果都中断计数，不能推测它们没有副作用。
    items
        .iter()
        .rev()
        .filter(|item| !unexecuted_workspace_conflict(item))
        .filter_map(|item| match item {
            Item::DynamicToolCall {
                id,
                tool,
                arguments: previous,
                status,
                success,
                execution,
                ..
            } if id != current_id && tool == &call.name && previous == &arguments => Some(
                status == &ToolStatus::Failed
                    && success == &Some(false)
                    && execution.outcome == ToolOutcome::Failed,
            ),
            _ => None,
        })
        .take_while(|failed| *failed)
        .count()
}

fn consecutive_matching_failures(items: &[Item], call: &ToolCall) -> usize {
    let arguments = repeat_arguments(call);
    let mut count = 0;
    for item in items.iter().rev() {
        if unexecuted_workspace_conflict(item) {
            continue;
        }
        let Item::DynamicToolCall {
            tool,
            arguments: previous,
            status,
            success,
            execution,
            ..
        } = item
        else {
            continue;
        };
        if tool == &call.name && previous == &arguments {
            if *status == ToolStatus::Failed
                && *success == Some(false)
                && execution.outcome == ToolOutcome::Failed
            {
                count += 1;
                continue;
            }
            break;
        }
        // 只读检查不表示问题已修复；修改参数或执行其他操作后允许重新验证。
        if !matches!(
            tool.as_str(),
            "read_file"
                | "fs_read"
                | "fs_stat"
                | "fs_list"
                | "search_files"
                | "read_tool_result"
                | "task_state"
                | "read_history"
                | "read_conversation_context"
        ) {
            break;
        }
    }
    count
}
pub(crate) fn side_file_tool(name: &str, backend: &registry::Backend) -> bool {
    matches!(name, "fs_read" | "fs_list" | "fs_stat" | "search_files")
        && matches!(backend, registry::Backend::Builtin)
}
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub(super) struct CausalVersionConflict(pub String);

#[derive(Clone, Debug, PartialEq, Eq)]
enum AutoFileVersion {
    Valid { hash: String, settled_seq: u64 },
    Conflicted { settled_seq: u64 },
}

#[derive(Default)]
pub(crate) struct Handles {
    processes: BTreeMap<String, String>,
    process_scopes: BTreeMap<String, String>,
    // 仅复用同一 Turn、同一权限父域下、已证明进程清理完毕的专用命令域。
    pub(crate) idle_command_scopes: BTreeMap<String, Vec<String>>,
    pub(crate) running_command_scopes: BTreeMap<String, (String, String)>,
    process_commands: BTreeMap<String, Vec<String>>,
    cursors: BTreeMap<String, (String, String)>,
    versions: BTreeMap<String, (String, String)>,
    version_order: std::collections::VecDeque<String>,
    // 记录按因果序而非完成序演进的自动版本，与显式别名 FIFO 独立；淘汰旧路径时推进水位线阻止旧在途读重建自动版本。
    auto_versions: BTreeMap<String, AutoFileVersion>,
    version_seq: u64,
    cleared_version_seq: u64,
    evicted_version_seq: u64,
    process_snapshots: BTreeMap<String, Value>,
    verification: BTreeMap<String, String>,
    pub(crate) pending_verifications: HashSet<String>,
    environment_facts: BTreeMap<String, Value>,
}

fn short_handle(kind: char) -> String {
    // These are conveniences, never authorization capabilities. Runtime still
    // checks real process ownership and file CAS after Core resolves them.
    format!("{kind}{}", &uuid::Uuid::new_v4().simple().to_string()[..16])
}

impl Handles {
    pub(crate) fn snapshot_version_seq(&self) -> u64 {
        self.version_seq
    }

    pub(crate) fn clear_file_versions(&mut self) {
        self.versions.clear();
        self.version_order.clear();
        self.auto_versions.clear();
        self.version_seq = self.version_seq.saturating_add(1);
        self.cleared_version_seq = self.version_seq;
        self.evicted_version_seq = self.version_seq;
    }

    fn resolve(&self, name: &str, args: &mut Value, runtime: &RuntimeConfig) -> anyhow::Result<()> {
        if matches!(name, "fs_list" | "search_files")
            && args
                .get("path")
                .is_none_or(|v| v.is_null() || v.as_str() == Some(""))
        {
            args["path"] = json!(".");
        }
        if matches!(name, "run_command" | "verify_command")
            && args
                .get("cwd")
                .is_some_and(|v| v.is_null() || v.as_str() == Some(""))
        {
            args["cwd"] = json!(".");
        }
        for field in ["path", "cwd"] {
            if let Some(path) = args[field].as_str() {
                args[field] = json!(resource_uri(path, runtime)?);
            }
        }
        if matches!(name, "read_process" | "write_process" | "terminate_process") {
            if let Some(handle) = args["processId"].as_str().filter(|s| s.starts_with('p')) {
                args["processId"] =
                    json!(self.processes.get(handle).context(
                        "unknown or expired process alias; use an alias from this Turn"
                    )?);
            }
            if let Some(handle) = args["after"].as_str().filter(|s| s.starts_with('c')) {
                let (process, cursor) = self
                    .cursors
                    .get(handle)
                    .context("unknown or expired cursor alias; omit after to continue")?;
                anyhow::ensure!(
                    args["processId"] == *process,
                    "cursor belongs to another process"
                );
                args["after"] = json!(cursor);
            }
        }
        if let Some(handle) = args.get("fileVersion") {
            anyhow::ensure!(
                matches!(name, "fs_write" | "fs_apply_patches")
                    && args.get("expectedSha256").is_none(),
                "supply fileVersion or expectedSha256, never both"
            );
            let (path, hash) = self
                .versions
                .get(handle.as_str().context("fileVersion must be a string")?)
                .context("unknown or expired fileVersion; read the file again")?;
            anyhow::ensure!(
                *path == resource_uri(args["path"].as_str().context("path required")?, runtime)?,
                "fileVersion belongs to another path"
            );
            args.as_object_mut().unwrap().remove("fileVersion");
            args["expectedSha256"] = json!(hash);
        } else if matches!(name, "fs_write" | "fs_apply_patches")
            && args.get("expectedSha256").is_none()
        {
            let path = args["path"].as_str().context("path required")?;
            match self.auto_versions.get(path) {
                Some(AutoFileVersion::Valid { hash, .. }) => {
                    args["expectedSha256"] = json!(hash);
                }
                Some(AutoFileVersion::Conflicted { .. }) => {
                    return Err(CausalVersionConflict(format!(
                        "concurrent reads observed conflicting versions of {path}; read_file it again or supply an explicit fileVersion before editing"
                    ))
                    .into());
                }
                None if name == "fs_write" => {
                    // No known version only authorizes creation, never overwrite.
                    args["expectedSha256"] = Value::Null;
                }
                None => {
                    anyhow::bail!(
                        "read_file this path before editing; its observed version is managed automatically. After a conflict, read again. Example: read_file({{\"path\":\"src/code.py\"}}), then fs_apply_patches({{\"path\":\"src/code.py\",\"patches\":[{{\"oldText\":\"old\",\"newText\":\"new\"}}]}})"
                    );
                }
            }
        }
        Ok(())
    }

    #[cfg(test)]
    fn expose(&mut self, name: &str, args: &Value, value: &mut Value, runtime: &RuntimeConfig) {
        let started_after = self.version_seq;
        self.expose_causal(name, args, value, runtime, started_after, true);
    }

    fn expose_causal(
        &mut self,
        name: &str,
        args: &Value,
        value: &mut Value,
        runtime: &RuntimeConfig,
        started_after: u64,
        success: bool,
    ) {
        if success && name == "environment_info" && value["fingerprint"].is_string() {
            if self.environment_facts.len() >= 4 {
                self.environment_facts.clear();
            }
            self.environment_facts
                .insert(value["cwd"].as_str().unwrap_or("").into(), value.clone());
        }
        if let Some(process) = value["processId"].as_str().map(str::to_owned) {
            let alias = self
                .processes
                .iter()
                .find(|(_, p)| **p == process)
                .map(|(a, _)| a.clone())
                .unwrap_or_else(|| {
                    let alias = short_handle('p');
                    self.processes.insert(alias.clone(), process.clone());
                    alias
                });
            value["processId"] = json!(alias);
            if let Some(cursor) = value["nextCursor"].as_str().map(str::to_owned) {
                // One current cursor per process, not one allocation per poll.
                // An expired explicit cursor fails; omitting it resumes safely.
                self.cursors.retain(|_, (owner, _)| owner != &process);
                let alias = short_handle('c');
                self.cursors.insert(alias.clone(), (process, cursor));
                value["nextCursor"] = json!(alias);
            }
            let fields = [
                "processId",
                "state",
                "exitCode",
                "signal",
                "stopReason",
                "outputReadComplete",
                "nextCursor",
                "outputIntegrity",
                "commandStatus",
            ];
            let snapshot: serde_json::Map<_, _> = fields
                .into_iter()
                .filter_map(|k| value.get(k).map(|v| (k.to_owned(), v.clone())))
                .collect();
            self.process_snapshots
                .insert(alias, Value::Object(snapshot));
        }
        if success
            && matches!(
                name,
                "fs_read" | "read_file" | "fs_write" | "fs_create" | "fs_apply_patches"
            )
            && let Some(hash) = value["sha256"].as_str().map(str::to_owned)
            && let Some(path) = args["path"]
                .as_str()
                .and_then(|s| resource_uri(s, runtime).ok())
        {
            let alias = short_handle('v');
            self.versions
                .insert(alias.clone(), (path.clone(), hash.clone()));
            self.version_order.push_back(alias.clone());
            while self.version_order.len() > 128 {
                let evicted = self.version_order.pop_front().unwrap();
                self.versions.remove(&evicted);
            }
            self.version_seq = self.version_seq.saturating_add(1);
            let settled_seq = self.version_seq;
            if started_after >= self.cleared_version_seq {
                let next = match self.auto_versions.get(&path) {
                    None if started_after < self.evicted_version_seq => {
                        AutoFileVersion::Conflicted { settled_seq }
                    }
                    None => AutoFileVersion::Valid { hash, settled_seq },
                    Some(AutoFileVersion::Valid {
                        hash: prev_hash,
                        settled_seq: prev_seq,
                    }) => {
                        if started_after >= *prev_seq || prev_hash == &hash {
                            AutoFileVersion::Valid {
                                hash,
                                settled_seq: (*prev_seq).max(settled_seq),
                            }
                        } else {
                            AutoFileVersion::Conflicted {
                                settled_seq: (*prev_seq).max(settled_seq),
                            }
                        }
                    }
                    Some(AutoFileVersion::Conflicted {
                        settled_seq: prev_seq,
                    }) => {
                        if started_after >= *prev_seq {
                            AutoFileVersion::Valid { hash, settled_seq }
                        } else {
                            AutoFileVersion::Conflicted {
                                settled_seq: (*prev_seq).max(settled_seq),
                            }
                        }
                    }
                };
                self.auto_versions.insert(path.clone(), next);
                while self.auto_versions.len() > 256 {
                    let Some((oldest, oldest_seq)) = self
                        .auto_versions
                        .iter()
                        .filter(|(k, _)| *k != &path)
                        .min_by_key(|(_, entry)| match entry {
                            AutoFileVersion::Valid { settled_seq, .. } => (0u8, *settled_seq),
                            AutoFileVersion::Conflicted { settled_seq } => (1u8, *settled_seq),
                        })
                        .map(|(k, entry)| {
                            let seq = match entry {
                                AutoFileVersion::Valid { settled_seq, .. }
                                | AutoFileVersion::Conflicted { settled_seq } => *settled_seq,
                            };
                            (k.clone(), seq)
                        })
                    else {
                        break;
                    };
                    self.evicted_version_seq = self.evicted_version_seq.max(oldest_seq);
                    self.auto_versions.remove(&oldest);
                }
            }
            value["path"] = json!(path);
            value["fileVersion"] = json!(alias);
        }
    }

    pub(crate) fn pending_processes(&self) -> Vec<(String, String, String)> {
        self.processes
            .iter()
            .filter(|(alias, _)| {
                let observed = self.process_snapshots.get(*alias);
                !observed.is_some_and(|value| {
                    value["state"] == "exited"
                        && (value["exitCode"].is_i64() || value["signal"].is_string())
                })
            })
            .filter_map(|(alias, process)| {
                // 只结算经 Runtime 执行登记的进程，外部工具的同名 JSON 字段不是句柄。
                self.process_scopes
                    .get(process)
                    .map(|scope| (alias.clone(), process.clone(), scope.clone()))
            })
            .collect()
    }

    // 待验证句柄单独分页，不随普通观察列表截断；游标按别名排序，回收后仍可续页。
    pub(crate) fn pending_verification_page(&self, after: Option<&str>) -> Value {
        let mut rows = Vec::new();
        let mut next = None;
        let mut bytes = 0;
        for (alias, process) in &self.processes {
            if !self.pending_verifications.contains(process)
                || after.is_some_and(|a| alias.as_str() <= a)
            {
                continue;
            }
            let row = json!({"processId":alias,
                "state":self.process_snapshots.get(alias).and_then(|v| v.get("state")),
                "receiptPath":self.verification.get(process),
                "nextAction":"read_process"});
            let size = row.to_string().len();
            if !rows.is_empty() && (bytes + size > 4096 || rows.len() >= 16) {
                next = rows
                    .last()
                    .and_then(|v: &Value| v["processId"].as_str())
                    .map(str::to_owned);
                break;
            }
            bytes += size;
            rows.push(row);
        }
        json!({"count":self.pending_verifications.len(), "items":rows, "nextAfter":next,
            "guidance":"Use read_process for each original processId to observe its terminal state. File receipts and replacement commands do not clear pending observations. Exit/termination is not proof of a passed check. Follow nextAfter with task_state({pendingAfter: nextAfter})."})
    }

    fn snapshot(&self) -> Value {
        fn bounded(values: impl Iterator<Item = Value>) -> Value {
            let mut bytes = 0;
            let values: Vec<_> = values
                .take_while(|v| {
                    bytes += v.to_string().len();
                    bytes <= 5500
                })
                .collect();
            json!(values)
        }
        let mut paths = HashSet::new();
        let files = self.version_order.iter().rev().filter_map(|id| {
            let (path, _) = self.versions.get(id)?;
            if matches!(
                self.auto_versions.get(path),
                Some(AutoFileVersion::Conflicted { .. })
            ) {
                return None;
            }
            paths
                .insert(path)
                .then(|| json!({"path":path,"fileVersion":id}))
        });
        json!({"processes":bounded(self.process_snapshots.values().cloned()),
            "environmentFacts":bounded(self.environment_facts.values().map(|fact| json!({
                "cwd":fact["cwd"],"fingerprint":fact["fingerprint"],"sourceItemId":fact["sourceItemId"],
                "readback":"read_history(itemId=sourceItemId); follow rawResult if present",
                "invalidateOn":fact["invalidateOn"],"observedOnly":true
            }))),
            "environmentFactCount":self.environment_facts.len(),"environmentFactsObservedOnly":true,
            "files":bounded(files),"processCount":self.processes.len(),
            "retainedFileVersions":self.versions.len(),"observedOnly":true,
            "guidance":"Only this Turn's observed handles are valid. Process state is the last observation: read_process refreshes it. File versions may be stale after shell/external edits: Runtime CAS still checks. Lists are byte bounded; re-read omitted files. Handles expire at Turn completion/restart. An omitted after resumes the current process cursor."})
    }
}
mod admission;
mod agents;
mod composition;
mod conversation_context;
mod edit_files;
mod extensions;
pub(crate) use extensions::{developer_shim_guidance, restricted_process_scope};
mod file_before;
mod images;
mod navigation;
mod output;
mod plugin_execution;
pub mod plugins;
pub(crate) mod registry;
mod results;
pub(crate) use registry::Backend;
pub(crate) use results::{journal_program_preview, recovered_program_projection};
mod presentation;
mod program;
pub use presentation::DisabledProgrammaticPresentation;
pub(crate) use presentation::ToolMenu;
mod scheduling;
pub(crate) use program::recovered_program_content;
mod skill;
mod verification;
pub(crate) use registry::Registry;
pub use registry::{
    AgentToolsConfig, CommandTool, DynamicToolHost, HookDefinition, HookEvent,
    PluginRegistrationProbe, ResultViewMode, ResultViewPolicy, ToolExtensions, ToolPolicy,
};

#[derive(Clone)]
pub(crate) struct Bindings {
    pub registry: Registry,
    pub host: Option<Arc<dyn DynamicToolHost>>,
    pub schedule_host: Option<Arc<dyn DynamicToolHost>>,
    pub swarm_host: SwarmSlot,
}

#[derive(Clone, Default)]
pub(crate) struct SwarmSlot {
    pub sequence: u64,
    pub binding: Option<Arc<SwarmHost>>,
}

pub(crate) struct SwarmHost {
    pub host: Arc<dyn DynamicToolHost>,
    pub registry: Registry,
    pub revoked: CancellationToken,
}

impl Bindings {
    pub(crate) fn swarm(&self) -> Option<&Arc<SwarmHost>> {
        self.swarm_host
            .binding
            .as_ref()
            .filter(|b| !b.revoked.is_cancelled() && !b.host.is_closed())
    }

    pub(crate) fn tool(&self, name: &str) -> anyhow::Result<Arc<registry::RegisteredTool>> {
        self.registry.get(name).or_else(|error| match self.swarm() {
            Some(binding) => binding.registry.get(name),
            None => Err(error),
        })
    }

    pub(crate) fn can_start_without_tool_host(&self) -> bool {
        self.schedule_host
            .as_ref()
            .is_some_and(|host| !host.is_closed())
    }
}
pub struct RuntimeConfig {
    pub client: Arc<Client>,
    pub workspace: PathBuf,
    pub writable: bool,
    /// 可信装配的普通命令 Scope；桌面受管进程仍使用 Runtime 根 Scope。
    pub command_scope: Option<rt::ScopeInfo>,
    /// Trusted temporary directory disjoint from the workspace. When present,
    /// commands receive TMPDIR and disable Python bytecode source pollution.
    pub command_scratch: Option<PathBuf>,
}

impl RuntimeConfig {
    pub(crate) fn process_output_limit(&self, requested: u64, scope: &rt::ScopeInfo) -> u64 {
        let ceiling = self.client.info().capabilities["processLimits"]["outputBytes"]
            .as_u64()
            .unwrap_or(scope.limits.output_bytes);
        requested.min(scope.limits.output_bytes).min(ceiling)
    }
}

pub fn definitions() -> Vec<Value> {
    definitions_with_policy(&ToolPolicy::default())
}

fn definitions_with_policy(policy: &ToolPolicy) -> Vec<Value> {
    fn tool(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
        json!({"type":"function","function":{"name":name,"description":description,"parameters":{"type":"object","properties":properties,"required":required,"additionalProperties":false}}})
    }
    let path = json!({"type":"string","description":"Workspace path (e.g. src/main.py, ., workspace://repo/...); no '..'; external paths need host access."});
    let process_id = json!({"type":"string","description":"Exact returned processId; never reconstruct or use a cursor."});
    let mut definitions = vec![
        tool(
            "task_state",
            "Inspect this Turn's authoritative process/file handles, owned agents and executionId handles after compaction or a stale-handle error. Reports bounded observations and actual workspace/scratch paths, not model-written notes; no workflow decisions or file mutations.",
            json!({"pendingAfter":{"type":"string","maxLength":128,"description":"Continue the independent pendingVerifications page after its nextAfter alias; omit for the first page."}}),
            &[],
        ),
        tool(
            "read_file",
            "Read UTF-8 source with 1-based line offset/limit. Returns fileVersion for edits. Oversized lines (including minified JSON) return exact fragments with column/complete and nextRead; pass nextRead unchanged to continue the same source version. Columns count Unicode characters, not bytes. Otherwise follow nextLine. A fragment is not a complete JSON value. At most 8 MiB source and bounded output.",
            json!({"path":path,"offset":{"type":"integer","minimum":1},"limit":{"type":"integer","minimum":1,"maximum":1000},"column":{"type":"integer","minimum":1},"expectedSha256":{"type":"string","pattern":"^[a-f0-9]{64}$"}}),
            &["path"],
        ),
        tool(
            "search_files",
            "Search a workspace path using ripgrep regex; returns file names, line numbers and nearby lines (limit defaults to 50 and is capped at 100). Respects gitignore; no symlink following. Correct invalid regex before repeating this read. limited=true means the scope scan stopped early; narrow path/pattern when limited, and treat empty matches as conclusive only when limited=false. Long lines omit inline text (text=null, lineBytes, textOmitted=true) while preserving coordinates and continuing the scan; inspect those lines with read_file.",
            json!({"path":path,"pattern":{"type":"string","description":"Ripgrep regex. In tool_program pass it through input to avoid a second string-escaping layer; see its regex example."},"glob":{"type":"string"},"context":{"type":"integer","minimum":0,"maximum":10},"limit":{"type":"integer","minimum":1,"default":50}}),
            &["pattern"],
        ),
        tool(
            "image_read",
            "Read PNG/JPEG/WebP/GIF from workspace or workspace://scratch as visual content (source limit 8 MiB/32 MP). GIF samples first/middle/last frames with count/timestamps; use 0-based frameIndex or timeMs for specific frames. Crop uses original pixels; Runtime resizes views to maxDimension (default 2048) and maxViewBytes (default 1 MiB).",
            json!({"path":path,"frameIndex":{"type":"integer","minimum":0,"maximum":4095},"timeMs":{"type":"number","minimum":0},"maxDimension":{"type":"integer","minimum":64,"maximum":4096},"maxViewBytes":{"type":"integer","minimum":4096,"maximum":1048576},"crop":{"type":"object","properties":{"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},"width":{"type":"integer","minimum":1},"height":{"type":"integer","minimum":1}},"required":["x","y","width","height"],"additionalProperties":false}}),
            &["path"],
        ),
        tool(
            "fs_read",
            "Read a regular file (maximum 8 MiB). Returns a chunk of at most 8192 bytes, eof/nextOffset, and fileVersion for conditional edits. Larger maxBytes requests are capped explicitly; follow nextOffset until eof.",
            json!({"path":path,"offset":{"type":"integer","minimum":0,"default":0},"maxBytes":{"type":"integer","minimum":1,"default":8192}}),
            &["path"],
        ),
        tool(
            "fs_list",
            "List a directory (path defaults to workspace root, limit to 100). Continue with nextCursor as after; omit after for the first page. Symlink entries are reported without following them.",
            json!({"path":path,"after":{"type":["string","null"]},"limit":{"type":"integer","minimum":1,"maximum":256}}),
            &[],
        ),
        tool(
            "fs_stat",
            "Inspect one directory entry without following a symlink.",
            json!({"path":path}),
            &["path"],
        ),
        tool(
            "fs_create",
            "Create a new UTF-8 file up to 64 KiB (also subject to the total tool argument budget). Fails if the path already exists; never overwrites. Use fs_read then fs_apply_patches or fs_write to edit an existing file.",
            json!({"path":path,"text":{"type":"string"}}),
            &["path", "text"],
        ),
        tool(
            "fs_write",
            "Create or replace a UTF-8 file up to 64 KiB. The last version observed by read_file/fs_read or a successful edit is used automatically. Without a read, only creation is allowed. Read again after a conflict. Explicit fileVersion/expectedSha256 remain supported; never supply both. Parent directories must exist (run_command command=mkdir -p ...).",
            json!({"path":path,"text":{"type":"string"},"fileVersion":{"type":"string"},"expectedSha256":{"type":["string","null"],"pattern":"^[0-9a-f]{64}$"}}),
            &["path", "text"],
        ),
        tool(
            "fs_apply_patches",
            "Apply 1..32 text replacements to one UTF-8 file atomically after reading it. Each oldText must match exactly once; include surrounding function/context lines for repeated text. Replacements apply in order. The observed version is checked; any conflict writes nothing and reports the failed patch when applicable.",
            json!({"path":path,"patches":{"type":"array","minItems":1,"maxItems":32,"items":{"type":"object","properties":{"oldText":{"type":"string","minLength":1},"newText":{"type":"string"}},"required":["oldText","newText"],"additionalProperties":false}},"fileVersion":{"type":"string"},"expectedSha256":{"type":"string","pattern":"^[0-9a-f]{64}$"}}),
            &["path", "patches"],
        ),
        tool(
            "environment_info",
            "Inspect public project/test declarations and interpreters (PATH, active/project envs, conda; up to 4 probes; explicit executables override, [] skips probes). Reports paths, pytest availability and fingerprints; reuse while unchanged. Read-only probe only, never certifies tests.",
            json!({"cwd":path,"executables":{"type":"array","maxItems":4,"items":{"type":"object","properties":{"name":{"type":"string","minLength":1,"maxLength":1024},"kind":{"enum":["python","node"]}},"required":["name","kind"],"additionalProperties":false}}}),
            &[],
        ),
        tool(
            "verify_command",
            "Run a selected test/build executable directly (use run_command for shell pipelines) and record a source/environment-bound receipt. In tool_program use await collect(await tools.verify_command(input.check)). Check exitCode and verification.outputTail (Blender Python requires --python-exit-code 1 before script); exit 0 does not certify assertion coverage.",
            json!({"argv":{"type":"array","items":{"type":"string"},"minItems":1},"cwd":path,"timeoutMs":{"type":"integer","minimum":1},"yieldMs":{"type":"integer","minimum":0}}),
            &["argv"],
        ),
        tool(
            "run_command",
            &format!(
                "Run command via bash -o pipefail -c, or argv directly without shell parsing (supply exactly one of command/argv). Waits up to yieldMs (default {}, PTY {}); inside tool_program use collect(await tools.run_command(...)) unless yielding early for independent/interactive work. Check commandStatus and outputReadComplete. Non-PTY stdin defaults to closed; set stdinOpen=true only to write via write_process(close=true for EOF), and inspect input contracts before terminating silent processes. Ordinary commands (detach=false) and shell '&'/nohup children are reclaimed when the shell or Turn exits; use yieldMs + read_process for long in-Turn work. Set detach=true (unrestricted full-access only, no tty/stdinOpen) only when the task explicitly requires a persistent daemon surviving session exit: background with trailing '&' and redirect stdio outside scratchPath/TMPDIR (e.g. 'nohup cmd >/tmp/service.log 2>&1 </dev/null &'), then verify readiness.",
                policy.command_wait_ms, policy.pty_wait_ms
            ),
            json!({"command":{"type":"string","minLength":1},"argv":{"type":"array","items":{"type":"string"},"minItems":1},"cwd":path,"timeoutMs":{"type":"integer","minimum":1},"yieldMs":{"type":"integer","minimum":0},"tty":{"type":"boolean","default":false},"stdinOpen":{"type":"boolean","default":false},"detach":{"type":"boolean","default":false}}),
            &[],
        ),
        tool(
            "read_process",
            &format!(
                "Collect process output until completion or waitMs (default {}; 0 drains without waiting; subject to Turn deadline). Auto collects up to 1 MiB/512 pages with a {}-byte preview (omitted sections expose rawResult). Omit after to resume cursor, or pass null for earliest retained output; pass view=raw on every call to disable folding. Check state, exitCode, outputReadComplete and stopReason; gap means older output was lost.",
                policy.read_wait_ms, policy.output_page_bytes
            ),
            json!({"processId":process_id,"after":{"type":["string","null"]},"waitMs":{"type":"integer","minimum":0,"default":policy.read_wait_ms},"view":{"type":"string","enum":["auto","raw"],"default":"auto"}}),
            &["processId"],
        ),
        tool(
            "write_process",
            "Write UTF-8 input to a managed command started with stdinOpen=true (or tty=true). Include newline for a line; close=true sends EOF after writing, without rerunning the command. Does not wait for completion. PTY EOF uses control characters instead.",
            json!({"processId":process_id,"text":{"type":"string"},"close":{"type":"boolean","default":false}}),
            &["processId"],
        ),
        tool(
            "terminate_process",
            "Terminate a managed command in this Turn and wait for its resources to be reclaimed.",
            json!({"processId":process_id}),
            &["processId"],
        ),
    ];
    for definition in &mut definitions {
        let f = &mut definition["function"];
        let name = f["name"].as_str().unwrap();
        if crate::permissions::read_permission_tool(name) {
            f["parameters"]["properties"]["permissionRequest"] =
                crate::permissions::additional_schema(name);
        }
        if f["name"] == "run_command" {
            f["parameters"]["properties"]["permissionRequest"] =
                crate::permissions::additional_schema("run_command");
            // Core 的执行契约分别排除另一种入口；注册表单独投影模型可接受的描述。
            let branches: Vec<_> = [("command", "argv"), ("argv", "command")]
                .into_iter()
                .map(|(required, excluded)| {
                    let mut branch = f["parameters"].clone();
                    branch["properties"]
                        .as_object_mut()
                        .unwrap()
                        .remove(excluded);
                    branch["required"] = json!([required]);
                    branch
                })
                .collect();
            f["parameters"]["oneOf"] = json!(branches);
        }
    }
    definitions
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateFile {
    path: String,
    text: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteFile {
    path: String,
    text: String,
    expected_sha256: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Command {
    #[serde(skip)]
    environment: BTreeMap<String, String>,
    argv: Vec<String>,
    cwd: String,
    timeout_ms: u64,
    #[serde(default, deserialize_with = "present_wait")]
    yield_ms: Option<u64>,
    #[serde(default)]
    tty: bool,
    #[serde(default)]
    stdin_open: bool,
    #[serde(default)]
    detach: bool,
}
// Optional means the field may be absent; an explicit null is not an integer.
fn present_wait<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Option<u64>, D::Error> {
    u64::deserialize(input).map(Some)
}
#[derive(Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum OutputView {
    #[default]
    Auto,
    Raw,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadProcess {
    #[serde(default)]
    view: OutputView,
    process_id: String,
    after: Option<String>,
    wait_ms: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WriteProcess {
    process_id: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    close: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProcessId {
    process_id: String,
}
enum Request {
    File(rt::FileCommand),
    Command(Command),
    ReadProcess(ReadProcess),
    WriteProcess(WriteProcess),
    TerminateProcess(ProcessId),
}
#[cfg(test)]
fn request(
    call: &ToolCall,
    workspace: &std::path::Path,
    epoch: &str,
    cursors: &BTreeMap<String, String>,
) -> anyhow::Result<Request> {
    request_with_policy(call, workspace, epoch, cursors, &ToolPolicy::default())
}

fn request_with_policy(
    call: &ToolCall,
    workspace: &std::path::Path,
    epoch: &str,
    cursors: &BTreeMap<String, String>,
    policy: &ToolPolicy,
) -> anyhow::Result<Request> {
    let mut args: Value = serde_json::from_str(&call.arguments)?;
    anyhow::ensure!(
        args.is_object() && call.arguments.len() <= model::MAX_TOOL_ARGUMENT_BYTES,
        "tool arguments must be an object of at most 64 KiB"
    );
    if crate::permissions::read_permission_tool(&call.name) {
        args.as_object_mut().unwrap().remove("permissionRequest");
    }
    if matches!(call.name.as_str(), "fs_list" | "search_files")
        && args
            .get("path")
            .is_some_and(|v| v.is_null() || v.as_str() == Some(""))
    {
        args["path"] = json!(".");
    }
    if matches!(call.name.as_str(), "run_command" | "verify_command")
        && args
            .get("cwd")
            .is_some_and(|v| v.is_null() || v.as_str() == Some(""))
    {
        args["cwd"] = json!(".");
    }
    for field in ["path", "cwd"] {
        if let Some(path) = args.get(field).and_then(Value::as_str) {
            args[field] = json!(workspace_uri(path, workspace)?);
        }
    }
    if call.name == "fs_read" {
        let fields = args.as_object_mut().unwrap();
        fields.entry("offset").or_insert(json!(0));
        fields.entry("maxBytes").or_insert(json!(8192));
        if let Some(bytes) = fields["maxBytes"].as_u64() {
            fields.insert("maxBytes".into(), json!(bytes.min(8192)));
        }
    }
    if call.name == "search_files" {
        let fields = args.as_object_mut().unwrap();
        fields.entry("path").or_insert(json!("workspace://repo"));
        fields.entry("context").or_insert(json!(2));
        fields.entry("limit").or_insert(json!(50));
        if let Some(limit) = fields["limit"].as_u64() {
            fields.insert("limit".into(), json!(limit.min(SEARCH_FILES_MAX_LIMIT)));
        }
    }
    if call.name == "read_process" && args.get("waitMs").is_none() {
        args["waitMs"] = json!(policy.read_wait_ms);
    }
    if call.name == "read_process" && args.get("after").is_none() {
        args["after"] = json!(args["processId"].as_str().and_then(|id| cursors.get(id)));
    }
    if matches!(
        call.name.as_str(),
        "read_process" | "write_process" | "terminate_process"
    ) {
        let process = args["processId"]
            .as_str()
            .context("processId must be a string")?;
        let prefix = format!("{epoch}:process:");
        anyhow::ensure!(
            process
                .strip_prefix(&prefix)
                .and_then(|id| uuid::Uuid::parse_str(id).ok())
                .is_some(),
            "invalid processId; copy the complete processId returned by run_command unchanged"
        );
        if call.name == "read_process" && !args["after"].is_null() {
            let prefix = format!("{process}/");
            anyhow::ensure!(
                args["after"]
                    .as_str()
                    .and_then(|cursor| cursor.strip_prefix(&prefix))
                    .and_then(|offset| offset.parse::<u64>().ok())
                    .is_some(),
                "invalid output cursor; copy the complete nextCursor for this process, or use null"
            );
        }
    }
    if matches!(call.name.as_str(), "run_command" | "verify_command") {
        let fields = args.as_object_mut().unwrap();
        if call.name == "run_command"
            && let Some(command) = fields.remove("command")
        {
            anyhow::ensure!(
                !fields.contains_key("argv"),
                "supply exactly one of command or argv"
            );
            let command = command.as_str().context("command must be text")?;
            anyhow::ensure!(
                !command.is_empty() && !command.contains('\0'),
                "command must be nonempty without NUL"
            );
            fields.insert(
                "argv".into(),
                json!(["/bin/bash", "-o", "pipefail", "-c", command]),
            );
        }
        fields.remove("permissionRequest");
        fields.entry("cwd").or_insert(json!("workspace://repo"));
        fields
            .entry("timeoutMs")
            .or_insert(json!(DEFAULT_COMMAND_TIMEOUT_MS));
        let command: Command = serde_json::from_value(args)?;
        anyhow::ensure!(
            !command.argv.is_empty(),
            "argv must contain at least one argument"
        );
        anyhow::ensure!(command.timeout_ms > 0, "invalid command time budget");
        anyhow::ensure!(
            !(call.name == "verify_command" && command.detach),
            "verify_command cannot use detach=true"
        );
        anyhow::ensure!(
            !(command.detach && (command.tty || command.stdin_open)),
            "detach=true cannot be combined with tty=true or stdinOpen=true"
        );
        return Ok(Request::Command(command));
    }
    if call.name == "read_process" {
        let read: ReadProcess = serde_json::from_value(args)?;
        return Ok(Request::ReadProcess(read));
    }
    if call.name == "write_process" {
        return Ok(Request::WriteProcess(serde_json::from_value(args)?));
    }
    if call.name == "terminate_process" {
        return Ok(Request::TerminateProcess(serde_json::from_value(args)?));
    }
    if call.name == "fs_create" {
        let args: CreateFile = serde_json::from_value(args)?;
        return Ok(Request::File(rt::FileCommand::Write {
            path: args.path,
            data_base64: STANDARD.encode(args.text),
            expected: rt::ExpectedFile::Absent,
        }));
    }
    if matches!(call.name.as_str(), "fs_write" | "fs_apply_patches")
        && let Some(Value::String(hash)) = args.get("expectedSha256")
    {
        anyhow::ensure!(
            hash.len() == 64
                && hash
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)),
            "expectedSha256 must be the 64 lowercase hex characters from fs_read; fs_write creation requires explicit JSON null, not the string null"
        );
    }
    if call.name == "fs_write" {
        anyhow::ensure!(
            args.get("expectedSha256").is_some(),
            "fs_write requires an explicit expectedSha256 (null for creation)"
        );
        let args: WriteFile = serde_json::from_value(args)?;
        return Ok(Request::File(rt::FileCommand::Write {
            path: args.path,
            data_base64: STANDARD.encode(args.text),
            expected: match args.expected_sha256 {
                Some(value) => rt::ExpectedFile::Sha256 { value },
                None => rt::ExpectedFile::Absent,
            },
        }));
    }
    let kind = match call.name.as_str() {
        "fs_read" => "read",
        "fs_list" => "list",
        "fs_stat" => "stat",
        "search_files" => "search",
        "fs_apply_patches" => "applyPatches",
        _ => anyhow::bail!("unknown tool: {}", call.name),
    };
    anyhow::ensure!(args.get("kind").is_none(), "unexpected kind argument");
    if call.name == "fs_list" {
        let object = args
            .as_object_mut()
            .context("arguments must be an object")?;
        object.entry("path").or_insert(json!("workspace://repo"));
        object.entry("after").or_insert(Value::Null);
        object.entry("limit").or_insert(json!(100));
    }
    args["kind"] = json!(kind);
    let command: rt::FileCommand = serde_json::from_value(args)?;
    match &command {
        rt::FileCommand::Read { max_bytes, .. } => {
            anyhow::ensure!((1..=8192).contains(max_bytes), "maxBytes must be 1..8192");
        }
        rt::FileCommand::List { limit, .. } => {
            anyhow::ensure!((1..=256).contains(limit), "limit must be 1..256");
        }
        _ => {}
    }
    Ok(Request::File(command))
}

fn creates_child_execution(name: &str, backend: &Backend) -> bool {
    match backend {
        Backend::Coordination => matches!(name, "agent_spawn" | "workgroup_start"),
        Backend::Core => matches!(name, "agent_spawn_configured" | "task_spawn"),
        Backend::Agent => name == "delegate_tasks",
        _ => false,
    }
}

pub(super) struct NestedCall {
    parent_call_id: String,
    program_budget: Option<program::CallBudget>,
}

pub(super) enum ToolOrigin<'a> {
    Direct,
    Nested(NestedCall),
    Model {
        steer: &'a mpsc::Receiver<bool>,
        limit: usize,
        response: &'a mut trajectory::PendingResponse,
        rejection: Option<rt::Error>,
    },
}

#[derive(Debug, thiserror::Error)]
#[error("steering was admitted before tool dispatch")]
pub(super) struct ResponseSteered;

impl State {
    // 时间随工具记录一起提交，写入失败时保留原会话的可见时间。
    pub(super) fn tool_progress_candidate(&self) -> Thread {
        let mut candidate = self.thread.clone();
        candidate.updated_at = candidate.updated_at.max(now());
        candidate
    }
}

impl Engine {
    pub(super) async fn tool_output_budget(&self, cell: &Cell, call: &ToolCall) -> usize {
        skill::output_budget(cell, call).await
    }
    pub(crate) async fn tool(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        cancel: &CancellationToken,
        call: ToolCall,
        remaining: usize,
    ) -> anyhow::Result<usize> {
        let settled = self
            .start_tool(cell, cancel, call, remaining, None, ToolOrigin::Direct)
            .await?
            .await;
        match settled {
            Ok(Ok(bytes)) => Ok(bytes),
            Ok(Err(error)) => match error.downcast::<composition::SettledStop>() {
                Ok(stop) => Err(stop.error.into()),
                Err(error) => Err(error),
            },
            Err(error) => Err(error.into()),
        }
    }
    pub(super) async fn start_tool(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        cancel: &CancellationToken,
        call: ToolCall,
        remaining: usize,
        started: Option<tokio::sync::oneshot::Sender<()>>,
        origin: ToolOrigin<'_>,
    ) -> anyhow::Result<tokio::sync::oneshot::Receiver<anyhow::Result<usize>>> {
        anyhow::ensure!(
            remaining >= self.tool_output_budget(cell, &call).await,
            "turn tool/output budget exhausted before execution"
        );
        let (sent, received) = tokio::sync::oneshot::channel();
        let engine = self.clone();
        let owned_cell = cell.clone();
        let token = cancel.clone();
        #[cfg(test)]
        if matches!(origin, ToolOrigin::Model { .. }) {
            Self::model_admission_checkpoint(cell, ModelAdmissionPoint::Tool(call.id.clone()))
                .await;
        }
        {
            let mut state = cell.state.lock().await;
            let active = state.active.as_mut().unwrap();
            if active.sealed || cancel.is_cancelled() {
                return match origin {
                    ToolOrigin::Model { response, .. } => {
                        response.settle(Some("cancelled"));
                        Err(crate::outcome::TurnCancelled.into())
                    }
                    ToolOrigin::Nested(_) => {
                        Err(admission::not_sent("cancelled before tool task admission").into())
                    }
                    ToolOrigin::Direct => Err(crate::outcome::TurnCancelled.into()),
                };
            }
            let version_baseline = active.handles.snapshot_version_seq();
            let (nested, model_response, rejection) = match origin {
                ToolOrigin::Direct => (None, None, None),
                ToolOrigin::Nested(nested) => (Some(nested), None, None),
                ToolOrigin::Model {
                    steer,
                    limit,
                    response,
                    rejection,
                } => {
                    // 与 steer 入队共用 Thread 锁；已被替代的调用不能派发或占用额度。
                    anyhow::ensure!(steer.is_empty(), ResponseSteered);
                    anyhow::ensure!(
                        limit == 0 || active.tool_calls < limit,
                        "turn tool-call limit exceeded"
                    );
                    self.reserve_agent_tool_call(cell)?;
                    active.tool_calls += 1;
                    (None, Some(response), rejection)
                }
            };
            active.tools.spawn(
                async move {
                    let result = std::panic::AssertUnwindSafe(engine.tool_owned(
                        &owned_cell,
                        &token,
                        call,
                        started,
                        remaining,
                        nested,
                        version_baseline,
                        rejection,
                    ))
                    .catch_unwind()
                    .await
                    .unwrap_or_else(|_| {
                        Err(anyhow::anyhow!(
                            "tool task panicked; outcome may be UNKNOWN"
                        ))
                    });
                    let _ = sent.send(result);
                }
                .instrument(tracing::Span::current()),
            );
            if let Some(response) = model_response {
                // 所有派发条件均已满足；工具任务也先拿同一把锁，其事件不能抢在模型结果之前。
                response.settle(None);
            }
        }
        Ok(received)
    }
    #[expect(
        clippy::too_many_arguments,
        reason = "独立任务接管嵌套调用、版本基线及准入结果"
    )]
    async fn tool_owned(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        cancel: &CancellationToken,
        call: ToolCall,
        ready: Option<tokio::sync::oneshot::Sender<()>>,
        remaining_output: usize,
        nested: Option<NestedCall>,
        version_baseline: u64,
        rejection: Option<rt::Error>,
    ) -> anyhow::Result<usize> {
        let (session_id, turn_id, turn_number) = {
            let state = cell.state.lock().await;
            (
                state.thread.session_id.clone(),
                state.active.as_ref().unwrap().id.clone(),
                state.thread.turns.len() as u64
                    + state
                        .thread
                        .history_archive
                        .as_ref()
                        .map_or(0, |a| a.completed_turns),
            )
        };
        let backend = {
            let bindings = cell.bindings.read().await;
            match bindings.registry.get(&call.name).map(|e| e.backend.clone()) {
                Ok(Backend::Mcp(_)) => "extension",
                Ok(Backend::Plugin(_)) => "extension",
                _ => "function",
            }
        };
        let mut operation = trajectory::Operation::new(
            info_span!(
                target: trajectory::TARGET,
                "execute_tool",
                otel.name = %format_args!("execute_tool {}", call.name),
                otel.kind = "internal",
                otel.status_code = tracing::field::Empty,
                error.type = tracing::field::Empty,
                error.message = tracing::field::Empty,
                gen_ai.operation.name = "execute_tool",
                gen_ai.conversation.id = %session_id,
                areal.turn.id = %turn_id,
                areal.turn.number = turn_number,
                gen_ai.tool.name = %call.name,
                gen_ai.tool.type = backend,
                gen_ai.tool.call.id = %call.id,
                gen_ai.tool.call.arguments = %call.arguments,
                gen_ai.tool.call.result = tracing::field::Empty,
                areal.capture.truncated = tracing::field::Empty,
                areal.tool.call.effective_arguments = tracing::field::Empty,
                areal.tool.result.projected = tracing::field::Empty,
                areal.tool.outcome = tracing::field::Empty,
                areal.started_at_ms = tracing::field::Empty,
                areal.completed_at_ms = tracing::field::Empty,
                areal.duration_ms = tracing::field::Empty,
            ),
            "areal.tool.result",
        );
        let span = operation.span.clone();
        let result = async {
            tracing::event!(target: trajectory::TARGET, tracing::Level::INFO, { "event.name" = "areal.tool.call" });
            // 将大型工具分发状态机移至堆上，避免与上层 generate 叠加耗尽 debug 栈。
            Box::pin(self.tool_inner(
                cell,
                cancel,
                call,
                ready,
                remaining_output,
                nested,
                version_baseline,
                rejection,
            ))
            .await
        }
        .instrument(span)
        .await;
        if let Err(error) = &result {
            operation.span.record(
                "error.message",
                tracing::field::display(format_args!("{error:#}")),
            );
        }
        operation.finish(result.as_ref().err().map(|_| "tool_execution_failed"));
        result
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "执行阶段按原版本基线和剩余预算处理嵌套调用"
    )]
    async fn tool_inner(
        self: &Arc<Self>,
        cell: &Arc<Cell>,
        cancel: &CancellationToken,
        call: ToolCall,
        ready: Option<tokio::sync::oneshot::Sender<()>>,
        remaining_output: usize,
        nested: Option<NestedCall>,
        version_baseline: u64,
        rejection: Option<rt::Error>,
    ) -> anyhow::Result<usize> {
        let (parent_call_id, program_budget) = match nested {
            Some(n) => (Some(n.parent_call_id), n.program_budget),
            None => (None, None),
        };
        let blocked_by_workspace_conflict = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .is_some_and(|active| active.workspace_conflict_call.is_some());
        let mut rejection = if blocked_by_workspace_conflict {
            Some(rt::Error::new(
                rt::ErrorCode::Conflict,
                "WORKSPACE_CHANGED_BEFORE_EXECUTION: this call was NOT executed. A previous call from this response observed a shared workspace conflict. Inspect that receipt and current inputs before a new decision; no mutation was replayed.",
            ))
        } else if rejection.is_some() {
            rejection
        } else {
            self.goal_tool_guard(cell, &call.name).await?
        };
        let bindings = cell.bindings.read().await.clone();
        let entry = bindings.tool(&call.name);
        let skill_load = skill::is_core_skill_load(&bindings, &call.name);
        let native_metadata = entry
            .as_ref()
            .is_ok_and(|tool| matches!(tool.backend, Backend::Builtin));
        let repeat_limit = self.limits.max_repeated_tool_failures;
        let repeats = if repeat_limit > 0 && !blocked_by_workspace_conflict {
            let state = cell.state.lock().await;
            consecutive_matching_failures(&state.thread.turns.last().unwrap().items, &call)
        } else {
            0
        };
        let repeat_blocked =
            !blocked_by_workspace_conflict && repeat_limit > 0 && repeats >= repeat_limit;
        if rejection.is_none() && repeat_blocked {
            rejection = Some(rt::Error::new(
                rt::ErrorCode::InvalidArgument,
                "REPEATED_TOOL_FAILURE: identical consecutive failed calls reached the execution limit; this call was not executed. Inspect the error and original protocol with read_file/read_tool_result, then change the approach. Another unchanged call stops this Turn. A previous failed operation may have partially changed state.",
            ));
        }
        let side_read = cell.state.lock().await.thread.side_workspace_read();
        if !blocked_by_workspace_conflict
            && cell.state.lock().await.thread.is_read_only_side()
            && !(call.name == "side_context_read"
                && entry
                    .as_ref()
                    .is_ok_and(|e| matches!(e.backend, Backend::Core))
                || side_read
                    && entry
                        .as_ref()
                        .is_ok_and(|e| side_file_tool(&call.name, &e.backend)))
        {
            anyhow::bail!("SIDE_POLICY_VIOLATION");
        }
        if !blocked_by_workspace_conflict
            && side_read
            && entry
                .as_ref()
                .is_ok_and(|e| side_file_tool(&call.name, &e.backend))
            && !self.side_workspace_read_available()
        {
            anyhow::bail!("WORKSPACE_READ_UNAVAILABLE");
        }
        let coordination = entry.as_ref().is_ok_and(|e| {
            matches!(
                e.backend,
                Backend::Coordination | Backend::Core | Backend::Swarm
            )
        });
        // 协调/等待不持工作区锁；独占子作者的工具复用整个Turn的写租约。
        let exclusive = cell
            .state
            .lock()
            .await
            .active
            .as_ref()
            .is_some_and(|a| a.workspace_exclusive);
        // 隐藏模型 schema 不构成执行门禁：旧调用仍可能进入同一后端。
        // 写租约内递归创建会让父子相互等待；隔离 worker 的零子任务上限也不能绕过。
        let assigned_writer = cell
            .state
            .lock()
            .await
            .thread
            .desktop
            .as_ref()
            .is_some_and(|d| d.execution_policy.exclusive_write);
        if !blocked_by_workspace_conflict
            && (assigned_writer
                || exclusive
                || cell.exclusive_writer
                || self.limits.max_children_per_turn == 0)
            && entry
                .as_ref()
                .is_ok_and(|tool| creates_child_execution(&call.name, &tool.backend))
        {
            rejection = Some(rt::Error::new(
                rt::ErrorCode::PermissionDenied,
                "CHILD_EXECUTION_DISABLED: exclusive writers and bounded isolated workers must return a handoff instead of recursively creating child executions",
            ));
        }
        let deferred = cell
            .state
            .lock()
            .await
            .thread
            .desktop
            .as_ref()
            .is_some_and(|d| {
                d.execution_policy.deferred_write || d.execution_policy.exclusive_write
            });
        if !blocked_by_workspace_conflict
            && deferred
            && call.name == "development_service_start"
            && entry
                .as_ref()
                .is_ok_and(|tool| matches!(tool.backend, Backend::Core))
        {
            rejection = Some(rt::Error::new(
                rt::ErrorCode::PermissionDenied,
                "inspection workers cannot start Thread-lifetime services; ask the parent to own the service",
            ));
        }
        let mut runtime = if coordination || rejection.is_some() {
            None
        } else {
            self.runtime.as_ref()
        };
        let (thread_id, turn_id) = {
            let state = cell.state.lock().await;
            let active = state.active.as_ref().unwrap();
            (state.thread.id.clone(), active.id.clone())
        };
        let mut scope = String::new();
        if cancel.is_cancelled() {
            if parent_call_id.is_some() {
                anyhow::bail!(admission::not_sent("cancelled before tool intent"));
            }
            anyhow::bail!(crate::outcome::TurnCancelled);
        }
        let started = std::time::Instant::now();
        let item_id = id();
        let operation_id = runtime.map_or_else(id, |r| r.client.operation_id());
        let coordination = rejection.is_none()
            && entry
                .as_ref()
                .is_ok_and(|entry| matches!(entry.backend, Backend::Coordination));
        let item = Item::DynamicToolCall {
            id: item_id.clone(),
            tool: call.name.clone(),
            // Preserve malformed input as a string in the audit record. Only
            // successfully parsed requests can reach Runtime execution below.
            arguments: serde_json::from_str(&call.arguments)
                .unwrap_or_else(|_| Value::String(call.arguments.clone())),
            status: ToolStatus::InProgress,
            success: None,
            content_items: None,
            call_id: call.id.clone(),
            execution: Box::new(ToolExecution {
                parent_call_id: parent_call_id.clone(),
                started_at_ms: Some(crate::execution_trace::now_ms()),
                completed_at_ms: None,
                permission_review: None,
                permission_scopes: Vec::new(),
                page: None,
                interactive_result: None,
                result_snapshot: None,
                file_before: None,
                output_projection: None,
                backend: if rejection.is_some() {
                    Some("core".into())
                } else {
                    entry.as_ref().ok().map(|tool| {
                        match tool.backend {
                            Backend::Builtin => "runtime",
                            Backend::Agent => "agent",
                            Backend::Coordination => "coordination",
                            Backend::Core => "core",
                            Backend::Command(_) => "command",
                            Backend::Client => "client",
                            Backend::Swarm => "swarm",
                            Backend::Mcp(_) => "mcp",
                            Backend::Plugin(_) => "plugin",
                        }
                        .into()
                    })
                },
                hooks: Vec::new(),
                effective_arguments: None,
                model_arguments: None,
                original_arguments: Some(call.arguments.clone()),
                plugin: None,
                runtime_epoch: runtime
                    .map_or_else(String::new, |r| r.client.info().runtime_epoch.clone()),
                scope_id: scope.clone(),
                operation_id: operation_id.clone(),
                outcome: ToolOutcome::Running,
                inspection: None,
                duration_ms: None,
            }),
        };
        {
            let mut state = cell.state.lock().await;
            if !state
                .active
                .as_ref()
                .is_some_and(|a| a.id == turn_id && !a.sealed)
                || cancel.is_cancelled()
            {
                if parent_call_id.is_some() {
                    anyhow::bail!(admission::not_sent("cancelled before tool intent"));
                }
                anyhow::bail!(crate::outcome::TurnCancelled);
            }
            let mut candidate = state.tool_progress_candidate();
            let turn = candidate.turns.last_mut().unwrap();
            anyhow::ensure!(!turn.items.iter().any(|item| matches!(item, Item::DynamicToolCall { call_id, .. } if call_id == &call.id)), "duplicate tool call ID; refusing replay");
            turn.items.push(item.clone());
            self.persist(&candidate).await?; // The journal must reach durable storage BEFORE submission.
            state.thread = candidate;
            state
                .active
                .as_mut()
                .unwrap()
                .open_items
                .insert(item_id.clone());
            emit_item(cell, "item/started", &thread_id, &turn_id, &item);
        }
        if runtime.is_some() {
            match self.ensure_turn_scope(cell, Some(&call.id)).await {
                Ok(created) => scope = created,
                Err(error)
                    if matches!(
                        error.code,
                        rt::ErrorCode::Unsupported
                            | rt::ErrorCode::PermissionDenied
                            | rt::ErrorCode::InvalidArgument
                            | rt::ErrorCode::ResourceExhausted
                    ) =>
                {
                    rejection = Some(error);
                    runtime = None;
                }
                Err(error) => return Err(error.into()),
            }
        }
        if let Some(ready) = ready {
            let _ = ready.send(());
        }

        let intent_ms = started.elapsed().as_secs_f64() * 1000.0;
        let invocation_started = std::time::Instant::now();
        let submitted = !cancel.is_cancelled() && rejection.is_none();
        let nested_output_bytes = std::sync::atomic::AtomicUsize::new(0);
        let nested_halt = std::sync::atomic::AtomicBool::new(false);
        let mut post_hook_failure = None;
        let result = if let Some(error) = rejection {
            Err(error)
        } else if let Err(error) = entry {
            Err(rt::Error::new(
                rt::ErrorCode::InvalidArgument,
                error.to_string(),
            ))
        } else if submitted {
            (extensions::Invocation {
                engine: self,
                cell,
                cancel,
                call: &call,
                scope: &scope,
                granted_scope: None,
                operation: &operation_id,
                item_id: &item_id,
                thread_id: &thread_id,
                turn_id: &turn_id,
                swarm: bindings.swarm_host.binding,
                host: bindings.host,
                entry: entry.unwrap(),
                remaining_output,
                nested: parent_call_id.is_some(),
                program_budget: program_budget
                    .or_else(|| (call.name == "tool_program").then(program::CallBudget::default)),
                nested_output_bytes: &nested_output_bytes,
                nested_halt: &nested_halt,
            })
            .run(&mut post_hook_failure)
            .await
        } else {
            Err(admission::not_sent("cancelled before submission"))
        };
        let invocation_ms = invocation_started.elapsed().as_secs_f64() * 1000.0;
        let projection_started = std::time::Instant::now();
        let (mut outcome, mut success, mut result) = match result {
            Ok((success, value)) => (
                if success {
                    ToolOutcome::Succeeded
                } else {
                    ToolOutcome::Failed
                },
                success,
                value,
            ),
            Err(error) => {
                let outcome = if matches!(
                    error.code,
                    rt::ErrorCode::Unavailable
                        | rt::ErrorCode::CleanupFailed
                        | rt::ErrorCode::StaleHandle
                ) {
                    ToolOutcome::Unknown
                } else if error.code == rt::ErrorCode::ScopeClosed {
                    ToolOutcome::Cancelled
                } else {
                    ToolOutcome::Failed
                };
                (outcome, false, json!({"error":error}))
            }
        };
        if call.name == "edit_files" && !success && result.get("files").is_none() {
            self.edit_files_failure_receipt(cell, &call, &mut result)
                .await;
        }
        if call.name == "tool_program" && result.get("contentItems").is_none() {
            self.program_failure_receipt(cell, &call, &mut result).await;
        }
        if !success {
            tracing::Span::current().record("otel.status_code", "ERROR");
            tracing::Span::current().record(
                "error.type",
                match outcome {
                    ToolOutcome::Unknown => "tool_outcome_unknown",
                    ToolOutcome::Cancelled => "tool_cancelled",
                    _ => "tool_execution_failed",
                },
            );
        }
        tracing::Span::current().record(
            "areal.tool.outcome",
            match outcome {
                ToolOutcome::Succeeded => "succeeded",
                ToolOutcome::Failed => "failed",
                ToolOutcome::Cancelled => "cancelled",
                ToolOutcome::Unknown | ToolOutcome::Running => "unknown",
            },
        );
        let unknown = outcome == ToolOutcome::Unknown;
        let cursor = result["processId"]
            .as_str()
            .zip(result["nextCursor"].as_str())
            .map(|(process, cursor)| (process.to_owned(), cursor.to_owned()));
        let output_argv = if result["requestedOutputView"] == "auto" {
            let state = cell.state.lock().await;
            result["processId"]
                .as_str()
                .and_then(|id| state.active.as_ref()?.handles.process_commands.get(id))
                .cloned()
        } else {
            None
        };
        if let Some(runtime) = runtime {
            let is_side_read = success
                && cell.state.lock().await.thread.side_workspace_read()
                && matches!(
                    call.name.as_str(),
                    "fs_read" | "fs_list" | "fs_stat" | "search_files"
                );
            let current = result["sha256"].as_str().map(str::to_owned);
            let previous = if is_side_read && call.name == "fs_read" {
                let path = serde_json::from_str::<Value>(&call.arguments)
                    .ok()
                    .and_then(|args| {
                        args["path"]
                            .as_str()
                            .and_then(|p| resource_uri(p, runtime).ok())
                    });
                let state = cell.state.lock().await;
                path.as_ref().and_then(|path| {
                    state.active.as_ref().and_then(|active| {
                        active
                            .handles
                            .version_order
                            .iter()
                            .rev()
                            .filter_map(|id| active.handles.versions.get(id))
                            .find(|(known_path, _)| known_path == path)
                            .map(|(_, hash)| hash.clone())
                    })
                })
            } else {
                None
            };
            if is_side_read && let Some(object) = result.as_object_mut() {
                object.insert("source".into(), json!("currentWorkspace"));
                object.insert("versionNotice".into(), json!("Current workspace observation; not the source conversation's historical file version. Files may change between pages."));
                if let (Some(previous), Some(current)) = (previous, current) {
                    object.insert(
                        "changedSincePreviousPage".into(),
                        json!(previous != current),
                    );
                }
            }
            if call.name == "environment_info" && success {
                result["sourceItemId"] = json!(item_id);
            }
            {
                let mut state = cell.state.lock().await;
                let fallback_args;
                let effective_args = state
                    .thread
                    .turns
                    .last()
                    .and_then(|turn| {
                        turn.items.iter().find_map(|item| match item {
                            Item::DynamicToolCall { id, execution, .. } if id == &item_id => {
                                execution
                                    .effective_arguments
                                    .as_ref()
                                    .or(execution.model_arguments.as_ref())
                            }
                            _ => None,
                        })
                    })
                    .cloned();
                let effective_args = match &effective_args {
                    Some(args) => args,
                    None => {
                        fallback_args =
                            serde_json::from_str(&call.arguments).unwrap_or(Value::Null);
                        &fallback_args
                    }
                };
                state.active.as_mut().unwrap().handles.expose_causal(
                    &call.name,
                    effective_args,
                    &mut result,
                    runtime,
                    version_baseline,
                    success,
                );
            }
        }
        if parent_call_id.is_none()
            && matches!(
                call.name.as_str(),
                "run_command" | "read_process" | "verify_command"
            )
        {
            compact_settled_command_metadata(&mut result);
        }
        // 原生结果附带本轮真实已用时间；不插入额外用户消息或改变回执版本。
        // 协调回执不装饰该字段，避免把动态计时误判为新的交接结论。
        if runtime.is_some() && native_metadata {
            let elapsed = cell
                .state
                .lock()
                .await
                .active
                .as_ref()
                .unwrap()
                .started
                .elapsed()
                .as_secs();
            if let Some(object) = result.as_object_mut() {
                object.insert("turnElapsedSeconds".into(), json!(elapsed));
            }
        }
        if let Some(object) = result.as_object_mut() {
            let state = cell.state.lock().await;
            let items = &state.thread.turns.last().unwrap().items;
            let used = state.active.as_ref().map_or(0, |a| a.tool_calls);
            if outcome == ToolOutcome::Failed {
                if let Some(error) = object.get("error")
                    && error["code"] == "RESOURCE_EXHAUSTED"
                    && error["details"]["rootExhausted"] == true
                    && error["details"]["reason"] == "RUNTIME_CUMULATIVE_OUTPUT_EXHAUSTED"
                {
                    object.insert("runtimeRecoveryNote".into(), json!("The project runtime has exhausted its cumulative output budget. Other tools that need runtime output will also be refused in this epoch. Summarize verified progress and end this turn. The shared project service automatically rotates after it is idle and outstanding resources have settled; exclusive launchers require a drained restart."));
                }
                let repeats = previous_matching_failures(items, &call, &item_id);
                if repeats > 0 {
                    object.insert("previousMatchingFailures".into(), json!(repeats));
                    object.insert("recoveryNote".into(), json!("The same tool and arguments have failed before in this turn. Use the error and current observations to change the approach before retrying. A failed action may have partially changed state; inspect it and preserve unrelated user data. This notice does not block execution or establish that a retry is safe."));
                }
            }
            object.insert(
                "remainingToolCalls".into(),
                json!(self.extensions.agents.as_ref().map_or_else(
                    || self.limits.remaining_tool_calls(used),
                    |a| {
                        Some(
                            a.max_tool_calls
                                .saturating_sub(self.agent_tool_calls.load(Ordering::Relaxed)),
                        )
                    }
                )),
            );
            if call.name == "verify_command" {
                let args: Value = serde_json::from_str(&call.arguments).unwrap_or(Value::Null);
                let repeats = items.iter().filter(|i| matches!(i,Item::DynamicToolCall{tool,arguments,id,..} if tool == "verify_command" && id != &item_id && arguments["argv"] == args["argv"] && arguments["cwd"] == args["cwd"])).count();
                object.insert("previousSameCommandCalls".into(), json!(repeats));
                if repeats > 0 {
                    object.insert("verificationNote".into(), json!("Repeated command: compare current source and unresolved assertions with earlier receipts. Rerun when inputs changed; results are never automatically cached."));
                }
            }
        }
        if skill_load {
            skill::validate_result(&mut result, &mut success, &mut outcome);
        }
        trajectory::record_json(
            &tracing::Span::current(),
            "gen_ai.tool.call.result",
            &result,
        );
        let mcp_event = result.get("mcpResult").map(|raw| json!({"threadId":thread_id,"turnId":turn_id,"callId":call.id,"itemId":item_id,"serverId":result["mcpServer"]["serverId"],"generation":result["mcpServer"]["generation"],"toolMetadata":result["mcpServer"]["toolMetadata"],"mcpResult":raw}));
        let mut model_result = result.clone();
        if result.get("mcpResult").is_some() {
            crate::desktop::mcp_interactions::strip_meta(&mut model_result);
        }
        let mut custom_content = model_result
            .get("contentItems")
            .map(|_| extensions::content_items(&model_result));
        if let Some(content) = custom_content.as_mut()
            && let Some(note) = result.get("recoveryNote").and_then(Value::as_str)
        {
            content.push(json!({"type":"inputText","text":format!("previousMatchingFailures={}: {note}", result["previousMatchingFailures"])}));
        }
        if let Some(content) = custom_content.as_mut()
            && let Some(note) = result.get("runtimeRecoveryNote").and_then(Value::as_str)
        {
            content.push(json!({"type":"inputText", "text":note}));
        }
        let complete_skill = skill::is_complete_result(skill_load, success, &result);
        let program_process = native_metadata
            && parent_call_id.is_some()
            && matches!(
                call.name.as_str(),
                "run_command" | "verify_command" | "read_process"
            )
            && result["processId"].is_string();
        let prepared = if complete_skill {
            skill::prepare_complete_skill_result(&result)?
        } else if coordination && call.name == "agent_wait_any" {
            self.prepare_coordination_result(cell, &item_id, &call.name, &result)
                .await?
        } else if call.name == "tool_program" {
            self.prepare_program_result(cell, &item_id, &result).await?
        } else if program_process {
            self.prepare_program_process_page(cell, &item_id, &call.name, &result)
                .await?
        } else {
            self.prepare_tool_result(cell, &item_id, &call.name, &result, output_argv.as_deref())
                .await?
        };
        trajectory::record_json(
            &tracing::Span::current(),
            "areal.tool.result.projected",
            &prepared.value,
        );
        if call.name == "tool_program" {
            // 程序投影同时保留真实图片和强制回执；采用保存原文后的有界文本视图。
            custom_content = Some(extensions::content_items(&prepared.value));
        } else if prepared.value != model_result
            && custom_content
                .as_ref()
                .is_some_and(|items| items.iter().all(|v| v["type"] == "inputText"))
        {
            custom_content = None;
        }
        // 机器进程页已按原始字节及转义长度限制；验证回执可能更长，不可再用展示头尾替换原结构。
        let result = if program_process {
            let encoded = serde_json::to_string(&prepared.value)?;
            if encoded.len() <= MAX_PROGRAM_PROCESS_PAGE {
                encoded
            } else {
                bounded_result(encoded, MAX_RESULT)
            }
        } else {
            skill::serialize_result(complete_skill, &prepared.value, result_limit(&call.name))?
        };
        let pending_skill = skill::pend(complete_skill, parent_call_id.is_none(), &call, &result);
        let projection_ms = projection_started.elapsed().as_secs_f64() * 1000.0;
        let commit_started = std::time::Instant::now();
        let mut state = cell.state.lock().await;
        let mut candidate = state.tool_progress_candidate();
        let item = candidate
            .turns
            .last_mut()
            .unwrap()
            .items
            .iter_mut()
            .find(|item| item.id() == item_id)
            .unwrap();
        if let Item::DynamicToolCall {
            status,
            success: saved_success,
            content_items,
            execution,
            ..
        } = item
        {
            *status = if success {
                ToolStatus::Completed
            } else {
                ToolStatus::Failed
            };
            *saved_success = Some(success);
            *content_items = Some(
                custom_content.unwrap_or_else(|| vec![json!({"type":"inputText","text":result})]),
            );
            execution.interactive_result = None;
            execution.outcome = outcome;
            execution.result_snapshot = prepared.snapshot;
            execution.output_projection = Some(prepared.metrics);

            if execution.backend.as_deref() == Some("coordination")
                && call.name.starts_with("agent_")
            {
                // Pin the first settlement's identity version; retain old provider receipts.
                execution.output_projection.as_mut().unwrap()["executionIdentityVersion"] =
                    json!(if call.name == "agent_wait_any" { 2 } else { 1 });
            }

            execution.duration_ms = Some(started.elapsed().as_millis() as u64);
            if !matches!(
                execution.outcome,
                ToolOutcome::Unknown | ToolOutcome::Running
            ) {
                let completed = crate::execution_trace::now_ms();
                execution.completed_at_ms =
                    Some(completed.max(execution.started_at_ms.unwrap_or(completed)));
            }
        }
        let bytes = serde_json::to_vec(item)?.len();
        let item = item.clone();
        if let Err(error) = self.persist(&candidate).await {
            state.poisoned = true;
            return Err(error.into());
        }
        tracing::debug!(target: "areal::tool_timing", thread_id = %thread_id, turn_id = %turn_id,
            tool = %call.name, item_id = %item_id, intent_ms, invocation_ms, projection_ms,
            commit_ms = commit_started.elapsed().as_secs_f64() * 1000.0,
            total_ms = started.elapsed().as_secs_f64() * 1000.0, "tool stages settled");
        state.thread = candidate;
        if let Some(pending) = pending_skill {
            state
                .active
                .as_mut()
                .unwrap()
                .pending_skill_loads
                .insert(item_id.clone(), pending);
        }
        if let Some((process, cursor)) = cursor {
            state
                .active
                .as_mut()
                .unwrap()
                .process_cursors
                .insert(process, cursor);
        }
        state.active.as_mut().unwrap().open_items.remove(&item_id);
        emit_item(cell, "item/completed", &thread_id, &turn_id, &item);
        if let Some(result) = mcp_event {
            cell.emit("areal/mcp/tool/result", result);
        }
        let bytes = bytes.saturating_add(nested_output_bytes.load(Ordering::Relaxed));
        // 原操作已经结算。是否停止本轮派发与副作用是否未知是两件事。
        let stop = if unknown {
            Some(rt::Error::new(
                rt::ErrorCode::Unavailable,
                "tool outcome is UNKNOWN; inspect the workspace before continuing; automatic replay is disabled",
            ))
        } else if repeat_blocked && repeats > repeat_limit {
            Some(rt::Error::new(
                rt::ErrorCode::InvalidArgument,
                "repeated tool failure recovery exhausted; rejected calls were not executed",
            ))
        } else if let Some(failure) = post_hook_failure {
            Some(rt::Error::new(
                failure.code,
                format!(
                    "post-tool hook failed; tool result is retained; automatic replay is disabled: {failure}"
                ),
            ))
        } else if nested_halt.load(Ordering::Relaxed) {
            Some(rt::Error::new(
                rt::ErrorCode::InvalidArgument,
                "composition stopped after a settled child; inspect its original receipt",
            ))
        } else {
            None
        };
        match stop {
            Some(error) => Err(composition::SettledStop { bytes, error }.into()),
            None => Ok(bytes),
        }
    }
}

fn bounded_result(result: String, limit: usize) -> String {
    if result.len() <= limit {
        return result;
    }
    let render = |half| {
        let head = prefix(&result, half);
        let tail = suffix(&result, half);
        json!({
            "truncated":true,
            "prefix":head,
            "suffix":tail,
            "truncatedBytes":result.len() - head.len() - tail.len(),
            "guidance":"This is a bounded journal view. For command output, continue with read_process using the returned cursor; for files, reread with an offset."
        })
        .to_string()
    };
    // 原 JSON 放进字符串后会再次转义，按最终序列化长度决定保留量。
    let mut low = 0;
    let mut high = limit / 2;
    while low < high {
        let half = low + (high - low).div_ceil(2);
        if render(half).len() <= limit {
            low = half;
        } else {
            high = half - 1;
        }
    }
    render(low)
}

pub(super) fn prefix(text: &str, bytes: usize) -> &str {
    let mut end = text.len().min(bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

pub(super) fn suffix(text: &str, bytes: usize) -> &str {
    let mut start = text.len().saturating_sub(bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}
async fn execute(
    client: &Client,
    request: Request,
    scope: &str,
    operation: &str,
    policy: &ToolPolicy,
    program_child: bool,
) -> rt::Result<(bool, Value)> {
    match request {
        Request::File(command) => {
            let mut result = client
                .filesystem(rt::FileRequest {
                    operation_id: operation.into(),
                    scope_id: scope.into(),
                    command,
                })
                .await?;
            if let Some(encoded) = result["dataBase64"].as_str()
                && let Ok(bytes) = STANDARD.decode(encoded)
                && let Ok(text) = String::from_utf8(bytes)
                && serde_json::to_string(&text).unwrap().len() < MAX_RESULT - 512
            {
                result["text"] = json!(text);
                result.as_object_mut().unwrap().remove("dataBase64");
            }
            Ok((true, result))
        }
        Request::Command(command) => {
            let effective_timeout_ms = command.timeout_ms;
            let started = client
                .start(rt::StartProcess {
                    required_read_path: None,
                    operation_id: operation.into(),
                    scope_id: scope.into(),
                    argv: command.argv,
                    cwd: command.cwd,
                    env: command.environment,
                    tty: command.tty,
                    pipe_stdin: !command.tty && command.stdin_open,
                    detach: command.detach,
                    limits: rt::LimitRequest {
                        wall_time_ms: Some(command.timeout_ms),
                        output_bytes: None,
                        max_processes: None,
                    },
                })
                .await?;
            let (success, mut result) = process_output(
                client,
                scope,
                ReadProcess {
                    view: OutputView::Auto,
                    process_id: started.process_id,
                    after: None,
                    wait_ms: command.yield_ms.unwrap_or(if command.tty {
                        policy.pty_wait_ms
                    } else {
                        policy.command_wait_ms
                    }),
                },
                policy.output_quiet_ms,
                program_child,
                policy.output_page_bytes,
            )
            .await?;
            result["effectiveTimeoutMs"] = json!(effective_timeout_ms);
            result["stdinMode"] = json!(if command.tty {
                "pty"
            } else if command.stdin_open {
                "pipe"
            } else {
                "closed"
            });
            Ok((success, result))
        }
        Request::ReadProcess(read) => {
            process_output(
                client,
                scope,
                read,
                policy.output_quiet_ms,
                program_child,
                policy.output_page_bytes,
            )
            .await
        }
        Request::WriteProcess(write) => {
            if write.text.is_empty() && !write.close {
                return Err(rt::Error::new(
                    rt::ErrorCode::InvalidArgument,
                    "write_process requires nonempty text or close=true",
                ));
            }
            owned_process(client, scope, &write.process_id).await?;
            let has_text = !write.text.is_empty();
            let mut result = json!({"written":false});
            if has_text {
                result = client
                    .write(rt::ProcessInput {
                        operation_id: operation.into(),
                        process_id: write.process_id.clone(),
                        data_base64: STANDARD.encode(write.text),
                    })
                    .await?;
            }
            if write.close {
                result = client
                    .close_stdin(rt::CloseStdin {
                        // 单独 EOF 必须使用已持久化的调用身份；写后关闭才需要第二个操作。
                        operation_id: if has_text {
                            client.operation_id()
                        } else {
                            operation.into()
                        },
                        process_id: write.process_id,
                    })
                    .await?;
            }
            Ok((true, result))
        }
        Request::TerminateProcess(process) => {
            owned_process(client, scope, &process.process_id).await?;
            client.terminate(&process.process_id).await?;
            let done = client.wait(&process.process_id).await?;
            Ok((true, json!(done)))
        }
    }
}

pub(crate) async fn verify_command(
    client: &Client,
    argv: Vec<String>,
) -> rt::Result<(bool, Value)> {
    // Model-facing waits may return on an output burst while a command is still
    // running. Verification must consume the stream and observe the final exit.
    let process = client
        .start(rt::StartProcess {
            required_read_path: None,
            operation_id: client.operation_id(),
            scope_id: client.info().root_scope_id.clone(),
            argv,
            cwd: "workspace://repo".into(),
            env: BTreeMap::new(),
            tty: false,
            pipe_stdin: false,
            detach: false,
            limits: rt::LimitRequest::default(),
        })
        .await?;
    let mut after = None;
    let mut output = Vec::new();
    let mut truncated = false;
    loop {
        let page = client
            .output(rt::ReadOutput {
                process_id: process.process_id.clone(),
                after,
                max_bytes: 8192,
                wait_ms: 1000,
            })
            .await?;
        truncated |= page.gap || page.truncated;
        for chunk in page.chunks {
            let bytes = STANDARD.decode(chunk.data_base64).map_err(|_| {
                rt::Error::new(rt::ErrorCode::Unavailable, "invalid Runtime output")
            })?;
            output.extend(bytes);
            if output.len() > MAX_RESULT / 2 {
                output.drain(..output.len() - MAX_RESULT / 2);
                truncated = true;
            }
        }
        after = Some(page.next_cursor);
        if page.closed {
            break;
        }
    }
    let done = client.wait(&process.process_id).await?;
    let success = done.state == rt::ProcessState::Exited
        && done.exit_code == Some(0)
        && done.stop_reason.is_none();
    let mut result = json!(done);
    result["output"] = json!(String::from_utf8_lossy(&output));
    result["truncated"] = json!(truncated);
    Ok((success, result))
}

pub(crate) fn workspace_uri(path: &str, workspace: &std::path::Path) -> anyhow::Result<String> {
    use std::path::{Component, Path};
    if path == "workspace://host" || path.starts_with("workspace://host/") {
        return workspace_uri(
            &path.replacen("workspace://host", "workspace://repo", 1),
            Path::new("/"),
        )
        .map(|p| p.replacen("workspace://repo", "workspace://host", 1));
    }
    if path == "workspace://scratch" || path.starts_with("workspace://scratch/") {
        return workspace_uri(
            &path.replacen("workspace://scratch", "workspace://repo", 1),
            workspace,
        )
        .map(|p| p.replacen("workspace://repo", "workspace://scratch", 1));
    }
    anyhow::ensure!(
        !(path.is_empty() || path.contains('\0') || cfg!(windows) && path.contains('\\')),
        "invalid workspace path"
    );
    let path = if path == "workspace://repo" {
        "."
    } else if let Some(relative) = path.strip_prefix("workspace://repo/") {
        anyhow::ensure!(!relative.starts_with('/'), "invalid workspace URI");
        relative
    } else {
        anyhow::ensure!(!path.contains("://"), "unsupported workspace URI");
        path
    };
    let path = Path::new(path);
    let path = if path.is_absolute() {
        path.strip_prefix(workspace)
            .context("absolute path is outside the workspace")?
    } else {
        path
    };
    let mut parts = Vec::new();
    for part in path.components() {
        match part {
            Component::Normal(part) => parts.push(part.to_str().context("path must be UTF-8")?),
            Component::CurDir => {}
            _ => anyhow::bail!("workspace paths cannot traverse parent directories"),
        }
    }
    Ok(if parts.is_empty() {
        "workspace://repo".into()
    } else {
        format!("workspace://repo/{}", parts.join("/"))
    })
}

pub(crate) fn resource_uri(path: &str, runtime: &RuntimeConfig) -> anyhow::Result<String> {
    // 模型偶发将工作区或私有 scratch 绝对路径拼上 workspace://host 前缀；先校验语法再还原到权威命名空间。
    if path == "workspace://host" || path.starts_with("workspace://host/") {
        let normalized = workspace_uri(path, &runtime.workspace)?;
        let suffix = normalized
            .strip_prefix("workspace://host")
            .context("invalid host URI")?;
        let abs = if suffix.is_empty() { "/" } else { suffix };
        if Path::new(abs).starts_with(&runtime.workspace)
            || runtime.command_scratch.as_ref().is_some_and(|root| {
                !root.starts_with(&runtime.workspace) && Path::new(abs).starts_with(root)
            })
        {
            return resource_uri(abs, runtime);
        }
        return Ok(normalized);
    }
    if let Some(root) = &runtime.command_scratch
        && !root.starts_with(&runtime.workspace)
        && Path::new(path).is_absolute()
        && let Ok(relative) = Path::new(path).strip_prefix(root)
    {
        return workspace_uri(
            &format!("workspace://scratch/{}", relative.display()),
            &runtime.workspace,
        );
    }
    if runtime.client.info().capabilities["fullAccess"] == true
        && (path_has_parent_traversal(path)
            || (Path::new(path).is_absolute() && !Path::new(path).starts_with(&runtime.workspace)))
    {
        let base = if Path::new(path).is_absolute() {
            PathBuf::from(path)
        } else {
            runtime.workspace.join(path)
        };
        let mut cleaned = PathBuf::new();
        for comp in base.components() {
            match comp {
                std::path::Component::Prefix(p) => cleaned.push(p.as_os_str()),
                std::path::Component::RootDir => cleaned.push(comp.as_os_str()),
                std::path::Component::CurDir => {}
                std::path::Component::ParentDir => {
                    cleaned.pop();
                    if cleaned.as_os_str().is_empty() {
                        cleaned.push(std::path::MAIN_SEPARATOR_STR);
                    }
                }
                std::path::Component::Normal(part) => cleaned.push(part),
            }
        }
        // 宿主模式解析已存在的父目录，使 /tmp 等系统别名绑定到实际目标。
        let mut parent = cleaned.as_path();
        let mut tail = Vec::new();
        let root = loop {
            if let Ok(root) = parent.canonicalize() {
                break root;
            }
            tail.push(parent.file_name().context("invalid host path")?);
            parent = parent.parent().context("invalid host path")?;
        };
        let canonical = tail
            .into_iter()
            .rev()
            .fold(root, |root, part| root.join(part));
        // 原生别名也可能指回工作区或 scratch；读回执和后续编辑必须在第一次解析时就得到同一个键。
        return resource_uri(&format!("workspace://host{}", canonical.display()), runtime);
    }
    workspace_uri(path, &runtime.workspace)
}

fn path_has_parent_traversal(path: &str) -> bool {
    if path.is_empty() || path.contains('\0') || path.contains("://") {
        return false;
    }
    Path::new(path)
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
}

async fn owned_process(client: &Client, scope: &str, process: &str) -> rt::Result<rt::ProcessInfo> {
    let info = client.process(process).await?;
    if info.process_id != process {
        return Err(rt::Error::new(
            rt::ErrorCode::Unavailable,
            "Runtime returned a different process identity; original outcome is UNKNOWN",
        ));
    }
    if info.scope_id != scope {
        return Err(rt::Error::new(
            rt::ErrorCode::PermissionDenied,
            "process belongs to another Turn",
        ));
    }
    Ok(info)
}

async fn process_output(
    client: &Client,
    scope: &str,
    read: ReadProcess,
    output_quiet_ms: u64,
    program_child: bool,
    output_page_bytes: usize,
) -> rt::Result<(bool, Value)> {
    owned_process(client, scope, &read.process_id).await?;
    let started = tokio::time::Instant::now();
    let budget = Duration::from_millis(read.wait_ms);
    let mut last_output: Option<tokio::time::Instant> = None;
    let mut after = read.after;
    let mut stdout = Vec::new();
    let mut stderr = Vec::new();
    let mut gap = false;
    let mut truncated = false;
    let mut closed = false;
    // Bound raw bytes and the escaped model payload independently. The latter
    // keeps binary/control-heavy output from falling into the journal fallback.
    // 收集预算与模型展示预算分离；原文交给既有结果快照保存后再投影。
    // 程序按原始页计算并沿游标继续；只有直接模型视图才预收集额外输出供展示和回取。
    let collect_for_display = read.view == OutputView::Auto && !program_child;
    let collection_limit = if collect_for_display {
        1024 * 1024
    } else {
        output_page_bytes
    };
    let mut remaining = collection_limit;
    let mut request_bytes = if read.view == OutputView::Auto {
        rt::MAX_READ_BYTES
    } else {
        1024
    }
    .min(remaining);
    let mut pages = 0;
    let from_cursor = after.clone();
    let return_reason = loop {
        if remaining == 0 || pages >= 512 {
            break if collect_for_display {
                "collectionLimit"
            } else {
                "outputLimit"
            };
        }
        let mut wait = budget.saturating_sub(started.elapsed());
        if output_quiet_ms > 0
            && let Some(last) = last_output
        {
            wait = wait.min(Duration::from_millis(output_quiet_ms).saturating_sub(last.elapsed()));
        }
        let wait_ms = wait.as_millis().min(1000) as u64;
        let cursor_before = after.clone();
        let page = client
            .output(rt::ReadOutput {
                process_id: read.process_id.clone(),
                after: after.clone(),
                max_bytes: request_bytes.min(remaining),
                wait_ms: wait_ms.min(1000),
            })
            .await?;
        let mut page_stdout = Vec::new();
        let mut page_stderr = Vec::new();
        for chunk in page.chunks {
            let bytes = STANDARD.decode(chunk.data_base64).map_err(|_| {
                rt::Error::new(rt::ErrorCode::Unavailable, "invalid Runtime output")
            })?;
            if bytes.len() > remaining {
                return Err(rt::Error::new(
                    rt::ErrorCode::Unavailable,
                    "Runtime returned more output than requested",
                ));
            }
            match chunk.stream {
                rt::OutputStream::Stdout | rt::OutputStream::Pty => page_stdout.extend(bytes),
                rt::OutputStream::Stderr => page_stderr.extend(bytes),
            }
        }
        if page_stdout.len() + page_stderr.len() > remaining {
            return Err(rt::Error::new(
                rt::ErrorCode::Unavailable,
                "Runtime returned more output than requested",
            ));
        }
        let fits =
            collect_for_display || model_output_fits(&stdout, &stderr, &page_stdout, &page_stderr);
        if !fits && (!page_stdout.is_empty() || !page_stderr.is_empty()) {
            // Retry from the same cursor with a smaller request. Runtime output
            // is retained, so no bytes are lost while finding a JSON-safe page.
            if request_bytes == 1 {
                break "outputLimit";
            }
            request_bytes = (request_bytes / 2).max(1);
            if request_bytes < remaining {
                after = cursor_before;
                continue;
            }
        }
        gap |= page.gap;
        truncated |= page.truncated;
        let received_output = !page_stdout.is_empty() || !page_stderr.is_empty();
        if received_output {
            pages += 1;
            // Output arrival does not hand control back to the model by default.
            // An explicit nonzero policy can restore legacy burst coalescing.
            last_output = Some(tokio::time::Instant::now());
        }
        remaining = remaining.saturating_sub(page_stdout.len() + page_stderr.len());
        stdout.extend(page_stdout);
        stderr.extend(page_stderr);
        after = Some(page.next_cursor);
        closed |= page.closed;
        if gap || truncated {
            break "outputLoss";
        }
        if closed {
            break "completed";
        }
        request_bytes = request_bytes.max(1024).min(remaining.max(1));
        // waitMs=0 只禁止等待新输出，已保留的字节仍应填满当前安全页。
        if started.elapsed() >= budget && (!received_output || read.wait_ms > 0) {
            break "waitBudget";
        }
        if output_quiet_ms > 0
            && last_output
                .is_some_and(|last| last.elapsed() >= Duration::from_millis(output_quiet_ms))
        {
            break "outputQuiet";
        }
    };
    let info = owned_process(client, scope, &read.process_id).await?;
    if info.state == rt::ProcessState::Unknown {
        let mut error = rt::Error::new(rt::ErrorCode::Unavailable, "process outcome is UNKNOWN");
        // 未知终态不抹掉已经回收的证据；二进制保持无损，原错误仍是 UNKNOWN。
        error.details = Some(
            json!({"processId":read.process_id,"state":"unknown","nextCursor":after,
            "outputReadComplete":closed,"gap":gap,"truncated":truncated,
            "stdout":String::from_utf8_lossy(&stdout),"stderr":String::from_utf8_lossy(&stderr),
            "stdoutBase64":STANDARD.encode(&stdout),"stderrBase64":STANDARD.encode(&stderr),
            "evidenceSufficiency":"unknown"}),
        );
        return Err(error);
    }
    let success = !gap
        && !truncated
        && info.state != rt::ProcessState::Unknown
        && (info.state != rt::ProcessState::Exited
            || (info.exit_code == Some(0) && info.stop_reason.is_none()));
    let command_status = if info.state != rt::ProcessState::Exited {
        "running"
    } else if info.stop_reason.is_some() {
        "terminated"
    } else if info.exit_code == Some(0) {
        "succeeded"
    } else {
        "failed"
    };
    let stdout_text = String::from_utf8_lossy(&stdout).into_owned();
    let stderr_text = String::from_utf8_lossy(&stderr).into_owned();
    let timed_out = info.stop_reason.as_deref() == Some("wallTimeMs exceeded");
    let next_action = if !closed {
        "Process or collection remains unfinished. Continue the same process within the remaining budget when necessary; omit after to resume."
    } else if timed_out {
        "Command exceeded its execution deadline (timeoutMs / wallTimeMs) and was terminated with SIGKILL. Pass a larger timeoutMs within the Runtime ceiling if the workload legitimately requires longer, or inspect why it stalled before rerunning."
    } else {
        "Retained output has been read to its end. Evaluate the actual checks; exit zero alone does not prove correctness."
    };
    // 保留 Runtime 的退出事实；137 也可能是程序自行返回，不能据此猜测信号或终止来源。
    let mut result = json!({"processId":read.process_id, "state":info.state, "returnReason":return_reason, "exitCode":info.exit_code, "signal":info.signal, "sandboxDenied":info.sandbox_denied, "stopReason":info.stop_reason, "stdout":stdout_text, "stderr":stderr_text, "stdoutBytes":stdout.len(), "stderrBytes":stderr.len(), "outputPageBytes":output_page_bytes, "nextCursor":after, "outputClosed":closed, "gap":gap, "truncated":truncated,
        "commandStatus":command_status,"cleanupConfirmed":info.cleanup_confirmed,"processComplete":info.state == rt::ProcessState::Exited,"outputReadComplete":closed,
        "collectedFromCursor":from_cursor,"collectionLimitBytes":collection_limit,"collectionPages":pages,
        "evidenceStatus":if gap || truncated { "incomplete" } else if closed { "collected" } else { "partial" },
        "outputIntegrity":if gap || truncated { "incomplete" } else { "retained" },
        "nextAction":next_action});
    if timed_out {
        result["timedOut"] = json!(true);
    }
    if info.background_descendants_signalled {
        result["backgroundDescendantsSignalled"] = json!(true);
        result["warning"] = json!(BACKGROUND_CLEANUP_WARNING);
    }
    if let Some(error) = info.cleanup_error {
        result["cleanupError"] = json!(error);
    }
    if read.view == OutputView::Auto
        && std::str::from_utf8(&stdout).is_ok()
        && std::str::from_utf8(&stderr).is_ok()
    {
        result["requestedOutputView"] = json!("auto");
    } else {
        result["requestedOutputView"] = json!("raw");
    }
    if std::str::from_utf8(&stdout).is_err() {
        result["stdoutBase64"] = json!(STANDARD.encode(stdout));
    }
    if std::str::from_utf8(&stderr).is_err() {
        result["stderrBase64"] = json!(STANDARD.encode(stderr));
    }
    Ok((success, result))
}

fn permission_guidance(name: &str, value: &mut Value, can_request: bool) {
    if value.get("guidance").is_some() {
        return;
    }
    if can_request
        && crate::permissions::read_permission_tool(name)
        && value["error"]["code"] == "PERMISSION_DENIED"
        && value["error"]["details"]["reason"] == "OUTSIDE_READ_ROOTS"
    {
        value["guidance"] = json!(
            "To read outside the workspace, include the smallest necessary permissionRequest.readRoots and justification. Each call, including a continuation with offset, needs its own permissionRequest."
        );
    } else if matches!(name, "run_command" | "read_process")
        && value["processComplete"] == true
        && value["exitCode"] != 0
    {
        let stdout = value["stdout"].as_str().unwrap_or("");
        let stderr = value["stderr"].as_str().unwrap_or("");
        if extensions::developer_shim_error(stdout, stderr) {
            value["guidance"] = json!(extensions::DEVELOPER_SHIM_GUIDANCE);
        } else if can_request
            && [stdout, stderr].into_iter().any(|output| {
                output.contains("Operation not permitted") || output.contains("Permission denied")
            })
        {
            value["guidance"] = json!(
                "Check the target path and current grants. Ordinary file permissions can also cause this error. If external access is needed, use a new run_command with minimal permissionRequest.readRoots or writeRoots and a justification. Inspect possible partial effects before deciding whether to retry."
            );
        }
    }
}

pub(super) const DEFAULT_COMMAND_TIMEOUT_MS: u64 = 600_000;
pub(super) const SEARCH_FILES_MAX_LIMIT: u64 = 100;

pub(super) fn compact_settled_command_metadata(result: &mut Value) {
    let clean_settled = result["state"] == "exited"
        && result["stopReason"].is_null()
        && result["outputClosed"] == true
        && result["outputReadComplete"] == true
        && result["gap"] == false
        && result["truncated"] == false
        && result["cleanupConfirmed"] == true
        && result.get("cleanupError").is_none()
        && result["stdout"].as_str().map_or(0, str::len)
            + result["stderr"].as_str().map_or(0, str::len)
            <= result["outputPageBytes"].as_u64().unwrap_or(8192) as usize;
    if !clean_settled {
        return;
    }
    let Some(obj) = result.as_object_mut() else {
        return;
    };
    for key in [
        "collectedFromCursor",
        "collectionLimitBytes",
        "collectionPages",
        "outputPageBytes",
        "evidenceStatus",
        "nextAction",
        "effectiveTimeoutMs",
        "stdoutBytes",
        "stderrBytes",
    ] {
        obj.remove(key);
    }
}

fn apply_output_view(result: &mut Value, argv: &[String]) {
    if let Some(view) = output::project(
        argv,
        result["stdout"].as_str().unwrap_or(""),
        result["stderr"].as_str().unwrap_or(""),
        result["gap"] == false && result["truncated"] == false,
    ) {
        let mut projected = result.clone();
        projected["stdout"] = json!(view.stdout);
        projected["stderr"] = json!(view.stderr);
        projected["outputViewActive"] = json!(true);
        projected["outputView"] = json!({
            "kind":view.kind,"rawBytes":view.raw_bytes,"displayedBytes":view.displayed_bytes,
            "omittedLines":view.omitted_lines,"rawAvailable":true,
            "rawReadback":"Call read_process with this processId, after=null and view=raw; continue with view=raw and omit after."
        });
        // 比较完整序列化结果，避免元数据或转义反而增加模型输入。
        if projected.to_string().len() < result.to_string().len() {
            *result = projected;
        }
    }
}

fn model_output_fits(stdout: &[u8], stderr: &[u8], page_stdout: &[u8], page_stderr: &[u8]) -> bool {
    let mut stdout = stdout.to_vec();
    stdout.extend_from_slice(page_stdout);
    let mut stderr = stderr.to_vec();
    stderr.extend_from_slice(page_stderr);
    let mut value = json!({
        "stdout": String::from_utf8_lossy(&stdout),
        "stderr": String::from_utf8_lossy(&stderr),
    });
    if std::str::from_utf8(&stdout).is_err() {
        value["stdoutBase64"] = json!(STANDARD.encode(&stdout));
    }
    if std::str::from_utf8(&stderr).is_err() {
        value["stderrBase64"] = json!(STANDARD.encode(&stderr));
    }
    serde_json::to_vec(&value)
        .is_ok_and(|encoded| encoded.len() <= MAX_RESULT.saturating_sub(MODEL_OUTPUT_HEADROOM))
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod request_tests {
    use super::*;

    fn request(call: &ToolCall) -> anyhow::Result<Request> {
        super::request(call, Path::new("/app"), "epoch", &BTreeMap::new())
    }

    #[test]
    fn creation_and_relative_paths_preserve_runtime_authority() {
        let call = |args: Value| ToolCall {
            id: "create".into(),
            name: "fs_create".into(),
            arguments: args.to_string(),
        };
        for path in ["src/new.py", "./src//new.py", "workspace://repo/src/new.py"] {
            let parsed = request(&call(json!({"path":path,"text":"source"}))).unwrap();
            assert!(
                matches!(parsed, Request::File(rt::FileCommand::Write { path, expected:rt::ExpectedFile::Absent, .. }) if path=="workspace://repo/src/new.py")
            );
        }
        for path in [
            "",
            "../secret",
            "src/../secret",
            "/etc/passwd",
            "file:///tmp/file",
            "bad\0name",
        ] {
            assert!(
                request(&call(json!({"path":path,"text":"source"}))).is_err(),
                "{path}"
            );
        }
        assert!(
            request(&call(
                json!({"path":"new.py","text":"source","expectedSha256":null})
            ))
            .is_err()
        );
        let command = ToolCall {
            id: "run".into(),
            name: "run_command".into(),
            arguments: json!({"argv":["pwd"],"cwd":".","timeoutMs":1000}).to_string(),
        };
        assert!(
            matches!(request(&command).unwrap(), Request::Command(Command { cwd, .. }) if cwd=="workspace://repo")
        );
    }

    #[test]
    fn conditional_write_rejects_ambiguous_hashes_before_runtime_execution() {
        let call = |expected: Value| ToolCall {
            id: "write".into(),
            name: "fs_write".into(),
            arguments:
                json!({"path":"workspace://repo/new.py","text":"source","expectedSha256":expected})
                    .to_string(),
        };
        assert!(matches!(
            request(&call(Value::Null)).unwrap(),
            Request::File(rt::FileCommand::Write {
                expected: rt::ExpectedFile::Absent,
                ..
            })
        ));
        assert!(request(&call(json!("a".repeat(64)))).is_ok());
        for bad in [
            "null".to_owned(),
            String::new(),
            "a".repeat(63),
            "a".repeat(65),
            "g".repeat(64),
        ] {
            let error = request(&call(json!(bad))).err().unwrap().to_string();
            assert!(error.contains("explicit JSON null"), "{error}");
        }
        let missing = ToolCall {
            id: "write".into(),
            name: "fs_write".into(),
            arguments: json!({"path":"workspace://repo/new.py","text":"source"}).to_string(),
        };
        assert!(
            request(&missing)
                .err()
                .unwrap()
                .to_string()
                .contains("requires an explicit")
        );
        let patch=ToolCall { id:"patch".into(),name:"fs_apply_patches".into(),arguments:json!({"path":"workspace://repo/a.py","patches":[{"oldText":"x","newText":"y"}],"expectedSha256":"null"}).to_string() };
        assert!(request(&patch).is_err());
    }

    #[test]
    fn batch_patch_preserves_conditional_runtime_command() {
        let call = ToolCall {
            id: "batch".into(),
            name: "fs_apply_patches".into(),
            arguments: json!({
                "path":"src/lib.rs",
                "patches":[{"oldText":"old","newText":"new"}],
                "expectedSha256":"a".repeat(64)
            })
            .to_string(),
        };
        assert!(matches!(
            request(&call).unwrap(),
            Request::File(rt::FileCommand::ApplyPatches { path, patches, .. })
                if path == "workspace://repo/src/lib.rs" && patches.len() == 1
        ));
    }

    #[test]
    fn empty_optional_directory_defaults_and_settled_command_metadata_compacts_safely() {
        for (name, args) in [
            ("fs_list", json!({"path": ""})),
            ("fs_list", json!({"path": null})),
            ("search_files", json!({"pattern": "todo", "path": ""})),
        ] {
            let call = ToolCall {
                id: "opt".into(),
                name: name.into(),
                arguments: args.to_string(),
            };
            let parsed = request(&call).unwrap();
            assert!(matches!(
                parsed,
                Request::File(rt::FileCommand::List { path, .. } | rt::FileCommand::Search { path, .. })
                    if path == "workspace://repo"
            ));
        }
        let cmd = ToolCall {
            id: "cmd".into(),
            name: "run_command".into(),
            arguments: json!({"command": "pwd", "cwd": ""}).to_string(),
        };
        assert!(matches!(
            request(&cmd).unwrap(),
            Request::Command(Command { cwd, .. }) if cwd == "workspace://repo"
        ));

        let mut settled = json!({
            "processId": "p1",
            "state": "exited",
            "returnReason": "completed",
            "exitCode": 0,
            "signal": null,
            "sandboxDenied": false,
            "stopReason": null,
            "stdout": "ok\n",
            "stderr": "",
            "stdoutBytes": 3,
            "stderrBytes": 0,
            "outputPageBytes": 8192,
            "nextCursor": "c1",
            "outputClosed": true,
            "gap": false,
            "truncated": false,
            "commandStatus": "succeeded",
            "cleanupConfirmed": true,
            "processComplete": true,
            "outputReadComplete": true,
            "collectedFromCursor": null,
            "collectionLimitBytes": 1048576,
            "collectionPages": 1,
            "evidenceStatus": "collected",
            "outputIntegrity": "retained",
            "nextAction": "Retained output has been read to its end.",
            "requestedOutputView": "auto",
            "effectiveTimeoutMs": 600000,
            "stdinMode": "closed"
        });
        let before_len = settled.to_string().len();
        compact_settled_command_metadata(&mut settled);
        assert!(settled.to_string().len() + 200 < before_len);
        assert_eq!(settled["gap"], false);
        assert_eq!(settled["truncated"], false);
        assert_eq!(settled["outputReadComplete"], true);
        assert_eq!(settled["exitCode"], 0);
        assert_eq!(settled["stdinMode"], "closed");
        assert_eq!(settled["sandboxDenied"], false);
        assert!(settled["signal"].is_null());
        assert!(settled["stopReason"].is_null());
        assert_eq!(settled["requestedOutputView"], "auto");
        assert!(settled.get("collectionLimitBytes").is_none());
        assert!(settled.get("nextAction").is_none());

        let mut unfinished = json!({
            "state": "running",
            "outputClosed": false,
            "outputReadComplete": false,
            "gap": false,
            "truncated": false,
            "cleanupConfirmed": false,
            "stdout": "still running",
            "stderr": "",
            "outputPageBytes": 8192,
            "nextAction": "Continue"
        });
        let expected = unfinished.clone();
        compact_settled_command_metadata(&mut unfinished);
        assert_eq!(unfinished, expected);

        let mut timed_out = json!({
            "processId": "p-timeout",
            "state": "exited",
            "returnReason": "completed",
            "exitCode": null,
            "signal": "9",
            "sandboxDenied": false,
            "stopReason": "wallTimeMs exceeded",
            "timedOut": true,
            "stdout": "",
            "stderr": "",
            "stdoutBytes": 0,
            "stderrBytes": 0,
            "outputPageBytes": 8192,
            "nextCursor": "c1",
            "outputClosed": true,
            "gap": false,
            "truncated": false,
            "commandStatus": "terminated",
            "cleanupConfirmed": true,
            "processComplete": true,
            "outputReadComplete": true,
            "nextAction": "Command exceeded its execution deadline (timeoutMs / wallTimeMs) and was terminated with SIGKILL.",
            "effectiveTimeoutMs": 600000
        });
        let expected_timed_out = timed_out.clone();
        compact_settled_command_metadata(&mut timed_out);
        assert_eq!(timed_out, expected_timed_out);

        for (raw_limit, expected_limit) in [(25, 25), (100, 100), (200, 100), (5000, 100)] {
            let search = ToolCall {
                id: "search-limit".into(),
                name: "search_files".into(),
                arguments: json!({"pattern": "needle", "limit": raw_limit}).to_string(),
            };
            assert!(matches!(
                request(&search).unwrap(),
                Request::File(rt::FileCommand::Search { limit, .. }) if limit == expected_limit
            ));
        }

        let mut shim_readonly = json!({
            "processComplete": true,
            "exitCode": 1,
            "stdout": "",
            "stderr": "xcrun: error: unable to load libxcrun"
        });
        permission_guidance("read_process", &mut shim_readonly, false);
        assert!(
            shim_readonly["guidance"]
                .as_str()
                .is_some_and(|s| s.contains("Runtime PATH")),
            "developer shim guidance must apply even when can_request=false: {shim_readonly}"
        );

        let mut perm_readonly = json!({
            "processComplete": true,
            "exitCode": 1,
            "stdout": "",
            "stderr": "Permission denied"
        });
        permission_guidance("read_process", &mut perm_readonly, false);
        assert!(perm_readonly.get("guidance").is_none());
    }
}
