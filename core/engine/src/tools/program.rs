//! 数据依赖、分支和等待由 JavaScript 编排，原生执行与事实仍归 Core/Runtime。
use super::registry::RegisteredTool;
use super::*;
use std::time::Instant;
mod js;

const PROGRAM_DESCRIPTION: &str = include_str!("program/description.md");

const MAX_CALLS: usize = 64;
const MAX_CODE: usize = 64 * 1024;
const MAX_TEXT: usize = 1024 * 1024;
const RECEIPT_RESERVE: usize = 96 * 1024;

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
    if matches!(tool.as_str(), "read_file" | "fs_read" | "search_files") {
        let Item::DynamicToolCall { arguments, .. } = item else {
            unreachable!()
        };
        let arguments = execution.effective_arguments.as_ref().unwrap_or(arguments);
        let data = content_items.as_ref().and_then(|parts| {
            parts.iter().find_map(|part| {
                serde_json::from_str::<Value>(part["text"].as_str()?)
                    .ok()
                    .filter(Value::is_object)
            })
        });
        let (key, mut observation) = if tool == "search_files" {
            (
                "searchObservation",
                results::search_observation(
                    data.as_ref().unwrap_or(&Value::Null),
                    arguments.get("path"),
                ),
            )
        } else {
            (
                "fileObservation",
                results::file_observation(
                    data.as_ref().unwrap_or(&Value::Null),
                    arguments.get("path"),
                ),
            )
        };
        observation["displayCoverage"] = json!("unattributed");
        if let Some(snapshot) = &execution.result_snapshot {
            observation["rawAvailable"] = json!(true);
            observation["rawResult"] = json!({"resultId":id,"bytes":snapshot.size_bytes});
        }
        result[key] = observation;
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

fn selected_observation(part: &mut Value, items: &[Item], parent: &str) {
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
    if let Some(key) = results::observation_key(tool, &child["data"]) {
        part["nativeObservationKey"] = json!(key);
    }
    if matches!(tool.as_str(), "read_file" | "fs_read" | "search_files") {
        part["nativeReadItemId"] = json!(native_id);
    }
}

fn annotate_read_selection(content: &mut [Value]) {
    let selected: std::collections::HashSet<String> = content
        .iter()
        .skip(1)
        .filter_map(|part| part["nativeReadItemId"].as_str().map(str::to_owned))
        .collect();
    let Some(first) = content.first_mut() else {
        return;
    };
    let Some(mut receipt) = first["text"]
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok())
    else {
        return;
    };
    if let Some(children) = receipt["children"].as_array_mut() {
        for child in children {
            if child["itemId"]
                .as_str()
                .is_some_and(|id| selected.contains(id))
            {
                for key in ["fileObservation", "searchObservation"] {
                    if let Some(observation) = child.get_mut(key) {
                        observation["displayCoverage"] = json!("selected");
                    }
                }
            }
        }
    }
    first["text"] = json!(receipt.to_string());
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
            let allowed: std::collections::HashSet<String> = {
                let bindings = invocation.cell.bindings.read().await;
                visible
                    .iter()
                    .filter_map(|d| d["function"]["name"].as_str())
                    .filter(|name| bindings.registry.get(name).is_ok_and(|e| eligible(&e)))
                    .map(str::to_owned)
                    .collect()
            };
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
            let mut reserved_calls = 0usize;
            let mut output = js::Output::default();
            let width = self.parallel_read_width(invocation.cell).await;
            struct StartingChild<'s> {
                signature: String,
                reservation: usize,
                reply: std::sync::mpsc::SyncSender<std::result::Result<Value, String>>,
                future: std::pin::Pin<
                    Box<
                        dyn std::future::Future<Output = rt::Result<composition::NestedTool>>
                            + Send
                            + 's,
                    >,
                >,
            }
            let mut queued = std::collections::VecDeque::<js::Request>::new();
            let mut starting: Option<StartingChild<'_>> = None;
            let mut pending = futures_util::stream::FuturesUnordered::new();
            let mut in_flight = std::collections::HashSet::new();
            let mut serial_pending = false;
            let mut requests_open = true;
            let mut worker_finished = false;
            use futures_util::StreamExt;
            loop {
                if fatal.is_some() {
                    // 先取消并结算已经准入的叶子，写屏障后面的调用永远不执行。
                    cancel.cancel();
                    queued.clear();
                    if let Some(StartingChild { reply, future, .. }) = starting.take() {
                        if let Ok(child) = future.await {
                            let _ = self
                                .finish_nested_tool(invocation, &cancel, child, deadline)
                                .await;
                        }
                        let _ = reply.send(Err("program dispatch stopped".into()));
                    }
                    while pending.next().await.is_some() {}
                    break;
                }
                if starting.is_none() && !serial_pending && pending.len() < width {
                    if let Some(request) = queued.front() {
                        let parallel = invocation
                            .cell
                            .bindings
                            .read()
                            .await
                            .registry
                            .get(&request.name)
                            .is_ok_and(|tool| self.supports_parallel_read_call(&tool));
                        let signature = format!("{}:{}", request.name, request.arguments);
                        let duplicate_in_flight = self.limits.max_repeated_tool_failures != 0
                            && in_flight.contains(&signature);
                        if (parallel || pending.is_empty()) && !duplicate_in_flight {
                            let call = ToolCall {
                                id: id(),
                                name: request.name.clone(),
                                arguments: request.arguments.to_string(),
                            };
                            let minimum = self.tool_output_budget(invocation.cell, &call).await;
                            // 与顶层读取相同的保守回执预留；剩余不足时只执行单叶，不能借用在途预算。
                            let bound = minimum
                                .saturating_mul(24)
                                .saturating_add(call.id.len().saturating_mul(24));
                            let can_admit = (remaining >= minimum || pending.is_empty())
                                && (!parallel || remaining >= bound || pending.is_empty());
                            if can_admit {
                                let reservation = if parallel {
                                    bound.min(remaining)
                                } else {
                                    remaining
                                };
                                let js::Request {
                                    name,
                                    arguments,
                                    reply,
                                } = queued.pop_front().unwrap();
                                let work = 1 + if name == "edit_files" {
                                    arguments["files"].as_array().map_or(0, Vec::len)
                                } else {
                                    0
                                };
                                if !allowed.contains(&name)
                                    || reserved_calls.saturating_add(work) > MAX_CALLS
                                {
                                    fatal = Some(error(
                                        rt::ErrorCode::ResourceExhausted,
                                        "program tool is unavailable or call limit exhausted",
                                    ));
                                    let _ = reply.send(Err("program dispatch stopped".into()));
                                } else {
                                    reserved_calls += work;
                                    remaining -= reservation;
                                    serial_pending = !parallel;
                                    in_flight.insert(signature.clone());
                                    let start_cancel = cancel.clone();
                                    starting = Some(StartingChild {
                                        signature,
                                        reservation,
                                        reply,
                                        future: Box::pin(async move {
                                            self.start_nested_tool(
                                                invocation,
                                                &start_cancel,
                                                call,
                                                reservation,
                                                deadline,
                                            )
                                            .await
                                        }),
                                    });
                                }
                            }
                        }
                    }
                }
                if fatal.is_some() {
                    continue;
                }
                tokio::select! {
                    biased;
                    _=invocation.cancel.cancelled()=>{fatal=Some(error(rt::ErrorCode::ScopeClosed,"program cancelled"));}
                    _=tokio::time::sleep_until(deadline.into())=>{fatal=Some(error(rt::ErrorCode::ResourceExhausted,"program deadline exhausted"));}
                    settled=pending.next(), if !pending.is_empty()=>{
                        let (signature,reservation,reply,result):(String,usize,std::sync::mpsc::SyncSender<std::result::Result<Value,String>>,rt::Result<(Value,usize)>)=settled.unwrap();
                        in_flight.remove(&signature);
                        serial_pending=false;
                        match result {
                            Err(error)=>{fatal=Some(error); let _=reply.send(Err("program child did not settle successfully".into()));}
                            Ok((value,bytes))=>{
                                executed+=1;
                                remaining=remaining.saturating_add(reservation).saturating_sub(bytes);
                                if bytes>reservation {fatal=Some(error(rt::ErrorCode::ResourceExhausted,"child receipt exceeded reservation; effects retained"));}
                                else if value["outcome"]=="unknown" || value["outcome"]=="running" {fatal=Some(error(rt::ErrorCode::Unavailable,"UNKNOWN child outcome; inspection required; program stopped without replay"));}
                                else if cancel.is_cancelled() || value["outcome"]=="cancelled" {fatal=Some(error(rt::ErrorCode::ScopeClosed,"program child cancelled; effects retained"));}
                                if fatal.is_none() && reply.send(Ok(value)).is_err() {fatal=Some(error(rt::ErrorCode::InvalidArgument,"program stopped before observing child result; effects retained"));}
                            }
                        }
                    }
                    started=async { (&mut starting.as_mut().unwrap().future).await }, if starting.is_some()=>{
                        let StartingChild{signature,reservation,reply,..}=starting.take().unwrap();
                        match started {
                            Ok(child)=>{
                                let token=&cancel;
                                pending.push(async move {
                                    let result=self.finish_nested_tool(invocation,token,child,deadline).await;
                                    (signature,reservation,reply,result)
                                });
                            }
                            Err(error)=>{
                                in_flight.remove(&signature);
                                serial_pending=false;
                                remaining=remaining.saturating_add(reservation);
                                fatal=Some(error);
                                let _=reply.send(Err("program dispatch stopped".into()));
                            }
                        }
                    }
                    result=&mut worker=>{
                        worker_finished=true;
                        match result {Ok(value)=>output=value,Err(join_error)=>fatal=Some(error(rt::ErrorCode::Unavailable,join_error))}
                        if fatal.is_none() && (starting.is_some() || !pending.is_empty() || !queued.is_empty()) {
                            // 解释器与编排循环共用 deadline/cancel；截止时间触发时不能把尚未启动或可有序结算的子调用误判为 UNKNOWN。
                            if invocation.cancel.is_cancelled() {
                                fatal=Some(error(rt::ErrorCode::ScopeClosed,"program cancelled"));
                            } else if Instant::now() >= deadline {
                                fatal=Some(error(rt::ErrorCode::ResourceExhausted,"program deadline exhausted"));
                            } else {
                                fatal=Some(error(rt::ErrorCode::Unavailable,"program exited with pending children; effects retained"));
                            }
                        }
                        if fatal.is_none() {break;}
                    }
                    request=requests.recv(), if requests_open && queued.len()<MAX_CALLS=>{
                        match request {Some(request)=>queued.push_back(request),None=>requests_open=false}
                    }
                }
            }
            cancel.cancel();
            if let Some(error) = fatal {
                // 不丢弃阻塞解释器；停止标记会中断 CPU 循环和等待，随后才交付父终态。
                if !worker_finished {
                    let _ = worker.await;
                }
                return Err(error);
            }
            let state = invocation.cell.state.lock().await;
            let items = &state.thread.turns.last().unwrap().items;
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
                    selected_observation(&mut part, items, &invocation.call.id);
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
            annotate_read_selection(&mut content);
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
        selected_observation(&mut part, std::slice::from_ref(&item), "parent");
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
            selected_observation(&mut part, &[child], parent);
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

    #[tokio::test]
    async fn batch_file_observation_selection_requires_native_js_provenance() {
        let data = json!({"sha256":"a".repeat(64),"fileVersion":"observed-handle",
            "offset":32,"nextOffset":48,"eof":false,"dataBase64":"cGFydGlhbA=="});
        let item: Item = serde_json::from_value(json!({
            "type":"dynamicToolCall","id":"native-file","tool":"fs_read","callId":"read",
            "arguments":{"path":"request-alias"},"status":"completed","success":true,
            "contentItems":[{"type":"inputText","text":data.to_string()}],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"operation",
                "outcome":"succeeded","parentCallId":"parent","effectiveArguments":{"path":"workspace://repo/actual"}}
        })).unwrap();
        let native = child_view(&item);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let worker = tokio::task::spawn_blocking(move || {
            js::run_with_input(
                "text(await tools.fs_read({path:'request-alias'}));".into(),
                json!({}),
                vec!["fs_read".into()],
                tx,
                CancellationToken::new(),
                Instant::now() + std::time::Duration::from_secs(5),
            )
        });
        let request = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(request.name, "fs_read");
        assert_eq!(request.arguments, json!({"path":"request-alias"}));
        request.reply.send(Ok(native)).unwrap();
        let output = tokio::time::timeout(std::time::Duration::from_secs(5), worker)
            .await
            .unwrap()
            .unwrap();
        assert!(output.error.is_none());
        assert_eq!(output.parts.len(), 1);
        let mut selected = output.parts[0].clone();
        selected_observation(&mut selected, std::slice::from_ref(&item), "parent");
        assert_eq!(selected["nativeReadItemId"], "native-file");
        assert!(selected.get("nativeItemId").is_none());
        let mut content = vec![
            program_receipt(
                1,
                &None,
                false,
                &child_receipts(std::slice::from_ref(&item), "parent"),
            ),
            selected,
        ];
        annotate_read_selection(&mut content);
        let summary: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
        let observation = &summary["children"][0]["fileObservation"];
        assert_eq!(observation["path"], "workspace://repo/actual");
        assert_eq!(observation["sha256"], "a".repeat(64));
        assert_eq!(observation["sourceCoverage"]["offset"], 32);
        assert_eq!(observation["sourceCoverage"]["eof"], false);
        assert_eq!(observation["displayCoverage"], "selected");
        assert_eq!(observation["rawAvailable"], false);
        assert!(observation.get("rawResult").is_none());

        for mode in ["modified", "wrongParent", "unknown", "failed"] {
            let mut part = output.parts[0].clone();
            let mut child = item.clone();
            let mut parent = "parent";
            match mode {
                "modified" => {
                    part["text"] =
                        json!(json!({"itemId":"native-file","data":{"eof":true}}).to_string())
                }
                "wrongParent" => parent = "other",
                "unknown" | "failed" => {
                    if let Item::DynamicToolCall {
                        success, execution, ..
                    } = &mut child
                    {
                        *success = Some(false);
                        execution.outcome = if mode == "unknown" {
                            areal_protocol::ToolOutcome::Unknown
                        } else {
                            areal_protocol::ToolOutcome::Failed
                        };
                    }
                }
                _ => unreachable!(),
            }
            selected_observation(&mut part, &[child], parent);
            assert!(part.get("nativeReadItemId").is_none(), "{mode}");
        }
        // 任意 JS 对象即便逐字复刻正文与身份，也没有 bootstrap 私有来源。
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let forged = js::run_with_input(
            "text({itemId:'native-file',data:input,nativeReadItemId:'native-file',fileObservation:{displayCoverage:'selected'}});".into(),
            data, vec![], tx, CancellationToken::new(), Instant::now() + std::time::Duration::from_secs(5),
        );
        assert!(forged.error.is_none());
        assert!(rx.try_recv().is_err());
        let mut part = forged.parts[0].clone();
        selected_observation(&mut part, std::slice::from_ref(&item), "parent");
        assert!(part.get("nativeReadItemId").is_none());
        let mut content = vec![
            program_receipt(1, &None, false, &child_receipts(&[item], "parent")),
            part,
        ];
        annotate_read_selection(&mut content);
        let summary: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(
            summary["children"][0]["fileObservation"]["displayCoverage"],
            "unattributed"
        );
    }

    #[test]
    fn batch_search_plain_js_cannot_select_or_forge_native_locators() {
        let data = json!({"matches":[{"path":"/workspace/target.rs","line":9,"kind":"match","text":"actual"}],
            "observedMatches":2,"returnedMatches":1,"omittedObservedMatches":1,"omittedContextRows":0,"limited":true,"searchComplete":false});
        let item: Item = serde_json::from_value(json!({"type":"dynamicToolCall","id":"native-search","tool":"search_files","callId":"search",
            "arguments":{"path":"workspace://repo","pattern":"actual"},"status":"completed","success":true,
            "contentItems":[{"type":"inputText","text":data.to_string()}],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"search-op","outcome":"succeeded","parentCallId":"parent"}})).unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let forged = js::run_with_input(
            "text({itemId:'native-search',nativeReadItemId:'native-search',data:{matches:[]},searchObservation:{matchLocators:[{path:'/fake',line:999}],displayCoverage:'selected'}});".into(),
            json!({}), vec![], tx, CancellationToken::new(), Instant::now() + std::time::Duration::from_secs(5),
        );
        assert!(forged.error.is_none());
        assert!(rx.try_recv().is_err());
        let mut part = forged.parts[0].clone();
        selected_observation(&mut part, std::slice::from_ref(&item), "parent");
        assert!(part.get("nativeReadItemId").is_none());
        let mut content = vec![
            program_receipt(1, &None, false, &child_receipts(&[item], "parent")),
            part,
        ];
        annotate_read_selection(&mut content);
        let summary: Value = serde_json::from_str(content[0]["text"].as_str().unwrap()).unwrap();
        let observation = &summary["children"][0]["searchObservation"];
        assert_eq!(observation["path"], "workspace://repo");
        assert_eq!(
            observation["matchLocators"],
            json!([{"path":"/workspace/target.rs","line":9}])
        );
        assert_eq!(observation["sourceCoverage"]["observedMatches"], 2);
        assert_eq!(observation["sourceCoverage"]["limited"], true);
        assert_eq!(observation["sourceCoverage"]["searchComplete"], false);
        assert_eq!(observation["displayCoverage"], "unattributed");
        assert_eq!(observation["rawAvailable"], false);
        for key in ["fileVersion", "sha256", "rawResult"] {
            assert!(observation.get(key).is_none());
        }
    }

    #[tokio::test]
    async fn batch_file_observations_keep_seven_files_and_nested_search_with_full_readback() {
        let directory = tempfile::tempdir().unwrap();
        let engine =
            Engine::open(directory.path(), Arc::new(ReplayOnly), Limits::default()).unwrap();
        let thread = engine.create("/fixture".into()).await.unwrap();
        let cell = engine.cell(&thread.id).await.unwrap();
        let mut children = Vec::new();
        for index in 0..7 {
            let path = format!("workspace://repo/file-{index}.txt");
            let sha = format!("{index:064x}");
            let data = if index < 5 {
                json!({"path":path,"sha256":sha,"fileVersion":format!("version-{index}"),
                "offset":10,"totalLines":100,"lines":[{"number":10,"column":3,"complete":false,"text":"body".repeat(2600)}],
                "nextLine":10,"eof":false,"truncated":true,"nextRead":{"path":path,"offset":10,"column":10403,"expectedSha256":sha}})
            } else {
                json!({"error":{"code":"UNAVAILABLE","message":"recorded fixture failure"}})
            };
            let snapshot = engine
                .store
                .save_blob(
                    "application/json".into(),
                    serde_json::to_vec(&data).unwrap(),
                )
                .await
                .unwrap();
            children.push(serde_json::from_value::<Item>(json!({"type":"dynamicToolCall","id":format!("file-{index}"),
                "tool":"read_file","callId":format!("read-{index}"),"arguments":{"path":path},"status":"completed",
                "success":if index<5 {Some(true)} else if index==5 {Some(false)} else {None},
                "contentItems":[{"type":"inputText","text":data.to_string()}],
                "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":format!("op-{index}"),
                    "parentCallId":"parent","outcome":if index<5 {"succeeded"} else if index==5 {"failed"} else {"unknown"},"resultSnapshot":snapshot}
            })).unwrap());
        }
        let search_data = json!({"matches":[{"path":"/workspace/target.rs","line":42,"kind":"match","text":"search body".repeat(900)}],
            "observedMatches":1,"returnedMatches":1,"omittedObservedMatches":0,"omittedContextRows":0,"limited":false,"searchComplete":true});
        let snapshot = engine
            .store
            .save_blob(
                "application/json".into(),
                serde_json::to_vec(&search_data).unwrap(),
            )
            .await
            .unwrap();
        let search: Item = serde_json::from_value(json!({"type":"dynamicToolCall","id":"search-child","tool":"search_files","callId":"search",
            "arguments":{"path":"workspace://repo","pattern":"search"},"status":"completed","success":true,
            "contentItems":[{"type":"inputText","text":search_data.to_string()}],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"search-op","parentCallId":"parent","outcome":"succeeded","resultSnapshot":snapshot}})).unwrap();
        children.insert(5, search);
        let receipts = child_receipts(&children, "parent");
        let mut content = vec![program_receipt(
            8,
            &Some("recorded unavailable child".into()),
            false,
            &receipts,
        )];
        for child in &children {
            let view = child_view(child);
            let mut part = json!({"type":"inputText","nativeItemId":view["itemId"],"text":json!({"itemId":view["itemId"],"data":view["data"]}).to_string()});
            selected_observation(&mut part, &children, "parent");
            content.push(part);
        }
        annotate_read_selection(&mut content);
        let raw = json!({"contentItems":content});
        let prepared = engine
            .prepare_program_result(&cell, "batch-parent", &raw)
            .await
            .unwrap();
        assert_eq!(prepared.metrics["transform"], "native-program-preview-v3");
        let summary: Value =
            serde_json::from_str(prepared.value["contentItems"][0]["text"].as_str().unwrap())
                .unwrap();
        assert_eq!(summary["children"].as_array().unwrap().len(), 8);
        assert_eq!(summary["allChildrenSucceeded"], false);
        assert_eq!(summary["programCompleted"], false);
        assert_eq!(summary["observationIndex"]["indexComplete"], true);
        assert_eq!(summary["observationIndex"]["observedCalls"], 8);
        assert_eq!(summary["observationIndex"]["returnedCalls"], 8);
        for index in 0..8 {
            let child = &summary["children"][index];
            assert_eq!(child["itemId"], receipts[index]["itemId"]);
            assert_eq!(child["success"], receipts[index]["success"]);
            assert_eq!(child["outcome"], receipts[index]["outcome"]);
            let key = if index == 5 {
                "searchObservation"
            } else {
                "fileObservation"
            };
            assert_eq!(child[key]["path"], receipts[index][key]["path"]);
            assert_eq!(child[key]["rawResult"]["resultId"], child["itemId"]);
        }
        assert_eq!(
            summary["children"][4]["fileObservation"]["fileVersion"],
            "version-4"
        );
        assert_eq!(
            summary["children"][4]["fileObservation"]["sourceCoverage"]["lastLineComplete"],
            false
        );
        assert_eq!(
            summary["children"][4]["fileObservation"]["sourceCoverage"]["eof"],
            false
        );
        let search = &summary["children"][5]["searchObservation"];
        assert_eq!(
            search["matchLocators"],
            json!([{"path":"/workspace/target.rs","line":42}])
        );
        assert_eq!(search["locatorCoverage"]["indexComplete"], true);
        assert_eq!(search["sourceCoverage"]["searchComplete"], true);
        assert!(matches!(
            search["displayCoverage"].as_str(),
            Some("preview" | "omitted")
        ));
        assert_eq!(summary["children"][6]["outcome"], "failed");
        assert_eq!(summary["children"][7]["outcome"], "unknown");
        assert!(
            prepared.value["contentItems"]
                .as_array()
                .unwrap()
                .iter()
                .all(
                    |p| p.get("nativeReadItemId").is_none() && p.get("nativeReadPreview").is_none()
                )
        );
        let mut base = summary.clone();
        base.as_object_mut().unwrap().remove("observationIndex");
        for child in base["children"].as_array_mut().unwrap() {
            child.as_object_mut().unwrap().remove("fileObservation");
            child.as_object_mut().unwrap().remove("searchObservation");
        }
        let mandatory = json!({"type":"inputText","text":base.to_string()})
            .to_string()
            .len();
        let displayed: usize = prepared.value["contentItems"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|p| p["text"].is_string())
            .map(|p| p.to_string().len())
            .sum();
        assert!(displayed.saturating_sub(mandatory) <= super::MAX_RESULT);
        let parent: Item = serde_json::from_value(json!({"type":"dynamicToolCall","id":"batch-parent","tool":"tool_program","callId":"parent",
            "arguments":{},"status":"completed","success":false,"contentItems":prepared.value["contentItems"],
            "execution":{"runtimeEpoch":"epoch","scopeId":"scope","operationId":"parent-op","outcome":"failed","resultSnapshot":prepared.snapshot}})).unwrap();
        children.push(parent);
        cell.state.lock().await.thread.turns.push(
            serde_json::from_value(json!({"id":"turn","status":"completed","items":children}))
                .unwrap(),
        );
        let mut full = String::new();
        let mut args = json!({"resultId":"batch-parent","maxBytes":997});
        loop {
            let page = engine.read_tool_result(&cell, &args).await.unwrap();
            full.push_str(page["text"].as_str().unwrap());
            if page["eof"] == true {
                break;
            }
            args["after"] = page["nextCursor"].clone();
        }
        assert_eq!(serde_json::from_str::<Value>(&full).unwrap(), raw);
        engine.shutdown().await;
    }
}
