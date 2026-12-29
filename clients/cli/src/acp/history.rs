//! 历史游标绑定快照。继承页向前、当前线程页向后，页内均为时间正序。
use super::protocol;
use crate::rpc::RpcClient;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::File,
    io::{Read, Seek, SeekFrom, Write},
};

pub(crate) fn continuation(window: &Value, snapshot: &str) -> Result<Option<String>> {
    ensure!(
        !snapshot.is_empty() && window["snapshotId"] == snapshot,
        "history snapshot changed"
    );
    match (window.get("nextCursor"), window["complete"].as_bool()) {
        (Some(Value::Null), Some(true)) => Ok(None),
        (Some(Value::String(s)), Some(false)) if !s.is_empty() => Ok(Some(s.clone())),
        _ => bail!("invalid history continuation"),
    }
}

pub(crate) fn fragment_end(f: &Value, offset: u64, total: u64, len: usize) -> Result<u64> {
    let end = offset
        .checked_add(len as u64)
        .context("fragment length overflow")?;
    ensure!(
        len > 0
            && f["totalBytes"].as_u64() == Some(total)
            && f["offsetUtf8"].as_u64() == Some(offset)
            && f["nextOffsetUtf8"].as_u64() == Some(end)
            && end <= total,
        "invalid history fragment bounds"
    );
    Ok(end)
}

// 先在匿名文件中校验和排好各页，写端按页读取，慢客户端不会把整段历史堆在内存或消息队列中。
pub(super) struct Replay {
    file: File,
    pages: Vec<(u64, u64)>,
}
impl Replay {
    pub fn write(mut self, mut out: impl Write) -> Result<()> {
        for (start, len) in self.pages {
            self.file.seek(SeekFrom::Start(start))?;
            ensure!(
                std::io::copy(&mut (&mut self.file).take(len), &mut out)? == len,
                "short history replay"
            );
        }
        Ok(())
    }
    fn emit(&mut self, frame: Value) -> Result<()> {
        let bytes = serde_json::to_vec(&frame)?;
        ensure!(
            bytes.len() <= areal_protocol::MAX_RESPONSE_BYTES,
            "history update exceeds frame limit"
        );
        self.file.write_all(&bytes)?;
        self.file.write_all(b"\n")?;
        Ok(())
    }
    fn item(&mut self, sid: &str, item: &Value) -> Result<()> {
        let chunk = |kind: &str, content: Value| {
            protocol::session_update(sid, json!({"sessionUpdate":kind,"content":content}))
        };
        match string(item, "type")? {
            "userMessage" => {
                for input in item["content"].as_array().context("missing user content")? {
                    let content = match string(input, "type")? {
                        "text" => {
                            json!({"type":"text","text":input["text"].as_str().context("missing user text")?})
                        }
                        "image" if string(input, "url")?.starts_with("data:") => {
                            let (mime, data) = input["url"].as_str().unwrap()[5..]
                                .split_once(";base64,")
                                .context("invalid image content")?;
                            ensure!(!mime.trim().is_empty(), "invalid image MIME type");
                            json!({"type":"image","mimeType":mime,"data":data})
                        }
                        "image" | "file" | "audio" => {
                            json!({"type":"resource_link","uri":string(input,"url")?,"name":input["name"].as_str().unwrap_or("Attachment")})
                        }
                        "localImage" | "localAudio" => {
                            json!({"type":"text","text":string(input,"path")?})
                        }
                        _ => bail!("unsupported history input"),
                    };
                    self.emit(chunk("user_message_chunk", content))?;
                }
            }
            "agentMessage" => self.emit(chunk(
                "agent_message_chunk",
                json!({"type":"text","text":item["text"].as_str().context("missing agent text")?}),
            ))?,
            "dynamicToolCall" => {
                string(item, "tool")?;
                string(item, "callId")?;
                self.emit(protocol::tool_call_started_update(sid, item))?;
                match string(item, "status")? {
                    "inProgress" => (),
                    "completed" | "failed" => {
                        self.emit(protocol::tool_call_completed_update(sid, item))?
                    }
                    _ => bail!("invalid tool status"),
                }
            }
            "agentMedia" => self.emit(chunk(
                "agent_message_chunk",
                json!({
                    "type":"resource_link","name":"Attachment","uri":string(&item["media"],"uri")?,
                    "mimeType":string(&item["media"],"mimeType")?
                }),
            ))?,
            "modelContext" | "reasoning" => (),
            _ => bail!("unsupported history item"),
        }
        Ok(())
    }
}
fn string<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("missing history {key}"))
}
fn identity(row: &Value) -> Result<[&str; 4]> {
    Ok([
        string(row, "sourceThreadId")?,
        string(row, "sourceTurnId")?,
        string(row, "sourceItemId")?,
        string(row, "sourceTurnStatus")?,
    ])
}

struct Reader<'a> {
    rpc: &'a RpcClient,
    sid: &'a str,
    view: &'static str,
    snapshot: Option<String>,
    visited: HashSet<[u8; 32]>,
}
impl Reader<'_> {
    async fn page(&mut self, cursor: Option<&str>) -> Result<(Vec<Value>, Option<String>)> {
        if let Some(c) = cursor {
            ensure!(
                self.visited.insert(Sha256::digest(c).into()),
                "history cursor cycle"
            );
        }
        let max = if self.view == "own" {
            areal_protocol::desktop::MAX_HISTORY_PAGE_BYTES
        } else {
            262144
        };
        let mut page = self
            .rpc
            .call(
                "areal/conversation/history",
                json!({"threadId":self.sid,"view":self.view,"cursor":cursor,"maxBytes":max}),
            )
            .await?;
        if self.snapshot.is_none() {
            self.snapshot = Some(string(&page, "snapshotId")?.into());
        }
        let next = continuation(&page, self.snapshot.as_deref().unwrap())?;
        let Value::Array(rows) = page["data"].take() else {
            bail!("missing history rows")
        };
        ensure!(
            !rows.is_empty() || cursor.is_none() && next.is_none(),
            "empty history page"
        );
        Ok((rows, next))
    }
    async fn expand(&mut self, row: &Value, next: &mut Option<String>) -> Result<Value> {
        let own = self.view == "own";
        let (mut part, mut after, meta) = if own {
            let (mut rows, after) = self.page(Some(string(&row["item"], "cursor")?)).await?;
            ensure!(rows.len() == 1, "invalid deferred page");
            (rows.remove(0), after, &row["item"])
        } else {
            (row.clone(), next.take(), &row["fragment"])
        };
        let total = meta["totalBytes"]
            .as_u64()
            .filter(|n| *n <= areal_protocol::MAX_RESPONSE_BYTES as u64)
            .context("invalid history item length")?;
        let mut buf = String::new();
        loop {
            ensure!(
                identity(&part)? == identity(row)?,
                "history fragment identity changed"
            );
            let f = &part["fragment"];
            let text = string(f, "text")?;
            if own {
                ensure!(f["version"] == meta["version"], "history version changed");
            }
            let end = fragment_end(f, buf.len() as u64, total, text.len())?;
            buf.push_str(text);
            if end == total {
                break;
            }
            let (mut rows, n) = self
                .page(Some(
                    after.as_deref().context("incomplete history fragment")?,
                ))
                .await?;
            ensure!(rows.len() == 1, "invalid history fragment count");
            part = rows.remove(0);
            after = n;
        }
        let entry: Value = serde_json::from_str(&buf)?;
        ensure!(
            identity(&entry)? == identity(row)?,
            "history entry identity changed"
        );
        if own {
            ensure!(
                after.is_none()
                    && format!("{:x}", Sha256::digest(&buf)) == string(meta, "version")?
                    && entry["item"]["type"] == meta["originalType"],
                "invalid deferred item digest or type"
            );
        } else {
            *next = after;
        }
        Ok(entry)
    }
}

pub(super) async fn read(rpc: &RpcClient, sid: &str, thread: &Value) -> Result<Replay> {
    let mut replay = Replay {
        file: tempfile::tempfile()?,
        pages: vec![],
    };
    let seed = &thread["conversation"]["historySeed"];
    let mut ids = HashSet::new();
    for view in ["inherited", "own"] {
        let own = view == "own";
        if !own && seed.is_null() {
            continue;
        }
        let snapshot = if own {
            None
        } else {
            Some(string(seed, "snapshotId")?.into())
        };
        let mut reader = Reader {
            rpc,
            sid,
            view,
            snapshot,
            visited: HashSet::new(),
        };
        let first = replay.pages.len();
        let mut cursor = None;
        let mut count = 0;
        loop {
            let (rows, mut next) = reader.page(cursor.as_deref()).await?;
            let start = replay.file.stream_position()?;
            let single = rows.len() == 1;
            for mut row in rows {
                if row.get("fragment").is_some() || row["item"]["type"] == "historyDeferred" {
                    ensure!(
                        own && row["item"]["type"] == "historyDeferred"
                            || !own && single && row["fragment"].is_object(),
                        "unexpected history fragment"
                    );
                    row = reader.expand(&row, &mut next).await?;
                }
                let [source, turn, id, status] = identity(&row)?;
                ensure!(
                    (!own || source == sid)
                        && row["turn"]["id"] == turn
                        && row["turn"]["status"] == status
                        && row["item"]["id"] == id,
                    "invalid history identity"
                );
                ensure!(
                    ids.insert(Sha256::digest(serde_json::to_vec(&(source, turn, id))?)),
                    "duplicate history item"
                );
                ensure!(
                    (ids.len() + reader.visited.len()) * 32 <= areal_protocol::MAX_RESPONSE_BYTES,
                    "history index exceeds memory budget"
                );
                count += 1;
                replay.item(sid, &row["item"])?;
            }
            replay
                .pages
                .push((start, replay.file.stream_position()? - start));
            if next.is_none() {
                break;
            }
            cursor = next;
        }
        if own {
            replay.pages[first..].reverse();
        } else {
            ensure!(seed["itemCount"] == count, "incomplete inherited history");
        }
    }
    Ok(replay)
}
