use serde::Deserialize;
use serde_json::{Value, json};
use std::cmp::Reverse;

#[derive(Deserialize)]
pub struct Identity {
    pub id: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidebarRow {
    pub owner: Identity,
    pub summary: Identity,
    #[serde(default)]
    pub attention: bool,
    #[serde(default)]
    pub running: bool,
    #[serde(default)]
    pub failed: bool,
}
pub fn sidebar_key(row: &SidebarRow) -> String {
    format!("{}:{}", row.owner.id, row.summary.id)
}
pub fn is_exempt_pagination_row(row: &SidebarRow) -> bool {
    row.attention || row.running || row.failed
}
pub fn select_displayed_rows(rows: &[SidebarRow], limit: Option<usize>) -> Vec<usize> {
    rows.iter()
        .enumerate()
        .filter(|(i, row)| limit.is_none_or(|n| *i < n) || is_exempt_pagination_row(row))
        .map(|(i, _)| i)
        .collect()
}
pub fn compute_visual_move_targets(
    rows: &[SidebarRow],
    i: usize,
    limit: Option<usize>,
) -> Result<Value, &'static str> {
    if i >= rows.len() {
        return Err("invalidIndex");
    }
    let mut result = json!({"moveUpBefore":i.checked_sub(1).map(|n|sidebar_key(&rows[n])),"moveDownBefore":rows.get(i+2).map(sidebar_key)});
    if let Some(limit) = limit {
        if i > 0 && i >= limit {
            result["moveUpExpandTo"] = json!(i + 1);
        }
        if i + 1 < rows.len() && i + 1 >= limit {
            result["moveDownExpandTo"] = json!(i + 2);
        }
    }
    Ok(result)
}
/// 适配器先按当前语言的排序规则生成同分排名，并提供规范化的检索串。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchRow {
    pub archived: bool,
    pub updated_at: i64,
    pub activity_rank: i64,
    pub created_at: i64,
    pub id_tie_rank: usize,
    pub normalized_search: String,
}
pub fn search_sidebar_rows(rows: &[SearchRow], archived: bool, needle: &str) -> Vec<usize> {
    let mut indices: Vec<_> = (0..rows.len())
        .filter(|&i| rows[i].archived == archived && rows[i].normalized_search.contains(needle))
        .collect();
    indices.sort_by_key(|&i| {
        let r = &rows[i];
        (
            Reverse(r.updated_at),
            r.activity_rank,
            Reverse(r.created_at),
            r.id_tie_rank,
        )
    });
    indices
}
