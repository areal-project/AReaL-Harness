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
    ensure!(
        !path.starts_with('~')
            && !path.contains([':', '\\', '\0'])
            && path
                .split('/')
                .all(|s| !matches!(s, "" | "." | "..") && !sensitive(s)),
        err(INVALID)
    );
    let base = root.canonicalize().map_err(|_| err(INVALID))?;
    let real = base.join(path).canonicalize().map_err(|_| err(INVALID))?;
    ensure!(
        real.is_file()
            && real
                .strip_prefix(&base)
                .is_ok_and(|r| r.iter().all(|s| !sensitive(&s.to_string_lossy()))),
        err(INVALID)
    );
    Ok(())
}
fn private_text(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    [
        "bearer ",
        "authorization:",
        "api_key=",
        "apikey=",
        "password=",
        "token=",
        "private key-----",
        "ghp_",
        "github_pat_",
    ]
    .iter()
    .any(|k| lower.contains(k))
        || s.split([' ', '\n', '\t', '"', '\'', '=', '(', ':'])
            .any(|w| {
                w.starts_with('/')
                    || w.starts_with("~/")
                    || w.starts_with("sk-")
                    || w.starts_with('\\')
            })
}

// 先按文件剥离敏感段、按整行脱敏，再分页，避免凭据跨页后绕过检查。
pub(super) fn safe_diff(raw: &str) -> String {
    let mut result = String::new();
    let mut visible = false;
    for line in raw.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            visible = line
                .trim_end_matches('\n')
                .strip_prefix("diff --git a/")
                .is_some_and(|paths| {
                    paths.split_once(" b/").is_some_and(|(a, b)| {
                        a == b && !a.contains('\\') && !a.split('/').any(sensitive)
                    })
                });
        }
        if visible {
            if private_text(line.trim_start_matches(['+', '-', ' '])) {
                result.push_str("[redacted]\n");
            } else {
                result.push_str(line);
            }
        }
    }
    result
}
fn scrub(value: &mut Value) {
    match value {
        Value::String(s) => {
            if private_text(s) {
                *s = "[redacted]".into();
            }
        }
        Value::Array(a) => a.iter_mut().for_each(scrub),
        Value::Object(o) => o.values_mut().for_each(scrub),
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
