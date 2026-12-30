use super::*;
use std::collections::BTreeMap;

pub(super) fn official_chat(endpoint: &str) -> bool {
    reqwest::Url::parse(endpoint).is_ok_and(|url| {
        url.scheme() == "https"
            && url.host_str() == Some("generativelanguage.googleapis.com")
            && url.port_or_known_default() == Some(443)
            && matches!(
                url.path().trim_end_matches('/'),
                "/v1beta/openai/chat/completions" | "/v1/openai/chat/completions"
            )
    })
}

#[derive(Default, Serialize, Deserialize, PartialEq)]
struct CallMetadata {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    extra_content: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thought_signature: Option<String>,
}

#[derive(Default)]
pub(super) struct GeminiCalls {
    metadata: BTreeMap<u64, CallMetadata>,
}

impl GeminiCalls {
    // 缺编号的分片只能靠稳定 ID 关联；数组位置在下一帧可以改变。
    pub(super) fn infer_index(fragment: &Value, calls: &BTreeMap<u64, ToolCall>) -> Option<u64> {
        if fragment.get("index").is_some() {
            return None;
        }
        let id = fragment["id"].as_str().filter(|id| !id.trim().is_empty())?;
        if let Some((&index, _)) = calls.iter().find(|(_, call)| call.id == id) {
            return Some(index);
        }
        calls
            .last_key_value()
            .map_or(Some(0), |(&last, _)| last.checked_add(1))
    }

    pub(super) fn observe(
        &mut self,
        index: u64,
        fragment: &Value,
        existing: Option<&ToolCall>,
        parts: &mut [&str; 3],
        budget: &mut ToolCallBudget,
    ) -> Result<()> {
        // 稳定 ID 和重复的函数名是关联信息，不能作为增量再次拼接。
        if let Some(call) = existing
            && !parts[0].is_empty()
            && !call.id.is_empty()
        {
            anyhow::ensure!(parts[0] == call.id, "conflicting Gemini tool call ID");
            parts[0] = "";
            if !parts[1].is_empty() && !call.name.is_empty() {
                anyhow::ensure!(parts[1] == call.name, "conflicting Gemini tool name");
                parts[1] = "";
            }
        }
        let metadata =
            CallMetadata::deserialize(fragment).context("invalid Gemini tool metadata")?;
        if metadata == CallMetadata::default() {
            return Ok(());
        }
        if let Some(previous) = self.metadata.get(&index) {
            anyhow::ensure!(previous == &metadata, "conflicting Gemini tool metadata");
        } else {
            budget.reserve_bytes(response_output::json_bytes(&metadata)?)?;
            self.metadata.insert(index, metadata);
        }
        Ok(())
    }

    // 只有终态验证通过后才随本轮调用存档，避免中断重试污染同 ID 的后续调用。
    pub(super) fn complete(
        &mut self,
        calls: &BTreeMap<u64, ToolCall>,
        output: &mut Vec<ModelEvent>,
    ) {
        if !self.metadata.is_empty() {
            let metadata: BTreeMap<_, _> = std::mem::take(&mut self.metadata)
                .into_iter()
                .map(|(index, data)| (&calls[&index].id, data))
                .collect();
            output.push(ModelEvent::ProviderContext(
                json!({"type":"gemini_tool_calls","calls":metadata}),
            ));
        }
    }
}
