use super::*;

pub(super) const RECENT_TOOL_IMAGE_ROUNDS: usize = 2;
pub(super) const MAX_RECENT_SEEN_TOOL_IMAGES: usize = 2;
// 检查点创建会重排保留后缀的缓存前缀；仅在陈旧工具图像累计达到显著数量或接近 16 MiB 线请求上限前才主动脱水，
// 避免小批量多图读取（如 6–20 张分页/局部截图）每隔数轮触发全量摘要并击穿保留后缀 KV Cache。
pub(super) const STALE_TOOL_IMAGE_TRIGGER_COUNT: usize = 24;
pub(super) const STALE_TOOL_IMAGE_TRIGGER_BYTES: usize = 8 * 1024 * 1024;

/// 仅在检查点创建时刻确定保留后缀中的历史工具图像脱水集；普通轮次不重新计算，保证同一检查点周期内请求前缀恒定。
pub(super) fn plan_dehydrated_tool_media(
    thread: &Thread,
    items: &[&Item],
    count: usize,
    observed_end: Option<usize>,
) -> (Vec<String>, Vec<String>) {
    let end = observed_end.unwrap_or(items.len()).min(items.len());
    if count >= end {
        return (Vec::new(), Vec::new());
    }
    let previously_dehydrated: HashSet<&str> = thread
        .context_checkpoint
        .as_ref()
        .map(|cp| {
            cp.dehydrated_tool_media
                .iter()
                .map(String::as_str)
                .collect()
        })
        .unwrap_or_default();
    let mut agent_rounds_seen = 0usize;
    let mut retained_recent_seen = 0usize;
    let mut dehydrated_rev = Vec::new();
    let mut recent_seen_rev = Vec::new();
    for item in items[count..end].iter().rev() {
        if matches!(item, Item::AgentMessage { .. }) {
            agent_rounds_seen = agent_rounds_seen.saturating_add(1);
            continue;
        }
        if !crate::history::item_has_settled_tool_image(item) {
            continue;
        }
        let id = item.id();
        if previously_dehydrated.contains(id) {
            dehydrated_rev.push(id.to_owned());
        } else if agent_rounds_seen == 0 {
            // 尚未交给模型求解观察的当前尾轮工具图像必须原样保留。
        } else if agent_rounds_seen < RECENT_TOOL_IMAGE_ROUNDS
            && retained_recent_seen < MAX_RECENT_SEEN_TOOL_IMAGES
        {
            retained_recent_seen += 1;
            recent_seen_rev.push(id.to_owned());
        } else {
            dehydrated_rev.push(id.to_owned());
        }
    }
    dehydrated_rev.reverse();
    recent_seen_rev.reverse();
    (dehydrated_rev, recent_seen_rev)
}

/// 统计当前检查点之后仍未脱水的陈旧工具图像数量与估计线编码字节，用于长程视觉迭代的水位压缩判定。
pub(super) fn active_stale_tool_media(thread: &Thread) -> (usize, usize, usize) {
    let items: Vec<_> = thread.turns.iter().flat_map(|t| &t.items).collect();
    let start = thread
        .context_checkpoint
        .as_ref()
        .and_then(|cp| {
            items
                .iter()
                .position(|item| item.id() == cp.through_item_id)
                .map(|idx| idx + 1)
        })
        .unwrap_or(0);
    if start >= items.len() {
        return (0, 0, items.len());
    }
    let previously_dehydrated: HashSet<&str> = thread
        .context_checkpoint
        .as_ref()
        .map(|cp| {
            cp.dehydrated_tool_media
                .iter()
                .map(String::as_str)
                .collect()
        })
        .unwrap_or_default();
    let mut agent_rounds_seen = 0usize;
    let mut retained_recent_seen = 0usize;
    let mut stale_images = 0usize;
    let mut stale_wire_bytes = 0usize;
    for item in items[start..].iter().rev() {
        if matches!(item, Item::AgentMessage { .. }) {
            agent_rounds_seen = agent_rounds_seen.saturating_add(1);
            continue;
        }
        let Some((count, wire_bytes)) = crate::history::settled_tool_image_stats(item) else {
            continue;
        };
        if previously_dehydrated.contains(item.id()) {
            continue;
        }
        if agent_rounds_seen == 0 {
            continue;
        }
        if agent_rounds_seen < RECENT_TOOL_IMAGE_ROUNDS
            && retained_recent_seen < MAX_RECENT_SEEN_TOOL_IMAGES
        {
            retained_recent_seen += 1;
            continue;
        }
        stale_images = stale_images.saturating_add(count);
        stale_wire_bytes = stale_wire_bytes.saturating_add(wire_bytes);
    }
    (stale_images, stale_wire_bytes, items.len())
}
