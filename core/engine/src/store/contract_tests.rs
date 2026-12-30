//! Store 单一解码入口守卫、读写/GC/恢复分离契约及 `history-compat` 纯 Rust 磁盘不可变性测试。
use super::*;
use crate::{Engine, Limits, SessionCatalog};
use std::collections::{BTreeMap, BTreeSet};

/// 移除 Rust 源码中的注释与字面量文本，保留结构符号和关键字，供静态守卫扫描。
fn strip_rust_comments_and_strings(source: &str) -> String {
    let bytes = source.as_bytes();
    let mut out = String::with_capacity(source.len());
    let mut i = 0;
    while i < bytes.len() {
        // 行注释
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            out.push(' ');
            continue;
        }
        // 可嵌套块注释
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            let mut depth = 1usize;
            while i < bytes.len() && depth > 0 {
                if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if bytes[i] == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    if bytes[i] == b'\n' {
                        out.push('\n');
                    }
                    i += 1;
                }
            }
            out.push(' ');
            continue;
        }
        // 原始字符串 r"..." / r#"..."# / br#"..."#
        let raw_prefix = if bytes[i] == b'b' && i + 1 < bytes.len() && bytes[i + 1] == b'r' {
            Some(i + 2)
        } else if bytes[i] == b'r' {
            Some(i + 1)
        } else {
            None
        };
        if let Some(mut j) = raw_prefix {
            let prev_ident =
                i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
            if !prev_ident {
                let mut hashes = 0usize;
                while j < bytes.len() && bytes[j] == b'#' {
                    hashes += 1;
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'"' {
                    j += 1;
                    while j < bytes.len() {
                        if bytes[j] == b'"' {
                            let mut matched = 0usize;
                            while matched < hashes
                                && j + 1 + matched < bytes.len()
                                && bytes[j + 1 + matched] == b'#'
                            {
                                matched += 1;
                            }
                            if matched == hashes {
                                j += 1 + hashes;
                                break;
                            }
                        }
                        if bytes[j] == b'\n' {
                            out.push('\n');
                        }
                        j += 1;
                    }
                    out.push_str("\"\"");
                    i = j;
                    continue;
                }
            }
        }
        // 普通字符串 "..." / b"..."
        if bytes[i] == b'"' {
            i += 1;
            while i < bytes.len() {
                if bytes[i] == b'\\' {
                    i = (i + 2).min(bytes.len());
                    continue;
                }
                if bytes[i] == b'"' {
                    i += 1;
                    break;
                }
                if bytes[i] == b'\n' {
                    out.push('\n');
                }
                i += 1;
            }
            out.push_str("\"\"");
            continue;
        }
        // 字符字面量（跳过生命周期 'a）
        if bytes[i] == b'\'' {
            if i + 2 < bytes.len() && bytes[i + 1] == b'\\' {
                let mut j = i + 2;
                while j < bytes.len() && bytes[j] != b'\'' && bytes[j] != b'\n' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'\'' {
                    out.push_str("''");
                    i = j + 1;
                    continue;
                }
            } else if i + 2 < bytes.len() && bytes[i + 2] == b'\'' && bytes[i + 1] != b'\n' {
                out.push_str("''");
                i += 3;
                continue;
            }
        }
        let ch = source[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 跳过 `#[cfg(test)]` 修饰的模块/函数/项，仅保留生产代码。
fn strip_cfg_test_items(code: &str) -> String {
    let bytes = code.as_bytes();
    let mut out = String::with_capacity(code.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'#'
            && code[i..].starts_with("#[")
            && let Some(end_attr) = code[i..].find(']')
        {
            let attr: String = code[i + 2..i + end_attr]
                .chars()
                .filter(|c| !c.is_whitespace())
                .collect();
            if attr == "cfg(test)" {
                let mut j = i + end_attr + 1;
                // 跳过后续属性与项签名，直到 `;` 或完整 `{ ... }` 块结束。
                while j < bytes.len() {
                    if bytes[j] == b';' {
                        j += 1;
                        break;
                    }
                    if bytes[j] == b'{' {
                        let mut depth = 1usize;
                        j += 1;
                        while j < bytes.len() && depth > 0 {
                            match bytes[j] {
                                b'{' => depth += 1,
                                b'}' => depth -= 1,
                                b'\n' => out.push('\n'),
                                _ => {}
                            }
                            j += 1;
                        }
                        break;
                    }
                    if bytes[j] == b'\n' {
                        out.push('\n');
                    }
                    j += 1;
                }
                i = j;
                continue;
            }
        }
        let ch = code[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// 独立标识词匹配，避免 `RecordHeader` 等前缀子串误匹配或漏检。
fn contains_ident(text: &str, ident: &str) -> bool {
    let bytes = text.as_bytes();
    let target = ident.as_bytes();
    let is_ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut start = 0;
    while let Some(pos) = text[start..].find(ident) {
        let abs = start + pos;
        let before_ok = abs == 0 || !is_ident(bytes[abs - 1]);
        let after = abs + target.len();
        let after_ok = after == bytes.len() || !is_ident(bytes[after]);
        if before_ok && after_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

/// 查找生产代码中直接反序列化 `Record` 或 `WireRecord` 的位置，返回 `(行号, 所属函数名)`。
/// 仅对显式白名单文件 `workgroup/mod.rs`（拥有独立 `workgroup::Record` 且不引用 `store::Record`）放行。
fn find_direct_record_deserializations(
    rel_path: &str,
    source: &str,
) -> Vec<(usize, Option<String>)> {
    let cleaned = strip_cfg_test_items(&strip_rust_comments_and_strings(source));
    // 窄作用域白名单：仅豁免 `workgroup/mod.rs` 自身定义的 `workgroup::Record`，绝不对任意文件名或子串放行。
    if rel_path == "workgroup/mod.rs" {
        assert!(
            cleaned.contains("pub struct Record {")
                && !cleaned.contains("store::Record")
                && !cleaned.contains("super::Record"),
            "workgroup/mod.rs allowlist invariant changed"
        );
        return Vec::new();
    }

    // 追踪函数栈：`(brace_depth, fn_name, signature_returns_record)`，用于捕获返回类型推导的 `serde_json::from_*`。
    let mut fn_stack: Vec<(usize, String, bool)> = Vec::new();
    let mut brace_depth = 0usize;
    let mut pending_fn: Option<(String, String)> = None;

    let lines: Vec<&str> = cleaned.lines().collect();
    let mut hits = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if let Some(pos) = trimmed.find("fn ") {
            let before_ok = pos == 0
                || !(trimmed.as_bytes()[pos - 1].is_ascii_alphanumeric()
                    || trimmed.as_bytes()[pos - 1] == b'_');
            if before_ok {
                let after = &trimmed[pos + 3..];
                let name: String = after
                    .chars()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                    .collect();
                if !name.is_empty() {
                    pending_fn = Some((name, trimmed[pos..].to_owned()));
                }
            }
        } else if let Some((_, sig)) = pending_fn.as_mut() {
            sig.push(' ');
            sig.push_str(trimmed);
        }

        let window = if idx + 1 < lines.len() {
            format!("{} {}", line.trim(), lines[idx + 1].trim())
        } else {
            line.trim().to_owned()
        };
        let has_from_call = line.contains("from_slice")
            || line.contains("from_str")
            || line.contains("from_reader")
            || line.contains("from_value");
        if has_from_call {
            let compact_window = window.replace(' ', "");
            let turbofish_record = [
                "from_slice::<Record>",
                "from_slice::<store::Record>",
                "from_slice::<crate::store::Record>",
                "from_slice::<super::Record>",
                "from_slice::<WireRecord>",
                "from_str::<Record>",
                "from_str::<store::Record>",
                "from_str::<crate::store::Record>",
                "from_str::<super::Record>",
                "from_str::<WireRecord>",
                "from_reader::<_,Record>",
                "from_reader::<_,WireRecord>",
                "from_value::<Record>",
                "from_value::<store::Record>",
                "from_value::<crate::store::Record>",
                "from_value::<WireRecord>",
            ]
            .iter()
            .any(|pat| compact_window.contains(pat));

            let typed_binding_record = {
                let compact = line.replace(' ', "");
                let has_typed = [
                    ":Record=",
                    ":store::Record=",
                    ":crate::store::Record=",
                    ":super::Record=",
                    ":WireRecord=",
                ]
                .iter()
                .any(|pat| compact.contains(pat));
                let prev_has_typed = idx > 0 && {
                    let prev_compact = lines[idx - 1].replace(' ', "");
                    [
                        ":Record=",
                        ":store::Record=",
                        ":crate::store::Record=",
                        ":super::Record=",
                        ":WireRecord=",
                    ]
                    .iter()
                    .any(|pat| prev_compact.ends_with(pat))
                };
                has_typed || prev_has_typed
            };

            // 类型推导调用：例如 `fn read(b: &[u8]) -> serde_json::Result<Record> { serde_json::from_slice(b) }`。
            let inferred_return_record = {
                let returns_record = fn_stack.last().is_some_and(|(_, _, ret)| *ret)
                    || pending_fn.as_ref().is_some_and(|(_, sig)| {
                        sig.split_once("->").is_some_and(|(_, ret)| {
                            contains_ident(ret, "Record") || contains_ident(ret, "WireRecord")
                        })
                    });
                let has_other_turbofish = compact_window.contains("from_slice::<")
                    || compact_window.contains("from_str::<")
                    || compact_window.contains("from_reader::<")
                    || compact_window.contains("from_value::<");
                let has_other_typed_binding = line.contains("let ")
                    && line.contains(':')
                    && line.contains('=')
                    && !typed_binding_record;
                returns_record && !has_other_turbofish && !has_other_typed_binding
            };

            if turbofish_record || typed_binding_record || inferred_return_record {
                let owner = fn_stack
                    .last()
                    .map(|(_, name, _)| name.clone())
                    .or_else(|| pending_fn.as_ref().map(|(name, _)| name.clone()));
                hits.push((idx + 1, owner));
            }
        }

        for ch in line.chars() {
            if ch == '{' {
                brace_depth += 1;
                if let Some((name, sig)) = pending_fn.take() {
                    let ret_record = sig.split_once("->").is_some_and(|(_, ret)| {
                        contains_ident(ret, "Record") || contains_ident(ret, "WireRecord")
                    });
                    fn_stack.push((brace_depth, name, ret_record));
                }
            } else if ch == '}' {
                if fn_stack.last().is_some_and(|(d, _, _)| *d == brace_depth) {
                    fn_stack.pop();
                }
                brace_depth = brace_depth.saturating_sub(1);
            } else if ch == ';' && fn_stack.last().is_none_or(|(d, _, _)| *d < brace_depth) {
                pending_fn = None;
            }
        }
    }
    hits
}

fn collect_production_rust_files(dir: &Path, out: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            if path.file_name().and_then(|s| s.to_str()) == Some("tests") {
                continue;
            }
            collect_production_rust_files(&path, out);
        } else if path.extension().and_then(|s| s.to_str()) == Some("rs") {
            let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if name == "tests.rs" || name.ends_with("_tests.rs") {
                continue;
            }
            out.push(path);
        }
    }
}

#[test]
fn only_store_decode_chokepoint_deserializes_record_in_production_code() {
    // 1. 负对照单测：确认扫描器能捕获多种绕过（包括 `struct RecordHeader` 干扰与返回类型推导调用），
    //    并忽略注释、字符串与 `#[cfg(test)]`。
    let positive_cases = [
        r#"fn bad(b: &[u8]) { let _ = serde_json::from_slice::<Record>(b); }"#,
        r#"fn bad(s: &str) { let _ = serde_json::from_str::<crate::store::Record>(s); }"#,
        r#"fn bad(b: &[u8]) { let r: Record = serde_json::from_slice(b).unwrap(); }"#,
        "fn bad(b: &[u8]) {\n    let r: store::Record =\n        serde_json::from_slice(b).unwrap();\n}",
        // Codex R1 负对照 1：同文件出现 `struct RecordHeader` 绝不能导致跳过整份文件。
        "use super::*;\nstruct RecordHeader { version: u32 }\nfn bad(bytes: &[u8]) -> serde_json::Result<Record> {\n    serde_json::from_slice::<Record>(bytes)\n}",
        // Codex R1 负对照 2：依靠返回类型推导 `Record` 的 `serde_json::from_slice(bytes)` 必须被捕获。
        "use super::*;\nfn bad(bytes: &[u8]) -> serde_json::Result<Record> {\n    serde_json::from_slice(bytes)\n}",
    ];
    for snippet in positive_cases {
        let hits = find_direct_record_deserializations("store/other.rs", snippet);
        assert_eq!(hits.len(), 1, "scanner failed to detect bypass: {snippet}");
        assert_eq!(hits[0].1.as_deref(), Some("bad"));
    }
    let negative_case = r#"
        // serde_json::from_slice::<Record>(&bytes)
        fn ok() -> &'static str { "serde_json::from_str::<Record>(x)" }
        fn ok_other(bytes: &[u8]) -> serde_json::Result<Record> {
            let header = serde_json::from_slice::<VersionHeader>(bytes)?;
            let _ = header;
            unreachable!()
        }
        #[cfg(test)]
        mod tests {
            fn allowed_in_test(b: &[u8]) {
                let _: Record = serde_json::from_slice(b).unwrap();
            }
        }
    "#;
    assert!(
        find_direct_record_deserializations("store/other.rs", negative_case).is_empty(),
        "scanner falsely flagged comment/string/VersionHeader/cfg(test)"
    );

    // 2. 验证编译器级护栏：`store.rs` 中 `pub struct Record` 仅在 `#[cfg(test)]` 派生 `Deserialize`，
    //    生产代码只能通过 `Store::decode_raw_record` 内的私有 `WireRecord` 反序列化。
    let src_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
    let store_src = std::fs::read_to_string(src_root.join("store.rs")).unwrap();
    let store_prod = strip_cfg_test_items(&strip_rust_comments_and_strings(&store_src));
    assert!(
        store_prod.contains("#[cfg_attr(test, derive(Deserialize))]\npub struct Record {"),
        "pub struct Record must restrict Deserialize derive to #[cfg(test)] so production code cannot bypass Store::decode_raw_record"
    );

    // 3. 扫描全 `core/engine/src` 生产代码，确保仅 `Store::decode_raw_record` 直接反序列化 `Record`/`WireRecord`。
    let mut files = Vec::new();
    collect_production_rust_files(&src_root, &mut files);
    files.sort();
    assert!(!files.is_empty());

    let mut all_hits: Vec<(String, usize, Option<String>)> = Vec::new();
    for file in files {
        let rel = file
            .strip_prefix(&src_root)
            .unwrap()
            .to_string_lossy()
            .replace('\\', "/");
        let source = std::fs::read_to_string(&file).unwrap();
        for (line, func) in find_direct_record_deserializations(&rel, &source) {
            all_hits.push((rel.clone(), line, func));
        }
    }

    assert_eq!(
        all_hits.len(),
        1,
        "expected exactly one production Record deserialization choke-point, found: {all_hits:?}"
    );
    assert_eq!(all_hits[0].0, "store.rs");
    assert_eq!(
        all_hits[0].2.as_deref(),
        Some("decode_raw_record"),
        "direct Record deserialization must stay inside Store::decode_raw_record"
    );
}

#[tokio::test]
async fn readonly_normalization_and_crash_recovery_are_physically_separated() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();

    // 1. 仅含只读兼容字段（空队列残留暂停 + 历史 externalCua 工具定义 + 残留 Pending promptPrediction）
    //    在 Store 层必须零 PendingRepair、零 queue.revision / toolsetRevision 递增、零写盘。
    let compat_id = uuid::Uuid::new_v4().to_string();
    let compat_path = dir.path().join(format!("{compat_id}.json"));
    let mut compat_desktop =
        serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
    compat_desktop["queue"] = serde_json::json!({
        "revision": 7,
        "paused": true,
        "pauseReason": "serverDraining",
        "items": []
    });
    compat_desktop["promptPrediction"] = serde_json::json!({
        "status": "pending",
        "sourceTurnId": "turn-1",
        "configurationRevision": 1
    });
    compat_desktop["configuration"]["options"]["externalCua"] = serde_json::json!(true);
    let compat_bytes = serde_json::to_vec_pretty(&serde_json::json!({
        "version": 14,
        "thread": {
            "id": compat_id,
            "sessionId": compat_id,
            "parentThreadId": null,
            "preview": "readonly compat only",
            "modelProvider": "test",
            "createdAt": 1,
            "updatedAt": 1,
            "status": {"type": "active", "activeFlags": []},
            "cwd": "/tmp",
            "cliVersion": "0.1.4",
            "source": "cli",
            "ephemeral": false,
            "turns": [],
            "dynamicTools": [{
                "name": "js",
                "description": "retired",
                "inputSchema": {"type": "object"}
            }],
            "toolsetRevision": 2,
            "desktop": compat_desktop
        }
    }))
    .unwrap();
    std::fs::write(&compat_path, &compat_bytes).unwrap();

    let resilient = store.load_resilient(10, 1024 * 1024).unwrap();
    assert!(
        store.corrupted_sessions().is_empty(),
        "unexpected corrupted sessions: {:?}",
        store.corrupted_sessions()
    );
    assert_eq!(resilient.len(), 1);
    assert!(resilient[0].pending_repair.is_none());
    let loaded = resilient.into_iter().next().unwrap().into_thread().unwrap();
    assert!(matches!(loaded.status, ThreadStatus::Idle));
    // Store 只读解码绝不合成/递增 toolsetRevision，也不剥离持久化工具定义。
    assert_eq!(loaded.toolset_revision, 2);
    assert_eq!(loaded.dynamic_tools.len(), 1);
    assert_eq!(loaded.dynamic_tools[0].name, "js");
    let desktop = loaded.desktop.as_ref().unwrap();
    assert!(!desktop.queue.paused);
    assert!(desktop.queue.pause_reason.is_none());
    assert_eq!(desktop.queue.revision, 7);
    assert!(matches!(
        desktop.prompt_prediction,
        Some(areal_protocol::desktop::PromptPrediction::Unavailable { .. })
    ));
    assert_eq!(std::fs::read(&compat_path).unwrap(), compat_bytes);

    // 直接读取入口同样不得合成 toolsetRevision。
    let direct = store.read_thread_record(&compat_id).await.unwrap();
    assert_eq!(direct.toolset_revision, 2);
    assert_eq!(direct.dynamic_tools.len(), 1);
    let direct_desktop = direct.desktop.as_ref().unwrap();
    assert!(!direct_desktop.queue.paused && direct_desktop.queue.pause_reason.is_none());
    assert_eq!(direct_desktop.queue.revision, 7);

    // 2. 真正的崩溃恢复（运行中 hook）必须产生 PendingRepair，且不能被延迟目录跳过修复。
    let crash_id = uuid::Uuid::new_v4().to_string();
    let crash_path = dir.path().join(format!("{crash_id}.json"));
    let mut crash_desktop =
        serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
    crash_desktop["hookRuns"] = serde_json::json!([{
        "id": "hook-inflight",
        "pluginId": "p1",
        "packageDigest": "pkg",
        "definitionDigest": "def",
        "event": "SessionStart",
        "turnId": null,
        "toolUseId": null,
        "operationId": null,
        "outcome": "running",
        "asynchronous": false,
        "delivered": false,
        "output": null,
        "inspection": null
    }]);
    let crash_bytes = serde_json::to_vec(&serde_json::json!({
        "version": 14,
        "thread": {
            "id": crash_id,
            "sessionId": crash_id,
            "parentThreadId": null,
            "preview": "crash recovery",
            "modelProvider": "test",
            "createdAt": 2,
            "updatedAt": 2,
            "status": {"type": "idle"},
            "cwd": "/tmp",
            "cliVersion": "0.1.4",
            "source": "cli",
            "ephemeral": false,
            "turns": [],
            "desktop": crash_desktop
        }
    }))
    .unwrap();
    std::fs::write(&crash_path, &crash_bytes).unwrap();

    let catalog = store.load_catalog(10, 1024 * 1024, false).unwrap();
    let compat_entry = catalog.iter().find(|s| s.id == compat_id).unwrap();
    assert!(compat_entry.pending_repair.is_none());
    assert!(compat_entry.is_deferred());
    let crash_entry = catalog.iter().find(|s| s.id == crash_id).unwrap();
    assert!(crash_entry.pending_repair.is_some());
    assert!(!crash_entry.is_deferred());
    assert_eq!(std::fs::read(&compat_path).unwrap(), compat_bytes);
}

/// P1-2 回归：混合兼容字段（externalCua + js + toolsetRevision=2 + 空队列残留暂停）与真实崩溃恢复
/// （running hook）同处一文件时，恢复写盘仅结算 running hook，原始磁盘上的 dynamicTools 与
/// toolsetRevision/queue.revision 必须保持原值，同时内存 Engine 会话正常投影退休工具。
#[tokio::test]
async fn mixed_compat_and_crash_recovery_preserves_raw_toolset_and_revision_on_disk() {
    let dir = tempfile::tempdir().unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let path = dir.path().join(format!("{id}.json"));
    let mut desktop =
        serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
    desktop["configuration"]["options"]["externalCua"] = serde_json::json!(true);
    desktop["queue"] = serde_json::json!({
        "revision": 7,
        "paused": true,
        "pauseReason": "serverDraining",
        "items": []
    });
    desktop["hookRuns"] = serde_json::json!([{
        "id": "hook-inflight",
        "pluginId": "p1",
        "packageDigest": "pkg",
        "definitionDigest": "def",
        "event": "SessionStart",
        "turnId": null,
        "toolUseId": null,
        "operationId": null,
        "outcome": "running",
        "asynchronous": false,
        "delivered": false,
        "output": null,
        "inspection": null
    }]);
    let raw_bytes = serde_json::to_vec_pretty(&serde_json::json!({
        "version": 14,
        "thread": {
            "id": id,
            "sessionId": id,
            "parentThreadId": null,
            "preview": "mixed compat + crash recovery",
            "modelProvider": "test",
            "createdAt": 1,
            "updatedAt": 1,
            "status": {"type": "idle"},
            "cwd": "/tmp",
            "cliVersion": "0.1.4",
            "source": "appServer",
            "ephemeral": false,
            "turns": [],
            "dynamicTools": [{
                "name": "js",
                "description": "retired external CUA tool",
                "inputSchema": {"type": "object"}
            }],
            "toolsetRevision": 2,
            "desktop": desktop
        }
    }))
    .unwrap();
    std::fs::write(&path, &raw_bytes).unwrap();

    let engine = Engine::open(dir.path(), test_model(), Limits::default()).unwrap();
    // 内存运行时投影：已退休 js 工具被剥离。
    let live = engine.read(&id, true).await.unwrap();
    assert!(live.dynamic_tools.is_empty());
    assert_eq!(
        live.desktop.as_ref().unwrap().hook_runs[0].outcome,
        "unknown"
    );
    engine.shutdown().await;
    drop(engine);

    // 原始磁盘快照：真实崩溃修复（running -> unknown）已落盘，
    // 但原始 dynamicTools 与 toolsetRevision=2、queue.revision=7 均未被破坏或合成递增。
    let disk_json: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        disk_json["thread"]["desktop"]["hookRuns"][0]["outcome"],
        "unknown"
    );
    assert_eq!(disk_json["thread"]["toolsetRevision"], 2);
    assert_eq!(
        disk_json["thread"]["dynamicTools"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(disk_json["thread"]["dynamicTools"][0]["name"], "js");
    assert_eq!(disk_json["thread"]["desktop"]["queue"]["revision"], 7);
    assert_eq!(disk_json["thread"]["desktop"]["queue"]["paused"], false);
    assert!(disk_json["thread"]["desktop"]["queue"]["pauseReason"].is_null());
}

/// P1-1 回归：未修改磁盘快照中的 `externalCua` `js` schema 含 `areal://blob/<64-hex>` 时，
/// 只读打开并运行 GC（`collect_blobs`）必须保留该 blob，同时回收真正无引用的相邻 blob。
#[tokio::test]
async fn gc_retains_blob_referenced_only_by_retired_external_cua_tool_schema() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();
    let kept_ref = store
        .save_blob(
            "text/plain".into(),
            b"referenced by retired externalCua js schema".to_vec(),
        )
        .await
        .unwrap();
    let orphan_ref = store
        .save_blob(
            "text/plain".into(),
            b"genuinely unreferenced neighbor".to_vec(),
        )
        .await
        .unwrap();
    let kept_id = kept_ref
        .uri
        .strip_prefix("areal://blob/")
        .unwrap()
        .to_owned();
    let orphan_id = orphan_ref
        .uri
        .strip_prefix("areal://blob/")
        .unwrap()
        .to_owned();
    drop(store);

    let id = uuid::Uuid::new_v4().to_string();
    let path = dir.path().join(format!("{id}.json"));
    let mut desktop =
        serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
    desktop["configuration"]["options"]["externalCua"] = serde_json::json!(true);
    let snapshot_bytes = serde_json::to_vec_pretty(&serde_json::json!({
        "version": 14,
        "thread": {
            "id": id,
            "sessionId": id,
            "parentThreadId": null,
            "preview": "blob root in retired schema",
            "modelProvider": "test",
            "createdAt": 1,
            "updatedAt": 1,
            "status": {"type": "idle"},
            "cwd": "/tmp",
            "cliVersion": "0.1.4",
            "source": "cli",
            "ephemeral": false,
            "turns": [],
            "dynamicTools": [{
                "name": "js",
                "description": "retired",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "asset": { "type": "string", "default": kept_ref.uri }
                    }
                }
            }],
            "toolsetRevision": 2,
            "desktop": desktop
        }
    }))
    .unwrap();
    let before_sha = sha256_hex(&snapshot_bytes);
    std::fs::write(&path, &snapshot_bytes).unwrap();

    // 只读打开、验证运行时已退休 js，再执行 blob GC。
    let engine = Engine::open(dir.path(), test_model(), Limits::default()).unwrap();
    assert!(
        engine
            .read(&id, true)
            .await
            .unwrap()
            .dynamic_tools
            .is_empty()
    );
    let gc = engine.store.collect_blob_files().await.unwrap();
    engine.shutdown().await;

    assert_eq!(gc["deletedBlobs"], 1);
    assert!(
        dir.path().join("blobs").join(&kept_id).is_file(),
        "blob referenced by unchanged state JSON must survive GC"
    );
    assert!(
        !dir.path().join("blobs").join(&orphan_id).exists(),
        "unreferenced neighbor blob must be reclaimed"
    );
    assert_eq!(sha256_hex(&std::fs::read(&path).unwrap()), before_sha);
}

/// P2-1 回归：`SidePolicy::ReadOnlyV1` 校验必须在原始持久化记录上执行，
/// 携带 `externalCua=true` + `js` 工具的非法只读 Side 快照不能被投影掩盖并通过校验。
#[test]
fn side_readonly_v1_validation_rejects_retired_dynamic_tools_before_projection() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();

    // 写入合法的 Side reference_snapshot 段，确保测试命中 `legacy Side dynamic tools mismatch`。
    let source_id = uuid::Uuid::new_v4().to_string();
    let segment_json = serde_json::to_vec(&serde_json::json!({
        "version": 1,
        "previous": null,
        "turns": [],
        "source_thread_ids": []
    }))
    .unwrap();
    let snapshot_id = sha256_hex(&segment_json);
    std::fs::create_dir_all(dir.path().join("history")).unwrap();
    std::fs::write(dir.path().join("history").join(&snapshot_id), &segment_json).unwrap();

    let side_id = uuid::Uuid::new_v4().to_string();
    let side_path = dir.path().join(format!("{side_id}.json"));
    let mut desktop =
        serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
    desktop["configuration"]["readOnly"] = serde_json::json!(true);
    desktop["configuration"]["toolAllowlist"] = serde_json::json!(["side_context_read"]);
    desktop["configuration"]["options"]["externalCua"] = serde_json::json!(true);
    let side_bytes = serde_json::to_vec_pretty(&serde_json::json!({
        "version": 14,
        "thread": {
            "id": side_id,
            "sessionId": side_id,
            "parentThreadId": null,
            "preview": "invalid side with retired tool",
            "modelProvider": "test",
            "createdAt": 1,
            "updatedAt": 1,
            "status": {"type": "idle"},
            "cwd": "/tmp",
            "cliVersion": "0.1.4",
            "source": "cli",
            "ephemeral": false,
            "turns": [],
            "dynamicTools": [{
                "name": "js",
                "description": "must violate ReadOnlyV1 empty dynamic_tools",
                "inputSchema": {"type": "object"}
            }],
            "conversation": {
                "kind": "side",
                "version": 1,
                "origin": {
                    "sourceThreadId": source_id,
                    "sourceTurnId": "turn-0",
                    "boundary": "after",
                    "snapshotId": snapshot_id
                },
                "referenceSnapshot": {
                    "snapshotId": snapshot_id,
                    "turnCount": 0,
                    "itemCount": 0,
                    "logicalBytes": segment_json.len()
                },
                "policy": {
                    "kind": "sideReadOnlyV1",
                    "workspaceAccess": "none"
                }
            },
            "desktop": desktop
        }
    }))
    .unwrap();
    std::fs::write(&side_path, &side_bytes).unwrap();

    let err = store.load(10, 1024 * 1024).unwrap_err();
    assert!(
        format!("{err:#}").contains("legacy Side dynamic tools mismatch"),
        "expected ReadOnlyV1 empty-tools rejection, got: {err:#}"
    );
    let resilient = store.load_resilient(10, 1024 * 1024).unwrap();
    assert!(resilient.is_empty());
    assert_eq!(store.corrupted_sessions().len(), 1);
    assert!(
        store.corrupted_sessions()[0]
            .reason
            .contains("legacy Side dynamic tools mismatch")
    );
}

/// R3 P1 回归：已归档（`desktop.archived=true`）+ `externalCua=true` + 仅含已退休 `js` 工具 + `toolsetRevision=2`
/// 的空闲 CLI 根会话在无任何 dynamic/scheduled tool host 时，元数据读取、完整历史读取、快照订阅、
/// 取消归档与不重启直接发起下一轮 Turn 必须保持一致的运行时工具集投影，不得回退到 `js`/rev=2 或报 `ToolHostUnavailable`。
#[tokio::test]
async fn archived_retired_external_cua_unarchive_preserves_projection_and_admits_next_turn() {
    struct StaticTextModel;
    #[async_trait::async_trait]
    impl crate::model::Model for StaticTextModel {
        fn name(&self) -> &str {
            "static-text-fixture"
        }
        async fn stream(
            &self,
            _: Vec<crate::model::Message>,
        ) -> anyhow::Result<crate::model::ModelStream> {
            Ok(Box::pin(futures_util::stream::iter([Ok(
                crate::model::ModelEvent::TextDelta("post-unarchive turn succeeded".into()),
            )])))
        }
    }

    for mode in [SessionCatalog::Memory, SessionCatalog::MemoryLazy] {
        let dir = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let path = dir.path().join(format!("{id}.json"));
        let mut desktop =
            serde_json::to_value(areal_protocol::desktop::DesktopState::default()).unwrap();
        desktop["archived"] = serde_json::json!(true);
        desktop["configuration"]["options"]["externalCua"] = serde_json::json!(true);
        desktop["queue"] = serde_json::json!({
            "revision": 4,
            "paused": true,
            "pauseReason": "serverDraining",
            "items": []
        });
        let snapshot_bytes = serde_json::to_vec_pretty(&serde_json::json!({
            "version": 14,
            "thread": {
                "id": id,
                "sessionId": id,
                "parentThreadId": null,
                "preview": "archived externalCua retired js",
                "modelProvider": "test",
                "createdAt": 1,
                "updatedAt": 1,
                "status": {"type": "idle"},
                "cwd": "/tmp",
                "cliVersion": "0.1.4",
                "source": "cli",
                "ephemeral": false,
                "turns": [{
                    "id": "historical-turn-1",
                    "status": "completed",
                    "error": null,
                    "items": [{
                        "type": "agentMessage",
                        "id": "msg-1",
                        "text": "archived historical turn"
                    }]
                }],
                "dynamicTools": [{
                    "name": "js",
                    "description": "retired external CUA js tool",
                    "inputSchema": {"type": "object"}
                }],
                "toolsetRevision": 2,
                "desktop": desktop
            }
        }))
        .unwrap();
        let original_sha = sha256_hex(&snapshot_bytes);
        std::fs::write(&path, &snapshot_bytes).unwrap();

        // Store 原始只读入口仍保留磁盘原始工具定义与 toolsetRevision=2。
        {
            let store = Store::open(dir.path()).unwrap();
            let raw_record = store.read_thread_record(&id).await.unwrap();
            assert_eq!(raw_record.toolset_revision, 2);
            assert_eq!(raw_record.dynamic_tools.len(), 1);
            assert_eq!(raw_record.dynamic_tools[0].name, "js");
            assert_eq!(sha256_hex(&std::fs::read(&path).unwrap()), original_sha);
        }

        // 在可执行 Engine（无任何 dynamic/scheduled host）中打开：
        // 元数据读取、归档完整读取与快照订阅必须全部一致呈现 retired 投影（无 js、toolsetRevision=3）且不写盘。
        let engine = Engine::open(
            dir.path(),
            Arc::new(StaticTextModel),
            Limits {
                session_catalog: mode,
                ..Default::default()
            },
        )
        .unwrap();

        let meta = engine.read(&id, false).await.unwrap();
        assert!(meta.desktop.as_ref().unwrap().archived);
        assert!(meta.dynamic_tools.is_empty());
        assert_eq!(meta.toolset_revision, 3);

        let full = engine.read(&id, true).await.unwrap();
        assert!(full.desktop.as_ref().unwrap().archived);
        assert!(full.dynamic_tools.is_empty());
        assert_eq!(full.toolset_revision, 3);
        assert_eq!(full.turns.len(), 1);

        let (snap, _events) = engine.snapshot_and_subscribe(&id).await.unwrap();
        assert!(snap.desktop.as_ref().unwrap().archived);
        assert!(snap.dynamic_tools.is_empty());
        assert_eq!(snap.toolset_revision, 3);
        assert_eq!(sha256_hex(&std::fs::read(&path).unwrap()), original_sha);

        // 取消归档后，活跃状态与磁盘状态一致保持 archived=false、无 js、toolsetRevision=3。
        let unarchived = engine.unarchive_conversation(id.clone()).await.unwrap();
        assert_eq!(unarchived["archived"], false);

        for view in [
            engine.read(&id, false).await.unwrap(),
            engine.read(&id, true).await.unwrap(),
        ] {
            assert!(!view.desktop.as_ref().unwrap().archived);
            assert!(view.dynamic_tools.is_empty());
            assert_eq!(view.toolset_revision, 3);
        }

        // 不重启直接发起下一轮 Turn：不得因退休 js 触发 ToolHostUnavailable，且正常执行完成。
        let started = engine
            .start(
                &id,
                vec![areal_protocol::Input::text("follow-up after unarchive")],
            )
            .await
            .expect("next turn after unarchive must admit without ToolHostUnavailable");
        assert!(!started.id.is_empty());
        let settled = engine.wait(&id).await.unwrap();
        assert_eq!(settled.turns.len(), 2);
        assert_eq!(settled.turns[1].status, TurnStatus::Completed);
        assert!(settled.dynamic_tools.is_empty());
        assert_eq!(settled.toolset_revision, 3);

        engine.shutdown().await;
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn hash_json_snapshots(dir: &Path) -> BTreeMap<String, String> {
    std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .filter(|entry| entry.path().extension().and_then(|s| s.to_str()) == Some("json"))
        .map(|entry| {
            let name = entry.file_name().into_string().unwrap();
            let digest = sha256_hex(&std::fs::read(entry.path()).unwrap());
            (name, digest)
        })
        .collect()
}

struct FixtureBundle {
    files: Vec<(String, Vec<u8>, String)>,
    meta: BTreeMap<String, (u64, String, Option<String>)>,
    eligible_roots: BTreeSet<String>,
    eager_children: BTreeSet<String>,
}

fn load_history_compat_bundles() -> Vec<FixtureBundle> {
    let fixtures_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../clients/gui/scripts/fixtures/history-compat");
    assert!(
        fixtures_root.is_dir(),
        "missing history-compat fixtures directory: {}",
        fixtures_root.display()
    );
    let mut state_dirs = Vec::new();
    for entry in std::fs::read_dir(&fixtures_root).unwrap() {
        let state_dir = entry.unwrap().path().join("state");
        if state_dir.is_dir()
            && std::fs::read_dir(&state_dir)
                .unwrap()
                .flatten()
                .any(|e| e.path().extension().and_then(|s| s.to_str()) == Some("json"))
        {
            state_dirs.push(state_dir);
        }
    }
    state_dirs.sort();
    assert!(!state_dirs.is_empty());

    let mut bundles = Vec::new();
    for state_dir in state_dirs {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(&state_dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
            .collect();
        entries.sort();
        let mut files = Vec::new();
        let mut meta = BTreeMap::new();
        let mut eligible_roots = BTreeSet::new();
        let mut eager_children = BTreeSet::new();
        for path in entries {
            let name = path.file_name().unwrap().to_str().unwrap().to_owned();
            let id = path.file_stem().unwrap().to_str().unwrap().to_owned();
            let bytes = std::fs::read(&path).unwrap();
            let raw: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert!(
                raw["thread"]["desktop"].is_object(),
                "fixture {id} must include desktop state"
            );
            let queue_rev = raw["thread"]["desktop"]["queue"]["revision"]
                .as_u64()
                .expect("fixture queue.revision");
            let cwd = raw["thread"]["cwd"].as_str().unwrap().to_owned();
            let parent = raw["thread"]["parentThreadId"].as_str().map(str::to_owned);
            if parent.is_none() {
                eligible_roots.insert(id.clone());
            } else {
                eager_children.insert(id.clone());
            }
            let digest = sha256_hex(&bytes);
            files.push((name, bytes, digest));
            meta.insert(id, (queue_rev, cwd, parent));
        }
        bundles.push(FixtureBundle {
            files,
            meta,
            eligible_roots,
            eager_children,
        });
    }
    bundles
}

fn write_cached_snapshots(
    cached: &[(String, Vec<u8>, String)],
    dst: &Path,
) -> BTreeMap<String, String> {
    let mut digests = BTreeMap::new();
    for (name, bytes, digest) in cached {
        std::fs::write(dst.join(name), bytes).unwrap();
        digests.insert(name.clone(), digest.clone());
    }
    digests
}

fn assert_fixture_normalized(
    meta: &BTreeMap<String, (u64, String, Option<String>)>,
    thread: &Thread,
    label: &str,
) {
    let (expected_rev, _, _) = &meta[&thread.id];
    let desktop = thread.desktop.as_ref().unwrap_or_else(|| {
        panic!(
            "{label}: fixture thread {} missing desktop state",
            thread.id
        )
    });
    assert!(
        !desktop.queue.paused && desktop.queue.pause_reason.is_none(),
        "{label}: thread {} retained stale empty-queue pause",
        thread.id
    );
    assert_eq!(
        desktop.queue.revision, *expected_rev,
        "{label}: thread {} bumped queue.revision during read-only load",
        thread.id
    );
}

fn test_model() -> Arc<dyn crate::model::Model> {
    Arc::new(
        crate::model::ChatModel::new("http://127.0.0.1:9".into(), "fixture".into(), None).unwrap(),
    )
}

/// Cut 2 (Store 层，<0.5s)：覆盖全部 `history-compat/*/state/*.json` 快照在
/// `Store::load_resilient`、`Store::load`、`Store::load_catalog`（JSON & SQLite 冷/热缓存命中）、
/// `Store::read_thread`、`Store::read_thread_record`、`Store::read_snapshot_at` 与 `PersistedConversation::read`
/// 上的精确延迟集合、热缓存命中数、零 `PendingRepair` 与 SHA-256 磁盘不可变性。
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn history_compat_fixtures_preserve_exact_disk_bytes_across_all_read_entrypoints() {
    let bundles = load_history_compat_bundles();
    let total_snapshots: usize = bundles.iter().map(|b| b.meta.len()).sum();
    assert!(
        total_snapshots >= 4,
        "expected at least the 4 committed history-compat snapshots, found {total_snapshots}"
    );

    let mut tasks = Vec::new();
    for bundle in bundles {
        let bundle = Arc::new(bundle);
        assert!(
            !bundle.eligible_roots.is_empty() && !bundle.eager_children.is_empty(),
            "history-compat fixture must cover both eligible roots and eager child sessions"
        );

        // 1. Store::load_resilient + Store::load
        {
            let b = bundle.clone();
            tasks.push(tokio::task::spawn_blocking(move || {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&b.files, scratch.path());
                let store = Store::open(scratch.path()).unwrap();

                let resilient = store.load_resilient(64, 64 * 1024 * 1024).unwrap();
                assert_eq!(resilient.len(), expected.len());
                assert!(store.corrupted_sessions().is_empty());
                for session in resilient {
                    assert!(
                        session.pending_repair.is_none(),
                        "Store::load_resilient unexpectedly produced PendingRepair for {}",
                        session.id
                    );
                    let thread = session.into_thread().unwrap();
                    assert_fixture_normalized(&b.meta, &thread, "Store::load_resilient");
                }
                assert_eq!(hash_json_snapshots(scratch.path()), expected);

                let eager = store.load(64, 64 * 1024 * 1024).unwrap();
                assert_eq!(eager.len(), expected.len());
                for thread in &eager {
                    assert_fixture_normalized(&b.meta, thread, "Store::load");
                }
                assert_eq!(hash_json_snapshots(scratch.path()), expected);
            }));
        }

        // 2. Store::load_catalog (JSON & SQLite, cold + warm): 显式校验 deferred 集合、cacheHits 与 factsParsed。
        for sqlite in [false, true] {
            let b = bundle.clone();
            tasks.push(tokio::task::spawn_blocking(move || {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&b.files, scratch.path());
                for (pass_idx, pass) in ["cold", "warm"].into_iter().enumerate() {
                    let store = Store::open(scratch.path()).unwrap();
                    let sessions = store
                        .load_catalog(64, 64 * 1024 * 1024, sqlite)
                        .unwrap();
                    assert_eq!(sessions.len(), expected.len());
                    assert!(store.corrupted_sessions().is_empty());
                    let mut deferred_ids = BTreeSet::new();
                    let mut eager_ids = BTreeSet::new();
                    for session in sessions {
                        assert!(
                            session.pending_repair.is_none(),
                            "Store::load_catalog(sqlite={sqlite},{pass}) produced PendingRepair for {}",
                            session.id
                        );
                        assert_eq!(
                            store.is_deferred(&session.id),
                            session.is_deferred(),
                            "store.is_deferred must agree with RestoredSession::is_deferred"
                        );
                        if session.is_deferred() {
                            deferred_ids.insert(session.id.clone());
                        } else {
                            eager_ids.insert(session.id.clone());
                        }
                        let thread = session.into_thread().unwrap();
                        assert_fixture_normalized(&b.meta, &thread, "Store::load_catalog");
                    }
                    assert_eq!(
                        deferred_ids, b.eligible_roots,
                        "Store::load_catalog(sqlite={sqlite},{pass}) deferred IDs mismatch"
                    );
                    assert_eq!(
                        eager_ids, b.eager_children,
                        "Store::load_catalog(sqlite={sqlite},{pass}) eager child IDs mismatch"
                    );
                    let metrics = store.loading_metrics();
                    assert_eq!(metrics["cacheErrors"], 0);
                    assert_eq!(
                        metrics["deferredSessions"].as_u64().unwrap(),
                        b.eligible_roots.len() as u64
                    );
                    if pass_idx == 0 {
                        assert_eq!(metrics["cacheHits"], 0);
                        assert_eq!(
                            metrics["factsParsed"].as_u64().unwrap(),
                            expected.len() as u64
                        );
                    } else {
                        assert_eq!(
                            metrics["cacheHits"].as_u64().unwrap(),
                            b.eligible_roots.len() as u64,
                            "warm Store::load_catalog(sqlite={sqlite}) must hit cache for every eligible root"
                        );
                        assert_eq!(
                            metrics["factsParsed"].as_u64().unwrap(),
                            b.eager_children.len() as u64,
                            "warm Store::load_catalog(sqlite={sqlite}) should only parse eager children"
                        );
                    }
                    assert_eq!(
                        hash_json_snapshots(scratch.path()),
                        expected,
                        "Store::load_catalog(sqlite={sqlite},{pass}) mutated disk bytes"
                    );
                }
            }));
        }

        // 3. Store::read_thread, Store::read_thread_record, Store::read_snapshot_at, PersistedConversation::read
        {
            let b = bundle.clone();
            tasks.push(tokio::spawn(async move {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&b.files, scratch.path());
                let canonical_root = scratch.path().canonicalize().unwrap();
                let store = Store::open(&canonical_root).unwrap();
                for (id, (_, cwd, _)) in &b.meta {
                    let via_read_thread = store.read_thread(id).await.unwrap();
                    assert_fixture_normalized(&b.meta, &via_read_thread, "Store::read_thread");

                    let via_read_record = store.read_thread_record(id).await.unwrap();
                    assert_fixture_normalized(
                        &b.meta,
                        &via_read_record,
                        "Store::read_thread_record",
                    );

                    let via_snapshot =
                        Store::read_snapshot_at(&canonical_root, id, 64 * 1024 * 1024, true)
                            .unwrap();
                    assert_fixture_normalized(&b.meta, &via_snapshot, "Store::read_snapshot_at");

                    let via_persisted =
                        persisted::PersistedConversation::read(&canonical_root, Path::new(cwd), id)
                            .unwrap();
                    assert_fixture_normalized(
                        &b.meta,
                        via_persisted.thread(),
                        "PersistedConversation::read",
                    );
                }
                assert_eq!(
                    hash_json_snapshots(&canonical_root),
                    expected,
                    "direct Store readers mutated disk bytes"
                );
            }));
        }
    }

    for task in tasks {
        task.await.unwrap();
    }
}

/// Cut 2 (Engine 延迟物化与 shutdown 后磁盘不可变性，<0.5s)：
/// 验证冷/热启动的 `deferredSessions`、`cacheHits`、`historyMaterializations` 精确增量，
/// 以及 `engine.shutdown().await` 完整落幕后的 SHA-256 磁盘字节不可变性。
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn history_compat_engine_lazy_materialization_and_post_shutdown_immutability() {
    let bundles = load_history_compat_bundles();
    let mut tasks = Vec::new();
    for bundle in bundles {
        let bundle = Arc::new(bundle);
        for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
            let b = bundle.clone();
            tasks.push(tokio::spawn(async move {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&b.files, scratch.path());
                let eligible_count = b.eligible_roots.len() as u64;
                let eager_count = b.eager_children.len() as u64;

                // 先通过纯 Store::load_catalog 生成热缓存，确保 Engine 打开直接命中真实缓存行。
                {
                    let warm_seed = Store::open(scratch.path()).unwrap();
                    let seeded = warm_seed
                        .load_catalog(64, 64 * 1024 * 1024, mode.is_sqlite())
                        .unwrap();
                    assert!(seeded.iter().all(|s| s.pending_repair.is_none()));
                }

                let engine = Engine::open(
                    scratch.path(),
                    test_model(),
                    Limits {
                        session_catalog: mode,
                        ..Default::default()
                    },
                )
                .unwrap();
                assert!(engine.corrupted_sessions().is_empty());
                let initial = engine.store.loading_metrics();
                assert_eq!(initial["cacheHits"], eligible_count);
                assert_eq!(initial["factsParsed"], eager_count);
                assert_eq!(initial["deferredSessions"], eligible_count);
                assert_eq!(initial["historyMaterializations"], 0);
                assert_eq!(initial["cacheErrors"], 0);

                // 目录列举与 read(false) 均不得触发延迟物化。
                let (listed, _) = engine.list_by_created(None, 100, |_| true).await.unwrap();
                assert_eq!(listed.len(), expected.len());
                for thread in &listed {
                    assert_fixture_normalized(&b.meta, thread, "Engine::list_by_created");
                }
                for id in b.meta.keys() {
                    let meta_read = engine.read(id, false).await.unwrap();
                    assert_fixture_normalized(&b.meta, &meta_read, "Engine::read(false)");
                }
                assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);

                // 读取子会话保持 eager（不增加 historyMaterializations）；逐个读取合法根会话严格触发 materialize_cell (+1)。
                for child_id in &b.eager_children {
                    assert!(!engine.store.is_deferred(child_id));
                    let child = engine.read(child_id, true).await.unwrap();
                    assert_fixture_normalized(&b.meta, &child, "Engine::read(true)/eager-child");
                }
                assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 0);

                let mut expected_mat = 0u64;
                for root_id in &b.eligible_roots {
                    assert!(engine.store.is_deferred(root_id));
                    let full = engine.read(root_id, true).await.unwrap();
                    expected_mat += 1;
                    assert_fixture_normalized(&b.meta, &full, "Engine::read(true)/materialize");
                    assert!(!engine.store.is_deferred(root_id));
                    assert_eq!(
                        engine.store.loading_metrics()["historyMaterializations"],
                        expected_mat
                    );
                    // 非归档根会话上的 unarchive 必须是只读幂等 no-op。
                    let res = engine
                        .unarchive_conversation(root_id.clone())
                        .await
                        .unwrap();
                    assert_eq!(res["archived"], false);
                }
                assert_eq!(engine.store.loading_metrics()["deferredSessions"], 0);

                engine.shutdown().await;
                drop(engine);

                // 必须在 shutdown 并 drop 之后校验精确 SHA-256 磁盘字节不可变性。
                assert_eq!(
                    hash_json_snapshots(scratch.path()),
                    expected,
                    "Engine({mode:?}) mutated disk bytes by post-shutdown"
                );
            }));
        }
    }

    for task in tasks {
        task.await.unwrap();
    }
}

/// Cut 2 (全部合法根快照的归档只读打开与显式 unarchive 落盘验证，<0.5s)：
/// 覆盖全部 eligible 根夹具，断言归档态零 `PendingRepair`、shutdown 后只读 SHA-256 不变，
/// 以及显式 unarchive 后原始磁盘 JSON（非重开归一化视图）中 `archived=false` 与空队列暂停已清零。
#[tokio::test(flavor = "multi_thread", worker_threads = 6)]
async fn history_compat_archived_unarchive_roundtrip_normalizes_stale_queue_pause() {
    let bundles = load_history_compat_bundles();
    let mut tasks = Vec::new();
    for bundle in bundles {
        for (name, bytes, _) in bundle.files {
            let id = name.strip_suffix(".json").unwrap().to_owned();
            if !bundle.eligible_roots.contains(&id) {
                continue;
            }
            let (expected_rev, _, _) = bundle.meta[&id];
            let mut raw: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            raw["thread"]["desktop"]["archived"] = serde_json::json!(true);
            let archived_bytes = Arc::new(serde_json::to_vec_pretty(&raw).unwrap());
            let archived_sha = Arc::new(sha256_hex(&archived_bytes));

            tasks.push(tokio::spawn(async move {
                let scratch = tempfile::tempdir().unwrap();
                let file = scratch.path().join(format!("{id}.json"));
                std::fs::write(&file, archived_bytes.as_slice()).unwrap();

                // 1. 归档态快照在 Store::load_resilient 下必须零 PendingRepair 且不改磁盘。
                {
                    let store = Store::open(scratch.path()).unwrap();
                    let resilient = store.load_resilient(16, 64 * 1024 * 1024).unwrap();
                    assert_eq!(resilient.len(), 1);
                    assert!(
                        resilient[0].pending_repair.is_none(),
                        "archived fixture {id} must not produce PendingRepair"
                    );
                    assert_eq!(
                        sha256_hex(&std::fs::read(&file).unwrap()),
                        archived_sha.as_str()
                    );
                }

                // 2. Engine(MemoryLazy) 只读打开 + shutdown 后，磁盘字节一字不改。
                {
                    let engine = Engine::open(
                        scratch.path(),
                        test_model(),
                        Limits {
                            session_catalog: SessionCatalog::MemoryLazy,
                            ..Default::default()
                        },
                    )
                    .unwrap();
                    assert!(engine.store.is_deferred(&id));
                    for loaded in [
                        engine.read(&id, false).await.unwrap(),
                        engine.read(&id, true).await.unwrap(),
                    ] {
                        let desktop = loaded.desktop.as_ref().unwrap();
                        assert!(desktop.archived);
                        assert!(!desktop.queue.paused && desktop.queue.pause_reason.is_none());
                        assert_eq!(desktop.queue.revision, expected_rev);
                    }
                    assert_eq!(engine.store.loading_metrics()["historyMaterializations"], 1);
                    engine.shutdown().await;
                    drop(engine);
                    assert_eq!(
                        sha256_hex(&std::fs::read(&file).unwrap()),
                        archived_sha.as_str(),
                        "readonly archived open of {id} mutated disk bytes after shutdown"
                    );
                }

                // 3. 热重开命中缓存，再执行显式 unarchive，shutdown 后直接断言磁盘原始 JSON。
                {
                    let engine = Engine::open(
                        scratch.path(),
                        test_model(),
                        Limits {
                            session_catalog: SessionCatalog::MemoryLazy,
                            ..Default::default()
                        },
                    )
                    .unwrap();
                    assert_eq!(engine.store.loading_metrics()["cacheHits"], 1);
                    let res = engine.unarchive_conversation(id.clone()).await.unwrap();
                    assert_eq!(res["archived"], false);
                    engine.shutdown().await;
                    drop(engine);
                }

                let disk_bytes = std::fs::read(&file).unwrap();
                assert_ne!(sha256_hex(&disk_bytes), archived_sha.as_str());
                let disk_json: serde_json::Value = serde_json::from_slice(&disk_bytes).unwrap();
                assert_eq!(disk_json["thread"]["desktop"]["archived"], false);
                assert_eq!(disk_json["thread"]["desktop"]["queue"]["paused"], false);
                assert!(disk_json["thread"]["desktop"]["queue"]["pauseReason"].is_null());
                assert_eq!(
                    disk_json["thread"]["desktop"]["queue"]["revision"],
                    expected_rev
                );
            }));
        }
    }

    assert!(
        tasks.len() >= 3,
        "expected archived round-trip coverage for all >=3 eligible roots"
    );
    for task in tasks {
        task.await.unwrap();
    }
}

#[test]
fn upgrade_capsule_preserves_the_complete_idle_thread() -> Result<()> {
    let bytes = include_bytes!("../../../../tests/fixtures/upgrade-capsule/session.json");
    let record: serde_json::Value = serde_json::from_slice(bytes)?;
    let thread = &record["thread"];
    let dir = tempfile::tempdir()?;
    let id = uuid::Uuid::parse_str(thread["id"].as_str().unwrap())?;
    let path = dir.path().join(format!("{id}.json"));
    std::fs::write(&path, bytes)?;
    for _ in 0..2 {
        let store = Store::open(dir.path())?;
        let loaded = store.load(1, 0)?;
        assert_eq!(loaded.len(), 1);
        assert_eq!(&serde_json::to_value(&loaded[0])?, thread);
        assert_eq!(std::fs::read(&path)?, bytes);
    }
    Ok(())
}
