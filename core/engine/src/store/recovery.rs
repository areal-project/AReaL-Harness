use super::Store;
use areal_protocol::{Item, ProcessReceiptState, ToolExecution, ToolOutcome, Turn};
use areal_runtime_protocol::ProcessState;
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

// 单个未结算 Turn 最多核对 256 个原件、累计 64 MiB；超限不使用预览断言进程已退出。
struct BlobBudget {
    files: u16,
    bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProcessObservation {
    #[serde(default)]
    process_id: String,
    state: Option<ProcessState>,
    blocked_by_hook: Option<String>,
    exit_code: Option<i32>,
    signal: Option<String>,
    scope_id: Option<String>,
}

fn exited(code: Option<i32>, signal: Option<&str>) -> bool {
    match (code, signal) {
        (Some(_), None) => true,
        (None, Some(signal)) => signal.parse::<u8>().is_ok_and(|n| n > 0),
        _ => false,
    }
}

fn native_id(epoch: &str, kind: &str, id: &str) -> bool {
    id.strip_prefix(epoch)
        .and_then(|id| id.strip_prefix(kind))
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
}

fn target(arguments: &Value) -> Option<&str> {
    arguments.get("processId")?.as_str()
}

fn alias(id: &str) -> bool {
    id.strip_prefix('p')
        .is_some_and(|hex| hex.len() == 16 && hex.bytes().all(|b| b.is_ascii_hexdigit()))
}

impl Store {
    fn original_process_observation(
        &self,
        execution: &ToolExecution,
        content: Option<&[Value]>,
        budget: &mut BlobBudget,
    ) -> Option<ProcessObservation> {
        // 回取引用由 Core 直接写在该调用的执行记录中。路径、大小和摘要必须同时匹配。
        if let Some(reference) = execution.result_snapshot.as_ref() {
            if reference.mime_type != "application/json"
                || reference.size_bytes > areal_protocol::MAX_TOOL_RESULT_BYTES as u64
            {
                return None;
            }
            let digest = reference.uri.strip_prefix("areal://blob/")?;
            let path = self.blob_path(digest).ok()?;
            budget.files = budget.files.checked_sub(1)?;
            budget.bytes = budget.bytes.checked_sub(reference.size_bytes)?;
            let bytes = super::persisted::read_file(
                self.root(),
                path.strip_prefix(self.root()).ok()?,
                reference.size_bytes as usize,
            )
            .ok()?;
            return (bytes.len() as u64 == reference.size_bytes
                && format!("{:x}", Sha256::digest(&bytes)) == digest)
                .then(|| serde_json::from_slice(&bytes).ok())
                .flatten();
        }
        // 小回执通常没有 blob。仅接受 Core 在同一条目登记为无转换、字节完整的原始 JSON；
        // 解析的是 Runtime 顶层字段，不从 stdout、文本片段或 rawResult 的显示链接取证。
        let [block] = content? else { return None };
        let text = block.get("text")?.as_str()?;
        let metrics = execution.output_projection.as_ref()?;
        (text.len() <= crate::tools::MAX_RESULT
            && block["type"] == "inputText"
            && metrics["version"] == 1
            && metrics["transform"] == "none"
            && metrics["displayedBytes"].as_u64() == Some(text.len() as u64)
            && metrics["rawBytes"].as_u64() == Some(text.len() as u64))
        .then(|| serde_json::from_str(text).ok())
        .flatten()
    }

    pub(super) fn native_process_unconfirmed(&self, turn: &Turn) -> bool {
        let mut budget = BlobBudget {
            files: 256,
            bytes: super::persisted::MAX_BYTES as u64,
        };
        let mut by_scope: HashMap<_, HashSet<String>> = HashMap::new();
        for item in &turn.items {
            let Item::DynamicToolCall {
                id,
                call_id,
                tool,
                arguments,
                execution,
                content_items,
                ..
            } = item
            else {
                continue;
            };
            if execution.backend.as_deref() != Some("runtime")
                || !matches!(
                    execution.outcome,
                    ToolOutcome::Succeeded | ToolOutcome::Failed
                )
            {
                continue;
            }
            let launch = matches!(tool.as_str(), "run_command" | "verify_command");
            if !launch
                && !matches!(
                    tool.as_str(),
                    "read_process" | "write_process" | "terminate_process"
                )
            {
                continue;
            }
            // 调用、运行时和作用域由 Core 持久化；不同 Turn/代际/作用域的别名不能互相解除。
            let epoch = execution.runtime_epoch.as_str();
            let scope = execution.scope_id.as_str();
            if !launch && by_scope.get(&(epoch, scope)).is_none_or(HashSet::is_empty) {
                continue;
            }
            let record = (!id.is_empty()
                && !call_id.is_empty()
                && !epoch.is_empty()
                && !scope.is_empty()
                && native_id(epoch, ":op:", &execution.operation_id))
            .then(|| {
                self.original_process_observation(execution, content_items.as_deref(), &mut budget)
            })
            .flatten();
            // 仅接纳原生预执行 hook 的明确拒绝；运行失败、输出缺失或投影损坏不证明没有启动。
            if record.as_ref().is_some_and(|r| {
                r.process_id.is_empty() && r.state.is_none() && r.blocked_by_hook.is_some()
            }) && execution.outcome == ToolOutcome::Failed
            {
                continue;
            }
            let Some(record) = record.filter(|r| {
                (alias(&r.process_id) || native_id(epoch, ":process:", &r.process_id))
                    && r.scope_id.as_deref().is_none_or(|s| s == scope)
            }) else {
                if launch {
                    return true;
                }
                continue;
            };
            let terminal = record.state == Some(ProcessState::Exited)
                && exited(record.exit_code, record.signal.as_deref());
            if launch {
                if !terminal {
                    by_scope
                        .entry((epoch, scope))
                        .or_default()
                        .insert(record.process_id);
                }
            } else if terminal {
                let requested = target(
                    execution
                        .model_arguments
                        .as_ref()
                        .or(execution.effective_arguments.as_ref())
                        .unwrap_or(arguments),
                );
                let effective = target(execution.effective_arguments.as_ref().unwrap_or(arguments));
                let (Some(requested), Some(effective)) = (requested, effective) else {
                    continue;
                };
                // 同一调用的模型句柄和解析后的原生 ID 互为映射；不得只凭后续工具自报的句柄清账。
                if !native_id(epoch, ":process:", effective)
                    || !(requested == effective || alias(requested))
                    || !(record.process_id == requested
                        || record.process_id == effective
                        || requested == effective && alias(&record.process_id))
                {
                    continue;
                }
                if let Some(pending) = by_scope.get_mut(&(epoch, scope)) {
                    for owner in [record.process_id.as_str(), requested, effective] {
                        pending.remove(owner);
                    }
                }
            }
        }
        for receipt in &turn.process_receipts {
            if !matches!(receipt.state, ProcessReceiptState::Exited)
                || !receipt.cleanup_confirmed
                || !exited(receipt.exit_code, receipt.signal.as_deref())
            {
                return true;
            }
            if let Some((epoch, suffix)) = receipt.runtime_process_id.rsplit_once(":process:")
                && !epoch.is_empty()
                && uuid::Uuid::parse_str(suffix).is_ok()
                && let Some(pending) = by_scope.get_mut(&(epoch, receipt.scope_id.as_str()))
            {
                pending.remove(&receipt.process_id);
                pending.remove(&receipt.runtime_process_id);
            }
        }
        by_scope.values().any(|pending| !pending.is_empty())
    }
}

#[cfg(test)]
mod tests;
