//! Store 单一解码入口守卫、读写分离契约及 `history-compat` 纯 Rust 磁盘不可变性测试。
use super::*;
use crate::{Engine, Limits, SessionCatalog};
use std::collections::BTreeMap;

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

/// 查找生产代码中直接反序列化 `Record` 的位置，返回 `(行号, 所属函数名)`。
fn find_direct_record_deserializations(source: &str) -> Vec<(usize, Option<String>)> {
    let cleaned = strip_cfg_test_items(&strip_rust_comments_and_strings(source));
    // 如果文件自身定义了独立的 `struct Record` 且未引用 `store::Record`，则不是 `store::Record`。
    let defines_own_record = cleaned.contains("struct Record");
    let references_store_record =
        cleaned.contains("store::Record") || cleaned.contains("super::Record");
    if defines_own_record
        && !references_store_record
        && !cleaned.contains("pub struct Record {\n    pub version: u32,\n    pub thread: Thread,")
    {
        return Vec::new();
    }

    // 追踪当前花括号层级内的最近 `fn <name>`，定位调用归属。
    let mut fn_stack: Vec<(usize, String)> = Vec::new();
    let mut brace_depth = 0usize;
    let mut pending_fn: Option<String> = None;

    let lines: Vec<&str> = cleaned.lines().collect();
    let mut hits = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if let Some(pos) = trimmed.find("fn ") {
            let after = &trimmed[pos + 3..];
            let name: String = after
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if !name.is_empty() {
                pending_fn = Some(name);
            }
        }

        // 检查单行与跨行（当前行 + 下一行）上的 `serde_json::from_*` 反序列化 `Record`。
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
            let turbofish_record = [
                "from_slice::<Record>",
                "from_slice::<store::Record>",
                "from_slice::<crate::store::Record>",
                "from_slice::<super::Record>",
                "from_str::<Record>",
                "from_str::<store::Record>",
                "from_str::<crate::store::Record>",
                "from_str::<super::Record>",
                "from_reader::<_, Record>",
                "from_value::<Record>",
                "from_value::<store::Record>",
                "from_value::<crate::store::Record>",
            ]
            .iter()
            .any(|pat| window.replace(' ', "").contains(&pat.replace(' ', "")));

            let typed_binding_record = {
                let compact = line.replace(' ', "");
                let has_typed_record = compact.contains(":Record=")
                    || compact.contains(":store::Record=")
                    || compact.contains(":crate::store::Record=")
                    || compact.contains(":super::Record=");
                let prev_has_typed_record = idx > 0 && {
                    let prev_compact = lines[idx - 1].replace(' ', "");
                    prev_compact.ends_with(":Record=")
                        || prev_compact.ends_with(":store::Record=")
                        || prev_compact.ends_with(":crate::store::Record=")
                        || prev_compact.ends_with(":super::Record=")
                };
                has_typed_record || prev_has_typed_record
            };

            if turbofish_record || typed_binding_record {
                let owner = fn_stack
                    .last()
                    .map(|(_, name)| name.clone())
                    .or_else(|| pending_fn.clone());
                hits.push((idx + 1, owner));
            }
        }

        for ch in line.chars() {
            if ch == '{' {
                brace_depth += 1;
                if let Some(name) = pending_fn.take() {
                    fn_stack.push((brace_depth, name));
                }
            } else if ch == '}' {
                if fn_stack.last().is_some_and(|(d, _)| *d == brace_depth) {
                    fn_stack.pop();
                }
                brace_depth = brace_depth.saturating_sub(1);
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
    // 1. 先自测扫描器能捕获多种绕过写法，并忽略注释、字符串与 `#[cfg(test)]`。
    let positive_cases = [
        r#"fn bad(b: &[u8]) { let _ = serde_json::from_slice::<Record>(b); }"#,
        r#"fn bad(s: &str) { let _ = serde_json::from_str::<crate::store::Record>(s); }"#,
        r#"fn bad(b: &[u8]) { let r: Record = serde_json::from_slice(b).unwrap(); }"#,
        "fn bad(b: &[u8]) {\n    let r: store::Record =\n        serde_json::from_slice(b).unwrap();\n}",
    ];
    for snippet in positive_cases {
        let hits = find_direct_record_deserializations(snippet);
        assert_eq!(hits.len(), 1, "scanner failed to detect bypass: {snippet}");
        assert_eq!(hits[0].1.as_deref(), Some("bad"));
    }
    let negative_case = r#"
        // serde_json::from_slice::<Record>(&bytes)
        fn ok() -> &'static str { "serde_json::from_str::<Record>(x)" }
        #[cfg(test)]
        mod tests {
            fn allowed_in_test(b: &[u8]) {
                let _: Record = serde_json::from_slice(b).unwrap();
            }
        }
    "#;
    assert!(
        find_direct_record_deserializations(negative_case).is_empty(),
        "scanner falsely flagged comment/string/cfg(test)"
    );

    // 2. 扫描全 `core/engine/src` 生产代码，确保仅 `Store::decode_and_normalize_readonly` 直接反序列化 `Record`。
    let src_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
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
        for (line, func) in find_direct_record_deserializations(&source) {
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
        Some("decode_and_normalize_readonly"),
        "direct Record deserialization must stay inside Store::decode_and_normalize_readonly"
    );
}

#[tokio::test]
async fn readonly_normalization_and_crash_recovery_are_physically_separated() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(dir.path()).unwrap();

    // 1. 仅含只读兼容字段（空队列残留暂停 + 待退休工具 + 残留 Pending promptPrediction）
    //    必须零 PendingRepair、零 queue.revision 递增、零写盘。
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
    assert!(loaded.dynamic_tools.is_empty());
    assert_eq!(loaded.toolset_revision, 3);
    let desktop = loaded.desktop.as_ref().unwrap();
    assert!(!desktop.queue.paused);
    assert!(desktop.queue.pause_reason.is_none());
    assert_eq!(desktop.queue.revision, 7);
    assert!(matches!(
        desktop.prompt_prediction,
        Some(areal_protocol::desktop::PromptPrediction::Unavailable { .. })
    ));
    assert_eq!(std::fs::read(&compat_path).unwrap(), compat_bytes);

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

fn test_model() -> Arc<dyn crate::model::Model> {
    Arc::new(
        crate::model::ChatModel::new("http://127.0.0.1:9".into(), "fixture".into(), None).unwrap(),
    )
}

/// Cut 2：<0.5s 纯 Rust 契约测试，全覆盖 `clients/gui/scripts/fixtures/history-compat/*/state/*.json`
/// 在 Store/Engine 全部只读入口上的零 `PendingRepair`、队列归零归一化与 SHA-256 磁盘字节不可变性。
#[tokio::test(flavor = "multi_thread", worker_threads = 8)]
async fn history_compat_fixtures_preserve_exact_disk_bytes_across_all_read_entrypoints() {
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
    assert!(
        !state_dirs.is_empty(),
        "expected at least one non-empty history-compat state directory"
    );

    let mut total_snapshots = 0usize;
    let mut root_fixture_sample: Option<Vec<u8>> = None;
    let mut all_tasks = Vec::new();

    for source_state in &state_dirs {
        let mut entries: Vec<PathBuf> = std::fs::read_dir(source_state)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
            .collect();
        entries.sort();
        let mut cached_files = Vec::new();
        let mut meta_map = BTreeMap::new();
        for path in entries {
            let name = path.file_name().unwrap().to_str().unwrap().to_owned();
            let id = path.file_stem().unwrap().to_str().unwrap().to_owned();
            let bytes = std::fs::read(&path).unwrap();
            let raw: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            let queue_rev = raw["thread"]["desktop"]["queue"]["revision"]
                .as_u64()
                .unwrap_or(0);
            let cwd = raw["thread"]["cwd"].as_str().unwrap().to_owned();
            let parent = raw["thread"]["parentThreadId"].as_str().map(str::to_owned);
            if parent.is_none() && root_fixture_sample.is_none() {
                root_fixture_sample = Some(bytes.clone());
            }
            let digest = sha256_hex(&bytes);
            cached_files.push((name, bytes, digest));
            meta_map.insert(id, (queue_rev, cwd, parent));
        }
        total_snapshots += meta_map.len();
        let cached_files = Arc::new(cached_files);
        let snapshot_meta = Arc::new(meta_map);

        let assert_normalized = |meta: &BTreeMap<String, (u64, String, Option<String>)>,
                                 thread: &Thread,
                                 label: &str| {
            let (expected_rev, _, _) = &meta[&thread.id];
            if let Some(desktop) = thread.desktop.as_ref() {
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
        };

        // 1. Store::load_resilient + Store::load
        {
            let files = cached_files.clone();
            let meta = snapshot_meta.clone();
            all_tasks.push(tokio::task::spawn_blocking(move || {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&files, scratch.path());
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
                    assert_normalized(&meta, &thread, "Store::load_resilient");
                }
                assert_eq!(hash_json_snapshots(scratch.path()), expected);

                let eager = store.load(64, 64 * 1024 * 1024).unwrap();
                assert_eq!(eager.len(), expected.len());
                for thread in &eager {
                    assert_normalized(&meta, thread, "Store::load");
                }
                assert_eq!(hash_json_snapshots(scratch.path()), expected);
            }));
        }

        // 2. Store::load_catalog (JSON & SQLite, cold + warm)
        for sqlite in [false, true] {
            let files = cached_files.clone();
            let meta = snapshot_meta.clone();
            all_tasks.push(tokio::task::spawn_blocking(move || {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&files, scratch.path());
                for pass in ["cold", "warm"] {
                    let store = Store::open(scratch.path()).unwrap();
                    let sessions = store
                        .load_catalog(64, 64 * 1024 * 1024, sqlite)
                        .unwrap();
                    assert_eq!(sessions.len(), expected.len());
                    assert!(store.corrupted_sessions().is_empty());
                    for session in sessions {
                        assert!(
                            session.pending_repair.is_none(),
                            "Store::load_catalog(sqlite={sqlite},{pass}) produced PendingRepair for {}",
                            session.id
                        );
                        let thread = session.into_thread().unwrap();
                        assert_normalized(&meta, &thread, "Store::load_catalog");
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
            let files = cached_files.clone();
            let meta = snapshot_meta.clone();
            all_tasks.push(tokio::spawn(async move {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&files, scratch.path());
                let canonical_root = scratch.path().canonicalize().unwrap();
                let store = Store::open(&canonical_root).unwrap();
                for (id, (_, cwd, _)) in meta.iter() {
                    let via_read_thread = store.read_thread(id).await.unwrap();
                    assert_normalized(&meta, &via_read_thread, "Store::read_thread");

                    let via_read_record = store.read_thread_record(id).await.unwrap();
                    assert_normalized(&meta, &via_read_record, "Store::read_thread_record");

                    let via_snapshot =
                        Store::read_snapshot_at(&canonical_root, id, 64 * 1024 * 1024, true)
                            .unwrap();
                    assert_normalized(&meta, &via_snapshot, "Store::read_snapshot_at");

                    let via_persisted =
                        persisted::PersistedConversation::read(&canonical_root, Path::new(cwd), id)
                            .unwrap();
                    assert_normalized(&meta, via_persisted.thread(), "PersistedConversation::read");
                }
                assert_eq!(
                    hash_json_snapshots(&canonical_root),
                    expected,
                    "direct Store readers mutated disk bytes"
                );
            }));
        }

        // 4. Engine::open + load_catalog + materialize_cell + read-only unarchive no-op check
        for mode in [SessionCatalog::MemoryLazy, SessionCatalog::SqliteLazy] {
            let files = cached_files.clone();
            let meta = snapshot_meta.clone();
            all_tasks.push(tokio::spawn(async move {
                let scratch = tempfile::tempdir().unwrap();
                let expected = write_cached_snapshots(&files, scratch.path());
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
                let (listed, _) = engine.list_by_created(None, 100, |_| true).await.unwrap();
                assert_eq!(listed.len(), expected.len());
                for thread in &listed {
                    assert_normalized(&meta, thread, "Engine::list_by_created");
                }
                for (id, (_, _, parent)) in meta.iter() {
                    let meta_read = engine.read(id, false).await.unwrap();
                    assert_normalized(&meta, &meta_read, "Engine::read(false)");
                    let full = engine.read(id, true).await.unwrap();
                    assert_normalized(&meta, &full, "Engine::read(true)/materialize_cell");
                    if parent.is_none() {
                        // 非归档历史快照上调用 unarchive 必须是只读幂等 no-op，不能改写磁盘字节。
                        let res = engine.unarchive_conversation(id.clone()).await.unwrap();
                        assert_eq!(res["archived"], false);
                    }
                }
                assert_eq!(
                    hash_json_snapshots(scratch.path()),
                    expected,
                    "Engine({mode:?}) mutated disk bytes during read-only inspection"
                );
                engine.shutdown().await;
            }));
        }
    }

    assert!(
        total_snapshots >= 4,
        "expected at least the 4 committed history-compat snapshots, found {total_snapshots}"
    );
    assert!(root_fixture_sample.is_some());

    for task in all_tasks {
        task.await.unwrap();
    }
}

/// Cut 2 归档往返补充：基于真实 `history-compat` 根夹具验证归档只读打开不写盘、显式 unarchive 落盘后保持归一化。
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn history_compat_archived_unarchive_roundtrip_normalizes_stale_queue_pause() {
    let fixture_path = Path::new(env!("CARGO_MANIFEST_DIR")).join(
        "../../clients/gui/scripts/fixtures/history-compat/111111111111111111111111/state/11111111-1111-4111-8111-111111111111.json",
    );
    let mut raw: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&fixture_path).unwrap()).unwrap();
    let sample_id = raw["thread"]["id"].as_str().unwrap().to_owned();
    let expected_rev = raw["thread"]["desktop"]["queue"]["revision"]
        .as_u64()
        .unwrap();
    raw["thread"]["desktop"]["archived"] = serde_json::json!(true);
    let archived_bytes = Arc::new(serde_json::to_vec_pretty(&raw).unwrap());
    let archived_sha = Arc::new(sha256_hex(&archived_bytes));

    let mut tasks = Vec::new();
    for mode in [
        SessionCatalog::Memory,
        SessionCatalog::MemoryLazy,
        SessionCatalog::SqliteLazy,
    ] {
        let sample_id = sample_id.clone();
        let archived_bytes = archived_bytes.clone();
        let archived_sha = archived_sha.clone();
        tasks.push(tokio::spawn(async move {
            let scratch = tempfile::tempdir().unwrap();
            let file = scratch.path().join(format!("{sample_id}.json"));
            std::fs::write(&file, archived_bytes.as_slice()).unwrap();

            let engine = Engine::open(
                scratch.path(),
                test_model(),
                Limits {
                    session_catalog: mode,
                    ..Default::default()
                },
            )
            .unwrap();
            for loaded in [
                engine.read(&sample_id, false).await.unwrap(),
                engine.read(&sample_id, true).await.unwrap(),
                engine.snapshot_and_subscribe(&sample_id).await.unwrap().0,
            ] {
                let desktop = loaded.desktop.as_ref().unwrap();
                assert!(desktop.archived);
                assert!(!desktop.queue.paused && desktop.queue.pause_reason.is_none());
                assert_eq!(desktop.queue.revision, expected_rev);
            }
            // 只读打开归档历史快照绝对不改写磁盘字节。
            assert_eq!(
                sha256_hex(&std::fs::read(&file).unwrap()),
                archived_sha.as_str()
            );

            // 显式取消归档后，内存与重启重开均保持 archived=false 且无残留暂停标志。
            let res = engine
                .unarchive_conversation(sample_id.clone())
                .await
                .unwrap();
            assert_eq!(res["archived"], false);
            engine.shutdown().await;
            drop(engine);

            let reopened = Engine::open(
                scratch.path(),
                test_model(),
                Limits {
                    session_catalog: mode,
                    ..Default::default()
                },
            )
            .unwrap();
            let thread = reopened.read(&sample_id, true).await.unwrap();
            let desktop = thread.desktop.as_ref().unwrap();
            assert!(!desktop.archived);
            assert!(!desktop.queue.paused && desktop.queue.pause_reason.is_none());
            assert_eq!(desktop.queue.revision, expected_rev);
            reopened.shutdown().await;
        }));
    }

    for task in tasks {
        task.await.unwrap();
    }
}
