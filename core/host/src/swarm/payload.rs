use super::*;
use std::{path::Path, sync::LazyLock};
static SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include!(concat!(env!("OUT_DIR"), "/swarm.rs"))).unwrap()
});
static VALIDATORS: LazyLock<BTreeMap<String, jsonschema::Validator>> = LazyLock::new(|| {
    SCHEMA
        .as_object()
        .unwrap()
        .iter()
        .map(|(name, s)| {
            (
                name.clone(),
                jsonschema::validator_for(s).expect("valid Swarm schema"),
            )
        })
        .collect()
});

pub(super) fn tools(manager: bool) -> Value {
    // Core 的离线正则引擎不接受前瞻。真实文件路径在 Host 解析后再检查一次。
    fn portable(node: &mut Value) {
        match node {
            Value::Object(map) => {
                if map
                    .get("properties")
                    .is_some_and(|p| p["action"]["const"] == "spawn")
                {
                    if let Some(required) = map.get_mut("required").and_then(Value::as_array_mut) {
                        required.retain(|k| k != "workspaceMode" && k != "contextMode");
                    }
                    map["properties"]["workspaceMode"]["description"] = json!(
                        "Defaults to worktree for writers (readOnly: false), inherit for readers or a fork anchor."
                    );
                    map["properties"]["contextMode"]["description"] =
                        json!("Defaults to fresh, or fork with forkAnchorTurnId.");
                }
                if map
                    .get("pattern")
                    .and_then(Value::as_str)
                    .is_some_and(|p| p.contains("(?!"))
                {
                    map.remove("pattern");
                }
                for child in map.values_mut() {
                    portable(child)
                }
            }
            Value::Array(items) => {
                for item in items {
                    portable(item)
                }
            }
            _ => {}
        }
    }
    Value::Array(SCHEMA["SwarmToolsV1"]["oneOf"].as_array().unwrap().iter().filter_map(|item|{
        let name=item["properties"]["name"]["const"].as_str()?;
        let description=match name {
            "board_post"=>"Post a short shared finding or explicit human ask. Use only safe relative file references.",
            "board_read"=>"Read the shared board in sequence, starting at sinceSeq (inclusive).",
            "swarm_wait"=>"Park until the selected condition or timeout. Call last in the batch.",
            "swarm_manage" if manager=>include_str!("../../../../skills/native-swarm/SKILL.md"),
            _=>return None,
        };
        let mut schema=item["properties"]["arguments"].clone();portable(&mut schema);
        schema["type"]=json!("object");Some(json!({"name":name,"description":description,"inputSchema":schema}))
    }).collect())
}
/// Only an implicit writer checkout may fall back outside Git.
pub(super) fn spawn_defaults(args: &mut Value) -> bool {
    let fork = args.get("forkAnchorTurnId").is_some();
    let default_writer = !fork && args["readOnly"] == false && args.get("workspaceMode").is_none();
    if args.get("workspaceMode").is_none() {
        args["workspaceMode"] = json!(if default_writer {
            "worktree"
        } else {
            "inherit"
        });
    }
    if args.get("contextMode").is_none() {
        args["contextMode"] = json!(if fork { "fork" } else { "fresh" });
    }
    default_writer
}
pub(super) fn validate(method: &str, p: &Value) -> Result<()> {
    if p.get("runtimeKind").is_some_and(|v| v != "areal-native") {
        return Err(err("CAPABILITY_UNAVAILABLE"));
    }
    let mut key = String::new();
    for part in method.split('.') {
        let mut chars = part.chars();
        key.extend(chars.next().into_iter().flat_map(char::to_uppercase));
        key.push_str(chars.as_str());
    }
    key.push_str("Params");
    let valid = if registered(method) {
        VALIDATORS.get(&key).is_some_and(|v| v.is_valid(p))
    } else {
        VALIDATORS["SwarmToolsV1"].is_valid(&json!({"name":method,"arguments":p}))
    };
    ensure!(valid, err(INVALID));
    ensure!(
        p.get("expectedMetaRevision").is_none_or(Value::is_i64),
        err(INVALID)
    );
    for (key, limit) in [
        ("text", 8192),
        ("topic", 64),
        ("brief", 8192),
        ("plan", 32768),
        ("title", 512),
        ("role", 256),
        ("name", 128),
        ("reason", 512),
    ] {
        ensure!(
            p[key].as_str().is_none_or(|s| s.len() <= limit),
            err(INVALID)
        );
    }
    ensure!(
        p["ask"]["summary"].as_str().is_none_or(|s| s.len() <= 280)
            && array(p, "mentions")
                .as_array()
                .is_some_and(|a| a.len() <= 32
                    && a.iter().all(|v| v.as_str().is_some_and(|s| s.len() <= 128)))
            && serde_json::to_vec(&p["attachments"])?.len() <= 4096,
        err(INVALID)
    );
    for key in ["modelId", "providerId"] {
        ensure!(
            p["model"][key].as_str().is_none_or(|s| s.len() <= 256),
            err(INVALID)
        );
    }
    Ok(())
}
fn sensitive(s: &str) -> bool {
    let name = s.to_ascii_lowercase();
    name == ".git"
        || name.starts_with(".env")
        || name.contains("credential")
        || name.contains("secret")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || matches!(
            name.as_str(),
            ".netrc" | ".npmrc" | ".ssh" | ".aws" | "auth.json" | ".gitconfig"
        )
        || name.ends_with(".key")
        || name.ends_with(".pem")
}
pub(super) fn file(root: &Path, path: &str) -> Result<()> {
    check_path(root, path, false)
}
pub(super) fn diff_path(root: &Path, path: &str) -> Result<()> {
    check_path(root, path, true)
}
fn check_path(root: &Path, path: &str, allow_deleted: bool) -> Result<()> {
    ensure!(
        !path.starts_with('~')
            && !path.contains([':', '\\', '\0'])
            && path
                .split('/')
                .all(|s| !matches!(s, "" | "." | "..") && !sensitive(s)),
        err(INVALID)
    );
    let base = root.canonicalize().map_err(|_| err(INVALID))?;
    // 删除文件可能连父目录也已消失。逐层检查，不能把断链或逃逸的链接当作已删除。
    let mut real = base.clone();
    for segment in path.split('/') {
        real.push(segment);
        match real.symlink_metadata() {
            Err(e) if allow_deleted && e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Ok(metadata) if metadata.is_symlink() => {
                real = real.canonicalize().map_err(|_| err(INVALID))?;
                ensure!(
                    real.strip_prefix(&base)
                        .is_ok_and(|r| r.iter().all(|s| !sensitive(&s.to_string_lossy()))),
                    err(INVALID)
                );
            }
            Ok(_) => (),
            Err(_) => return Err(err(INVALID)),
        }
    }
    ensure!(real.is_file(), err(INVALID));
    Ok(())
}

fn redact(text: &str) -> std::borrow::Cow<'_, str> {
    static PRIVATE: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(concat!(
        r#"(?i)(?:authorization:\s*(?:bearer\s+|basic\s+)?|bearer\s+|(?:api_?key|password|token)\s*=\s*)"#,
        r#"(?:"[^"\n]*"|'[^'\n]*'|[^\s,;&]+)"#,
        r#"|(?:ghp_|github_pat_|sk-(?:live-|test-|proj-|[\w-]{16}))[\w-]*"#,
        r#"|-----[^\n]*private key-----"#,
        r#"|(?P<prefix>^|[\s"'=(\[,:+\-])(?:/(?:Users|home|private|var|tmp|etc)/|~/|[a-z]:\\)[^\s"'<>),;]*"#,
    )).unwrap()
    });
    PRIVATE.replace_all(text, "$prefix[redacted]")
}

fn visible_header(paths: &str) -> bool {
    let pair = if let Some(quoted) = paths.strip_prefix("\"a/").and_then(|s| s.strip_suffix('"')) {
        quoted.split_once("\" \"b/")
    } else {
        paths.strip_prefix("a/").and_then(|s| s.split_once(" b/"))
    };
    pair.is_some_and(|(a, b)| a == b && !a.split('/').any(sensitive))
}

// 先按文件剥离敏感段、按内容脱敏，再分页，避免凭据跨页泄露或改写游标。
pub(super) fn safe_diff(raw: &str) -> String {
    let mut result = String::new();
    let mut visible = false;
    for line in raw.split_inclusive('\n') {
        if let Some(paths) = line.strip_prefix("diff --git ") {
            visible = visible_header(paths.trim_end_matches('\n'));
        }
        if visible {
            result.push_str(&redact(line));
        }
    }
    result
}
fn scrub(value: &mut Value) {
    match value {
        Value::Array(a) => a.iter_mut().for_each(scrub),
        Value::Object(o) => {
            for (key, child) in o {
                if matches!(
                    key.as_str(),
                    "text" | "title" | "plan" | "brief" | "summary" | "role" | "topic" | "reason"
                ) && let Value::String(s) = child
                {
                    *s = redact(s).into_owned();
                } else {
                    scrub(child);
                }
            }
        }
        _ => {}
    }
}
pub(super) fn sanitize_and_bound_swarm_payload(mut value: Value, event: bool) -> Result<Value> {
    scrub(&mut value);
    if event && serde_json::to_vec(&value)?.len() > 128 * 1024 - 256 {
        value = json!({"event":value["event"],"subscriptionId":value["subscriptionId"],"swarmId":value["swarmId"],"hostGeneration":value["hostGeneration"],"eventSeq":value["eventSeq"],"resyncRequired":true,"latestEventSeq":value["eventSeq"]});
    }
    ensure!(
        serde_json::to_vec(&value)?.len() <= RPC_LIMIT - 512,
        err("PAYLOAD_TOO_LARGE")
    );
    Ok(value)
}
