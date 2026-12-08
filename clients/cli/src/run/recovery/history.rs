use super::*;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{collections::HashSet, io};

async fn page(rpc: &Rpc, session: &str, cursor: Option<&str>) -> Result<Value> {
    rpc.call("areal/conversation/history", json!({"threadId":session,"view":"own","cursor":cursor,"maxBytes":areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES})).await
}

fn continuation(window: &Value, snapshot: &str) -> Result<Option<String>> {
    ensure!(window["snapshotId"] == snapshot, "history snapshot changed");
    match (window.get("nextCursor"), window["complete"].as_bool()) {
        (Some(Value::Null), Some(true)) => Ok(None),
        (Some(Value::String(s)), Some(false)) if !s.is_empty() => Ok(Some(s.clone())),
        _ => bail!("invalid history continuation"),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    source_thread_id: String,
    source_turn_id: String,
    source_item_id: String,
    source_turn_status: String,
    item: ResultItem,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ResultItem {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    text: Option<String>,
    content_items: Option<Vec<Part>>,
}
#[derive(Deserialize)]
struct Part {
    #[serde(rename = "type")]
    kind: String,
}

fn media() -> Value {
    json!({"type":"dynamicToolCall","contentItems":[{"type":"unsupportedMedia"}]})
}

impl ResultItem {
    fn project(self) -> Result<Option<Value>> {
        Ok(match self.kind.as_str() {
            "agentMessage" => Some(
                json!({"id":self.id,"type":"agentMessage","text":self.text.context("agent receipt has no text")?}),
            ),
            "dynamicToolCall"
                if self
                    .content_items
                    .unwrap_or_default()
                    .iter()
                    .any(|p| p.kind != "inputText") =>
            {
                Some(media())
            }
            _ => None,
        })
    }
}

struct FragmentReader {
    rx: mpsc::Receiver<Vec<u8>>,
    chunk: io::Cursor<Vec<u8>>,
}
impl Read for FragmentReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        loop {
            let n = self.chunk.read(buf)?;
            if n != 0 {
                return Ok(n);
            }
            let Some(chunk) = self.rx.blocking_recv() else {
                return Ok(0);
            };
            self.chunk = io::Cursor::new(chunk);
        }
    }
}

// 大工具回执可跨页，流式 JSON 只反序列化 CLI 需要的类型/正文，跳过工具文本与媒体载荷。
async fn fragment(
    rpc: &Rpc,
    session: &str,
    turn: &str,
    status: &str,
    snapshot: &str,
    item: &Value,
) -> Result<Option<Value>> {
    let id = item["id"].as_str().context("missing deferred item ID")?;
    let kind = item["originalType"]
        .as_str()
        .context("missing deferred item type")?;
    let version = item["version"]
        .as_str()
        .context("missing deferred version")?;
    let total = item["totalBytes"]
        .as_u64()
        .filter(|n| *n > 0)
        .context("invalid deferred length")?;
    let mut cursor = item["cursor"]
        .as_str()
        .context("missing deferred cursor")?
        .to_owned();
    let (tx, rx) = mpsc::channel(1);
    let parser = tokio::task::spawn_blocking(move || {
        serde_json::from_reader::<_, Entry>(io::BufReader::new(FragmentReader {
            rx,
            chunk: Default::default(),
        }))
    });
    let mut offset = 0u64;
    let mut hash = Sha256::new();
    loop {
        let mut row = page(rpc, session, Some(&cursor)).await?;
        let next = continuation(&row, snapshot)?;
        let values = row["data"]
            .as_array_mut()
            .context("missing history fragment")?;
        ensure!(values.len() == 1, "invalid fragment row count");
        let value = &mut values[0];
        ensure!(
            value["sourceThreadId"] == session
                && value["sourceTurnId"] == turn
                && value["sourceItemId"] == id
                && value["sourceTurnStatus"] == status,
            "history fragment identity changed"
        );
        let f = &mut value["fragment"];
        let Value::String(bytes) = f["text"].take() else {
            bail!("missing history fragment text")
        };
        let end = offset
            .checked_add(bytes.len() as u64)
            .context("fragment length overflow")?;
        ensure!(
            !bytes.is_empty()
                && f["version"] == version
                && f["totalBytes"].as_u64() == Some(total)
                && f["offsetUtf8"].as_u64() == Some(offset)
                && f["nextOffsetUtf8"].as_u64() == Some(end)
                && end <= total
                && (end == total) == next.is_none(),
            "invalid history fragment bounds"
        );
        hash.update(bytes.as_bytes());
        tx.send(bytes.into_bytes())
            .await
            .context("invalid deferred entry JSON")?;
        offset = end;
        let Some(n) = next else { break };
        ensure!(n != cursor, "repeated history fragment cursor");
        cursor = n;
    }
    drop(tx);
    let entry = parser.await??;
    ensure!(
        format!("{:x}", hash.finalize()) == version
            && entry.source_thread_id == session
            && entry.source_turn_id == turn
            && entry.source_item_id == id
            && entry.source_turn_status == status
            && entry.item.id == id
            && entry.item.kind == kind,
        "history entry failed identity or digest verification"
    );
    entry.item.project()
}

struct Scan<'a> {
    session: &'a str,
    wanted: BTreeSet<String>,
    anchors: &'a BTreeMap<String, String>,
    native: bool,
    current: Option<String>,
    ids: HashSet<String>,
    turns: Vec<Value>,
}

impl Scan<'_> {
    fn end_group(&mut self) -> Result<()> {
        if let Some(id) = self.current.take()
            && self.wanted.contains(&id)
        {
            ensure!(
                !self.anchors.contains_key(&id),
                "admitted first item missing from original turn"
            );
            self.wanted.remove(&id);
        }
        self.ids.clear();
        Ok(())
    }
    fn enter(&mut self, header: &Value) -> Result<bool> {
        let id = header["id"].as_str().context("missing turn ID")?;
        if self.current.as_deref() != Some(id) {
            self.end_group()?;
            self.current = Some(id.into());
            if self.wanted.contains(id) {
                self.turns
                    .push(json!({"id":id,"status":header["status"],"items":[]}));
            }
        }
        if !self.wanted.contains(id) {
            return Ok(false);
        }
        let out = self.turns.last_mut().context("missing history turn")?;
        ensure!(
            out["id"] == id && out["status"] == header["status"],
            "history turn status changed"
        );
        for field in [
            "error",
            "usage",
            "trace",
            "startedAt",
            "completedAt",
            "durationMs",
        ] {
            if let Some(value) = header.get(field) {
                out[field] = value.clone();
            }
        }
        match header["status"].as_str() {
            Some("inProgress") => {
                self.wanted.remove(id);
                Ok(false)
            }
            Some("completed" | "failed" | "interrupted") => Ok(true),
            _ => bail!("unknown turn status"),
        }
    }

    async fn item(
        &mut self,
        rpc: &Rpc,
        snapshot: &str,
        turn: &str,
        status: &str,
        item: &Value,
    ) -> Result<()> {
        let id = item["id"].as_str().context("missing history item ID")?;
        ensure!(self.ids.insert(id.to_owned()), "duplicate item in history");
        let kind = item["type"].as_str().context("missing history item type")?;
        let deferred = kind == "historyDeferred";
        let original = if deferred {
            item["originalType"]
                .as_str()
                .context("missing deferred type")?
        } else {
            kind
        };
        if self.anchors.get(turn).is_some_and(|first| first == id) {
            ensure!(original == "userMessage", "invalid original turn anchor");
            self.wanted.remove(turn);
        }
        let projected = match original {
            "agentMessage" | "dynamicToolCall"
                if deferred && (original == "agentMessage" || !self.native) =>
            {
                fragment(rpc, self.session, turn, status, snapshot, item).await?
            }
            "agentMessage" => Some(
                json!({"id":id,"type":"agentMessage","text":item["text"].as_str().context("agent receipt has no text")?}),
            ),
            "dynamicToolCall"
                if !self.native
                    && item["contentItems"]
                        .as_array()
                        .is_some_and(|v| v.iter().any(|p| p["type"] != "inputText")) =>
            {
                Some(media())
            }
            _ => None,
        };
        if let Some(item) = projected {
            self.turns.last_mut().unwrap()["items"]
                .as_array_mut()
                .unwrap()
                .push(item);
        }
        Ok(())
    }
    async fn rows(&mut self, rpc: &Rpc, snapshot: &str, rows: &Value) -> Result<()> {
        for row in rows
            .as_array()
            .context("missing history rows")?
            .iter()
            .rev()
        {
            let header = &row["turn"];
            ensure!(
                row["sourceThreadId"] == self.session
                    && row["sourceTurnId"] == header["id"]
                    && row["sourceTurnStatus"] == header["status"]
                    && row["sourceItemId"] == row["item"]["id"],
                "history row identity changed"
            );
            if self.enter(header)? {
                self.item(
                    rpc,
                    snapshot,
                    header["id"].as_str().unwrap(),
                    header["status"].as_str().unwrap(),
                    &row["item"],
                )
                .await?;
            }
            if self.wanted.is_empty() {
                break;
            }
        }
        Ok(())
    }
}

pub(super) async fn read(
    rpc: &Rpc,
    session: &str,
    wanted: BTreeSet<String>,
    anchors: &BTreeMap<String, String>,
    native: bool,
    baseline: Option<(Value, Value)>,
) -> Result<Vec<Value>> {
    if wanted.is_empty() {
        return Ok(Vec::new());
    }
    let mut scan = Scan {
        session,
        wanted,
        anchors,
        native,
        current: None,
        ids: HashSet::new(),
        turns: Vec::new(),
    };
    let (snapshot, mut cursor) = if let Some((turns, window)) = baseline {
        let snapshot = window["snapshotId"]
            .as_str()
            .context("missing bounded observation baseline")?
            .to_owned();
        let cursor = continuation(&window, &snapshot)?;
        for turn in turns
            .as_array()
            .context("missing observation turns")?
            .iter()
            .rev()
        {
            if scan.enter(turn)? {
                for item in turn["items"]
                    .as_array()
                    .context("missing observation items")?
                    .iter()
                    .rev()
                {
                    scan.item(
                        rpc,
                        &snapshot,
                        turn["id"].as_str().unwrap(),
                        turn["status"].as_str().unwrap(),
                        item,
                    )
                    .await?;
                    if !scan.wanted.contains(turn["id"].as_str().unwrap()) {
                        break;
                    }
                }
            }
            if scan.wanted.is_empty() {
                break;
            }
        }
        (snapshot, cursor)
    } else {
        let first = page(rpc, session, None).await?;
        let snapshot = first["snapshotId"]
            .as_str()
            .context("missing history snapshot")?
            .to_owned();
        let cursor = continuation(&first, &snapshot)?;
        scan.rows(rpc, &snapshot, &first["data"]).await?;
        (snapshot, cursor)
    };
    let mut visited = HashSet::new();
    while !scan.wanted.is_empty() {
        let Some(c) = cursor else {
            scan.end_group()?;
            break;
        };
        ensure!(
            visited.insert(Sha256::digest(c.as_bytes())),
            "repeated history page cursor"
        );
        let next = page(rpc, session, Some(&c)).await?;
        cursor = continuation(&next, &snapshot)?;
        scan.rows(rpc, &snapshot, &next["data"]).await?;
    }
    ensure!(scan.wanted.is_empty(), "original accepted turn unavailable");
    scan.turns.reverse();
    for t in &mut scan.turns {
        t["items"].as_array_mut().unwrap().reverse();
    }
    Ok(scan.turns)
}

#[cfg(test)]
mod scan_header_tests {
    use super::*;

    #[test]
    fn bounded_history_scan_preserves_turn_trace_and_timing_headers() {
        let anchors = BTreeMap::new();
        let mut scan = Scan {
            session: "s1",
            wanted: BTreeSet::from(["t1".to_owned()]),
            anchors: &anchors,
            native: false,
            current: None,
            ids: HashSet::new(),
            turns: Vec::new(),
        };
        let header = json!({
            "id": "t1",
            "status": "completed",
            "startedAt": 1_796_632_900_i64,
            "completedAt": 1_796_632_902_i64,
            "durationMs": 1_850_u64,
            "trace": {
                "queuedAtMs": 1_796_632_900_100_i64,
                "startedAtMs": 1_796_632_900_250_i64,
                "completedAtMs": 1_796_632_902_100_i64
            },
            "usage": {"inputTokens": 12, "outputTokens": 4, "cachedInputTokens": 0},
            "error": null
        });
        assert!(scan.enter(&header).unwrap());
        scan.end_group().unwrap();
        assert_eq!(scan.turns.len(), 1);
        let recovered = &scan.turns[0];
        assert_eq!(recovered["durationMs"], 1_850);
        assert_eq!(recovered["startedAt"], 1_796_632_900_i64);
        assert_eq!(recovered["completedAt"], 1_796_632_902_i64);
        assert_eq!(recovered["trace"]["startedAtMs"], 1_796_632_900_250_i64);
        assert_eq!(recovered["trace"]["completedAtMs"], 1_796_632_902_100_i64);
    }
}
