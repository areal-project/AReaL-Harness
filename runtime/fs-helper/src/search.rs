//! 在 Runtime 的执行边界内使用 ripgrep 库搜索，不调用宿主工具或读取 rg 配置。
use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkMatch};
use ignore::{WalkBuilder, overrides::OverrideBuilder};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::File,
    io,
    path::{Component, Path, PathBuf},
};

const MAX_RESULT_BYTES: usize = 13_000;
const MAX_LINE_BYTES: usize = 65_536;
const MAX_SCANNED_BYTES: usize = 8 * 1024 * 1024;
const GUIDANCE: &str = "Narrow path/pattern when limited; no matches is meaningful only when limited=false. Counts describe observed rows, not unscanned matches. Read a returned path/line to obtain source text and a current file version.";

#[derive(Deserialize)]
pub struct Request {
    path: String,
    roots: BTreeMap<String, Option<PathBuf>>,
    pattern: String,
    glob: Option<String>,
    #[serde(default = "default_context")]
    context: usize,
    #[serde(default = "default_limit")]
    limit: usize,
}
fn default_context() -> usize {
    2
}
fn default_limit() -> usize {
    50
}

pub fn execute(request: Request) -> Result<Value, String> {
    search(request).map_err(|e| format!("search failed: {e}"))
}

pub fn execute_scoped(
    root: &str,
    relative: &str,
    pattern: String,
    glob: Option<String>,
    context: usize,
    limit: usize,
) -> Result<Value, String> {
    let path = if relative.is_empty() || relative == "." {
        "workspace://repo".to_owned()
    } else {
        format!("workspace://repo/{relative}")
    };
    execute(Request {
        path,
        roots: BTreeMap::from([("repo".into(), Some(root.into()))]),
        pattern,
        glob,
        context,
        limit,
    })
}

fn search(request: Request) -> Result<Value, Box<dyn std::error::Error>> {
    if request.context > 20 || request.limit == 0 || request.limit > 1000 {
        return Err("invalid search context or limit".into());
    }
    let uri = request
        .path
        .strip_prefix("workspace://")
        .ok_or("unsupported workspace path")?;
    let (name, relative) = uri.split_once('/').unwrap_or((uri, ""));
    let root = request
        .roots
        .get(name)
        .and_then(Option::as_ref)
        .ok_or("workspace root is not configured")?;
    if !root.is_absolute() || relative.split('/').any(|p| p == "." || p == "..") {
        return Err("path traversal rejected".into());
    }
    let mut selected = root.clone();
    for part in Path::new(relative).components() {
        let Component::Normal(part) = part else {
            return Err("invalid search path".into());
        };
        selected.push(part);
        if std::fs::symlink_metadata(&selected)?
            .file_type()
            .is_symlink()
        {
            return Err("symlink path rejected".into());
        }
    }
    let metadata = std::fs::metadata(&selected)?;
    if !metadata.is_file() && !metadata.is_dir() {
        return Err("expected a file or directory".into());
    }
    let matcher = RegexMatcherBuilder::new()
        .line_terminator(Some(b'\n'))
        .build(&request.pattern)?;
    let mut overrides = OverrideBuilder::new(root);
    if let Some(glob) = &request.glob {
        overrides.add(glob)?;
    }
    // 始终从工作区根遍历，保留内部祖先 ignore，同时剪掉选定路径以外的子树。
    let filter_path = selected.clone();
    let mut walk = WalkBuilder::new(root);
    walk.parents(false)
        .git_global(false)
        .follow_links(false)
        .overrides(overrides.build()?)
        .filter_entry(move |entry| {
            entry.path().starts_with(&filter_path) || filter_path.starts_with(entry.path())
        });
    let mut output = Output {
        path: PathBuf::new(),
        rows: Vec::new(),
        matches: 0,
        limit: request.limit,
        limited: false,
        stopped: false,
        omitted_context: 0,
        scanned: 0,
    };
    let mut searcher = SearcherBuilder::new()
        .line_number(true)
        .before_context(request.context)
        .after_context(request.context)
        .binary_detection(BinaryDetection::quit(0))
        .heap_limit(Some(8 * 1024 * 1024))
        .build();
    for entry in walk.build() {
        let entry = entry?;
        if let Some(error) = entry.error() {
            return Err(error.clone().into());
        }
        if !entry.file_type().is_some_and(|t| t.is_file()) || !entry.path().starts_with(&selected) {
            continue;
        }
        output.path = entry.path().to_owned();
        // 不跟随最终路径替换出的链接，也不让 FIFO 替换阻塞助手。
        let file: File = rustix::fs::open(
            entry.path(),
            rustix::fs::OFlags::RDONLY
                | rustix::fs::OFlags::NOFOLLOW
                | rustix::fs::OFlags::NONBLOCK
                | rustix::fs::OFlags::CLOEXEC,
            rustix::fs::Mode::empty(),
        )?
        .into();
        if !file.metadata()?.is_file() {
            return Err("search requires regular files".into());
        }
        searcher.search_file(&matcher, &file, &mut output)?;
        if output.stopped {
            break;
        }
    }
    Ok(output.finish()?)
}

struct Row {
    path: String,
    line: Option<u64>,
    text: Option<String>,
    kind: &'static str,
    source_bytes: usize,
}

impl Row {
    fn value(&self) -> Value {
        let shown = self.text.as_ref().map_or(0, String::len);
        json!({"path":self.path,"line":self.line,"text":self.text,"kind":self.kind,
            "sourceLineBytes":self.source_bytes,"textTruncated":shown < self.source_bytes,
            "textOmittedBytes":self.source_bytes.saturating_sub(shown)})
    }
}

struct Output {
    path: PathBuf,
    rows: Vec<Row>,
    matches: usize,
    limit: usize,
    limited: bool,
    stopped: bool,
    omitted_context: usize,
    scanned: usize,
}
impl Output {
    fn value(&self) -> Value {
        let returned = self.rows.iter().filter(|r| r.kind == "match").count();
        json!({"matches":self.rows.iter().map(Row::value).collect::<Vec<_>>(),
            "limited":self.limited,"searchComplete":!self.stopped,
            "observedMatches":self.matches,"returnedMatches":returned,
            "omittedObservedMatches":self.matches.saturating_sub(returned),
            "omittedContextRows":self.omitted_context,"guidance":GUIDANCE})
    }

    fn fits(&self) -> io::Result<bool> {
        Ok(serde_json::to_vec(&self.value())?.len() <= MAX_RESULT_BYTES)
    }

    fn trim_body(&mut self) -> io::Result<bool> {
        if let Some(index) = self.rows.iter().rposition(|r| r.kind == "context") {
            self.rows.remove(index);
            self.omitted_context += 1;
            return Ok(true);
        }
        let Some((index, size)) = self
            .rows
            .iter()
            .enumerate()
            .filter_map(|(i, r)| r.text.as_ref().map(|t| (i, t.len())))
            .filter(|(_, size)| *size > 0)
            .max_by_key(|(_, size)| *size)
        else {
            return Ok(false);
        };
        let text = self.rows[index].text.take().unwrap();
        self.rows[index].text = Some(String::new());
        if !self.fits()? {
            return Ok(true);
        }
        // 按实际 JSON 字节而非原文字节分配，避免转义文本被过量裁掉。
        let boundaries: Vec<_> = text
            .char_indices()
            .map(|(index, _)| index)
            .chain(std::iter::once(size))
            .collect();
        let (mut low, mut high) = (0, boundaries.len() - 1);
        while low < high {
            let middle = (low + high).div_ceil(2);
            self.rows[index].text = Some(text[..boundaries[middle]].to_owned());
            if self.fits()? {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        self.rows[index].text = Some(text[..boundaries[low]].to_owned());
        Ok(true)
    }

    fn finish(mut self) -> io::Result<Value> {
        // 停止标志和已观察计数也占预算；最后按完整封套检查，而不只计算 rows。
        while !self.fits()? {
            self.limited = true;
            if !self.trim_body()? {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "search locator metadata exceeds the 13000-byte result budget",
                ));
            }
        }
        Ok(self.value())
    }

    fn row(&mut self, line: Option<u64>, bytes: &[u8], kind: &'static str) -> io::Result<bool> {
        self.scanned = self.scanned.saturating_add(bytes.len());
        if kind == "match" {
            self.matches += 1;
        }
        if self.matches > self.limit || kind == "context" && self.scanned > MAX_SCANNED_BYTES {
            self.limited = true;
            self.stopped = true;
            return Ok(false);
        }

        // 可选上下文不能阻断后面的匹配；超行限只保留已确认命中的定位，不复制正文。
        if kind == "context" && bytes.len() > MAX_LINE_BYTES {
            self.limited = true;
            self.omitted_context += 1;
            return Ok(true);
        }
        let path = self.path.to_str().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "search locator path is not UTF-8",
            )
        })?;
        let scan_limited = self.scanned > MAX_SCANNED_BYTES;
        let text = (bytes.len() <= MAX_LINE_BYTES && !scan_limited)
            .then(|| std::str::from_utf8(bytes).ok())
            .flatten()
            .map(|text| {
                let mut end = text.len().min(MAX_RESULT_BYTES);
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                text[..end].to_owned()
            });
        if text.as_ref().map_or(0, String::len) < bytes.len() {
            self.limited = true;
        }
        self.rows.push(Row {
            path: path.to_owned(),
            line,
            text,
            kind,
            source_bytes: bytes.len(),
        });
        if kind == "context" {
            if !self.fits()? {
                self.rows.pop();
                self.limited = true;
                self.omitted_context += 1;
            }
            return Ok(true);
        }

        // 先为所有已返回命中的路径/行号留空间，再从实际 JSON 剩余预算分配正文。
        while !self.fits()? {
            self.limited = true;
            if self.trim_body()? {
                continue;
            }
            // 元数据本身也有上限；不把未返回的已观察命中伪装成没有匹配。
            self.rows.pop();
            self.stopped = true;
            if !self.rows.iter().any(|r| r.kind == "match") {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "search match locator exceeds the 13000-byte result budget",
                ));
            }
            return Ok(false);
        }
        if bytes.len() > MAX_LINE_BYTES || scan_limited {
            self.limited = true;
            self.stopped = true;
            return Ok(false);
        }
        Ok(true)
    }
}
impl Sink for Output {
    type Error = io::Error;
    fn matched(&mut self, _: &Searcher, mat: &SinkMatch<'_>) -> io::Result<bool> {
        self.row(mat.line_number(), mat.bytes(), "match")
    }
    fn context(&mut self, _: &Searcher, context: &SinkContext<'_>) -> io::Result<bool> {
        self.row(context.line_number(), context.bytes(), "context")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_respects_workspace_ignore_selection_and_bounds() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir(root.join(".git")).unwrap();
        std::fs::write(temp.path().join(".ignore"), "keep.py\n").unwrap();
        std::fs::write(root.join(".gitignore"), "ignored.py\n").unwrap();
        std::fs::write(
            root.join("src/keep.py"),
            "before\nneedle 中文\nafter\nneedle\n",
        )
        .unwrap();
        std::fs::write(root.join("src/ignored.py"), "needle forbidden\n").unwrap();
        std::fs::write(root.join("outside.py"), "needle outside\n").unwrap();
        let mut request = json!({"path":"workspace://repo/src", "roots":{"repo":root}, "pattern":"needle", "context":1});
        let run = |request: &Value| execute(serde_json::from_value(request.clone()).unwrap());
        let result = run(&request).unwrap();
        assert_eq!(result["limited"], false);
        assert_eq!(result["matches"].as_array().unwrap().len(), 4);
        assert_eq!(result["matches"][1]["text"], "needle 中文\n");
        request["limit"] = json!(1);
        assert_eq!(run(&request).unwrap()["limited"], true);
        request["pattern"] = json!("absent");
        assert_eq!(run(&request).unwrap()["matches"], json!([]));
        request["pattern"] = json!("[");
        assert!(run(&request).is_err());
        request["pattern"] = json!("needle");
        std::os::unix::fs::symlink(root.join("src"), root.join("link")).unwrap();
        request["path"] = json!("workspace://repo/link");
        assert!(run(&request).unwrap_err().contains("symlink"));
    }
}
