//! 有界多文件表达；每个文件复用原生 CAS、权限、hooks 和收据。
use super::*;
use std::time::{Duration, Instant};

const MAX_FILES: usize = 16;

pub(super) const ENTRY_GUIDANCE: &str = r#"For an edit use {"files":[{"path":"...","patches":[{"oldText":"...","newText":"..."}]}]}. For a new file use {"files":[{"path":"...","text":"..."}]}. To overwrite an observed file use {"files":[{"path":"...","text":"...","replace":true}]}."#;

pub(super) fn definition(definitions: &[Value]) -> areal_protocol::ToolDefinition {
    let find_props = |name: &str| {
        definitions
            .iter()
            .find(|d| d["function"]["name"] == name)
            .unwrap()["function"]["parameters"]["properties"]
            .clone()
    };
    let write_props = find_props("fs_write");
    let patch_props = find_props("fs_apply_patches");
    let mut props = serde_json::Map::from_iter([
        ("path".into(), write_props["path"].clone()),
        ("text".into(), write_props["text"].clone()),
        (
            "replace".into(),
            json!({
                "type": "boolean",
                "description": "Set true with text to replace an already-observed existing file; omit or false to create a new file."
            }),
        ),
        ("patches".into(), patch_props["patches"].clone()),
        ("fileVersion".into(), write_props["fileVersion"].clone()),
        (
            "expectedSha256".into(),
            write_props["expectedSha256"].clone(),
        ),
    ]);
    if let Some(permission_request) = write_props.get("permissionRequest") {
        props.insert("permissionRequest".into(), permission_request.clone());
    }
    // 使用无嵌套 oneOf 的单一扁平对象 schema，避免兼容端点丢失属性结构或因 oneOf 校验回显整段正文。
    let item_schema = json!({
        "type": "object",
        "properties": props,
        "required": ["path"],
        "minProperties": 2,
        "additionalProperties": false
    });
    areal_protocol::ToolDefinition {
        name: "edit_files".into(),
        description: "Create or modify 1..16 distinct files in order. Supply {path,text} for an absent file, {path,text,replace:true} to replace an observed file, or {path,patches:[{oldText,newText}]} to patch an observed file; optional fileVersion/expectedSha256. Existing parents are required. Each oldText must match once; file versions, permissions and hooks are checked per file. Stops at first failure with APPLIED/FAILED/NOT_RUN/UNKNOWN receipts; prior writes remain, so never replay the whole batch. Use this direct entry for large file bodies. For small patches or short helper files plus a selected check, use tool_program's JSON input example and await collect(await tools.verify_command(input.check)) only when e.success && e.data.allApplied.".into(),
        input_schema: json!({"type":"object","properties":{"files":{"type":"array","minItems":1,"maxItems":MAX_FILES,"items":item_schema}},"required":["files"],"additionalProperties":false}),
        output_schema: None,
    }
}

fn child_id(parent: &str, index: usize) -> String {
    format!("{parent}:file:{index}")
}

/// 仅从持久收据推导效果，取消或丢失回执不能被解释为没有写入。
pub(super) fn receipt(items: &[Item], parent: &str, arguments: &Value) -> Value {
    let files: Vec<_> = arguments["files"]
        .as_array()
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(index, args)| {
            let call = child_id(parent, index);
            let item = items.iter().find(|item| {
                matches!(item, Item::DynamicToolCall {call_id, execution, ..}
            if call_id == &call && execution.parent_call_id.as_deref() == Some(parent))
            });
            let mut file = json!({"index":index,"path":args["path"],"status":"NOT_RUN"});
            if let Some(item) = item {
                let mut native = program::child_view(item);
                file["status"] = json!(match native["outcome"].as_str() {
                    Some("succeeded") if native["success"] == true => "APPLIED",
                    Some("cancelled")
                        if native["data"]["error"]["details"]["dispatch"] == "not_sent" =>
                        "NOT_RUN",
                    Some("failed") => "FAILED",
                    _ => "UNKNOWN",
                });
                // data/text 是同一份原生 JSON，直接调用也不重复携带。
                if !native["data"].is_null() {
                    native.as_object_mut().unwrap().remove("text");
                }
                file["receipt"] = native;
            }
            file
        })
        .collect();
    json!({"allApplied":!files.is_empty() && files.iter().all(|f| f["status"] == "APPLIED"),"files":files,
        "note":"Sequential edits, not a cross-file transaction. Prior effects remain; inspect FAILED/UNKNOWN before any new edit. NOT_RUN files were not dispatched. Native receipts are retrievable by itemId."})
}

impl Engine {
    pub(super) async fn edit_files_failure_receipt(
        &self,
        cell: &Cell,
        call: &ToolCall,
        result: &mut Value,
    ) {
        let state = cell.state.lock().await;
        let items = &state.thread.turns.last().unwrap().items;
        let original = serde_json::from_str(&call.arguments).unwrap_or(Value::Null);
        let args = items
            .iter()
            .find_map(|item| match item {
                Item::DynamicToolCall {
                    call_id, execution, ..
                } if call_id == &call.id => execution.effective_arguments.as_ref(),
                _ => None,
            })
            .unwrap_or(&original);
        let failure = result.clone();
        *result = receipt(items, &call.id, args);
        result["error"] = failure.get("error").cloned().unwrap_or(failure);
    }

    pub(super) fn edit_files<'a>(
        self: &'a Arc<Self>,
        invocation: &'a extensions::Invocation<'a>,
        args: &'a Value,
    ) -> futures_util::future::BoxFuture<'a, rt::Result<(bool, Value)>> {
        Box::pin(async move {
            let invalid = |e: String| rt::Error::new(rt::ErrorCode::InvalidArgument, e);
            let files = args["files"]
                .as_array()
                .ok_or_else(|| invalid("missing files".into()))?;
            if files.is_empty() || files.len() > MAX_FILES {
                return Err(invalid("expected 1..16 files".into()));
            }
            let runtime = self
                .runtime
                .as_ref()
                .ok_or_else(|| invalid("Runtime unavailable".into()))?;
            let mut paths = std::collections::HashSet::new();
            let mut calls = Vec::new();
            // 先校验形状和路径重复；文件版本仍在各次原生派发时检查，避免预检后的竞态。
            let bindings = invocation.cell.bindings.read().await;
            for (index, file) in files.iter().enumerate() {
                let has_text = file.get("text").is_some();
                let has_patches = file.get("patches").is_some();
                if has_text == has_patches {
                    return Err(invalid(format!(
                        "files[{index}] must specify exactly one of 'text' (new file, or full replacement with replace=true) or 'patches' ([{{oldText,newText}}])"
                    )));
                }
                if !has_text && file.get("replace").is_some() {
                    return Err(invalid(format!(
                        "files[{index}]: 'replace' is only valid when 'text' is supplied"
                    )));
                }
                let mut child_args = file.clone();
                let replace = child_args
                    .as_object_mut()
                    .and_then(|obj| obj.remove("replace"))
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if has_text
                    && !replace
                    && (child_args.get("fileVersion").is_some()
                        || child_args.get("expectedSha256").is_some())
                {
                    return Err(invalid(format!(
                        "files[{index}]: 'fileVersion' and 'expectedSha256' apply only to existing files; set 'replace: true' with 'text' or use 'patches'"
                    )));
                }
                let name = if has_text {
                    if replace { "fs_write" } else { "fs_create" }
                } else {
                    "fs_apply_patches"
                };
                let entry = bindings
                    .registry
                    .get(name)
                    .map_err(|e| invalid(e.to_string()))?;
                entry
                    .validate_input(&child_args)
                    .map_err(|e| invalid(e.to_string()))?;
                let path = resource_uri(child_args["path"].as_str().unwrap(), runtime)
                    .map_err(|e| invalid(e.to_string()))?;
                if !paths.insert(path) {
                    return Err(invalid(
                        "duplicate file; combine its patches in one entry".into(),
                    ));
                }
                calls.push(ToolCall {
                    id: child_id(&invocation.call.id, index),
                    name: name.into(),
                    arguments: child_args.to_string(),
                });
            }
            drop(bindings);
            if let Some(budget) = &invocation.program_budget
                && let Err(error) = budget.reserve(calls.len())
            {
                // 失败 hook 或中途重启也应读到同一批次逐文件的 NOT_RUN 回执。
                let mut result = json!({"error":error});
                self.edit_files_failure_receipt(invocation.cell, invocation.call, &mut result)
                    .await;
                return Ok((false, result));
            }
            let cancel = invocation.cancel.child_token();
            let deadline = Instant::now() + Duration::from_secs(600);
            let mut remaining = invocation.remaining_output.saturating_sub(96 * 1024);
            for call in calls {
                let value = self
                    .dispatch_nested_tool(invocation, &cancel, call, &mut remaining, deadline)
                    .await?;
                if matches!(value["outcome"].as_str(), Some("unknown" | "running")) {
                    return Err(rt::Error::new(
                        rt::ErrorCode::Unavailable,
                        "edit outcome UNKNOWN; inspect receipts; later files were not dispatched",
                    ));
                }
                if value["outcome"] == "cancelled" {
                    return Err(rt::Error::new(
                        if value["data"]["error"]["details"]["dispatch"] == "not_sent" {
                            rt::ErrorCode::ScopeClosed
                        } else {
                            rt::ErrorCode::Unavailable
                        },
                        "edit cancelled; inspect original file and hook receipts; later files were not dispatched",
                    ));
                }
                if value["success"] != true {
                    break;
                }
            }
            let state = invocation.cell.state.lock().await;
            let result = receipt(
                &state.thread.turns.last().unwrap().items,
                &invocation.call.id,
                args,
            );
            Ok((result["allApplied"] == true, result))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_file_entry_shows_index_and_nested_examples() {
        let registry = Registry::new(true, &ToolExtensions::default()).unwrap();
        let entry = registry.get("edit_files").unwrap();
        let edit = json!({"files":[{"path":"...","patches":[{"oldText":"...","newText":"..."}]}]});
        let create = json!({"files":[{"path":"...","text":"..."}]});
        for valid in [&edit, &create] {
            entry.validate_input(valid).unwrap();
        }
        for invalid in [json!({"oldText":"a","newText":""}), json!({"path":"b"})] {
            let args = json!({"files":[create["files"][0],invalid]});
            let error = entry.validate_input(&args).unwrap_err().to_string();
            assert!(error.contains("/files/1"));
            for example in [
                r#"{"files":[{"path":"...","patches":[{"oldText":"...","newText":"..."}]}]}"#,
                r#"{"files":[{"path":"...","text":"..."}]}"#,
            ] {
                assert!(error.contains(example), "{error}");
            }
            assert!(
                receipt(&[], "batch", &args)["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .all(|f| f["status"] == "NOT_RUN")
            );
        }
    }

    #[test]
    fn recovery_retains_partial_effects_and_never_replays_missing_children() {
        let args = json!({"files":[{"path":"a","text":"a"},{"path":"b","text":"b"},{"path":"c","text":"c"}]});
        let parent = json!({"type":"dynamicToolCall","id":"parent-item","callId":"batch","tool":"edit_files","arguments":args,"status":"inProgress","success":null,"contentItems":null,"execution":{"runtimeEpoch":"e","scopeId":"s","operationId":"p","outcome":"running"}});
        let child = |index: usize, outcome: &str| json!({"type":"dynamicToolCall","id":format!("child-{index}"),"callId":child_id("batch",index),"tool":"fs_create","arguments":{},"status":if outcome=="succeeded" {"completed"}else{"failed"},"success":outcome=="succeeded","contentItems":[{"type":"inputText","text":"{}"}],"execution":{"runtimeEpoch":"e","scopeId":"s","operationId":format!("op-{index}"),"outcome":outcome,"parentCallId":"batch"}});
        let items: Vec<Item> = vec![parent, child(0, "succeeded"), child(1, "unknown")]
            .into_iter()
            .map(|v| serde_json::from_value(v).unwrap())
            .collect();
        let recovered = program::recovered_program_content(&items, "batch").unwrap();
        let value: Value = serde_json::from_str(recovered[0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(value["allApplied"], false);
        assert_eq!(value["files"][0]["status"], "APPLIED");
        assert_eq!(value["files"][1]["status"], "UNKNOWN");
        assert_eq!(value["files"][2]["status"], "NOT_RUN");
        assert_eq!(
            recovered,
            program::recovered_program_content(&items, "batch").unwrap()
        );
    }

    #[test]
    fn flat_item_schema_avoids_nested_one_of_and_validates_create_patch_and_replace_modes() {
        fn contains_one_of(value: &Value) -> bool {
            match value {
                Value::Object(map) => {
                    map.contains_key("oneOf") || map.values().any(contains_one_of)
                }
                Value::Array(items) => items.iter().any(contains_one_of),
                _ => false,
            }
        }
        let defs = definitions_with_policy(&ToolPolicy::default());
        let def = definition(&defs);
        assert!(
            !contains_one_of(&def.input_schema),
            "edit_files schema must not expose nested oneOf: {}",
            def.input_schema
        );
        assert_eq!(
            def.input_schema["properties"]["files"]["items"]["type"],
            "object"
        );
        let registry =
            Registry::new(true, &crate::tools::registry::ToolExtensions::default()).unwrap();
        let entry = registry.get("edit_files").unwrap();
        for valid in [
            json!({"files": [{"path": "a.py", "text": "print(1)\n"}]}),
            json!({"files": [{"path": "a.py", "text": "print(2)\n", "replace": true}]}),
            json!({"files": [{"path": "a.py", "patches": [{"oldText": "1", "newText": "2"}]}]}),
        ] {
            entry
                .validate_input(&valid)
                .expect("valid edit_files input");
        }
        // 模拟真实轨迹中模型误传扁平 {path, oldText, newText}：校验报错简短明确且不回显数千字节正文。
        let large_body = "x".repeat(4096);
        let flattened =
            json!({"files": [{"path": "a.py", "oldText": "old", "newText": large_body}]});
        let err = entry.validate_input(&flattened).unwrap_err().to_string();
        assert!(
            !err.contains(&large_body) && err.len() < 360,
            "unexpected verbose schema error ({} bytes): {err}",
            err.len()
        );
    }
}
