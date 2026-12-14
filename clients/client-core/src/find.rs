use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FindRow {
    pub turn_id: String,
    pub item_id: String,
    pub revision: u64,
    pub text: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub row_key: String,
    pub revision: u64,
    pub start_utf16: usize,
    pub end_utf16: usize,
}
#[derive(Default)]
pub struct ThreadIndex {
    rows: Vec<(String, FindRow)>,
    history_complete: bool,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub unloaded_history: bool,
    pub hits: Vec<Hit>,
}
impl ThreadIndex {
    /// 用当前已加载窗口替换旧投影，翻页和切线程时同步移除失效行。
    pub fn replace(&mut self, thread_id: &str, rows: Vec<FindRow>, history_complete: bool) {
        self.history_complete = history_complete;
        self.rows = rows
            .into_iter()
            .map(|r| {
                (
                    serde_json::json!([thread_id, r.turn_id, r.item_id]).to_string(),
                    r,
                )
            })
            .collect();
    }
    pub fn is_current(&self, hit: &Hit) -> bool {
        self.rows
            .iter()
            .any(|(key, row)| *key == hit.row_key && row.revision == hit.revision)
    }
    pub fn search(&self, needle: &str) -> SearchResult {
        let mut hits = Vec::new();
        if !needle.is_empty() {
            let width = needle.encode_utf16().count();
            for (key, row) in &self.rows {
                let (mut byte, mut units) = (0, 0);
                for (start, _) in row.text.match_indices(needle) {
                    units += row.text[byte..start].encode_utf16().count();
                    hits.push(Hit {
                        row_key: key.clone(),
                        revision: row.revision,
                        start_utf16: units,
                        end_utf16: units + width,
                    });
                    byte = start + needle.len();
                    units += width;
                }
            }
        }
        SearchResult {
            unloaded_history: !self.history_complete,
            hits,
        }
    }
}
