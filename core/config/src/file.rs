use crate::{ConfigErrorKind as Kind, ConfigSource, Result, error};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::Path,
};
use toml_edit::{Document, Item};

#[derive(Clone)]
pub(crate) struct Entry {
    pub value: String,
    pub source: ConfigSource,
}

#[derive(Default, Clone)]
pub(crate) struct FileLayer {
    pub values: BTreeMap<String, Entry>,
    pub model_headers: BTreeMap<String, Entry>,
    pub providers: BTreeSet<String>,
    pub loaded: bool,
    pub text: String,
    pub catalog: Vec<crate::models::ProviderConfig>,
    pub presentation: crate::tool_presentation::ToolPresentation,
}

pub(crate) fn json_value(item: &Item, normalize: fn(&str) -> &str) -> Option<serde_json::Value> {
    use serde_json::{Value, json};
    if let Some(table) = item.as_table_like() {
        let mut object = serde_json::Map::new();
        for (key, value) in table.iter() {
            let key = normalize(key);
            object.insert(key.to_owned(), json_value(value, normalize)?);
        }
        return Some(Value::Object(object));
    }
    if let Some(values) = item.as_array_of_tables() {
        return values
            .iter()
            .map(|table| json_value(&Item::Table(table.clone()), normalize))
            .collect::<Option<Vec<_>>>()
            .map(Value::Array);
    }
    if let Some(values) = item.as_array() {
        return values
            .iter()
            .map(|value| json_value(&Item::Value(value.clone()), normalize))
            .collect::<Option<Vec<_>>>()
            .map(Value::Array);
    }
    if let Some(value) = item.as_str() {
        return Some(json!(value));
    }
    if let Some(value) = item.as_bool() {
        return Some(json!(value));
    }
    if let Some(value) = item.as_integer() {
        return Some(json!(value));
    }
    if let Some(value) = item.as_float().filter(|value| value.is_finite()) {
        return Some(json!(value));
    }
    None
}

pub(crate) fn source(path: &Path, text: &str, offset: usize) -> ConfigSource {
    let prefix = &text[..offset.min(text.len())];
    ConfigSource::File {
        path: path.into(),
        line: prefix.bytes().filter(|b| *b == b'\n').count() + 1,
        column: prefix.rsplit('\n').next().unwrap_or("").chars().count() + 1,
    }
}

pub(crate) fn read(path: &Path, explicit: bool) -> Result<FileLayer> {
    match read_text(path, explicit)? {
        Some(text) => parse(path, &text),
        None => Ok(FileLayer::default()),
    }
}

pub(crate) fn read_text(path: &Path, explicit: bool) -> Result<Option<String>> {
    let at = source(path, "", 0);
    // Inspect before opening: a FIFO must never block configuration diagnostics.
    let metadata = match fs::metadata(path) {
        Ok(value) => value,
        Err(e)
            if e.kind() == std::io::ErrorKind::NotFound
                && !explicit
                && fs::symlink_metadata(path).is_err() =>
        {
            return Ok(None);
        }
        Err(_) => {
            return Err(error(
                Kind::Io,
                "config_file",
                &at,
                "cannot access configuration file",
            ));
        }
    };
    if !metadata.is_file() {
        return Err(error(
            Kind::Io,
            "config_file",
            &at,
            "configuration must be a regular file",
        ));
    }
    let mut bytes = Vec::new();
    fs::File::open(path)
        .and_then(|file| file.take(1024 * 1024 + 1).read_to_end(&mut bytes))
        .map_err(|_| {
            error(
                Kind::Io,
                "config_file",
                &at,
                "cannot read configuration file",
            )
        })?;
    if bytes.len() > 1024 * 1024 {
        return Err(error(
            Kind::InvalidValue,
            "config_file",
            &at,
            "configuration exceeds 1 MiB",
        ));
    }
    let text = String::from_utf8(bytes).map_err(|_| {
        error(
            Kind::Parse,
            "config_file",
            &at,
            "configuration must be UTF-8",
        )
    })?;
    Ok(Some(text))
}

pub(crate) fn parse(path: &Path, text: &str) -> Result<FileLayer> {
    let at = source(path, text, 0);
    let doc = Document::parse(text).map_err(|e| {
        error(
            Kind::Parse,
            "config_file",
            &source(path, text, e.span().map_or(0, |v| v.start)),
            "invalid TOML (including duplicate keys)",
        )
    })?;
    let mut layer = FileLayer {
        loaded: true,
        text: text.to_owned(),
        ..FileLayer::default()
    };
    walk(doc.as_item(), &mut Vec::new(), path, text, &mut layer)?;
    let version = layer.values.get("schema_version").ok_or_else(|| {
        error(
            Kind::MissingValue,
            "schema_version",
            &at,
            "configuration requires schema_version = 1 or 2",
        )
    })?;
    if !matches!(version.value.as_str(), "1" | "2") {
        return Err(error(
            Kind::UnsupportedVersion,
            "schema_version",
            &version.source,
            "supported schema versions are 1 and 2",
        ));
    }
    if layer.values.contains_key("limits.context_mode")
        && layer
            .values
            .contains_key("limits.context_compaction_enabled")
    {
        return Err(error(
            Kind::Conflict,
            "context.mode",
            &layer.values["limits.context_mode"].source,
            "context.mode and legacy context_compaction_enabled cannot both be specified",
        ));
    }
    layer.catalog = crate::models::parse_catalog(&doc, path, text)?;
    Ok(layer)
}

fn walk(
    item: &Item,
    parts: &mut Vec<String>,
    path: &Path,
    text: &str,
    layer: &mut FileLayer,
) -> Result<()> {
    let names: Vec<&str> = parts.iter().map(String::as_str).collect();
    let key = parts.join(".");
    let at = source(path, text, item.span().map_or(0, |v| v.start));
    if names.as_slice() == ["tools", "presentation"] {
        layer.presentation = json_value(item, |key| key)
            .filter(|v| {
                v.is_object()
                    && v.get("defaults")
                        .and_then(serde_json::Value::as_array)
                        .is_none_or(|rules| rules.iter().all(serde_json::Value::is_object))
            })
            .and_then(|value| serde_json::from_value(value).ok())
            .ok_or_else(|| {
                error(
                    Kind::InvalidValue,
                    &key,
                    &at,
                    "invalid tool presentation fields or types",
                )
            })?;
        if let Some(profile) = &layer.presentation.profile {
            layer.values.insert(
                "tools.presentation.profile".into(),
                Entry {
                    value: profile.clone(),
                    source: at.clone(),
                },
            );
        }
        return layer.presentation.validate(&at);
    }
    // Definitions and review state are owned by the hook loader; this projection
    // never imports them as model, sandbox, account or permission settings.
    if names.as_slice() == ["hooks"] {
        if item.as_table_like().is_none() {
            return Err(error(
                Kind::InvalidValue,
                &key,
                &at,
                "hooks must be a table",
            ));
        }
        return Ok(());
    }
    if names.as_slice() == ["features"] {
        let fields = item
            .as_table_like()
            .ok_or_else(|| error(Kind::InvalidValue, &key, &at, "features must be a table"))?;
        for (name, value) in fields.iter() {
            if !matches!(name, "hooks" | "codex_hooks") {
                return Err(error(
                    Kind::InvalidValue,
                    &key,
                    &at,
                    "unsupported feature field",
                ));
            }
            if value.as_bool().is_none() {
                return Err(error(
                    Kind::InvalidValue,
                    &key,
                    &at,
                    "hook feature must be boolean",
                ));
            }
        }
        return Ok(());
    }
    if names.as_slice() == ["model", "headers"] {
        let fields = item.as_table_like().ok_or_else(|| {
            error(
                Kind::InvalidValue,
                &key,
                &at,
                "model.headers must be a table",
            )
        })?;
        for (raw_name, value) in fields.iter() {
            let item_at = source(path, text, value.span().map_or(0, |v| v.start));
            let field_key = format!("model.headers.{raw_name}");
            let normalized = crate::headers::normalize_custom_header_name(raw_name)
                .map_err(|msg| error(Kind::InvalidValue, &field_key, &item_at, msg))?;
            let text_val = value.as_str().ok_or_else(|| {
                error(
                    Kind::InvalidValue,
                    &field_key,
                    &item_at,
                    "expected a string",
                )
            })?;
            if !crate::headers::is_valid_header_value(text_val) {
                return Err(error(
                    Kind::InvalidValue,
                    &field_key,
                    &item_at,
                    "expected nonempty HTTP header value without control characters",
                ));
            }
            if !layer.model_headers.contains_key(&normalized)
                && layer.model_headers.len() >= crate::headers::MAX_CUSTOM_HEADERS
            {
                return Err(error(
                    Kind::InvalidValue,
                    &key,
                    &item_at,
                    "at most 32 custom model headers are supported",
                ));
            }
            if layer
                .model_headers
                .insert(
                    normalized,
                    Entry {
                        value: text_val.trim().to_owned(),
                        source: item_at.clone(),
                    },
                )
                .is_some()
            {
                return Err(error(
                    Kind::Conflict,
                    &field_key,
                    &item_at,
                    "duplicate model header",
                ));
            }
        }
        return Ok(());
    }
    if names.as_slice() == ["model", "replay_chat_reasoning_content"] {
        let enabled = item
            .as_bool()
            .ok_or_else(|| error(Kind::InvalidValue, &key, &at, "expected a boolean"))?;
        return walk(
            &toml_edit::value(crate::HistoryThinking::from_chat_replay(enabled).as_str()),
            &mut vec!["model".into(), "history_thinking".into()],
            path,
            text,
            layer,
        );
    }
    // 新配置按职责分组；旧键保留原来显式设置的语义，不允许别名相互覆盖。
    let alias = match names.as_slice() {
        [
            "budget",
            "max_tool_calls" | "max_output_bytes" | "max_history_bytes",
        ]
        | [
            "resources",
            "model_concurrency"
            | "max_threads"
            | "max_active_turns"
            | "max_side_turns_per_source"
            | "max_side_turns_per_deployment"
            | "max_side_model_rounds"
            | "max_side_tool_calls"
            | "max_side_turn_seconds"
            | "max_children_per_turn"
            | "max_agent_depth"
            | "max_response_tool_calls"
            | "max_response_bytes"
            | "max_tool_buffer_bytes",
        ]
        | [
            "network",
            "model_request_timeout_seconds" | "stream_idle_timeout_seconds",
        ] => Some(format!("limits.{}", names[1])),
        ["context", "mode"] => Some("limits.context_mode".into()),
        ["context", "reference_tokens"] => Some("limits.context_reference_tokens".into()),
        ["context", "observation_tokens"] => Some("limits.context_observation_tokens".into()),
        ["context", "recent_tokens"] => Some("limits.context_recent_tokens".into()),
        ["context", "soft_trigger_tokens" | "soft_target_tokens"] => {
            Some(format!("limits.context_{}", names[1]))
        }
        ["context", "target_tokens"] => Some("limits.context_target_tokens".into()),
        ["context", "output_reserve_tokens"] => Some("limits.context_output_reserve_tokens".into()),
        _ => None,
    };
    if let Some(alias) = alias {
        return walk(
            item,
            &mut alias.split('.').map(str::to_owned).collect(),
            path,
            text,
            layer,
        );
    }
    if names.as_slice() == ["network", "retry_mode"]
        && !matches!(item.as_str(), Some("persistent" | "bounded"))
    {
        return Err(error(
            Kind::InvalidValue,
            &key,
            &at,
            "retry mode must be persistent or bounded",
        ));
    }
    // 扩展目录字段由共享模型配置所有者做结构和语义校验。
    if matches!(
        names.as_slice(),
        [
            "model",
            "providers",
            _,
            "name" | "enabled" | "models" | "parameters" | "api_key_header" | "api_version"
        ]
    ) {
        return Ok(());
    }
    let table = matches!(
        names.as_slice(),
        [] | ["server"]
            | ["delegation"]
            | ["model"]
            | ["model", "providers"]
            | ["model", "providers", _]
            | ["limits"]
            | ["budget"]
            | ["resources"]
            | ["network"]
            | ["context"]
            | ["logging"]
            | ["tools"]
            | ["goals"]
            | ["permissions"]
            | ["trajectory"]
            | ["storage"]
            | ["cloud"]
    );
    if table {
        let values = item
            .as_table_like()
            .ok_or_else(|| error(Kind::InvalidValue, &key, &at, "expected a table"))?;
        if let ["model", "providers", provider] = names.as_slice() {
            if provider.is_empty()
                || !provider
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
            {
                return Err(error(
                    Kind::InvalidValue,
                    "model.providers",
                    &at,
                    "provider IDs must use ASCII letters, digits, underscore or hyphen",
                ));
            }
            layer.providers.insert((*provider).into());
        }
        for (name, value) in values.iter() {
            parts.push(name.into());
            walk(value, parts, path, text, layer)?;
            parts.pop();
        }
        return Ok(());
    }
    if matches!(names.as_slice(), ["permissions", "allow" | "ask" | "deny"]) {
        let rules = item.as_array().and_then(|a| {
            a.iter()
                .map(|v| v.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        });
        let rules = rules.ok_or_else(|| {
            error(
                Kind::InvalidValue,
                &key,
                &at,
                "expected an array of tool names",
            )
        })?;
        layer.values.insert(
            key,
            Entry {
                value: serde_json::to_string(&rules).unwrap(),
                source: at,
            },
        );
        return Ok(());
    }
    let numeric = matches!(
        names.as_slice(),
        ["schema_version"]
            | [
                "trajectory",
                "max_disk_bytes"
                    | "max_memory_bytes"
                    | "max_batch_bytes"
                    | "max_records"
                    | "max_retries"
                    | "retry_initial_seconds"
                    | "retry_max_seconds"
                    | "request_timeout_seconds"
                    | "upload_interval_ms"
            ]
            | [
                "goals",
                "max_turns" | "max_active_seconds" | "max_unreported_turns" | "turn_model_rounds"
            ]
            | [
                "limits",
                "model_concurrency"
                    | "max_threads"
                    | "max_active_turns"
                    | "max_side_turns_per_source"
                    | "max_side_turns_per_deployment"
                    | "max_side_model_rounds"
                    | "max_side_tool_calls"
                    | "max_side_turn_seconds"
                    | "max_children_per_turn"
                    | "max_agent_depth"
                    | "model_request_timeout_seconds"
                    | "stream_idle_timeout_seconds"
                    | "max_history_bytes"
                    | "max_output_bytes"
                    | "max_tool_calls"
                    | "max_response_tool_calls"
                    | "max_response_bytes"
                    | "max_tool_buffer_bytes"
                    | "context_window_bytes"
                    | "context_window_tokens"
                    | "context_target_tokens"
                    | "context_soft_target_tokens"
                    | "context_soft_trigger_tokens"
                    | "context_recent_tokens"
                    | "context_output_reserve_tokens"
                    | "context_recent_bytes"
                    | "context_observation_tokens"
                    | "context_reference_tokens"
                    | "max_repeated_tool_failures"
                    | "max_empty_completion_retries"
                    | "max_completion_retries"
                    | "max_goal_report_rounds"
            ]
            | [
                "model",
                "context_window_tokens"
                    | "max_output_tokens"
                    | "summary_max_output_tokens"
                    | "max_request_bytes"
                    | "max_retries"
                    | "top_k"
                    | "catalog_version"
            ]
    );
    let string = matches!(
        names.as_slice(),
        ["server", "listen" | "data_dir"]
            | ["cloud", "url" | "token_file" | "token_env"]
            | [
                "trajectory",
                "endpoint" | "spool_dir" | "headers_env" | "headers_file"
            ]
            | [
                "model",
                "provider"
                    | "name"
                    | "session_id"
                    | "session_id_env"
                    | "session_id_header"
                    | "headers_env"
                    | "reasoning_effort"
                    | "service_tier"
                    | "history_thinking"
                    | "reasoning_summary"
                    | "summary_reasoning_effort"
            ]
            | [
                "model",
                "providers",
                _,
                "endpoint" | "protocol" | "api_key_env"
            ]
            | ["logging", "filter"]
            | ["tools", "extensions_file"]
            | [
                "permissions",
                "mode" | "review_model" | "review_failure_policy"
            ]
            | ["delegation", "inspection_permissions"]
            | ["storage", "session_catalog"]
    );
    let decimal = matches!(
        names.as_slice(),
        [
            "model",
            "temperature" | "top_p" | "min_p" | "presence_penalty" | "repetition_penalty"
        ]
    );
    let string = string
        || names.as_slice() == ["limits", "context_mode"]
        || names.as_slice() == ["network", "retry_mode"];
    let boolean = matches!(
        names.as_slice(),
        [
            "limits",
            "watchdog_disable"
                | "context_compaction_enabled"
                | "command_stdin_closed"
                | "goal_recover_unknown_model_usage"
        ] | ["trajectory", "enabled"]
            | ["model", "responses_websocket"]
            | ["model", "responses_prompt_cache" | "chat_prompt_cache"]
            | ["model", "summary_preserve_prefix"]
            | ["model", "summary_quoted_retry"]
    );
    if !numeric && !string && !decimal && !boolean {
        return Err(error(
            Kind::UnknownField,
            &key,
            &at,
            "unknown configuration field",
        ));
    }
    let value = if boolean {
        item.as_bool().map(|v| v.to_string())
    } else if decimal {
        item.as_float()
            .or_else(|| item.as_integer().map(|v| v as f64))
            .map(|v| v.to_string())
    } else if numeric {
        item.as_integer().map(|v| v.to_string())
    } else {
        item.as_str().map(str::to_owned)
    }
    .ok_or_else(|| {
        error(
            Kind::InvalidValue,
            &key,
            &at,
            if boolean {
                "expected a boolean"
            } else if decimal {
                "expected a number"
            } else if numeric {
                "expected an integer"
            } else {
                "expected a string"
            },
        )
    })?;
    if layer
        .values
        .insert(
            key.clone(),
            Entry {
                value,
                source: at.clone(),
            },
        )
        .is_some()
    {
        return Err(error(
            Kind::Conflict,
            &key,
            &at,
            "duplicate configuration alias",
        ));
    }
    Ok(())
}
