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
        bytes: 2,
        matches: 0,
        limit: request.limit,
        limited: false,
        text_omitted: false,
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
        // 遍历器会把规范化宿主路径附在错误链上，调用方只需要 I/O 类别。
        let entry = entry.map_err(|error| {
            error.io_error().map_or_else(
                || io::Error::other("search traversal failed"),
                |io| io::Error::from(io.kind()),
            )
        })?;
        if let Some(error) = entry.error() {
            return Err(error
                .io_error()
                .map_or_else(
                    || io::Error::other("cannot apply search ignore rules"),
                    |io| io::Error::from(io.kind()),
                )
                .into());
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
        if output.limited {
            break;
        }
    }
    let guidance = if output.text_omitted {
        "Narrow path/pattern when limited; no matches is meaningful only when limited=false. Rows with textOmitted=true keep path/line coordinates; inspect them with read_file."
    } else {
        "Narrow path/pattern when limited; no matches is meaningful only when limited=false."
    };
    Ok(json!({
        "matches": output.rows,
        "limited": output.limited,
        "textOmitted": output.text_omitted,
        "guidance": guidance,
    }))
}

struct Output {
    path: PathBuf,
    rows: Vec<Value>,
    bytes: usize,
    matches: usize,
    limit: usize,
    limited: bool,
    text_omitted: bool,
    scanned: usize,
}
impl Output {
    fn row(&mut self, line: Option<u64>, bytes: &[u8], kind: &str) -> io::Result<bool> {
        const MAX_INLINE_LINE_BYTES: usize = 2048;
        const MAX_OUTPUT_BYTES: usize = 13000;
        if kind == "match" {
            self.matches += 1;
            if self.matches > self.limit {
                self.limited = true;
                return Ok(false);
            }
        }
        self.scanned = self.scanned.saturating_add(bytes.len());
        let scan_exhausted = self.scanned > 8 * 1024 * 1024;
        // 超长单行或非 UTF-8 行保留 {path, line, kind, lineBytes} 坐标并标记 textOmitted=true，继续后续行扫描。
        let inline_text = (bytes.len() <= MAX_INLINE_LINE_BYTES)
            .then(|| std::str::from_utf8(bytes).ok())
            .flatten();
        let mut omitted_text = inline_text.is_none();
        let mut row = if let Some(text) = inline_text {
            json!({"path":self.path.to_str(), "line":line, "text":text, "kind":kind})
        } else {
            json!({"path":self.path.to_str(), "line":line, "text":Value::Null, "kind":kind,
                "lineBytes":bytes.len(), "textOmitted":true})
        };
        let mut size = serde_json::to_vec(&row)?.len() + 1;
        if self.bytes + size > MAX_OUTPUT_BYTES && inline_text.is_some() {
            let compact = json!({"path":self.path.to_str(), "line":line, "text":Value::Null, "kind":kind,
                "lineBytes":bytes.len(), "textOmitted":true});
            let compact_size = serde_json::to_vec(&compact)?.len() + 1;
            if self.bytes + compact_size <= MAX_OUTPUT_BYTES {
                row = compact;
                size = compact_size;
                omitted_text = true;
            }
        }
        if self.bytes + size > MAX_OUTPUT_BYTES {
            self.limited = true;
            return Ok(false);
        }
        self.text_omitted |= omitted_text;
        self.bytes += size;
        self.rows.push(row);
        if scan_exhausted {
            self.limited = true;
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

    #[test]
    fn ultra_long_minified_lines_keep_coordinates_and_do_not_abort_later_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(root.join("a_dist")).unwrap();
        std::fs::create_dir_all(root.join("z_src")).unwrap();
        std::fs::write(
            root.join("a_dist/bundle.min.js"),
            format!(
                "{}needle_target{}\n",
                "x".repeat(40_000),
                "y".repeat(40_000)
            ),
        )
        .unwrap();
        std::fs::write(
            root.join("z_src/clean.ts"),
            "export const needle_target = 42;\n",
        )
        .unwrap();
        let request = json!({
            "path": "workspace://repo",
            "roots": {"repo": root},
            "pattern": "needle_target",
            "context": 0,
            "limit": 10
        });
        let result = execute(serde_json::from_value(request).unwrap()).unwrap();
        assert_eq!(result["limited"], false, "{result}");
        let matches = result["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 2, "{result}");
        let bundle = matches
            .iter()
            .find(|m| m["path"].as_str().unwrap().ends_with("bundle.min.js"))
            .unwrap();
        assert_eq!(bundle["line"], 1);
        assert_eq!(bundle["kind"], "match");
        assert!(bundle["text"].is_null());
        assert_eq!(bundle["textOmitted"], true);
        let clean = matches
            .iter()
            .find(|m| m["path"].as_str().unwrap().ends_with("clean.ts"))
            .unwrap();
        assert_eq!(clean["line"], 1);
        assert_eq!(clean["text"], "export const needle_target = 42;\n");
    }

    #[test]
    fn over_64kib_first_line_and_normal_second_line_report_text_omitted_while_completing_scan() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("repo");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let first_line = format!(
            "{}needle_same_file{}\n",
            "a".repeat(36_000),
            "b".repeat(36_000)
        );
        assert!(first_line.len() > 65_536);
        let second_line = "const second = 'needle_same_file';\n";
        std::fs::write(
            root.join("src/mixed.js"),
            format!("{first_line}{second_line}"),
        )
        .unwrap();
        let result = execute(
            serde_json::from_value(json!({
                "path": "workspace://repo/src/mixed.js",
                "roots": {"repo": &root},
                "pattern": "needle_same_file",
                "context": 0,
                "limit": 10
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(
            result["limited"], false,
            "entire file was scanned; limited must remain false: {result}"
        );
        assert_eq!(
            result["textOmitted"], true,
            "top-level textOmitted must explicitly signal omitted inline match text when limited=false: {result}"
        );
        let matches = result["matches"].as_array().unwrap();
        assert_eq!(matches.len(), 2, "{result}");
        assert_eq!(matches[0]["line"], 1);
        assert_eq!(matches[0]["kind"], "match");
        assert!(matches[0]["text"].is_null());
        assert_eq!(matches[0]["lineBytes"], first_line.len());
        assert_eq!(matches[0]["textOmitted"], true);
        assert_eq!(matches[1]["line"], 2);
        assert_eq!(matches[1]["kind"], "match");
        assert_eq!(matches[1]["text"], second_line);
        assert!(matches[1].get("textOmitted").is_none());

        // 完整文本均已内联返回的正对照：limited=false 且 textOmitted=false。
        std::fs::write(root.join("src/short.js"), second_line).unwrap();
        let full_inline = execute(
            serde_json::from_value(json!({
                "path": "workspace://repo/src/short.js",
                "roots": {"repo": &root},
                "pattern": "needle_same_file",
                "context": 0,
                "limit": 10
            }))
            .unwrap(),
        )
        .unwrap();
        assert_eq!(full_inline["limited"], false);
        assert_eq!(full_inline["textOmitted"], false);

        // 13,000 B 契约约束的是 matches 行数组序列化字节，紧凑定位行仍放不下时才置 limited=true。
        let many_lines: String = (0..220)
            .map(|i| format!("{}needle_cap_{i:03}\n", "m".repeat(500)))
            .collect();
        std::fs::write(root.join("src/cap.js"), many_lines).unwrap();
        let capped = execute(
            serde_json::from_value(json!({
                "path": "workspace://repo/src/cap.js",
                "roots": {"repo": &root},
                "pattern": "needle_cap_",
                "context": 0,
                "limit": 1000
            }))
            .unwrap(),
        )
        .unwrap();
        let rows_bytes = serde_json::to_vec(&capped["matches"]).unwrap().len();
        assert!(
            rows_bytes <= 13_000,
            "matches row array exceeded 13000 B contract: {rows_bytes}"
        );
        assert_eq!(capped["limited"], true);
        assert_eq!(capped["textOmitted"], true);
    }
}
