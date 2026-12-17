//! 数据依赖、分支和等待由 JavaScript 编排，原生执行与事实仍归 Core/Runtime。
use super::registry::RegisteredTool;
use super::*;
use std::time::Instant;
mod batch;
mod js;

const PROGRAM_DESCRIPTION: &str = include_str!("program/description.md");

const MAX_CALLS: usize = 64;
const JS_READ_BATCH: &str = "\0readBatch";
const MAX_CODE: usize = 64 * 1024;
const MAX_TEXT: usize = 1024 * 1024;
const RECEIPT_RESERVE: usize = 96 * 1024;

#[derive(Clone, Default)]
pub(super) struct CallBudget(Arc<std::sync::atomic::AtomicUsize>);

impl CallBudget {
    fn limit_error() -> rt::Error {
        error(
            rt::ErrorCode::ResourceExhausted,
            "program native call limit exhausted",
        )
    }
    pub(super) fn reserve(&self, count: usize) -> rt::Result<()> {
        self.reserve_with_room(count, count)
    }
    fn reserve_with_room(&self, charge: usize, needed: usize) -> rt::Result<()> {
        use std::sync::atomic::Ordering::Relaxed;
        debug_assert!(charge <= needed);
        // 整批只有一个准入点；首次超限后不再受理同一程序的后续请求。
        let previous = self.0.try_update(Relaxed, Relaxed, |used| {
            (used <= MAX_CALLS).then(|| {
                if needed <= MAX_CALLS - used {
                    used + charge
                } else {
                    MAX_CALLS + 1
                }
            })
        });
        if previous.is_ok_and(|used| needed <= MAX_CALLS - used) {
            Ok(())
        } else {
            Err(Self::limit_error())
        }
    }
    fn exceeded(&self) -> bool {
        self.0.load(std::sync::atomic::Ordering::Relaxed) > MAX_CALLS
    }
}

pub(super) fn definition() -> areal_protocol::ToolDefinition {
    areal_protocol::ToolDefinition {
        name: "tool_program".into(),
        description: PROGRAM_DESCRIPTION.into(),
        input_schema: json!({"type":"object","properties":{"code":{"type":"string","maxLength":65536,"description":"JavaScript body using tools.NAME, input, text/image and await collect. Do not wrap it in tool_program(...) or a Markdown fence."},"input":{"type":"object","description":"JSON data referenced as input in code. Put patches, regex, scripts and argv here; JSON escaping applies once. Code plus serialized input: at most 64 KiB."},"timeoutMs":{"type":"integer","minimum":1,"maximum":1800000}},"required":["code"],"additionalProperties":false}),
        output_schema: None,
    }
}

fn eligible(entry: &RegisteredTool) -> bool {
    matches!(entry.backend, Backend::Builtin)
        || matches!(entry.backend, Backend::Core)
            && matches!(
                entry.definition.name.as_str(),
                "read_history" | "read_tool_result" | "edit_files"
            )
}

fn error(code: rt::ErrorCode, message: impl ToString) -> rt::Error {
    rt::Error::new(code, message.to_string())
}

fn receipt(item: &Item) -> Option<Value> {
    let Item::DynamicToolCall {
        id,
        tool,
        call_id,
        success,
        content_items,
        execution,
        ..
    } = item
    else {
        return None;
    };
    let mut result = json!({"tool":tool,"callId":call_id,"itemId":id,"success":success,"outcome":execution.outcome});
    // 进程状态属于必须保留的执行事实，不能由生成代码隐藏未完成效果。
    if let Some(data) = content_items.as_ref().and_then(|parts| {
        parts.iter().find_map(|part| {
            serde_json::from_str::<Value>(part["text"].as_str()?)
                .ok()
                .filter(|v| v.get("processId").is_some() || v.get("error").is_some())
        })
    }) {
        for key in [
            "processId",
            "commandStatus",
            "processComplete",
            "stopReason",
            "outputIntegrity",
            "outputReadComplete",
            "nextCursor",
            "exitCode",
        ] {
            if let Some(value) = data.get(key) {
                result[key] = value.clone();
            }
        }
        if let Some(error) = data.get("error") {
            let message = error.as_str().or_else(|| error["message"].as_str());
            result["error"] = json!({"code":error.get("code"),"message":prefix(message.unwrap_or("Unknown tool error; inspect the original result"), 1024)});
            if let Some(guidance) = data["guidance"].as_str() {
                result["guidance"] = json!(prefix(guidance, 1024));
            }
        }
    }
    Some(result)
}

pub(super) fn child_view(item: &Item) -> Value {
    let mut result = receipt(item).unwrap();
    let Item::DynamicToolCall { content_items, .. } = item else {
        unreachable!()
    };
    let parts = content_items.as_deref().unwrap_or_default();
    let text = parts
        .iter()
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    result["data"] = serde_json::from_str(&text).unwrap_or(Value::Null);
    result["text"] = json!(text);
    result["availableImages"] = json!(parts.iter().filter(|p| native_image(p)).count());
    result
}

fn native_image(part: &Value) -> bool {
    part["type"] == "inputImage" || (part["type"] == "arealMedia" && part["modality"] == "image")
}

fn child_receipts(items: &[Item], parent: &str) -> Vec<Value> {
    items.iter().filter(|item|matches!(item,Item::DynamicToolCall {execution,..} if execution.parent_call_id.as_deref() == Some(parent)))
        .filter_map(receipt).collect()
}

fn selected_observation(part: &mut Value, items: &[Item], parent: &str, handles: Option<&Handles>) {
    // WeakMap 来源还需对照权威子调用；被程序修改或自行拼接的对象不是原始观察。
    let native_id = part.as_object_mut().and_then(|p| p.remove("nativeItemId"));
    let Some(native_id) = native_id.and_then(|v| v.as_str().map(str::to_owned)) else {
        return;
    };
    let Some(item @ Item::DynamicToolCall { tool, .. }) = items.iter().find(|item| {
        matches!(item, Item::DynamicToolCall { id, success: Some(true), execution, .. }
            if id == &native_id && execution.parent_call_id.as_deref() == Some(parent)
                && execution.outcome == areal_protocol::ToolOutcome::Succeeded)
    }) else {
        return;
    };
    let child = child_view(item);
    let selected = part["text"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    if !selected.as_ref().is_some_and(|selected| {
        js_observation_equal(selected, &json!({"itemId":native_id,"data":child["data"]}))
    }) {
        return;
    }
    part["nativeTool"] = json!(tool);
    if child["data"]["requestedOutputView"] == "auto"
        && let Some(pid) = child["data"]["processId"].as_str()
        && let Some(argv) = handles.and_then(|h| h.process_commands.get(h.processes.get(pid)?))
    {
        part["nativeArgv"] = json!(argv);
    }
    if let Some(key) = results::observation_key(tool, &child["data"]) {
        part["nativeObservationKey"] = json!(key);
    }
}

fn js_observation_equal(selected: &Value, original: &Value) -> bool {
    // 原生数据先经过 JSON.parse；纳秒整数可超出 JS 精度。只接受同一 Number 表示，
    // 其余字段逐项核对；bootstrap 还要求与私有 WeakMap 中未修改的首份序列化完全一致。
    match (selected, original) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| js_observation_equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, a)| b.get(key).is_some_and(|b| js_observation_equal(a, b)))
        }
        _ => selected == original,
    }
}

fn all_children_succeeded(receipts: &[Value]) -> bool {
    receipts
        .iter()
        .all(|r| r["success"] == true && r["outcome"] == "succeeded")
}
fn program_receipt(
    executed: usize,
    error: &Option<String>,
    source_parse_error: bool,
    receipts: &[Value],
) -> Value {
    let mut latest_processes = BTreeMap::new();
    for receipt in receipts {
        if let Some(process) = receipt["processId"].as_str() {
            latest_processes.insert(process, receipt);
        }
    }
    let pending: Vec<_> = latest_processes
        .values()
        .filter(|r| r["commandStatus"] == "running" || r["outputReadComplete"] == false)
        .map(|r| r["processId"].clone())
        .collect();
    let mut value = json!({"executed":executed,"programCompleted":error.is_none(),
        "allChildrenSucceeded":all_children_succeeded(receipts),"pendingProcesses":pending,
        "error":error,"children":receipts,"note":"Completion is not validation. read_history(itemId) retrieves child evidence; effects persist."});
    if source_parse_error && error.is_some() && executed == 0 && receipts.is_empty() {
        value["phase"] = json!("parse");
        value["guidance"] = json!(
            "No native tool ran. code must contain only the JavaScript body. Put multiline scripts, regex and quoted data in JSON input, then reference input in code; JSON escaping still applies. Correct this call's syntax before resubmitting; do not replay edits from earlier calls."
        );
    }
    json!({"type":"inputText","text":value.to_string()})
}

/// 恢复仅补充已记录事实。没有解释器状态恢复或代码重放。
pub(crate) fn recovered_program_content(items: &[Item], parent: &str) -> Option<Vec<Value>> {
    if let Some(Item::DynamicToolCall {arguments, execution, ..}) = items.iter().find(|item|
        matches!(item, Item::DynamicToolCall {tool, call_id, ..} if tool == "edit_files" && call_id == parent)) {
        return Some(vec![json!({"type":"inputText","text":super::edit_files::receipt(items, parent, execution.effective_arguments.as_ref().unwrap_or(arguments)).to_string()})]);
    }

    let children = child_receipts(items, parent);
    if children.is_empty() {
        return None;
    }
    Some(vec![json!({"type":"inputText","text":json!({
        "recoveredProgram":true,"children":children,
        "note":"Core restarted. Recorded child effects retained; UNKNOWN effects require inspection. No program or child was replayed. Use read_history(itemId) for original receipts."
    }).to_string()})])
}

impl Engine {
    pub(crate) async fn project_program_tools(
        &self,
        cell: &Cell,
        mut definitions: Vec<Value>,
        menu: &ToolMenu,
    ) -> Vec<Value> {
        if !definitions
            .iter()
            .any(|d| d["function"]["name"] == "tool_program")
        {
            return definitions;
        }
        let bindings = cell.bindings.read().await;
        let catalog: Vec<_> = definitions
            .iter()
            .filter(|d| {
                d["function"]["name"]
                    .as_str()
                    .and_then(|n| bindings.registry.get(n).ok())
                    .is_some_and(|e| eligible(&e))
            })
            .map(|d| d["function"].clone())
            .collect();
        drop(bindings);
        if catalog.is_empty() {
            definitions.retain(|d| d["function"]["name"] != "tool_program");
            // 没有可调用子工具时，原生搜索也不能声称此入口已展示。
            if menu.compact
                && let Some(active) = cell.state.lock().await.active.as_mut()
            {
                active.native_tool_exposure.remove_common("tool_program");
            }
            return definitions;
        }
        let direct = &menu.direct;
        let retained = |name: &Value| name.as_str().is_some_and(|n| direct.iter().any(|d| d == n));
        if menu.program_only {
            definitions.retain(|d| {
                retained(&d["function"]["name"])
                    || !catalog.iter().any(|c| c["name"] == d["function"]["name"])
            });
        }
        let catalog_description = if menu.program_only {
            // 直达工具只引用已展示 schema，避免程序目录再次携带整份定义。
            let inline: Vec<_> = catalog.iter().filter(|c| !retained(&c["name"])).collect();
            let names: Vec<_> = catalog
                .iter()
                .filter(|c| retained(&c["name"]))
                .filter_map(|c| c["name"].as_str())
                .collect();
            // 单独展示说明与参数，避免模型从一整段转义 JSON 中寻找调用契约。
            let mut description = String::from("Native calls:");
            for tool in inline {
                description.push_str(&format!(
                    "\n\n### tools.{}\n{}\nParameters: {}",
                    tool["name"].as_str().unwrap(),
                    tool["description"].as_str().unwrap_or(""),
                    tool["parameters"]
                ));
            }
            if !names.is_empty() {
                description.push_str(&format!(
                    "\nAlso callable as tools.NAME using their directly exposed schemas: {}",
                    names.join(", ")
                ));
            }
            description
        } else {
            // 原生定义已经展示，组合入口只列名字；不把同一份 schema 再计入上下文。
            format!(
                "Callable tools (use the existing tool definitions for arguments): {}",
                catalog
                    .iter()
                    .filter_map(|c| c["name"].as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        };
        for d in &mut definitions {
            if d["function"]["name"] == "tool_program" {
                d["function"]["description"] =
                    json!(format!("{}\n{}", PROGRAM_DESCRIPTION, catalog_description));
            }
        }
        definitions
    }

    pub(super) async fn program_failure_receipt(
        &self,
        cell: &Cell,
        call: &ToolCall,
        result: &mut Value,
    ) {
        let state = cell.state.lock().await;
        let children = child_receipts(&state.thread.turns.last().unwrap().items, &call.id);
        result["contentItems"] = json!([{"type":"inputText","text":json!({
            "programError":result.clone(),"children":children,
            "note":"Completed effects retained. UNKNOWN effects must be inspected. No child was retried; use read_history(itemId) for full receipts."
        }).to_string()}]);
    }

    pub(super) fn tool_program<'a>(
        self: &'a Arc<Self>,
        invocation: &'a extensions::Invocation<'a>,
        args: &'a Value,
    ) -> futures_util::future::BoxFuture<'a, rt::Result<(bool, Value)>> {
        Box::pin(async move {
            let code = args["code"]
                .as_str()
                .ok_or_else(|| error(rt::ErrorCode::InvalidArgument, "missing code"))?;
            let input = args.get("input").cloned().unwrap_or_else(|| json!({}));
            let source_bytes = code
                .len()
                .saturating_add(args.get("input").map_or(0, |v| v.to_string().len()));
            if !input.is_object() || source_bytes > MAX_CODE {
                return Err(error(
                    rt::ErrorCode::InvalidArgument,
                    "code and JSON input must fit 64 KiB; input must be an object",
                ));
            }
            let (config, thread, menu) = {
                let state = invocation.cell.state.lock().await;
                (
                    state
                        .thread
                        .turns
                        .last()
                        .and_then(|t| t.configuration.clone())
                        .unwrap_or_default(),
                    state.thread.clone(),
                    self.extensions
                        .tool_menu(state.active.as_ref().map(|a| a.model.as_ref())),
                )
            };
            let visible = self
                .visible_tools_for_menu(
                    invocation.cell,
                    &config,
                    thread.desktop.is_some(),
                    &thread,
                    menu.compact,
                )
                .await;
            let visible = self
                .project_native_tools(invocation.cell, visible, &menu)
                .await;
            let mut allowed: std::collections::HashSet<String> = {
                let bindings = invocation.cell.bindings.read().await;
                visible
                    .iter()
                    .filter_map(|d| d["function"]["name"].as_str())
                    .filter(|name| bindings.registry.get(name).is_ok_and(|e| eligible(&e)))
                    .map(str::to_owned)
                    .collect()
            };
            if !menu.compact && allowed.contains("edit_files") {
                let authorized = self
                    .authorized_tools(invocation.cell, &config, thread.desktop.is_some(), &thread)
                    .await;
                let bindings = invocation.cell.bindings.read().await;
                if bindings
                    .registry
                    .get("edit_files")
                    .is_ok_and(|entry| matches!(entry.backend, crate::tools::Backend::Core))
                {
                    for name in ["fs_create", "fs_write", "fs_apply_patches"] {
                        if authorized.iter().any(|d| d["function"]["name"] == name)
                            && bindings.registry.get(name).is_ok_and(|e| eligible(&e))
                        {
                            allowed.insert(name.to_owned());
                        }
                    }
                }
            }
            let reserve = source_bytes
                .saturating_mul(4)
                .saturating_add(RECEIPT_RESERVE);
            let mut remaining = invocation.remaining_output.saturating_sub(reserve);
            if remaining < MIN_TOOL_OUTPUT_BUDGET {
                return Err(error(
                    rt::ErrorCode::ResourceExhausted,
                    "program output budget exhausted before execution",
                ));
            }
            let cancel = invocation.cancel.child_token();
            let deadline = Instant::now()
                + std::time::Duration::from_millis(args["timeoutMs"].as_u64().unwrap_or(600_000));
            let (sent, mut requests) = tokio::sync::mpsc::unbounded_channel();
            let worker_cancel = cancel.clone();
            let names = allowed.iter().cloned().collect();
            let code = code.to_owned();
            let mut worker = tokio::task::spawn_blocking(move || {
                js::run_with_input(code, input, names, sent, worker_cancel, deadline)
            });
            let mut fatal = None;
            let mut executed = 0;
            let budget = invocation
                .program_budget
                .as_ref()
                .expect("program owns its call budget");
            let mut output = js::Output::default();
            loop {
                let request = tokio::select! {
                    _=invocation.cancel.cancelled()=>{fatal=Some(error(rt::ErrorCode::ScopeClosed,"program cancelled"));break;}
                    _=tokio::time::sleep_until(deadline.into())=>{fatal=Some(error(rt::ErrorCode::ResourceExhausted,"program deadline exhausted"));break;}
                    result=&mut worker=>{output=result.map_err(|e|error(rt::ErrorCode::Unavailable,e))?;break;}
                    request=requests.recv()=>match request {Some(r)=>r,None=>{output=(&mut worker).await.map_err(|e|error(rt::ErrorCode::Unavailable,e))?;break;}}
                };
                let js::Request {
                    name,
                    arguments,
                    reply,
                } = request;
                if name == JS_READ_BATCH {
                    let value = self
                        .run_program_reads(
                            invocation,
                            &allowed,
                            arguments,
                            &cancel,
                            deadline,
                            (&mut remaining, budget),
                        )
                        .await;
                    match value {
                        Ok(results) => {
                            executed += results.len();
                            if reply.send(Ok(Value::Array(results))).is_err() {
                                fatal = Some(error(
                                    rt::ErrorCode::InvalidArgument,
                                    "program stopped before observing batch results; effects retained",
                                ));
                                break;
                            }
                        }
                        Err(e) => {
                            fatal = Some(e);
                            break;
                        }
                    }
                    continue;
                }
                // 文件批次至少含一项；连一项都放不下时不启动父 hook。实际叶子数在改写、校验后预留。
                let minimum = if name == "edit_files" { 2 } else { 1 };
                if !allowed.contains(&name) || budget.reserve_with_room(1, minimum).is_err() {
                    fatal = Some(error(
                        rt::ErrorCode::ResourceExhausted,
                        "program tool is unavailable or call limit exhausted",
                    ));
                    let _ = reply.send(Err("program dispatch stopped".into()));
                    break;
                }
                let call = ToolCall {
                    id: id(),
                    name,
                    arguments: arguments.to_string(),
                };
                let value = match self
                    .dispatch_nested_tool(invocation, &cancel, call, &mut remaining, deadline)
                    .await
                {
                    Ok(value) => value,
                    Err(error) => {
                        fatal = Some(error);
                        break;
                    }
                };
                executed += 1;
                if value["outcome"] == "unknown" || value["outcome"] == "running" {
                    fatal = Some(error(
                        rt::ErrorCode::Unavailable,
                        "UNKNOWN child outcome; inspection required; program stopped without replay",
                    ));
                    break;
                }
                if cancel.is_cancelled() || value["outcome"] == "cancelled" {
                    fatal = Some(error(
                        rt::ErrorCode::ScopeClosed,
                        "program child cancelled; effects retained",
                    ));
                    break;
                }
                if budget.exceeded() {
                    fatal = Some(CallBudget::limit_error());
                    break;
                }
                if reply.send(Ok(value)).is_err() {
                    fatal = Some(error(
                        rt::ErrorCode::InvalidArgument,
                        "program stopped before observing child result; effects retained",
                    ));
                    break;
                }
            }
            cancel.cancel();
            if let Some(error) = fatal {
                // 不丢弃阻塞解释器；停止标记会中断 CPU 循环和等待，随后才交付父终态。
                let _ = worker.await;
                return Err(error);
            }
            let state = invocation.cell.state.lock().await;
            let items = &state.thread.turns.last().unwrap().items;
            let handles = state.active.as_ref().map(|a| &a.handles);
            let receipts = child_receipts(items, &invocation.call.id);
            let mut content = vec![program_receipt(
                executed,
                &output.error,
                output.source_parse_error,
                &receipts,
            )];
            let mut text_bytes = 0;
            for mut part in output.parts {
                if part["type"] == "inputText" {
                    text_bytes += part["text"].as_str().map_or(0, str::len);
                    if text_bytes > MAX_TEXT {
                        return Err(error(
                            rt::ErrorCode::ResourceExhausted,
                            "program selected output exceeds limit",
                        ));
                    }
                    selected_observation(&mut part, items, &invocation.call.id, handles);
                    content.push(part);
                } else if part["type"] == "programImage" {
                    let original = items
                        .iter()
                        .find_map(|item| match item {
                            Item::DynamicToolCall {
                                call_id,
                                content_items,
                                execution,
                                ..
                            } if part["callId"] == *call_id
                                && execution.parent_call_id.as_deref()
                                    == Some(&invocation.call.id) =>
                            {
                                content_items.as_ref()
                            }
                            _ => None,
                        })
                        .ok_or_else(|| {
                            error(
                                rt::ErrorCode::InvalidArgument,
                                "image does not reference a child from this program",
                            )
                        })?;
                    let images: Vec<_> = original
                        .iter()
                        .filter(|p| native_image(p))
                        .cloned()
                        .collect();
                    if images.is_empty() {
                        return Err(error(
                            rt::ErrorCode::InvalidArgument,
                            "native result contains no image",
                        ));
                    }
                    content.extend(images);
                }
            }
            Ok((
                output.error.is_none() && all_children_succeeded(&receipts),
                json!({"contentItems":content}),
            ))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn concurrent_batches_cannot_split_the_last_program_reservation() {
        let budget = CallBudget::default();
        budget.reserve(MAX_CALLS - 3).unwrap();
        let start = std::sync::Barrier::new(2);
        let result = std::thread::scope(|threads| {
            let acquire = || {
                start.wait();
                budget.reserve(2).is_ok()
            };
            let a = threads.spawn(acquire);
            let b = threads.spawn(acquire);
            [a.join().unwrap(), b.join().unwrap()]
        });
        assert_eq!(result.into_iter().filter(|ok| *ok).count(), 1);
        assert!(budget.reserve(1).is_err());
        let no_room_for_edit = CallBudget::default();
        no_room_for_edit.reserve(MAX_CALLS - 1).unwrap();
        assert!(no_room_for_edit.reserve_with_room(1, 2).is_err());
        let independent = CallBudget::default();
        independent.reserve(MAX_CALLS).unwrap();
        assert!(!independent.exceeded());
        assert!(independent.reserve(1).is_err());
    }

    #[test]
    fn empty_arguments_do_not_relax_native_schema_requirements() {
        let registry = registry::Registry::new(true, &ToolExtensions::default()).unwrap();
        assert!(
            registry
                .get("environment_info")
                .unwrap()
                .validate_input(&json!({}))
                .is_ok()
        );
        assert!(
            registry
                .get("environment_info")
                .unwrap()
                .validate_input(&Value::Null)
                .is_err()
        );
        assert!(
            registry
                .get("run_command")
                .unwrap()
                .validate_input(&json!({}))
                .is_err()
        );
    }

    #[test]
    fn selected_observations_require_unmodified_successful_native_children() {
        let data = json!({"fingerprint":"environment","mtimeNs":1789799245140573999_i64,"declarations":[{"text":"x".repeat(2000)}]});
        let item: Item = serde_json::from_value(json!({"type":"dynamicToolCall","id":"child","tool":"environment_info","callId":"call","arguments":{},"status":"completed","success":true,"contentItems":[{"type":"inputText","text":data.to_string()}],"execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"operation","outcome":"succeeded","parentCallId":"parent"}})).unwrap();
        let mut displayed = data.clone();
        displayed["mtimeNs"] = json!(1789799245140574000_i64);
        let original = json!({"type":"inputText","nativeItemId":"child","text":json!({"itemId":"child","data":displayed}).to_string()});
        let mut part = original.clone();
        selected_observation(&mut part, std::slice::from_ref(&item), "parent", None);
        assert!(part["nativeObservationKey"].is_string());
        assert!(part.get("nativeItemId").is_none());
        for mode in [
            "modified",
            "plain",
            "wrongParent",
            "failed",
            "changedTimestamp",
        ] {
            let mut part = original.clone();
            let mut child = item.clone();
            let mut parent = "parent";
            match mode {
                "modified" => part["text"] = json!(json!({"itemId":"child","data":{"fingerprint":"environment","declarations":[]}}).to_string()),
                "changedTimestamp" => {
                    let mut changed = displayed.clone();
                    changed["mtimeNs"] = json!(1789799245140579000_i64);
                    part["text"] = json!(json!({"itemId":"child","data":changed}).to_string());
                },
                "plain" => { part.as_object_mut().unwrap().remove("nativeItemId"); },
                "wrongParent" => parent = "other",
                "failed" => { if let Item::DynamicToolCall { success, .. } = &mut child { *success = Some(false); } },
                _ => unreachable!(),
            }
            selected_observation(&mut part, &[child], parent, None);
            assert!(part.get("nativeObservationKey").is_none(), "{mode}");
            assert!(part.get("nativeItemId").is_none());
        }
    }

    #[test]
    fn parse_guidance_never_claims_recorded_effects_did_not_run() {
        let error = Some("unexpected end of string".into());
        for (executed, receipts, parse_error, expected) in [
            (0, vec![], true, true),
            (0, vec![], false, false),
            (
                1,
                vec![json!({"success":true,"outcome":"succeeded"})],
                true,
                false,
            ),
            (
                0,
                vec![json!({"success":false,"outcome":"unknown"})],
                true,
                false,
            ),
        ] {
            let result: Value = serde_json::from_str(
                program_receipt(executed, &error, parse_error, &receipts)["text"]
                    .as_str()
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(result.get("guidance").is_some(), expected);
            assert_eq!(result["error"], error.as_ref().unwrap().as_str());
            assert_eq!(result["children"], json!(receipts));
            assert_eq!(result["programCompleted"], false);
        }
    }

    #[test]
    fn mandatory_receipt_retains_plain_text_errors() {
        let item: Item = serde_json::from_value(json!({
            "type":"dynamicToolCall","id":"item","tool":"read_file","callId":"call",
            "arguments":{"path":"large-line"},"status":"completed","success":false,
            "contentItems":[{"type":"inputText","text":json!({"error":"single line exceeds output budget","guidance":"Use the returned bounded nextRead."}).to_string()}],
            "execution":{"outcome":"failed","runtimeEpoch":"fixture","scopeId":"scope","operationId":"op"}
        })).unwrap();
        let result = receipt(&item).unwrap();
        assert_eq!(
            result["error"]["message"],
            "single line exceeds output budget"
        );
        assert_eq!(result["success"], false);
        assert_eq!(result["outcome"], "failed");
        assert_eq!(result["guidance"], "Use the returned bounded nextRead.");
    }

    #[test]
    fn later_success_cannot_mask_failure_or_unfinished_processes() {
        let receipts = vec![
            json!({"success":false,"outcome":"failed","exitCode":1}),
            json!({"success":true,"outcome":"succeeded","processId":"p","commandStatus":"running","outputReadComplete":false}),
            json!({"success":true,"outcome":"succeeded","processId":"p","commandStatus":"succeeded","outputReadComplete":true}),
            json!({"success":true,"outcome":"succeeded","processId":"q","commandStatus":"succeeded","outputReadComplete":false}),
        ];
        assert!(!all_children_succeeded(&receipts));
        let value: Value = serde_json::from_str(
            program_receipt(4, &None, false, &receipts)["text"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(value["programCompleted"], true);
        assert_eq!(value["allChildrenSucceeded"], false);
        assert_eq!(value["pendingProcesses"], json!(["q"]));
        assert_eq!(value["children"][0]["exitCode"], 1);
    }
    struct ReplayOnly;
    #[async_trait::async_trait]
    impl crate::model::Model for ReplayOnly {
        fn name(&self) -> &str {
            "offline-replay"
        }
        async fn stream(
            &self,
            _: Vec<crate::model::Message>,
        ) -> anyhow::Result<crate::model::ModelStream> {
            panic!("offline replay must never invoke a model")
        }
    }

    #[tokio::test]
    #[ignore = "显式回放已保存程序与子回执；不调用模型或执行原生副作用"]
    async fn replay_saved_programs() {
        let records: Vec<Value> = serde_json::from_slice(
            &std::fs::read(std::env::var("AREAL_PROGRAM_REPLAY_INPUT").unwrap()).unwrap(),
        )
        .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let engine =
            Engine::open(directory.path(), Arc::new(ReplayOnly), Limits::default()).unwrap();
        let thread = engine.create("/replay".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut measurements = Vec::new();
        for record in records {
            let parent: Item = serde_json::from_value(record["parent"].clone()).unwrap();
            let Item::DynamicToolCall {
                id,
                arguments,
                success,
                content_items,
                ..
            } = &parent
            else {
                panic!("expected program");
            };
            let children: Vec<Item> = serde_json::from_value(record["children"].clone()).unwrap();
            let names: Vec<String> = children
                .iter()
                .filter_map(|child| match child {
                    Item::DynamicToolCall { tool, .. } => Some(tool.clone()),
                    _ => None,
                })
                .collect();
            let code = arguments["code"].as_str().unwrap().to_owned();
            let input = arguments.get("input").cloned().unwrap_or_else(|| json!({}));
            let cancel = CancellationToken::new();
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let worker_cancel = cancel.clone();
            let started = Instant::now();
            let worker = tokio::task::spawn_blocking(move || {
                js::run_with_input(
                    code,
                    input,
                    names,
                    tx,
                    worker_cancel,
                    Instant::now() + std::time::Duration::from_secs(10),
                )
            });
            let mut consumed = 0;
            let mut unsupported = None;
            while let Some(request) = rx.recv().await {
                let Some(child) = children.get(consumed) else {
                    unsupported = Some(
                        "program requested an unrecorded continuation; no effect was executed",
                    );
                    cancel.cancel();
                    break;
                };
                let Item::DynamicToolCall {
                    tool, arguments, ..
                } = child
                else {
                    panic!("expected child");
                };
                if request.name != *tool || request.arguments != *arguments {
                    unsupported =
                        Some("recorded child parameters do not match; no effect was executed");
                    cancel.cancel();
                    break;
                }
                request.reply.send(Ok(child_view(child))).unwrap();
                consumed += 1;
            }
            let output = worker.await.unwrap();
            let elapsed = started.elapsed().as_micros();
            let receipts: Vec<_> = children.iter().take(consumed).filter_map(receipt).collect();
            let mut content = vec![program_receipt(
                consumed,
                &output.error,
                output.source_parse_error,
                &receipts,
            )];
            for part in &output.parts {
                if part["type"] == "programImage" {
                    for child in &children {
                        if let Item::DynamicToolCall {
                            call_id,
                            content_items: Some(parts),
                            ..
                        } = child
                            && part["callId"] == *call_id
                        {
                            content.extend(parts.iter().filter(|p| native_image(p)).cloned());
                        }
                    }
                } else {
                    content.push(part.clone());
                }
            }
            let prepared = engine
                .prepare_program_result(&cell, id, &json!({"contentItems":content}))
                .await
                .unwrap();
            let snapshot_verified = if let Some(snapshot) = &prepared.snapshot {
                let original = engine
                    .store
                    .read_blob(snapshot.uri.strip_prefix("areal://blob/").unwrap())
                    .await
                    .unwrap();
                assert_eq!(
                    serde_json::from_slice::<Value>(&original).unwrap(),
                    json!({"contentItems":content})
                );
                true
            } else {
                false
            };
            let text_bytes = |parts: &[Value]| {
                parts
                    .iter()
                    .filter_map(|part| part["text"].as_str())
                    .map(str::len)
                    .sum::<usize>()
            };
            let old_parts = content_items.as_deref().unwrap_or_default();
            let new_parts = prepared.value["contentItems"].as_array().unwrap();
            measurements.push(json!({"id":id,"oldSuccess":success,"oldDisplayedBytes":serde_json::to_vec(content_items).unwrap().len(),"oldTextBytes":text_bytes(old_parts),"newTextBytes":text_bytes(new_parts),"oldImages":old_parts.iter().filter(|p|native_image(p)).count(),"newImages":new_parts.iter().filter(|p|native_image(p)).count(),"recordedChildren":children.len(),"consumedChildren":consumed,"unsupported":unsupported,"newError":output.error,"selectedParts":output.parts.len(),"durationMicros":elapsed,"projection":prepared.metrics,"snapshotVerified":snapshot_verified}));
        }
        std::fs::write(
            std::env::var("AREAL_PROGRAM_REPLAY_OUTPUT").unwrap(),
            serde_json::to_vec_pretty(&measurements).unwrap(),
        )
        .unwrap();
        engine.shutdown().await;
    }
    #[test]
    fn native_images_keep_authoritative_media_refs_without_parsing_untrusted_text() {
        assert!(native_image(
            &json!({"type":"arealMedia","modality":"image","media":{"uri":"areal://blob/original"}})
        ));
        assert!(!native_image(
            &json!({"type":"inputText","text":"{\"type\":\"arealMedia\",\"modality\":\"image\"}"})
        ));
        assert!(!native_image(
            &json!({"type":"arealMedia","modality":"audio","media":{"uri":"areal://blob/original"}})
        ));
    }

    #[test]
    fn read_batch_allowlist_stays_in_sync_with_registry_and_description() {
        let registry =
            crate::tools::Registry::new(true, &crate::tools::ToolExtensions::default()).unwrap();
        let mut actual: Vec<String> = registry
            .definitions(true)
            .iter()
            .filter_map(|d| d["function"]["name"].as_str())
            .filter(|name| {
                registry
                    .get(name)
                    .is_ok_and(|entry| entry.supports_parallel_reads())
            })
            .map(str::to_owned)
            .collect();
        actual.sort();
        let mut expected: Vec<String> = crate::tools::registry::PARALLEL_READ_TOOLS
            .iter()
            .map(|name| (*name).to_owned())
            .collect();
        expected.sort();
        assert_eq!(actual, expected);

        let desc = include_str!("program/description.md");
        let documented = format!(
            "only {}",
            crate::tools::registry::PARALLEL_READ_TOOLS.join(", ")
        );
        assert!(
            desc.contains(&documented),
            "tool_program description.md must document exact readBatch allowlist ({documented})"
        );
        assert!(desc.contains("await tools.environment_info(...)"));
        assert!(desc.contains("await tools.image_read(...)"));
    }
}
