use serde_json::Value;

/// 同一条目的连续流式增量在客户端队尾原地合并时的字节上限。
pub const MAX_COALESCED_DELTA_BYTES: usize = 256 * 1024;

fn non_empty_str<'a>(value: &'a Value, field: &str) -> Option<&'a str> {
    value
        .get(field)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
}

/// 将连续的同条目流式文本增量原地合并到队尾事件，避免消费端抖动撑爆有界事件队列。
pub fn try_coalesce_delta_event(tail: &mut Value, incoming: &Value) -> bool {
    let Some(method) = tail.get("method").and_then(Value::as_str) else {
        return false;
    };
    if incoming.get("method").and_then(Value::as_str) != Some(method) {
        return false;
    }
    let (Some(tail_params), Some(in_params)) = (tail.get("params"), incoming.get("params")) else {
        return false;
    };
    let same_item = match (
        non_empty_str(tail_params, "threadId"),
        non_empty_str(tail_params, "turnId"),
        non_empty_str(tail_params, "itemId"),
    ) {
        (Some(t1), Some(u1), Some(i1)) => {
            non_empty_str(in_params, "threadId") == Some(t1)
                && non_empty_str(in_params, "turnId") == Some(u1)
                && non_empty_str(in_params, "itemId") == Some(i1)
        }
        _ => false,
    };
    if !same_item {
        return false;
    }
    let index_matches = match method {
        "item/agentMessage/delta" => true,
        "item/reasoning/textDelta" => match tail_params.get("contentIndex").and_then(Value::as_u64)
        {
            Some(idx) => in_params.get("contentIndex").and_then(Value::as_u64) == Some(idx),
            None => false,
        },
        "item/reasoning/summaryTextDelta" => {
            match tail_params.get("summaryIndex").and_then(Value::as_u64) {
                Some(idx) => in_params.get("summaryIndex").and_then(Value::as_u64) == Some(idx),
                None => false,
            }
        }
        _ => return false,
    };
    if !index_matches {
        return false;
    }
    let Some(incoming_delta) = in_params.get("delta").and_then(Value::as_str) else {
        return false;
    };
    let Some(tail_len) = tail_params
        .get("delta")
        .and_then(Value::as_str)
        .map(str::len)
    else {
        return false;
    };
    if tail_len.saturating_add(incoming_delta.len()) > MAX_COALESCED_DELTA_BYTES {
        return false;
    }
    if let Some(Value::String(existing)) = tail
        .get_mut("params")
        .and_then(Value::as_object_mut)
        .and_then(|map| map.get_mut("delta"))
    {
        existing.push_str(incoming_delta);
        return true;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::{MAX_COALESCED_DELTA_BYTES, try_coalesce_delta_event};
    use serde_json::json;

    #[test]
    fn coalesces_matching_agent_message_deltas_within_byte_limit() {
        let mut tail = json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": "t1", "turnId": "u1", "itemId": "i1", "delta": "hel" }
        });
        let incoming = json!({
            "method": "item/agentMessage/delta",
            "params": { "threadId": "t1", "turnId": "u1", "itemId": "i1", "delta": "lo" }
        });
        assert!(try_coalesce_delta_event(&mut tail, &incoming));
        assert_eq!(tail["params"]["delta"], "hello");

        let overflow = json!({
            "method": "item/agentMessage/delta",
            "params": {
                "threadId": "t1",
                "turnId": "u1",
                "itemId": "i1",
                "delta": "x".repeat(MAX_COALESCED_DELTA_BYTES)
            }
        });
        assert!(!try_coalesce_delta_event(&mut tail, &overflow));
        assert_eq!(tail["params"]["delta"], "hello");
    }

    #[test]
    fn respects_reasoning_indices_and_item_boundaries() {
        let mut tail = json!({
            "method": "item/reasoning/textDelta",
            "params": { "threadId": "t1", "turnId": "u1", "itemId": "i1", "contentIndex": 0, "delta": "a" }
        });
        let same_idx = json!({
            "method": "item/reasoning/textDelta",
            "params": { "threadId": "t1", "turnId": "u1", "itemId": "i1", "contentIndex": 0, "delta": "b" }
        });
        let diff_idx = json!({
            "method": "item/reasoning/textDelta",
            "params": { "threadId": "t1", "turnId": "u1", "itemId": "i1", "contentIndex": 1, "delta": "c" }
        });
        assert!(try_coalesce_delta_event(&mut tail, &same_idx));
        assert!(!try_coalesce_delta_event(&mut tail, &diff_idx));
        assert_eq!(tail["params"]["delta"], "ab");
    }
}
